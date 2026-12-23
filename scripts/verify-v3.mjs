import { chromium } from 'playwright';
import fs from 'node:fs';

const outDir = '/opt/cursor/artifacts';
fs.mkdirSync(outDir, { recursive: true });
const url = process.env.CRUISE_URL || 'http://127.0.0.1:4173/';
const report = { errors: [], checks: {}, shots: [] };

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});

function watch(page) {
  page.on('pageerror', (e) => report.errors.push('page: ' + e.message));
  page.on('console', (msg) => { if (msg.type() === 'error') report.errors.push('console: ' + msg.text()); });
}

async function boot(viewport, touch) {
  const context = await browser.newContext({
    viewport,
    isMobile: !!touch,
    hasTouch: !!touch,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  watch(page);
  await page.goto(url + '?v=' + Date.now(), { waitUntil: 'networkidle', timeout: 90000 });
  await page.waitForFunction(() => !document.getElementById('boot-start').disabled, { timeout: 90000 });
  if (touch) {
    await page.evaluate(() => {
      document.body.classList.add('show-touch');
      document.body.classList.remove('hide-touch');
    });
  }
  await page.click('#boot-start');
  await page.waitForFunction(() => window.__cruise && window.__cruise.debugDump, { timeout: 15000 });
  await page.waitForTimeout(400);
  const gl = await page.evaluate(() => {
    const canvas = document.getElementById('view');
    const ctx = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return ctx ? ctx.getError() : -1;
  });
  if (gl) report.errors.push('webgl: ' + gl);
  return { context, page };
}

function leftAmount(before, after) {
  const yaw = before.yaw;
  const left = [-Math.cos(yaw), Math.sin(yaw)];
  const dx = after.pos[0] - before.pos[0];
  const dz = after.pos[2] - before.pos[2];
  return {
    leftDot: dx * left[0] + dz * left[1],
    dyaw: after.yaw - before.yaw,
    heading: after.heading,
  };
}

async function dump(page) {
  return page.evaluate(() => window.__cruise.debugDump());
}

async function waitMph(page, minMph, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const d = await dump(page);
    if (d.mph >= minMph) return d;
    await page.waitForTimeout(150);
  }
  throw new Error('timed out waiting for ' + minMph + ' mph');
}

// Desktop: idle, coast, keyboard left steer, lights.
{
  const { context, page } = await boot({ width: 1280, height: 800 }, false);
  await page.waitForTimeout(2000);
  const idle = await dump(page);
  report.checks.idle = { mph: idle.mph, throttle: idle.input.throttle, pass: idle.mph < 0.1 && idle.input.throttle === 0 };
  if (!report.checks.idle.pass) report.errors.push('idle creep ' + idle.mph);

  await page.keyboard.down('KeyW');
  const fast = await waitMph(page, 15.5, 20000);
  await page.keyboard.up('KeyW');
  const coastSamples = [fast.mph];
  const coastDeadline = Date.now() + 14000;
  while (Date.now() < coastDeadline) {
    await page.waitForTimeout(400);
    coastSamples.push((await dump(page)).mph);
    if (coastSamples.at(-1) < fast.mph - 1.5) break;
  }
  const coasting = coastSamples.at(-1) < fast.mph - 1.5 && coastSamples.every((mph, i) => i === 0 || mph <= coastSamples[i - 1] + 0.2);
  report.checks.coast = { startMph: fast.mph, samples: coastSamples, pass: fast.mph > 15 && coasting };
  if (!report.checks.coast.pass) report.errors.push('coast failed ' + JSON.stringify(report.checks.coast));

  await page.keyboard.down('KeyW');
  await waitMph(page, 12, 16000);
  const beforeKey = await dump(page);
  await page.keyboard.down('ArrowLeft');
  let afterKey = await dump(page);
  const keyDeadline = Date.now() + 8000;
  while (Date.now() < keyDeadline) {
    await page.waitForTimeout(200);
    afterKey = await dump(page);
    if (leftAmount(beforeKey, afterKey).leftDot > 0.35) break;
  }
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('KeyW');
  const keyTurn = leftAmount(beforeKey, afterKey);
  report.checks.keyboardLeft = { ...keyTurn, steer: afterKey.input.steer, pass: afterKey.input.steer < -0.5 && keyTurn.leftDot > 0.35 && keyTurn.dyaw < -0.05 };
  if (!report.checks.keyboardLeft.pass) report.errors.push('keyboard left failed ' + JSON.stringify(report.checks.keyboardLeft));

  const lightsOff = await dump(page);
  await page.click('#btn-lights');
  await page.waitForFunction(() => window.__cruise.debugDump().lights.headlights === true, { timeout: 5000 });
  const lightsOn = await dump(page);
  const lightsClass = await page.$eval('#btn-lights', (el) => el.classList.contains('on'));
  await page.keyboard.down('KeyS');
  await page.waitForFunction(() => window.__cruise.debugDump().lights.braking === true, { timeout: 5000 });
  const braking = await dump(page);
  await page.keyboard.up('KeyS');
  report.checks.lights = {
    off: lightsOff.lights,
    on: lightsOn.lights,
    braking: braking.lights,
    iconOn: lightsClass,
    pass: lightsOn.headlights === true && lightsOn.lights.tail > lightsOff.lights.tail && lightsClass && braking.lights.tail > lightsOn.lights.tail && braking.lights.braking,
  };
  if (!report.checks.lights.pass) report.errors.push('lights failed ' + JSON.stringify(report.checks.lights));

  await page.screenshot({ path: `${outDir}/v3_chase_option_b.png` });
  report.shots.push(`${outDir}/v3_chase_option_b.png`);
  await context.close();
}

// Touch steer left + menu on iPhone-like landscape.
{
  const { context, page } = await boot({ width: 896, height: 414 }, true);
  await page.keyboard.down('KeyW');
  await waitMph(page, 12, 16000);
  const beforeTouch = await dump(page);
  const pad = await page.$eval('#wheelpad', (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width * 0.55, y: r.y + r.height * 0.5, left: r.x + r.width * 0.12 };
  });
  await page.mouse.move(pad.x, pad.y);
  await page.mouse.down();
  await page.mouse.move(pad.left, pad.y, { steps: 8 });
  let afterTouch = await dump(page);
  const touchDeadline = Date.now() + 8000;
  while (Date.now() < touchDeadline) {
    await page.waitForTimeout(200);
    afterTouch = await dump(page);
    if (leftAmount(beforeTouch, afterTouch).leftDot > 0.35) break;
  }
  await page.mouse.up();
  await page.keyboard.up('KeyW');
  const touchTurn = leftAmount(beforeTouch, afterTouch);
  report.checks.touchLeft = { ...touchTurn, steer: afterTouch.input.steer, pass: afterTouch.input.steer < -0.4 && touchTurn.leftDot > 0.35 && touchTurn.dyaw < -0.05 };
  if (!report.checks.touchLeft.pass) report.errors.push('touch left failed ' + JSON.stringify(report.checks.touchLeft));

  await page.tap('#btn-menu');
  await page.waitForTimeout(200);
  const opened = await page.$eval('#menu-drawer', (el) => !el.hidden);
  await page.tap('#menu-cam button[data-cam="COCKPIT"]');
  await page.tap('#menu-weather button[data-weather="Rain"]');
  const menuState = await dump(page);
  await page.screenshot({ path: `${outDir}/v3_mobile_menu_open.png` });
  report.shots.push(`${outDir}/v3_mobile_menu_open.png`);
  await page.tap('#btn-menu');
  await page.waitForTimeout(150);
  const closedByButton = await page.$eval('#menu-drawer', (el) => el.hidden);
  await page.tap('#btn-menu');
  await page.waitForTimeout(150);
  await page.touchscreen.tap(40, 40);
  await page.waitForTimeout(150);
  const closedByOutside = await page.$eval('#menu-drawer', (el) => el.hidden);
  report.checks.menu = {
    opened,
    camera: menuState.menuOpen,
    closedByButton,
    closedByOutside,
    pass: opened && closedByButton && closedByOutside,
  };
  if (!report.checks.menu.pass) report.errors.push('menu failed ' + JSON.stringify(report.checks.menu));
  await context.close();
}

await browser.close();
fs.writeFileSync(`${outDir}/v3_qa.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (report.errors.length) process.exit(1);
