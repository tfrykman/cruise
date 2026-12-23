import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message, e.stack));
page.on('console', (msg) => console.log('CONSOLE', msg.type(), msg.text()));
page.on('requestfailed', (req) => console.log('REQFAIL', req.url(), req.failure()?.errorText));
page.on('response', (res) => { if (res.status() >= 400) console.log('HTTP', res.status(), res.url()); });
await page.setViewport({ width: 1280, height: 800 });
await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 8000));
const info = await page.evaluate(() => ({
  status: document.getElementById('boot-status')?.textContent,
  disabled: document.getElementById('boot-start')?.disabled,
  boot: document.getElementById('boot')?.outerHTML?.slice(0, 400),
}));
console.log('INFO', info);
await page.screenshot({ path: '/tmp/cruise-diag.png' });
await browser.close();
