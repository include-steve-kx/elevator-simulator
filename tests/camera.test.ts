import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { DEFAULT_CONFIG } from '../src/simulation/config';
import { calculateOverviewPose } from '../src/visualization/camera';

describe('overview camera framing', () => {
  it('preserves the current viewing angle while moving far enough to frame the bank', () => {
    const currentTarget = new THREE.Vector3(-2.2, 17, 3.2);
    const currentPosition = new THREE.Vector3(4.8, 20.5, 10.4);
    const currentDirection = currentPosition.clone().sub(currentTarget).normalize();
    const pose = calculateOverviewPose(currentPosition, currentTarget, DEFAULT_CONFIG, 16 / 9, 48);
    const overviewDirection = pose.position.clone().sub(pose.target).normalize();

    expect(overviewDirection.distanceTo(currentDirection)).toBeLessThan(1e-8);
    expect(pose.position.distanceTo(pose.target)).toBeGreaterThan(55);
    expect(pose.target.y).toBeGreaterThan(20);
    expect(pose.target.y).toBeLessThan(30);
  });

  it('uses a longer framing distance for a narrow viewport', () => {
    const position = new THREE.Vector3(5, 20, 8);
    const target = new THREE.Vector3(0, 20, 0);
    const desktop = calculateOverviewPose(position, target, DEFAULT_CONFIG, 16 / 9, 48);
    const mobile = calculateOverviewPose(position, target, DEFAULT_CONFIG, 390 / 844, 48);

    expect(mobile.position.distanceTo(mobile.target)).toBeGreaterThan(desktop.position.distanceTo(desktop.target));
  });
});
