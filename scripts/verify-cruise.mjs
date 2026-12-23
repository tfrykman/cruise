import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const outDir = '/opt/cursor/artifacts';
fs.mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: [
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--use-gl=angle',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    '--window-size=1280,800',
  ],
});

async function run(viewport, tag) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console: ' + msg.text());
  });
  await page.setViewport(viewport);
  await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction(() => {
    const b = document.getElementById('boot-start');
    return b && !b.disabled;
  }, { timeout: 60000 });
  const status = await page.$eval('#boot-status', (el) => el.textContent);
  await page.click('#boot-start');
  await new Promise((r) => setTimeout(r, 2500));
  await page.screenshot({ path: `${outDir}/${tag}_chase.png` });

  // Drive forward a bit
  await page.keyboard.down('KeyW');
  await new Promise((r) => setTimeout(r, 1800));
  await page.keyboard.up('KeyW');
  await page.screenshot({ path: `${outDir}/${tag}_drive.png` });

  // Cockpit
  await page.keyboard.press('KeyC');
  await page.keyboard.press('KeyC');
  await new Promise((r) => setTimeout(r, 800));
  await page.screenshot({ path: `${outDir}/${tag}_cockpit.png` });

  // Debug rain + crack
  await page.click('#btn-debug');
  await page.select('#dbg-weather', 'Rain');
  await page.click('#dbg-crack');
  await new Promise((r) => setTimeout(r, 1200));
  await page.screenshot({ path: `${outDir}/${tag}_rain.png` });

  const webgl = await page.evaluate(() => {
    const c = document.getElementById('view');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    return { bootGone: document.getElementById('boot').style.display === 'none', mph: document.getElementById('mph')?.textContent, cam: document.getElementById('cam-pill')?.textContent, gl: !!gl };
  });

  await page.close();
  return { tag, status, errors, webgl };
}

const desktop = await run({ width: 1280, height: 800 }, 'desktop');
const mobile = await run({ width: 390, height: 844, isMobile: true, hasTouch: true }, 'mobile');
await browser.close();
console.log(JSON.stringify({ desktop, mobile }, null, 2));
if (desktop.errors.length || mobile.errors.length) process.exit(2);
