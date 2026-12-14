import './style.css';
import { DEFAULT_CONFIG, cloneConfig } from './simulation/config';
import { ElevatorSystem } from './simulation/ElevatorSystem';
import type { SimulationConfig } from './simulation/types';
import { Hud } from './ui/Hud';
import { SceneController } from './visualization/SceneController';

const FIXED_STEP = 1 / 60;
const sceneContainer = document.getElementById('scene');
if (!sceneContainer) throw new Error('Scene container is missing.');

let config = cloneConfig(DEFAULT_CONFIG);
let system = new ElevatorSystem(config);
let paused = false;
let timeScale = 1;
let accumulator = 0;
let lastTimestamp = performance.now();
let sceneController: SceneController;

const hud = new Hud(config, {
  onPauseToggle: () => {
    paused = !paused;
    accumulator = 0;
    return paused;
  },
  onTimeScale: (scale) => { timeScale = scale; },
  onTrafficProfile: (profile) => system.setTrafficProfile(profile),
  onArrivalRate: (rate) => system.setPeoplePerMinute(rate),
  onRestart: (next: SimulationConfig) => {
    config = cloneConfig(next);
    system.reset(config);
    sceneController.resetTrails();
    accumulator = 0;
  },
  onInject: (origin, destination) => system.injectPassenger(origin, destination),
  onOverview: () => sceneController.showOverview(),
  onSelectCar: (id) => sceneController.selectCarById(id),
  onBloom: (enabled) => sceneController.setBloomEnabled(enabled),
  onTrails: (enabled) => sceneController.setTrailsEnabled(enabled),
});

try {
  sceneController = new SceneController(sceneContainer, config, {
    onSelectionChanged: (id) => hud.setSelectedId(id),
    onWebGLFailure: (failed) => {
      hud.setWebGLFailure(failed);
      if (failed) paused = true;
    },
  });
} catch (error) {
  hud.setWebGLFailure(true);
  throw error;
}

function frame(timestamp: number): void {
  const realDelta = Math.min((timestamp - lastTimestamp) / 1000, 0.1);
  lastTimestamp = timestamp;
  if (!paused) {
    accumulator += realDelta * timeScale;
    let guard = 0;
    while (accumulator >= FIXED_STEP && guard < 24) {
      system.step(FIXED_STEP);
      accumulator -= FIXED_STEP;
      guard += 1;
    }
    if (guard === 24) accumulator = 0;
  }
  const snapshot = system.getSnapshot();
  sceneController.update(snapshot, realDelta);
  hud.update(snapshot);
  requestAnimationFrame(frame);
}

window.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement | null;
  const editing = target?.matches('input, select, textarea, button') ?? false;
  if (editing) return;
  if (event.code === 'Space') {
    event.preventDefault();
    document.getElementById('pause')?.click();
  } else if (event.code === 'Escape') {
    sceneController.showOverview();
  } else if (/^Digit[1-6]$/.test(event.code)) {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
    const index = Number(event.code.slice(-1)) - 1;
    const id = ids[index];
    if (id) sceneController.selectCarById(id);
  }
});

document.addEventListener('visibilitychange', () => {
  lastTimestamp = performance.now();
  accumulator = 0;
});

requestAnimationFrame(frame);
