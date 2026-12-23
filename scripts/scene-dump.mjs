import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (msg) => { if (msg.type() === 'error') console.log('CONSOLE', msg.text()); });
await page.setViewport({ width: 1280, height: 800 });
await page.goto('http://127.0.0.1:4173/?v=' + Date.now(), { waitUntil: 'networkidle0', timeout: 60000 });
await page.waitForFunction(() => !document.getElementById('boot-start').disabled, { timeout: 60000 });
await page.click('#boot-start');
await new Promise((r) => setTimeout(r, 1200));
const dump = await page.evaluate(() => window.__cruise.debugDump());
console.log(JSON.stringify(dump, null, 2));
await page.screenshot({ path: '/opt/cursor/artifacts/desktop_chase.png' });
await page.keyboard.press('KeyC');
await new Promise((r) => setTimeout(r, 400));
console.log('cam after C', await page.$eval('#cam-pill', (el) => el.textContent));
await page.keyboard.press('KeyC');
await new Promise((r) => setTimeout(r, 600));
console.log('cam after C2', await page.$eval('#cam-pill', (el) => el.textContent));
await page.screenshot({ path: '/opt/cursor/artifacts/desktop_cockpit.png' });
await page.keyboard.down('KeyW');
await new Promise((r) => setTimeout(r, 2000));
await page.keyboard.up('KeyW');
console.log('after drive', await page.evaluate(() => window.__cruise.debugDump()));
await page.screenshot({ path: '/opt/cursor/artifacts/desktop_drive.png' });
await browser.close();
