import * as THREE from 'three';
import type { SimulationConfig } from '../simulation/types';

export interface OverviewPose {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

export function calculateOverviewPose(
  currentPosition: THREE.Vector3,
  currentTarget: THREE.Vector3,
  config: SimulationConfig,
  aspect: number,
  verticalFovDegrees: number,
): OverviewPose {
  const carXs = config.cars.map((car) => car.x);
  const carZs = config.cars.map((car) => car.z);
  const horizontalMargin = Math.max(config.elevator.widthM, 1.8);
  const depthMargin = Math.max(config.elevator.depthM, 1.8);
  const top = (config.floors - 1) * config.floorHeightM + config.elevator.heightM + 0.9;
  const bounds = new THREE.Box3(
    new THREE.Vector3(Math.min(...carXs) - horizontalMargin, -0.8, Math.min(...carZs) - depthMargin),
    new THREE.Vector3(Math.max(...carXs) + horizontalMargin, top, Math.max(...carZs) + depthMargin),
  );
  const sphere = bounds.getBoundingSphere(new THREE.Sphere());
  const verticalFov = THREE.MathUtils.degToRad(verticalFovDegrees);
  const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * Math.max(0.05, aspect));
  const limitingFov = Math.min(verticalFov, horizontalFov);
  const distance = sphere.radius / Math.max(0.08, Math.sin(limitingFov / 2)) * 1.08;

  const viewDirection = currentPosition.clone().sub(currentTarget);
  if (viewDirection.lengthSq() < 0.000001) viewDirection.set(1, 0.35, 1);
  viewDirection.normalize();

  return {
    target: sphere.center,
    position: sphere.center.clone().addScaledVector(viewDirection, distance),
  };
}
