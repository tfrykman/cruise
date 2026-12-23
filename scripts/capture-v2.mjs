import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const out = '/opt/cursor/artifacts';
fs.mkdirSync(out, { recursive: true });
const url = process.env.CRUISE_URL || 'http://127.0.0.1:4173/';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});

const report = { errors: [], overlaps: {}, shots: [] };

function watch(page, bucket) {
  page.on('pageerror', (e) => bucket.push('page: ' + e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') bucket.push('console: ' + msg.text()); });
  page.on('response', (res) => { if (res.status() >= 400) bucket.push(res.status() + ' ' + res.url()); });
}

async function boot(viewport, touch) {
  const page = await browser.newPage();
  const errors = [];
  watch(page, errors);
  await page.setViewport({ ...viewport, deviceScaleFactor: 1, isMobile: !!touch, hasTouch: !!touch });
  await page.goto(url + '?v=' + Date.now(), { waitUntil: 'networkidle0', timeout: 90000 });
  await page.waitForFunction(() => !document.getElementById('boot-start').disabled, { timeout: 90000 });
  if (touch) {
    await page.evaluate(() => {
      document.body.classList.add('show-touch');
      document.body.classList.remove('hide-touch');
    });
  }
  await page.click('#boot-start');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('radio-banner')).opacity === '1', { timeout: 5000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
  const gl = await page.evaluate(() => {
    const canvas = document.getElementById('view');
    const ctx = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return ctx ? ctx.getError() : -1;
  });
  if (gl) errors.push('webgl: ' + gl);
  return { page, errors };
}

async function overlapCheck(page, label) {
  return page.evaluate((name) => {
    const nodes = [...document.querySelectorAll('#hud .minimap, #hud .icon-btn, #hud .radio-banner.show, #hud .steer-pad, #hud .pedal, #hud .speedbox, #hud .menu-drawer:not([hidden])')];
    const boxes = nodes.filter((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.05 && r.width > 2 && r.height > 2;
    }).map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id || el.className, x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom };
    });
    const hits = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        const ix = Math.min(a.r, b.r) - Math.max(a.x, b.x);
        const iy = Math.min(a.b, b.b) - Math.max(a.y, b.y);
        if (ix > 2 && iy > 2) hits.push({ a: a.id, b: b.id, ix, iy });
      }
    }
    return { name, boxes, hits };
  }, label);
}

const desktop = await boot({ width: 1280, height: 800 }, false);
await desktop.page.screenshot({ path: `${out}/v2_desktop_chase.png` });
report.shots.push(`${out}/v2_desktop_chase.png`);

const idle = await desktop.page.evaluate(() => window.__cruise.debugDump());
if ((idle.input?.throttle ?? 1) !== 0) desktop.errors.push('throttle not idle at start: ' + idle.input?.throttle);

await desktop.page.click('#btn-menu');
await desktop.page.waitForSelector('#menu-cam button[data-cam="COCKPIT"]', { visible: true });
await desktop.page.click('#menu-cam button[data-cam="COCKPIT"]');
await desktop.page.click('#btn-menu');
await new Promise((r) => setTimeout(r, 800));
await desktop.page.screenshot({ path: `${out}/v2_desktop_cockpit_sunny.png` });
report.shots.push(`${out}/v2_desktop_cockpit_sunny.png`);

await desktop.page.click('#btn-menu');
await desktop.page.waitForSelector('#menu-weather button[data-weather="Rain"]', { visible: true });
await desktop.page.click('#menu-weather button[data-weather="Rain"]');
await desktop.page.click('#menu-crack');
await desktop.page.click('#btn-menu');
await new Promise((r) => setTimeout(r, 1600));
await desktop.page.screenshot({ path: `${out}/v2_desktop_cockpit_rain_crack.png` });
report.shots.push(`${out}/v2_desktop_cockpit_rain_crack.png`);
report.errors.push(...desktop.errors.map((e) => 'desktop ' + e));
await desktop.page.close();

for (const spec of [
  { name: 'landscape', width: 896, height: 414, file: 'v2_mobile_landscape.png' },
  { name: 'portrait', width: 414, height: 896, file: 'v2_mobile_portrait.png' },
]) {
  const mob = await boot({ width: spec.width, height: spec.height }, true);
  await new Promise((r) => setTimeout(r, 400));
  const overlap = await overlapCheck(mob.page, spec.name);
  report.overlaps[spec.name] = overlap;
  if (overlap.hits.length) mob.errors.push('overlap ' + JSON.stringify(overlap.hits));
  const removed = await mob.page.evaluate(() => {
    const text = document.getElementById('hud').innerText;
    return ['SLIDE', 'PENINSULA', 'MUSTANG', 'CAM ·', 'AUTO HIDE', 'TOUCH STEER', 'BRAKE HOLD'].filter((s) => text.includes(s));
  });
  if (removed.length) mob.errors.push('stale hud text ' + removed.join(','));
  await mob.page.screenshot({ path: `${out}/${spec.file}` });
  report.shots.push(`${out}/${spec.file}`);
  report.errors.push(...mob.errors.map((e) => spec.name + ' ' + e));
  await mob.page.close();
}

await browser.close();
fs.writeFileSync(`${out}/v2_qa.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.errors.length) process.exit(1);
