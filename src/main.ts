import { CruiseGame } from './game/game';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLElement;
const boot = document.getElementById('boot') as HTMLElement;
const status = document.getElementById('boot-status') as HTMLElement;
const startBtn = document.getElementById('boot-start') as HTMLButtonElement;

const game = new CruiseGame(canvas, hud);

game.load((s) => { status.textContent = s; }).then(() => {
  startBtn.disabled = false;
  status.textContent = 'Tap Start Engine, then drive Shore Road.';
}).catch((err) => {
  console.error(err);
  status.textContent = 'Failed to load: ' + (err?.message || err);
});

const unlock = () => game.unlockAudio();
startBtn.addEventListener('pointerdown', unlock);
startBtn.addEventListener('click', async () => {
  unlock();
  startBtn.disabled = true;
  try { await game.startAudio(); } catch (err) { console.warn(err); }
  unlock();
  boot.style.display = 'none';
  game.begin();
});
