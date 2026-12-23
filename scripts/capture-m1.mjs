import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const out = '/opt/cursor/artifacts';
fs.mkdirSync(out, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});

async function open(viewport) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('response', (res) => { if (res.status() >= 400) errors.push(res.status() + ' ' + res.url()); });
  await page.setViewport(viewport);
  await page.goto('http://127.0.0.1:4173/?v=' + Date.now(), { waitUntil: 'networkidle0', timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('boot-start').disabled, { timeout: 60000 });
  await page.click('#boot-start');
  await new Promise((r) => setTimeout(r, 1200));
  return { page, errors };
}

const desktop = await open({ width: 1280, height: 800 });
await desktop.page.screenshot({ path: `${out}/chase_peninsula_road.png` });
await desktop.page.click('#cam-pill');
await new Promise((r) => setTimeout(r, 250));
await desktop.page.click('#cam-pill');
await new Promise((r) => setTimeout(r, 700));
await desktop.page.screenshot({ path: `${out}/cockpit_sunny.png` });
await desktop.page.click('#btn-debug');
await desktop.page.select('#dbg-weather', 'Rain');
await desktop.page.click('#dbg-crack');
await desktop.page.click('#btn-debug');
await new Promise((r) => setTimeout(r, 1400));
await desktop.page.screenshot({ path: `${out}/cockpit_rain_crack.png` });
await desktop.page.close();

const mobile = await open({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
await mobile.page.screenshot({ path: `${out}/mobile_layout.png` });
await mobile.page.close();
await browser.close();

const errors = [...desktop.errors, ...mobile.errors];
console.log(JSON.stringify({ desktopErrors: desktop.errors, mobileErrors: mobile.errors }, null, 2));
if (errors.length) process.exit(2);
