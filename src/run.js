/*
 * fitlayout-puppeteer -- Puppeteer-based web page renderer for FitLayout
 * (c) Radek Burget 2020-2021
 *
 * Transforms a rendered web page to its JSON description that can be later
 * parsed by fitlayout-render-puppeteer.
 */

const EVAL_TIMEOUT = 30; // timeout for page script evaluation in seconds

async function scrollDown(page, maxIterations) {
    return await page.evaluate(async () => {
        let totalHeight = 0;
        await new Promise((resolve, reject) => {
			let iteration = 0;
			const distance = window.innerHeight / 2; // div 2 is for scrolling slower and let everything load
            var timer = setInterval(() => {
                // the body height misses absolutely positioned content, the document height covers it
                const scrollHeight = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
                window.scrollBy({top: distance, left: 0, behavior: 'auto'});
				totalHeight += distance;
				iteration++;

                if (totalHeight >= scrollHeight || iteration > maxIterations) {
					totalHeight = scrollHeight; // for returning the maximal height in all cases
					window.scrollTo({top: 0, left: 0, behavior: 'auto'});
                    clearInterval(timer);
                    resolve();
                }
            }, 100);
		});
		return totalHeight;
    });
}

/**
 * Waits until the page has rendered at least one frame (two animation frames
 * after the call), or until the timeout (in ms) expires.
 */
async function waitForFrame(page, timeout) {
	let timerId = 0;
	try {
		await Promise.race([
			page.evaluate(() => new Promise(resolve =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
			new Promise(resolve => { timerId = setTimeout(resolve, timeout); })
		]);
	} catch (e) {
		console.error(e);
	} finally {
		clearTimeout(timerId);
	}
}

const argv = require('yargs')(process.argv.slice(2))
    .usage('Usage: $0 [options] <url>')
	//.example('$0 -W 1200 -H 800 http://cssbox.sf.net', '')
	.strictOptions(true)
    .alias('W', 'width')
    .nargs('W', 1)
	.default('W', 1200)
	.describe('W', 'Target page width')

    .alias('H', 'height')
    .nargs('H', 1)
	.default('H', 800)
	.describe('H', 'Target page height')

	.alias('P', 'persistence')
	.nargs('P', 1)
	.default('P', 1)
	.describe('P', 'Content downloading persistence: 0 (quick), 1 (standard), 2 (wait longer), 3 (get as much as possible)')

	.alias('s', 'screenshot')
	.boolean('s')
	.default('s', false)
	.describe('s', 'Include a screenshot in the result')

	.alias('I', 'download-images')
	.boolean('I')
	.default('I', false)
	.describe('I', 'Download all contained images referenced in <img> elements')

	.alias('N', 'no-headless')
	.boolean('N')
	.default('N', false)
	.describe('N', 'Do not use headless mode; show the browser in foreground')

	.alias('C', 'no-close')
	.boolean('C')
	.default('C', false)
	.describe('C', 'Do not close the browser after the operation')

	.alias('d', 'user-dir')
	.nargs('d', 1)
	.default('d', '')
	.describe('d', 'Browser profile directory to be used (default location is used when not specified)')

    .help('h')
    .alias('h', 'help')
    .argv;

if (argv._.length !== 1) {
	process.stderr.write('<url> is required. Use -h for help.\n');
	process.exit(1);
}

const targetUrl = argv._[0];
const wwidth = argv.width;
const wheight = argv.height;

let waitOptions = {};
let scrollPages = 20;
switch (argv.P) {
	case 0:
		waitOptions = {waitUntil: 'domcontentloaded', timeout: 10000};
		scrollPages = 0;
		break;
	case 1:
		waitOptions = {waitUntil: 'load', timeout: 15000};
		scrollPages = 5;
		break;
	case 2:
		waitOptions = {waitUntil: 'networkidle2', timeout: 15000};
		break;
	default:
		waitOptions = {waitUntil: 'networkidle0', timeout: 50000};
		break;
}

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

/**
 * Returns the absolute paths of the unpacked extensions located in the given folder:
 * its subfolders (or symlinks to folders) that contain a manifest.json file.
 * Returns an empty array when the folder does not exist.
 */
function findExtensions(extDir) {
	let entries;
	try {
		entries = fs.readdirSync(extDir);
	} catch (e) {
		return [];
	}
	return entries
		.map(name => path.join(extDir, name))
		.filter(p => fs.existsSync(path.join(p, 'manifest.json')));
}

(async () => {

	const options = {
		headless: true,
		//slowMo: 250,
		args: [`--window-size=${wwidth},${wheight}`, '--no-sandbox', '--disable-web-security'], //we assume running in docker
		defaultViewport: null
	};
	if (argv.N) {
		options.headless = false;
	}
	if (argv.d !== '') {
		options.userDataDir = argv.d;
	}

	//find unpacked extensions in the 'extensions' folder next to this script (if present);
	//each subfolder containing a manifest.json is considered an extension.
	//In docker images, this folder is a mounted volume.
	const exts = findExtensions(path.join(__dirname, 'extensions'));
	if (exts.length > 0) {
		options.enableExtensions = true; //installed below after launch
	}

	//launch the browser
	let lastResponse = null;
	let lastError = null;
	const browser = await puppeteer.launch(options);
	//install the extensions; an extension that fails to install (e.g. an unsupported
	//manifest version) is reported to stderr and skipped
	for (const ext of exts) {
		try {
			await browser.installExtension(ext);
		} catch (e) {
			process.stderr.write('Could not install extension ' + ext + ': ' + e.message + '\n');
		}
	}
	const page = await browser.newPage();
	//store the last response of the main document (ignoring subresources such as images or favicon
	//and intermediate redirects); follows client-side navigations (e.g. JS redirects)
	page.on('response', resp => {
		const req = resp.request();
		const status = resp.status();
		if (req.isNavigationRequest() && resp.frame() === page.mainFrame()
				&& !(status >= 300 && status < 400 && resp.headers()['location'])) {
			lastResponse = resp;
		}
	});
	//go to the page
	try {
		await page.goto(targetUrl, waitOptions);
		// try total height as 2 window heights to make sure that everything is displayed correctly above the fold
		let totalHeight = wheight * 2;
		// if scrolling is enabled, scroll and update the total height
		if (scrollPages > 0) {
			totalHeight = await scrollDown(page, scrollPages);
		}
		await page.setViewport({width: wwidth, height: totalHeight, deviceScaleFactor: 1});
		//await page.waitForNavigation(waitOptions);
	} catch (e) {
		console.error(e);
		lastError = e;
	}
	//page.on('console', msg => console.log('PAGE LOG:', msg.text() + '\n'));

	// wait until the page has rendered a frame: right after DOMContentLoaded (persistence 0) rendering
	// may still be blocked (e.g. by a stylesheet); Chrome then reports a 0x0 content size and the
	// full-page screenshot fails with "Cannot take screenshot with 0 width"
	await waitForFrame(page, 5000);

	//always take a screenshot in order to get the whole page into the viewport
	//(not fatal: the final screenshot is taken again after the box export)
	let screenShot = null;
	try {
		screenShot = await page.screenshot({
			type: "png",
			fullPage: true,
			encoding: "base64"
		});
	} catch (e) {
		console.error(e);
	}

	// a task that produces the page tree
	let pageTask = page.evaluate(() => {

		/*=client.js=*/

		fitlayoutDetectLines();
		return fitlayoutExportBoxes();
	});
	// the timer that completes after 1 minute (to interrupt evaluation)
	let timerId = 0;
	let timerTask = new Promise((resolve, reject) => {
		  timerId = setTimeout(resolve, EVAL_TIMEOUT * 1000, {error: 'Evaluation timeout'});
	});
	// wait for evaluation to complete
	let pg = await Promise.race([pageTask, timerTask]);
	clearTimeout(timerId);

	// add a screenshot if it was required
	if (argv.s) {
		// Take the final screenshot after the box export: the inserted text wrappers may
		// change the layout slightly (e.g. a <br> in a flex container becomes a separate
		// flex item), so the screenshot must show the same layout the boxes were measured on.
		// The initial screenshot is kept as a fallback when the evaluation timed out.
		if (!pg.error) {
			try {
				screenShot = await page.screenshot({
					type: "png",
					fullPage: true,
					encoding: "base64"
				});
			} catch (e) {
				console.error(e);
			}
		}
		if (screenShot !== null) {
			pg.screenshot = screenShot;
		}
	}

	// capture the images if required
	if (argv.I && pg.images) {
		// hide the contents of the marked elemens
		await page.addStyleTag({content: '[data-fitlayoutbg="1"] * { display: none }'});
		// take the screenshots
		for (let i = 0; i < pg.images.length; i++) {
			let img = pg.images[i];
			let selector = '*[data-fitlayoutid="' + img.id + '"]';

			try {
				if (img.bg) {
					// for background images switch off the contents
					await page.$eval(selector, e => {
						e.setAttribute('data-fitlayoutbg', '1');
					});
				}

				let elem = await page.$(selector);
				if (elem !== null) {
					img.data = await elem.screenshot({
						type: "png",
						encoding: "base64"
					});
				}

				if (img.bg) {
					//for background images switch the contents on again
					await page.$eval(selector, e => {
						e.setAttribute('data-fitlayoutbg', '0');
					});
				}
			} catch (e) {
				//console.error('Couldn\'t capture image ' + i);
				//console.error(e);
			}
		}
	}

	if (!argv.C) {
		await browser.close();
	}

	if (lastResponse) {
		pg.status = lastResponse.status();
		pg.statusText = lastResponse.statusText();
	}
	if (lastError) {
		pg.error = lastError.toString();
	}

	process.stdout.write(JSON.stringify(pg));

})();
