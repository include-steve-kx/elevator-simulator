import type { SimulationConfig, ValidationResult } from './types';

export const DEFAULT_CONFIG: SimulationConfig = {
  floors: 15,
  floorHeightM: 3.5,
  seed: 48271,
  cars: [
    { id: 'A', x: -2.6, z: -2.8, doorSign: 1, idleFloor: 1 },
    { id: 'B', x: 0, z: -2.8, doorSign: 1, idleFloor: 4 },
    { id: 'C', x: 2.6, z: -2.8, doorSign: 1, idleFloor: 11 },
    { id: 'D', x: -2.6, z: 2.8, doorSign: -1, idleFloor: 1 },
    { id: 'E', x: 0, z: 2.8, doorSign: -1, idleFloor: 7 },
    { id: 'F', x: 2.6, z: 2.8, doorSign: -1, idleFloor: 15 },
  ],
  elevator: {
    capacity: 8,
    widthM: 1.1,
    depthM: 1.4,
    heightM: 2.1,
    maxSpeedMps: 1.6,
    maxAccelerationMps2: 1,
    maxJerkMps3: 1.2,
    doorOpenSeconds: 2,
    doorCloseSeconds: 2,
    doorDwellSeconds: 2.5,
  },
  traffic: {
    profile: 'balanced',
    peoplePerMinute: 60,
    walkSpeedMps: 1.25,
    boardingHeadwaySeconds: 0.65,
  },
};

export function cloneConfig(config: SimulationConfig): SimulationConfig {
  return {
    ...config,
    cars: config.cars.map((car) => ({ ...car })),
    elevator: { ...config.elevator },
    traffic: { ...config.traffic },
  };
}

export function arrivalRateError(rate: number): string | null {
  if (Number.isFinite(rate) && rate >= 0 && rate <= 120) return null;
  return 'Arrival rate must be between 0 and 120 people per minute.';
}

export function validateConfig(config: SimulationConfig): ValidationResult {
  const errors: string[] = [];
  if (!Number.isInteger(config.floors) || config.floors < 2) errors.push('The building must have at least two floors.');
  if (!Number.isFinite(config.floorHeightM) || config.floorHeightM <= 0) errors.push('Floor height must be positive.');
  if (!Number.isInteger(config.seed) || !Number.isFinite(config.seed)) errors.push('Seed must be a finite integer.');
  if (config.cars.length !== 6) errors.push('This visualization requires exactly six cars.');
  if (!Number.isInteger(config.elevator.capacity) || config.elevator.capacity < 1 || config.elevator.capacity > 16) {
    errors.push('Capacity must be an integer from 1 to 16.');
  }
  for (const value of [config.elevator.maxSpeedMps, config.elevator.maxAccelerationMps2, config.elevator.maxJerkMps3]) {
    if (!Number.isFinite(value) || value <= 0) errors.push('Motion limits must be finite and positive.');
  }
  for (const value of [config.elevator.doorOpenSeconds, config.elevator.doorCloseSeconds, config.elevator.doorDwellSeconds]) {
    if (!Number.isFinite(value) || value <= 0) errors.push('Door timings must be finite and positive.');
  }
  const trafficError = arrivalRateError(config.traffic.peoplePerMinute);
  if (trafficError) errors.push(trafficError);
  for (const car of config.cars) {
    if (car.idleFloor < 1 || car.idleFloor > config.floors) errors.push(`Idle floor for car ${car.id} is invalid.`);
  }
  return { valid: errors.length === 0, errors };
}
