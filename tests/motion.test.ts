import { describe, expect, it } from 'vitest';
import { SCurveProfile } from '../src/simulation/motion';

const limits = { maxSpeed: 1.6, maxAcceleration: 1, maxJerk: 1.2 };

describe('SCurveProfile', () => {
  it('ends exactly at the target with zero motion', () => {
    const profile = new SCurveProfile(0, 49, limits);
    const end = profile.sample(profile.duration);
    expect(end.position).toBe(49);
    expect(end.velocity).toBe(0);
    expect(end.acceleration).toBe(0);
    expect(end.phase).toBe('complete');
  });

  it.each([3.5, 7, 49])('respects limits and remains monotonic over %s meters', (distance) => {
    const profile = new SCurveProfile(0, distance, limits);
    let previous = 0;
    for (let time = 0; time <= profile.duration; time += 1 / 240) {
      const sample = profile.sample(time);
      expect(sample.position).toBeGreaterThanOrEqual(previous - 1e-7);
      expect(sample.position).toBeLessThanOrEqual(distance + 1e-6);
      expect(Math.abs(sample.velocity)).toBeLessThanOrEqual(limits.maxSpeed + 1e-6);
      expect(Math.abs(sample.acceleration)).toBeLessThanOrEqual(limits.maxAcceleration + 1e-6);
      expect(Math.abs(sample.jerk)).toBeLessThanOrEqual(limits.maxJerk + 1e-6);
      previous = sample.position;
    }
  });

  it('mirrors the profile for downward travel', () => {
    const up = new SCurveProfile(0, 14, limits);
    const down = new SCurveProfile(14, 0, limits);
    expect(down.duration).toBeCloseTo(up.duration, 8);
    for (let time = 0; time < up.duration; time += 0.1) {
      const ascending = up.sample(time);
      const descending = down.sample(time);
      expect(descending.position).toBeCloseTo(14 - ascending.position, 7);
      expect(descending.velocity).toBeCloseTo(-ascending.velocity, 7);
    }
  });

  it('handles a zero-distance request safely', () => {
    const profile = new SCurveProfile(7, 7, limits);
    expect(profile.duration).toBe(0);
    expect(profile.sample(0).position).toBe(7);
  });
});
