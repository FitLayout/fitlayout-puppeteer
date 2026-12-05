#!/usr/bin/env python3
"""
Download a Chrome Web Store extension and save it unpacked.

Usage:
    fetch-extension.py <extension-id-or-store-url> [output-dir] [--no-key] [--keep-crx]
                       [--prodversion 131.0.0.0]

Examples:
    fetch-extension.py ddkjiahejlhfcafbddmgiahcphecmpfh
    fetch-extension.py https://chromewebstore.google.com/detail/foo/ddkjiahejlhfcafbddmgiahcphecmpfh ./ublite

The unpacked extension can then be loaded with
    chrome --headless=new --load-extension=/path/to/output-dir ...

By default the extension's public key is written into manifest.json ("key"), so the
unpacked copy keeps the same extension ID as the Web Store version.
"""
import argparse
import base64
import hashlib
import io
import json
import re
import struct
import sys
import urllib.request
import zipfile
from pathlib import Path

UPDATE_URL = (
    "https://clients2.google.com/service/update2/crx"
    "?response=redirect&prodversion={prodversion}&acceptformat=crx2,crx3"
    "&x=id%3D{id}%26uc"
)
ID_RE = re.compile(r"\b([a-p]{32})\b")


def parse_id(arg: str) -> str:
    m = ID_RE.search(arg)
    if not m:
        sys.exit(f"error: no 32-char extension ID (letters a-p) found in {arg!r}")
    return m.group(1)


def download(ext_id: str, prodversion: str) -> bytes:
    url = UPDATE_URL.format(id=ext_id, prodversion=prodversion)
    req = urllib.request.Request(url, headers={
        "User-Agent": f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                      f"(KHTML, like Gecko) Chrome/{prodversion} Safari/537.36"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()
    if not data:
        sys.exit("error: empty response - wrong ID, extension removed from the store, "
                 "or it requires a newer Chrome (try a higher --prodversion)")
    return data


# --- minimal protobuf reader (enough for CRX3 headers) ----------------------

def _varint(buf: bytes, pos: int):
    result = shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            return result, pos
        shift += 7


def pb_fields(buf: bytes):
    """Yield (field_number, value) for length-delimited/varint fields."""
    pos = 0
    while pos < len(buf):
        key, pos = _varint(buf, pos)
        field, wtype = key >> 3, key & 7
        if wtype == 0:
            val, pos = _varint(buf, pos)
        elif wtype == 2:
            ln, pos = _varint(buf, pos)
            val, pos = buf[pos:pos + ln], pos + ln
        elif wtype == 1:
            val, pos = buf[pos:pos + 8], pos + 8
        elif wtype == 5:
            val, pos = buf[pos:pos + 4], pos + 4
        else:
            raise ValueError(f"unsupported protobuf wire type {wtype}")
        yield field, val


def id_from_key(pubkey: bytes) -> str:
    digest = hashlib.sha256(pubkey).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in digest)


# --- CRX parsing -------------------------------------------------------------

def split_crx(data: bytes):
    """Return (zip_bytes, public_key_or_None)."""
    if data[:4] != b"Cr24":
        if data[:2] == b"PK":          # already a plain zip
            return data, None
        sys.exit("error: response is not a CRX file (got %r...)" % data[:16])
    version = struct.unpack("<I", data[4:8])[0]

    if version == 2:
        key_len, sig_len = struct.unpack("<II", data[8:16])
        pubkey = data[16:16 + key_len]
        return data[16 + key_len + sig_len:], pubkey

    if version == 3:
        hdr_len = struct.unpack("<I", data[8:12])[0]
        header = data[12:12 + hdr_len]
        zip_bytes = data[12 + hdr_len:]
        keys, crx_id = [], None
        for field, val in pb_fields(header):
            if field in (2, 3):         # sha256_with_rsa / sha256_with_ecdsa proofs
                for f2, v2 in pb_fields(val):
                    if f2 == 1:
                        keys.append(v2)
            elif field == 10000:        # signed_header_data -> SignedData.crx_id
                for f2, v2 in pb_fields(val):
                    if f2 == 1:
                        crx_id = v2
        pubkey = None
        for k in keys:                  # pick the developer key matching the crx_id
            if crx_id is None or hashlib.sha256(k).digest()[:16] == crx_id:
                pubkey = k
                break
        return zip_bytes, pubkey

    sys.exit(f"error: unsupported CRX version {version}")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extension", help="extension ID or Chrome Web Store URL")
    ap.add_argument("outdir", nargs="?", help="output directory (default: ./<id>)")
    ap.add_argument("--prodversion", default="131.0.0.0",
                    help="Chrome version to report to the store (default: %(default)s)")
    ap.add_argument("--no-key", action="store_true",
                    help="do not write the public key into manifest.json")
    ap.add_argument("--keep-crx", action="store_true",
                    help="also save the original .crx next to the output directory")
    ap.add_argument("--force", action="store_true",
                    help="overwrite a non-empty output directory")
    args = ap.parse_args()

    ext_id = parse_id(args.extension)
    outdir = Path(args.outdir or ext_id).resolve()
    if outdir.exists() and any(outdir.iterdir()) and not args.force:
        sys.exit(f"error: {outdir} exists and is not empty (use --force)")

    print(f"Downloading {ext_id} ...")
    data = download(ext_id, args.prodversion)
    if args.keep_crx:
        crx_path = outdir.with_suffix(".crx")
        crx_path.write_bytes(data)
        print(f"Saved {crx_path}")

    zip_bytes, pubkey = split_crx(data)
    outdir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        zf.extractall(outdir)       # zipfile sanitizes absolute paths and ".."

    manifest_path = outdir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))

    # Chrome refuses to load unpacked extensions containing a _metadata dir
    # (it holds the Web Store's content verification hashes).
    meta = outdir / "_metadata"
    if meta.is_dir():
        import shutil
        shutil.rmtree(meta)

    if pubkey and not args.no_key:
        if id_from_key(pubkey) != ext_id:
            print("warning: key in CRX does not match the requested ID; not writing it")
        else:
            manifest["key"] = base64.b64encode(pubkey).decode()
            manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False),
                                     encoding="utf-8")

    name = manifest.get("name", "?")
    print(f"Unpacked '{name}' version {manifest.get('version', '?')} "
          f"(manifest v{manifest.get('manifest_version', '?')}) to {outdir}")
    if name.startswith("__MSG_"):
        print("  (name is localized; see _locales/ for the actual text)")
    print(f"Load with: --load-extension={outdir}")


if __name__ == "__main__":
    main()
