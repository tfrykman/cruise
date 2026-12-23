import { chromium } from 'playwright';
import fs from 'node:fs';

const outDir = '/opt/cursor/artifacts';
fs.mkdirSync(outDir, { recursive: true });
const url = process.env.CRUISE_URL || 'http://127.0.0.1:4173/';
const report = { errors: [], checks: {}, shots: [], steer: {} };

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
});

function watch(page) {
  page.on('pageerror', (e) => report.errors.push('page: ' + e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') report.errors.push('console: ' + msg.text()); });
}

async function boot(viewport, touch) {
  const context = await browser.newContext({ viewport, isMobile: !!touch, hasTouch: !!touch, deviceScaleFactor: 1 });
  const page = await context.newPage();
  watch(page);
  await page.goto(url + '?v=' + Date.now(), { waitUntil: 'networkidle', timeout: 90000 });
  await page.waitForFunction(() => !document.getElementById('boot-start').disabled, null, { timeout: 120000 });
  if (touch) {
    await page.evaluate(() => {
      document.body.classList.add('show-touch');
      document.body.classList.remove('hide-touch');
    });
  }
  await page.click('#boot-start');
  await page.waitForFunction(() => window.__cruise && window.__cruise.debugDump, null, { timeout: 15000 });
  await page.waitForTimeout(500);
  const gl = await page.evaluate(() => {
    const canvas = document.getElementById('view');
    const ctx = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return ctx ? ctx.getError() : -1;
  });
  if (gl) report.errors.push('webgl: ' + gl);
  return { context, page };
}

const dump = (page) => page.evaluate(() => window.__cruise.debugDump());

function basis(yaw) {
  const F0 = [Math.sin(yaw), 0, Math.cos(yaw)];
  const R0 = [-Math.cos(yaw), 0, Math.sin(yaw)]; // cross(F0, up)
  return { F0, R0 };
}

function lateral(p0, p1, R0) {
  return (p1[0] - p0[0]) * R0[0] + (p1[2] - p0[2]) * R0[2];
}

async function drive(page, ms) {
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(ms);
}

async function steerCase(page, kind, dir) {
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('ArrowRight');
  await page.mouse.up().catch(() => {});
  await drive(page, 1500);
  const speedDeadline = Date.now() + 12000;
  while (Date.now() < speedDeadline && (await dump(page)).mph < 12) await page.waitForTimeout(150);
  const start = await dump(page);
  const { F0, R0 } = basis(start.yaw);
  if (kind === 'key') {
    await page.keyboard.down(dir < 0 ? 'ArrowLeft' : 'ArrowRight');
  } else {
    const y = page.viewportSize().height * 0.55;
    const x0 = page.viewportSize().width * 0.28;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move(x0 + dir * 90, y, { steps: 6 });
  }
  const deadline = Date.now() + 14000;
  let end = await dump(page);
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    end = await dump(page);
    const lat = lateral(start.pos, end.pos, R0);
    if (dir < 0 ? lat < -1 : lat > 1) break;
  }
  if (kind === 'key') await page.keyboard.up(dir < 0 ? 'ArrowLeft' : 'ArrowRight');
  else await page.mouse.up();
  await page.keyboard.up('KeyW');
  const lat = lateral(start.pos, end.pos, R0);
  return {
    P0: start.pos,
    F0,
    R0,
    P1: end.pos,
    lateral: lat,
    steer: end.input.steer,
    pass: dir < 0 ? lat < -1 : lat > 1,
  };
}

{
  const { context, page } = await boot({ width: 1280, height: 800 }, false);
  await page.waitForTimeout(2000);
  const idle = await dump(page);
  report.checks.idle = { mph: idle.mph, pass: idle.mph < 0.1 };

  report.steer.arrowLeft = await steerCase(page, 'key', -1);
  report.steer.arrowRight = await steerCase(page, 'key', 1);

  await page.keyboard.down('KeyW');
  const t0 = Date.now();
  while (Date.now() - t0 < 16000 && (await dump(page)).mph < 15.5) await page.waitForTimeout(150);
  const fast = await dump(page);
  await page.keyboard.up('KeyW');
  const coast = [fast.mph];
  const coastDeadline = Date.now() + 14000;
  while (Date.now() < coastDeadline) {
    await page.waitForTimeout(350);
    coast.push((await dump(page)).mph);
    if (coast.at(-1) < fast.mph - 1.5) break;
  }
  report.checks.coast = { start: fast.mph, end: coast.at(-1), pass: fast.mph > 15 && coast.at(-1) < fast.mph - 1.2 };

  await page.click('#btn-lights');
  await page.waitForFunction(() => window.__cruise.debugDump().lights.headlights === true, { timeout: 5000 });
  const lights = await dump(page);
  report.checks.lights = { pass: lights.headlights && lights.lights.tail > 2 };

  await page.click('#btn-radio');
  await page.waitForTimeout(700);
  const radio = await dump(page);
  report.checks.radio = { state: radio.audio.state, rms: radio.audio.rms, pass: radio.audio.state === 'running' && radio.audio.rms > 0.001 };

  await page.keyboard.down('KeyW');
  await page.keyboard.down('ArrowLeft');
  await page.waitForTimeout(900);
  const turning = await dump(page);
  const yawGap = Math.abs(turning.camYaw - turning.yaw);
  await page.keyboard.up('ArrowLeft');
  await page.waitForTimeout(1400);
  const settled = await dump(page);
  const settledGap = Math.abs(settled.camYaw - settled.yaw);
  report.checks.camera = { yawGap, settledGap, pass: yawGap > 0.05 && settledGap < yawGap };
  await page.keyboard.up('KeyW');

  await page.screenshot({ path: `${outDir}/v4_chase_option_b.png` });
  report.shots.push(`${outDir}/v4_chase_option_b.png`);

  await page.click('#btn-menu');
  await page.click('#menu-cam button[data-cam="RALLY"]');
  await page.click('#btn-menu');
  await page.waitForFunction(() => window.__cruise.debugDump().cam === 'RALLY', null, { timeout: 4000 });
  await page.keyboard.down('KeyW');
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${outDir}/v4_aerial_turn.png` });
  report.shots.push(`${outDir}/v4_aerial_turn.png`);
  await page.keyboard.up('ArrowRight');
  await page.keyboard.up('KeyW');
  await context.close();
}

{
  const { context, page } = await boot({ width: 896, height: 414 }, true);
  const steerBoxGone = await page.$('#wheelpad');
  report.steer.touchLeft = await steerCase(page, 'touch', -1);
  report.steer.touchRight = await steerCase(page, 'touch', 1);

  const gas = await page.$eval('#btn-gas', (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, top: r.top + 8, bottom: r.bottom - 8, h: r.height };
  });
  await page.mouse.move(gas.x, gas.bottom);
  await page.mouse.down();
  await page.waitForFunction(() => window.__cruise.debugDump().throttle > 0.1, null, { timeout: 4000 });
  const low = await dump(page);
  await page.mouse.move(gas.x, gas.top, { steps: 8 });
  await page.waitForFunction(() => window.__cruise.debugDump().throttle > 0.95, null, { timeout: 4000 });
  const high = await dump(page);
  await page.mouse.up();
  await page.$eval('#btn-gas', (el) => el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 })));
  await page.waitForFunction(() => window.__cruise.debugDump().throttle === 0, null, { timeout: 4000 }).catch(() => {});
  const released = await dump(page);
  report.checks.gas = {
    height: gas.h,
    low: low.throttle,
    high: high.throttle,
    released: released.throttle,
    pass: gas.h >= 160 && low.throttle >= 0.15 && low.throttle <= 0.3 && high.throttle >= 0.98 && released.throttle === 0,
  };

  await page.click('#btn-menu');
  await page.click('#menu-repair');
  await page.waitForTimeout(400);
  await page.mouse.move(180, 240);
  await page.mouse.down();
  await page.mouse.move(90, 240, { steps: 5 });
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(700);
  const ringVisible = await page.$eval('#steer-float', (el) => !el.hidden);
  await page.screenshot({ path: `${outDir}/v4_float_steer.png` });
  report.shots.push(`${outDir}/v4_float_steer.png`);
  await page.mouse.up();
  await page.keyboard.up('KeyW');

  await page.tap('#btn-menu');
  await page.waitForTimeout(250);
  const menuOpen = await page.$eval('#menu-drawer', (el) => !el.hidden);
  report.checks.menu = { pass: menuOpen && !steerBoxGone };
  report.checks.floatSteer = { ringVisible, pass: ringVisible };
  await context.close();
}

for (const [name, result] of Object.entries(report.steer)) {
  if (!result.pass) report.errors.push(name + ' failed ' + JSON.stringify(result));
}
for (const [name, result] of Object.entries(report.checks)) {
  if (!result.pass) report.errors.push(name + ' failed ' + JSON.stringify(result));
}

await browser.close();
fs.writeFileSync(`${outDir}/v4_qa.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.errors.length) process.exit(1);
