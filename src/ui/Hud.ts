import { cloneConfig, validateConfig } from '../simulation/config';
import type { SimulationConfig, SystemSnapshot, TrafficProfile } from '../simulation/types';

interface HudCallbacks {
  onPauseToggle: () => boolean;
  onTimeScale: (scale: number) => void;
  onTrafficProfile: (profile: TrafficProfile) => void;
  onArrivalRate: (rate: number) => void;
  onRestart: (config: SimulationConfig) => void;
  onInject: (origin: number, destination: number) => number;
  onOverview: () => void;
  onSelectCar: (id: string) => void;
  onBloom: (enabled: boolean) => void;
  onTrails: (enabled: boolean) => void;
}

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing interface element #${id}.`);
  return found as T;
}

function numericInput(id: string): HTMLInputElement {
  return element<HTMLInputElement>(id);
}

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class Hud {
  private readonly callbacks: HudCallbacks;
  private currentConfig: SimulationConfig;
  private selectedId: string | null = null;
  private lastAnnouncement = -10;
  private readonly mapCars = new Map<string, HTMLButtonElement>();

  constructor(config: SimulationConfig, callbacks: HudCallbacks) {
    this.currentConfig = cloneConfig(config);
    this.callbacks = callbacks;
    this.bind();
  }

  setSelectedId(id: string | null): void {
    this.selectedId = id;
    const panel = element<HTMLElement>('selection-panel');
    panel.hidden = id === null;
    for (const [carId, button] of this.mapCars) button.classList.toggle('selected', carId === id);
  }

  update(snapshot: SystemSnapshot): void {
    element('sim-time').textContent = formatTime(snapshot.time);
    element('metric-waiting').textContent = String(snapshot.metrics.waiting);
    element('metric-riding').textContent = String(snapshot.metrics.riding);
    element('metric-completed').textContent = String(snapshot.metrics.completed);
    element('metric-average').textContent = `${snapshot.metrics.averageWaitSeconds.toFixed(1)}s`;

    for (const car of snapshot.elevators) {
      const button = this.mapCars.get(car.id);
      if (!button) continue;
      const moving = Math.abs(car.velocityMps) > 0.02;
      const motion = moving && car.direction > 0 ? '↑ UP' : moving && car.direction < 0 ? '↓ DOWN' : '● STOPPED';
      button.querySelector<HTMLElement>('.map-car-floor')!.textContent = String(car.displayedFloor).padStart(2, '0');
      button.querySelector<HTMLElement>('.map-car-motion')!.textContent = motion;
      button.querySelector<HTMLElement>('.map-car-load')!.textContent = `${car.occupancy}/${car.capacity}`;
      button.classList.toggle('up', moving && car.direction > 0);
      button.classList.toggle('down', moving && car.direction < 0);
      button.classList.toggle('stopped', !moving);
      button.classList.toggle('full', car.occupancy >= car.capacity);
      button.style.setProperty('--load', `${(car.occupancy / car.capacity) * 100}%`);
      button.setAttribute('aria-label', `Select elevator ${car.id}, floor ${car.displayedFloor}, ${motion.replace(/[↑↓●]/g, '').trim().toLowerCase()}, ${car.occupancy} of ${car.capacity} people`);
    }

    if (this.selectedId) {
      const car = snapshot.elevators.find((candidate) => candidate.id === this.selectedId);
      if (car) {
        element('car-id').textContent = car.id;
        element('car-state').textContent = car.state.replace('-', ' ').toUpperCase();
        element('car-direction').textContent = car.direction > 0 ? 'ASCENDING' : car.direction < 0 ? 'DESCENDING' : 'HOLD';
        element('car-floor').textContent = String(car.displayedFloor).padStart(2, '0');
        element('car-velocity').textContent = `${Math.abs(car.velocityMps).toFixed(2)} m/s`;
        element('car-acceleration').textContent = `${car.accelerationMps2.toFixed(2)} m/s²`;
        element('car-load').textContent = `${car.occupancy} / ${car.capacity}`;
        element('car-route').textContent = car.route.length > 0 ? car.route.map((floor) => String(floor).padStart(2, '0')).join(' → ') : '—';
      }
    }

    if (snapshot.time - this.lastAnnouncement >= 5) {
      element('sr-status').textContent = `${snapshot.metrics.waiting} waiting, ${snapshot.metrics.riding} riding, ${snapshot.metrics.completed} journeys completed.`;
      this.lastAnnouncement = snapshot.time;
    }
  }

  setWebGLFailure(failed: boolean): void {
    element<HTMLElement>('webgl-error').hidden = !failed;
  }

  private bind(): void {
    document.querySelectorAll<HTMLButtonElement>('[data-map-car]').forEach((button) => {
      const id = button.dataset.mapCar;
      if (!id) return;
      this.mapCars.set(id, button);
      button.addEventListener('click', () => {
        this.callbacks.onSelectCar(id);
        if (window.matchMedia('(max-width: 560px)').matches) this.setMapCollapsed(true);
      });
    });

    const mapToggle = element<HTMLButtonElement>('bank-map-toggle');
    this.setMapCollapsed(window.matchMedia('(max-width: 820px)').matches);
    mapToggle.addEventListener('click', () => this.setMapCollapsed(!element('bank-map').classList.contains('collapsed')));

    const pause = element<HTMLButtonElement>('pause');
    pause.addEventListener('click', () => {
      const paused = this.callbacks.onPauseToggle();
      pause.textContent = paused ? '▶' : 'Ⅱ';
      pause.setAttribute('aria-pressed', String(paused));
      pause.setAttribute('aria-label', paused ? 'Resume simulation' : 'Pause simulation');
    });

    element<HTMLSelectElement>('time-scale').addEventListener('change', (event) => {
      this.callbacks.onTimeScale(Number((event.target as HTMLSelectElement).value));
    });

    element<HTMLSelectElement>('traffic-profile').addEventListener('change', (event) => {
      const profile = (event.target as HTMLSelectElement).value as TrafficProfile;
      this.currentConfig.traffic.profile = profile;
      this.callbacks.onTrafficProfile(profile);
    });

    const arrival = numericInput('arrival-rate');
    arrival.addEventListener('input', () => {
      const rate = Number(arrival.value);
      element<HTMLOutputElement>('arrival-output').textContent = `${rate} / min`;
      this.currentConfig.traffic.peoplePerMinute = rate;
      this.callbacks.onArrivalRate(rate);
    });

    const settings = element<HTMLElement>('settings');
    const toggleSettings = (open: boolean) => {
      settings.classList.toggle('open', open);
      settings.setAttribute('aria-hidden', String(!open));
      element<HTMLButtonElement>('settings-toggle').setAttribute('aria-expanded', String(open));
    };
    element('settings-toggle').addEventListener('click', () => toggleSettings(!settings.classList.contains('open')));
    element('settings-close').addEventListener('click', () => toggleSettings(false));

    element('overview').addEventListener('click', this.callbacks.onOverview);
    element('overview-top').addEventListener('click', this.callbacks.onOverview);

    element<HTMLFormElement>('parameter-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const next = cloneConfig(this.currentConfig);
      next.seed = Math.trunc(Number(numericInput('seed').value));
      next.elevator.capacity = Math.trunc(Number(numericInput('capacity').value));
      next.elevator.maxSpeedMps = Number(numericInput('max-speed').value);
      next.elevator.maxAccelerationMps2 = Number(numericInput('max-acceleration').value);
      next.elevator.maxJerkMps3 = Number(numericInput('max-jerk').value);
      next.elevator.doorOpenSeconds = Number(numericInput('door-time').value);
      next.elevator.doorCloseSeconds = Number(numericInput('door-time').value);
      next.elevator.doorDwellSeconds = Number(numericInput('door-dwell').value);
      const validation = validateConfig(next);
      if (!validation.valid) {
        this.showMessage(validation.errors[0] ?? 'Invalid configuration.');
        return;
      }
      this.currentConfig = cloneConfig(next);
      this.callbacks.onRestart(next);
      this.showMessage(`System restarted with seed ${next.seed}.`);
    });

    element('inject').addEventListener('click', () => {
      try {
        const origin = Number(numericInput('manual-origin').value);
        const destination = Number(numericInput('manual-destination').value);
        const id = this.callbacks.onInject(origin, destination);
        this.showMessage(`Passenger ${id} injected: floor ${origin} → ${destination}.`);
      } catch (error) {
        this.showMessage(error instanceof Error ? error.message : 'Could not inject passenger.');
      }
    });

    element<HTMLInputElement>('bloom').addEventListener('change', (event) => this.callbacks.onBloom((event.target as HTMLInputElement).checked));
    element<HTMLInputElement>('trails').addEventListener('change', (event) => this.callbacks.onTrails((event.target as HTMLInputElement).checked));
  }

  private showMessage(message: string): void {
    element('form-message').textContent = message;
  }

  private setMapCollapsed(collapsed: boolean): void {
    const toggle = element<HTMLButtonElement>('bank-map-toggle');
    element('bank-map').classList.toggle('collapsed', collapsed);
    element('bank-map-body').setAttribute('aria-hidden', String(collapsed));
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? 'Expand elevator bank map' : 'Collapse elevator bank map');
    toggle.textContent = collapsed ? '+' : '−';
  }
}
