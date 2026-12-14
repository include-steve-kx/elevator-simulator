export interface MotionLimits {
  maxSpeed: number;
  maxAcceleration: number;
  maxJerk: number;
}

export interface MotionSample {
  position: number;
  velocity: number;
  acceleration: number;
  jerk: number;
  phase: 'accelerating' | 'cruising' | 'decelerating' | 'leveling' | 'complete';
}

interface Segment {
  startTime: number;
  duration: number;
  jerk: number;
  position: number;
  velocity: number;
  acceleration: number;
  phase: MotionSample['phase'];
}

export class SCurveProfile {
  readonly start: number;
  readonly end: number;
  readonly distance: number;
  readonly duration: number;
  readonly peakVelocity: number;
  readonly peakAcceleration: number;
  private readonly sign: number;
  private readonly segments: Segment[];

  constructor(start: number, end: number, limits: MotionLimits) {
    if (![start, end, limits.maxSpeed, limits.maxAcceleration, limits.maxJerk].every(Number.isFinite)) {
      throw new Error('Motion profile values must be finite.');
    }
    if (limits.maxSpeed <= 0 || limits.maxAcceleration <= 0 || limits.maxJerk <= 0) {
      throw new Error('Motion limits must be positive.');
    }

    this.start = start;
    this.end = end;
    this.sign = Math.sign(end - start) || 1;
    this.distance = Math.abs(end - start);
    this.segments = [];

    if (this.distance === 0) {
      this.duration = 0;
      this.peakVelocity = 0;
      this.peakAcceleration = 0;
      return;
    }

    const { maxSpeed: vMax, maxAcceleration: aMax, maxJerk: jerk } = limits;
    const maxRamp = aMax / jerk;
    let rampTime: number;
    let accelHold: number;
    let cruise: number;

    const accelHoldForVMax = Math.max(0, vMax / aMax - maxRamp);
    const rampForVMax = accelHoldForVMax > 0 ? maxRamp : Math.sqrt(vMax / jerk);
    const accelForVMax = accelHoldForVMax > 0 ? aMax : jerk * rampForVMax;
    const peakVAtLimit = accelForVMax * (accelHoldForVMax + rampForVMax);
    const distanceAtVMax = peakVAtLimit * (2 * rampForVMax + accelHoldForVMax);
    const distanceAtAMax = 2 * jerk * maxRamp ** 3;

    if (this.distance >= distanceAtVMax) {
      rampTime = rampForVMax;
      accelHold = accelHoldForVMax;
      cruise = (this.distance - distanceAtVMax) / peakVAtLimit;
    } else if (this.distance >= distanceAtAMax) {
      rampTime = maxRamp;
      accelHold = Math.max(0, (-3 * rampTime + Math.sqrt(rampTime ** 2 + (4 * this.distance) / aMax)) / 2);
      cruise = 0;
    } else {
      rampTime = Math.cbrt(this.distance / (2 * jerk));
      accelHold = 0;
      cruise = 0;
    }

    const actualAcceleration = Math.min(aMax, jerk * rampTime);
    this.peakAcceleration = actualAcceleration;
    this.peakVelocity = actualAcceleration * (accelHold + rampTime);

    const definitions: Array<[number, number, MotionSample['phase']]> = [
      [rampTime, jerk, 'accelerating'],
      [accelHold, 0, 'accelerating'],
      [rampTime, -jerk, 'accelerating'],
      [cruise, 0, 'cruising'],
      [rampTime, -jerk, 'decelerating'],
      [accelHold, 0, 'decelerating'],
      [rampTime, jerk, 'leveling'],
    ];

    let time = 0;
    let position = 0;
    let velocity = 0;
    let acceleration = 0;
    for (const [segmentDuration, segmentJerk, phase] of definitions) {
      if (segmentDuration <= 1e-9) continue;
      this.segments.push({
        startTime: time,
        duration: segmentDuration,
        jerk: segmentJerk,
        position,
        velocity,
        acceleration,
        phase,
      });
      position += velocity * segmentDuration + 0.5 * acceleration * segmentDuration ** 2 + (segmentJerk * segmentDuration ** 3) / 6;
      velocity += acceleration * segmentDuration + 0.5 * segmentJerk * segmentDuration ** 2;
      acceleration += segmentJerk * segmentDuration;
      time += segmentDuration;
    }
    this.duration = time;
  }

  sample(time: number): MotionSample {
    if (this.distance === 0 || time >= this.duration) {
      return { position: this.end, velocity: 0, acceleration: 0, jerk: 0, phase: 'complete' };
    }
    const clamped = Math.max(0, time);
    const segment = this.segments.find((candidate) => clamped <= candidate.startTime + candidate.duration + 1e-9) ?? this.segments[this.segments.length - 1];
    if (!segment) return { position: this.end, velocity: 0, acceleration: 0, jerk: 0, phase: 'complete' };
    const local = Math.min(segment.duration, Math.max(0, clamped - segment.startTime));
    const position = segment.position + segment.velocity * local + 0.5 * segment.acceleration * local ** 2 + (segment.jerk * local ** 3) / 6;
    const velocity = segment.velocity + segment.acceleration * local + 0.5 * segment.jerk * local ** 2;
    const acceleration = segment.acceleration + segment.jerk * local;
    return {
      position: this.start + position * this.sign,
      velocity: velocity * this.sign,
      acceleration: acceleration * this.sign,
      jerk: segment.jerk * this.sign,
      phase: segment.phase,
    };
  }
}

export function estimateTravelSeconds(distanceM: number, limits: MotionLimits): number {
  return new SCurveProfile(0, Math.abs(distanceM), limits).duration;
}
