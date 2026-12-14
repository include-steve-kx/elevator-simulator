export type Direction = -1 | 0 | 1;
export type TravelDirection = Exclude<Direction, 0>;
export type TrafficProfile = 'balanced' | 'morning' | 'evening' | 'interfloor';

export type ElevatorState =
  | 'idle'
  | 'parked'
  | 'door-opening'
  | 'unloading'
  | 'loading'
  | 'door-closing'
  | 'accelerating'
  | 'cruising'
  | 'decelerating'
  | 'leveling';

export type PersonState =
  | 'spawning'
  | 'walking'
  | 'waiting'
  | 'approaching'
  | 'boarding'
  | 'riding'
  | 'exiting'
  | 'leaving';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CarPlacement {
  id: string;
  x: number;
  z: number;
  doorSign: TravelDirection;
  idleFloor: number;
}

export interface ElevatorDesignConfig {
  capacity: number;
  widthM: number;
  depthM: number;
  heightM: number;
  maxSpeedMps: number;
  maxAccelerationMps2: number;
  maxJerkMps3: number;
  doorOpenSeconds: number;
  doorCloseSeconds: number;
  doorDwellSeconds: number;
}

export interface TrafficConfig {
  profile: TrafficProfile;
  peoplePerMinute: number;
  walkSpeedMps: number;
  boardingHeadwaySeconds: number;
}

export interface SimulationConfig {
  floors: number;
  floorHeightM: number;
  seed: number;
  cars: CarPlacement[];
  elevator: ElevatorDesignConfig;
  traffic: TrafficConfig;
}

export interface HallCallSnapshot {
  key: string;
  floor: number;
  direction: TravelDirection;
  createdAt: number;
  waitingCount: number;
  provisionalCar: string | null;
  committedCar: string | null;
}

export interface ElevatorSnapshot {
  id: string;
  x: number;
  y: number;
  z: number;
  doorSign: TravelDirection;
  displayedFloor: number;
  exactFloor: number;
  velocityMps: number;
  accelerationMps2: number;
  direction: Direction;
  state: ElevatorState;
  doorOpen: number;
  occupancy: number;
  capacity: number;
  route: number[];
  targetFloor: number | null;
  committedStop: number | null;
}

export interface PersonSnapshot {
  id: number;
  state: PersonState;
  origin: number;
  destination: number;
  direction: TravelDirection;
  position: Vec3;
  assignedCar: string | null;
  occupiedCar: string | null;
  waitSeconds: number;
  rideSeconds: number;
}

export interface SimulationMetrics {
  simTime: number;
  waiting: number;
  riding: number;
  completed: number;
  averageWaitSeconds: number;
  p95WaitSeconds: number;
  maxWaitSeconds: number;
}

export interface SystemSnapshot {
  time: number;
  elevators: ElevatorSnapshot[];
  people: PersonSnapshot[];
  hallCalls: HallCallSnapshot[];
  metrics: SimulationMetrics;
}

export type SimulationEventType =
  | 'spawn'
  | 'hall-call'
  | 'assignment'
  | 'commitment'
  | 'arrival'
  | 'door'
  | 'boarding'
  | 'car-call'
  | 'exit'
  | 'completion'
  | 'warning';

export interface SimulationEvent {
  time: number;
  type: SimulationEventType;
  message: string;
  carId?: string;
  personId?: number;
  floor?: number;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}
