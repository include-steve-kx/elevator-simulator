import { describe, expect, it } from 'vitest';
import { cloneConfig, DEFAULT_CONFIG } from '../src/simulation/config';
import { ElevatorSystem } from '../src/simulation/ElevatorSystem';
import type { TrafficProfile } from '../src/simulation/types';

function run(system: ElevatorSystem, seconds: number, checkEverySecond = false): void {
  const steps = Math.round(seconds * 60);
  for (let index = 0; index < steps; index += 1) {
    system.step(1 / 60);
    if (checkEverySecond && index % 60 === 0) system.assertInvariants();
  }
  system.assertInvariants();
}

describe('ElevatorSystem', () => {
  it('is deterministic for the same seed and fixed timestep', () => {
    const first = new ElevatorSystem(DEFAULT_CONFIG);
    const second = new ElevatorSystem(DEFAULT_CONFIG);
    run(first, 120);
    run(second, 120);
    expect(second.getSnapshot()).toEqual(first.getSnapshot());
  });

  it('rejects invalid manual passenger routes', () => {
    const system = new ElevatorSystem(DEFAULT_CONFIG);
    expect(() => system.injectPassenger(1, 1)).toThrow(/different/);
    expect(() => system.injectPassenger(0, 15)).toThrow(/between/);
    expect(() => system.injectPassenger(1.5, 15)).toThrow(/whole/);
  });

  it('serves a group without exceeding the configured car capacity', () => {
    const config = cloneConfig(DEFAULT_CONFIG);
    config.traffic.peoplePerMinute = 0;
    config.elevator.capacity = 3;
    const system = new ElevatorSystem(config);
    for (let index = 0; index < 9; index += 1) system.injectPassenger(1, 15);
    run(system, 260, true);
    const snapshot = system.getSnapshot();
    expect(snapshot.elevators.every((car) => car.occupancy <= 3)).toBe(true);
    expect(snapshot.metrics.completed).toBe(9);
  });

  it.each<TrafficProfile>(['balanced', 'morning', 'evening', 'interfloor'])('maintains invariants during %s traffic', (profile) => {
    const config = cloneConfig(DEFAULT_CONFIG);
    config.seed = 9917;
    config.traffic.profile = profile;
    config.traffic.peoplePerMinute = 18;
    const system = new ElevatorSystem(config);
    run(system, 1800, true);
    const snapshot = system.getSnapshot();
    expect(snapshot.metrics.completed).toBeGreaterThan(0);
    expect(snapshot.hallCalls.every((call) => call.floor >= 1 && call.floor <= 15)).toBe(true);
    const oldestActiveCall = snapshot.hallCalls.reduce((age, call) => Math.max(age, snapshot.time - call.createdAt), 0);
    if (profile === 'balanced') {
      expect(oldestActiveCall).toBeLessThan(90);
      expect(snapshot.metrics.p95WaitSeconds).toBeLessThan(90);
    }
  });

  it('stays bounded at the maximum arrival rate after a live update and restart', () => {
    const system = new ElevatorSystem(DEFAULT_CONFIG);
    system.setPeoplePerMinute(120);
    system.reset();
    const config = system.getConfig();
    expect(config.traffic.peoplePerMinute).toBe(120);
    run(system, 300, true);
    const snapshot = system.getSnapshot();
    expect(snapshot.people.length).toBeLessThan(1000);
    expect(snapshot.elevators.every((car) => car.occupancy <= config.elevator.capacity)).toBe(true);
    expect(system.getRecentEvents().length).toBeLessThanOrEqual(200);
  });
});
