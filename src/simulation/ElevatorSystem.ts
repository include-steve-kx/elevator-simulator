import { cloneConfig, validateConfig } from './config';
import { estimateTravelSeconds, SCurveProfile } from './motion';
import { SeededRandom } from './rng';
import type {
  Direction,
  ElevatorSnapshot,
  ElevatorState,
  HallCallSnapshot,
  PersonSnapshot,
  PersonState,
  SimulationConfig,
  SimulationEvent,
  SimulationMetrics,
  SystemSnapshot,
  TrafficProfile,
  TravelDirection,
  Vec3,
} from './types';

interface PersonMove {
  from: Vec3;
  to: Vec3;
  elapsed: number;
  duration: number;
  endState: PersonState;
}

interface PersonInternal {
  id: number;
  state: PersonState;
  origin: number;
  destination: number;
  direction: TravelDirection;
  createdAt: number;
  hallCallAt: number | null;
  measuredWaitSeconds: number | null;
  rideStartedAt: number | null;
  position: Vec3;
  move: PersonMove | null;
  assignedCar: string | null;
  occupiedCar: string | null;
  slotIndex: number | null;
  queueSlot: number;
}

interface HallCallInternal {
  key: string;
  floor: number;
  direction: TravelDirection;
  createdAt: number;
  passengerIds: number[];
  provisionalCar: string | null;
  committedCar: string | null;
}

type TargetKind = 'service' | 'park' | null;
type ServicePhase = 'unload' | 'load' | 'dwell' | null;

interface ElevatorInternal {
  id: string;
  x: number;
  z: number;
  doorSign: TravelDirection;
  idleFloor: number;
  y: number;
  displayedFloor: number;
  velocity: number;
  acceleration: number;
  direction: Direction;
  state: ElevatorState;
  doorOpen: number;
  carCalls: Set<number>;
  occupantIds: number[];
  targetFloor: number | null;
  targetKind: TargetKind;
  targetHallKey: string | null;
  motion: SCurveProfile | null;
  motionTime: number;
  idleSeconds: number;
  serviceFloor: number | null;
  serviceDirection: TravelDirection | null;
  servicePhase: ServicePhase;
  actionCooldown: number;
  dwellTimer: number;
  targetCommitted: boolean;
}

const EXPECTED_BATCH_SIZE = 1.42;
const EPSILON = 1e-6;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function smoothstep(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function directionBetween(from: number, to: number): TravelDirection {
  return to > from ? 1 : -1;
}

export class ElevatorSystem {
  private config: SimulationConfig;
  private rng: SeededRandom;
  private time = 0;
  private arrivalCountdown = 0;
  private dispatchCountdown = 0;
  private nextPersonId = 1;
  private people = new Map<number, PersonInternal>();
  private hallCalls = new Map<string, HallCallInternal>();
  private elevators: ElevatorInternal[] = [];
  private events: SimulationEvent[] = [];
  private completed = 0;
  private waitTotal = 0;
  private waitSamples = 0;
  private waitHistory: number[] = [];
  private p95Wait = 0;
  private maxWait = 0;

  constructor(config: SimulationConfig) {
    const validation = validateConfig(config);
    if (!validation.valid) throw new Error(validation.errors.join(' '));
    this.config = cloneConfig(config);
    this.rng = new SeededRandom(config.seed);
    this.initialize();
  }

  reset(config: SimulationConfig = this.config): void {
    const validation = validateConfig(config);
    if (!validation.valid) throw new Error(validation.errors.join(' '));
    this.config = cloneConfig(config);
    this.rng = new SeededRandom(config.seed);
    this.time = 0;
    this.nextPersonId = 1;
    this.people.clear();
    this.hallCalls.clear();
    this.events = [];
    this.completed = 0;
    this.waitTotal = 0;
    this.waitSamples = 0;
    this.waitHistory = [];
    this.p95Wait = 0;
    this.maxWait = 0;
    this.initialize();
  }

  private initialize(): void {
    this.elevators = this.config.cars.map((placement) => ({
      ...placement,
      y: this.floorY(placement.idleFloor),
      displayedFloor: placement.idleFloor,
      velocity: 0,
      acceleration: 0,
      direction: 0,
      state: 'parked',
      doorOpen: 0,
      carCalls: new Set<number>(),
      occupantIds: [],
      targetFloor: null,
      targetKind: null,
      targetHallKey: null,
      motion: null,
      motionTime: 0,
      idleSeconds: 0,
      serviceFloor: null,
      serviceDirection: null,
      servicePhase: null,
      actionCooldown: 0,
      dwellTimer: 0,
      targetCommitted: false,
    }));
    this.arrivalCountdown = this.nextArrivalDelay();
    this.dispatchCountdown = 0;
  }

  getConfig(): SimulationConfig {
    return cloneConfig(this.config);
  }

  setTrafficProfile(profile: TrafficProfile): void {
    this.config.traffic.profile = profile;
  }

  setPeoplePerMinute(rate: number): void {
    if (!Number.isFinite(rate) || rate < 0 || rate > 60) throw new Error('Arrival rate must be between 0 and 60.');
    this.config.traffic.peoplePerMinute = rate;
    if (!Number.isFinite(this.arrivalCountdown)) this.arrivalCountdown = this.nextArrivalDelay();
  }

  step(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    const safeDt = Math.min(dt, 0.1);
    this.time += safeDt;
    this.updateTraffic(safeDt);
    this.updatePeople(safeDt);

    this.dispatchCountdown -= safeDt;
    if (this.dispatchCountdown <= 0) {
      this.dispatch();
      this.dispatchCountdown += 0.5;
    }

    for (const elevator of this.elevators) this.updateElevator(elevator, safeDt);
    this.pruneCalls();
  }

  injectPassenger(origin: number, destination: number): number {
    if (!Number.isInteger(origin) || !Number.isInteger(destination)) throw new Error('Floors must be whole numbers.');
    if (origin < 1 || origin > this.config.floors || destination < 1 || destination > this.config.floors) {
      throw new Error(`Floors must be between 1 and ${this.config.floors}.`);
    }
    if (origin === destination) throw new Error('Origin and destination must be different.');
    return this.spawnPerson(origin, destination, 0);
  }

  getRecentEvents(): readonly SimulationEvent[] {
    return this.events;
  }

  getSnapshot(): SystemSnapshot {
    const elevators = this.elevators.map((elevator) => this.snapshotElevator(elevator));
    const people = [...this.people.values()].map((person) => this.snapshotPerson(person));
    const hallCalls: HallCallSnapshot[] = [...this.hallCalls.values()].map((call) => ({
      key: call.key,
      floor: call.floor,
      direction: call.direction,
      createdAt: call.createdAt,
      waitingCount: call.passengerIds.length,
      provisionalCar: call.provisionalCar,
      committedCar: call.committedCar,
    }));
    return { time: this.time, elevators, people, hallCalls, metrics: this.getMetrics() };
  }

  getMetrics(): SimulationMetrics {
    let waiting = 0;
    let riding = 0;
    for (const person of this.people.values()) {
      if (person.state === 'riding') riding += 1;
      else if (!['exiting', 'leaving'].includes(person.state)) waiting += 1;
    }
    return {
      simTime: this.time,
      waiting,
      riding,
      completed: this.completed,
      averageWaitSeconds: this.waitSamples > 0 ? this.waitTotal / this.waitSamples : 0,
      p95WaitSeconds: this.p95Wait,
      maxWaitSeconds: this.maxWait,
    };
  }

  assertInvariants(): void {
    for (const elevator of this.elevators) {
      if (![elevator.y, elevator.velocity, elevator.acceleration, elevator.doorOpen].every(Number.isFinite)) {
        throw new Error(`Car ${elevator.id} contains a non-finite value.`);
      }
      if (elevator.doorOpen < -EPSILON || elevator.doorOpen > 1 + EPSILON) throw new Error(`Car ${elevator.id} door is out of range.`);
      if (elevator.occupantIds.length > this.config.elevator.capacity) throw new Error(`Car ${elevator.id} exceeds capacity.`);
      if (Math.abs(elevator.velocity) > EPSILON && elevator.doorOpen > EPSILON) throw new Error(`Car ${elevator.id} moved with open doors.`);
      if (elevator.y < -EPSILON || elevator.y > this.floorY(this.config.floors) + EPSILON) throw new Error(`Car ${elevator.id} left the shaft.`);
      if (new Set(elevator.occupantIds).size !== elevator.occupantIds.length) throw new Error(`Car ${elevator.id} has duplicate occupants.`);
      for (const personId of elevator.occupantIds) {
        const person = this.people.get(personId);
        if (!person || person.occupiedCar !== elevator.id || person.state !== 'riding') throw new Error(`Occupant ${personId} has inconsistent ownership.`);
      }
    }
    for (const call of this.hallCalls.values()) {
      if (call.floor < 1 || call.floor > this.config.floors) throw new Error('Hall call floor is invalid.');
      if (call.committedCar && !this.elevators.some((car) => car.id === call.committedCar)) throw new Error('Hall call references an unknown car.');
      if (new Set(call.passengerIds).size !== call.passengerIds.length) throw new Error('Hall call contains duplicate passengers.');
    }
    for (const person of this.people.values()) {
      if (![person.position.x, person.position.y, person.position.z].every(Number.isFinite)) throw new Error(`Person ${person.id} contains a non-finite position.`);
      if (person.occupiedCar && person.assignedCar !== person.occupiedCar) throw new Error(`Person ${person.id} has mismatched car ownership.`);
    }
  }

  private floorY(floor: number): number {
    return (floor - 1) * this.config.floorHeightM;
  }

  private exactFloor(y: number): number {
    return y / this.config.floorHeightM + 1;
  }

  private hallKey(floor: number, direction: TravelDirection): string {
    return `${floor}:${direction}`;
  }

  private nextArrivalDelay(): number {
    const peopleRate = this.config.traffic.peoplePerMinute / 60;
    return this.rng.exponential(peopleRate / EXPECTED_BATCH_SIZE);
  }

  private updateTraffic(dt: number): void {
    if (this.config.traffic.peoplePerMinute <= 0) {
      this.arrivalCountdown = Number.POSITIVE_INFINITY;
      return;
    }
    this.arrivalCountdown -= dt;
    let guard = 0;
    while (this.arrivalCountdown <= 0 && guard < 8) {
      const batch = this.randomBatchSize();
      const route = this.randomRoute();
      for (let index = 0; index < batch; index += 1) {
        const destination = index === 0 || this.rng.next() < 0.55 ? route.destination : this.randomDestination(route.origin);
        this.spawnPerson(route.origin, destination, index);
      }
      this.arrivalCountdown += this.nextArrivalDelay();
      guard += 1;
    }
  }

  private randomBatchSize(): number {
    const value = this.rng.next();
    if (value < 0.7) return 1;
    if (value < 0.9) return 2;
    if (value < 0.98) return 3;
    return 4;
  }

  private randomRoute(): { origin: number; destination: number } {
    const floors = this.config.floors;
    const profile = this.config.traffic.profile;
    let origin: number;
    let destination: number;
    if (profile === 'morning' && this.rng.next() < 0.75) {
      origin = 1;
      destination = this.rng.integer(2, floors);
    } else if (profile === 'evening' && this.rng.next() < 0.75) {
      origin = this.rng.integer(2, floors);
      destination = 1;
    } else if (profile === 'interfloor') {
      origin = this.rng.integer(2, floors);
      do destination = this.rng.integer(2, floors); while (destination === origin);
    } else {
      origin = this.rng.integer(1, floors);
      destination = this.randomDestination(origin);
    }
    return { origin, destination };
  }

  private randomDestination(origin: number): number {
    let destination: number;
    do destination = this.rng.integer(1, this.config.floors); while (destination === origin);
    return destination;
  }

  private spawnPerson(origin: number, destination: number, batchIndex: number): number {
    const id = this.nextPersonId;
    this.nextPersonId += 1;
    const direction = directionBetween(origin, destination);
    const leftEntry = (id + batchIndex) % 2 === 0;
    const start: Vec3 = { x: leftEntry ? -6.4 - batchIndex * 0.18 : 6.4 + batchIndex * 0.18, y: this.floorY(origin), z: direction * 0.48 };
    const queueSlot = id % 28;
    const end = this.centralWaitPosition(origin, direction, queueSlot);
    const person: PersonInternal = {
      id,
      state: 'spawning',
      origin,
      destination,
      direction,
      createdAt: this.time,
      hallCallAt: null,
      measuredWaitSeconds: null,
      rideStartedAt: null,
      position: start,
      move: null,
      assignedCar: null,
      occupiedCar: null,
      slotIndex: null,
      queueSlot,
    };
    this.people.set(id, person);
    this.beginMove(person, end, Math.max(0.8, this.distance(start, end) / this.config.traffic.walkSpeedMps), 'waiting');
    this.emit('spawn', `Passenger ${id} entered floor ${origin}.`, undefined, id, origin);
    return id;
  }

  private centralWaitPosition(floor: number, direction: TravelDirection, slot: number): Vec3 {
    const column = slot % 7;
    const row = Math.floor(slot / 7);
    return {
      x: -3 + column,
      y: this.floorY(floor),
      z: direction * (0.32 + row * 0.24),
    };
  }

  private doorQueuePosition(car: ElevatorInternal, person: PersonInternal): Vec3 {
    const slot = person.queueSlot % 8;
    const column = (slot % 2) - 0.5;
    const row = Math.floor(slot / 2);
    return {
      x: car.x + column * 0.46,
      y: this.floorY(person.origin),
      z: car.z + car.doorSign * (1.02 + row * 0.34),
    };
  }

  private interiorPosition(car: ElevatorInternal, slot: number): Vec3 {
    const column = slot % 2;
    const row = Math.floor(slot / 2);
    return {
      x: car.x + (column === 0 ? -0.23 : 0.23),
      y: car.y,
      z: car.z + car.doorSign * (0.37 - row * 0.22),
    };
  }

  private beginMove(person: PersonInternal, to: Vec3, duration: number, endState: PersonState): void {
    person.state = person.state === 'spawning' ? 'walking' : person.state;
    person.move = {
      from: { ...person.position },
      to: { ...to },
      elapsed: 0,
      duration: Math.max(0.05, duration),
      endState,
    };
  }

  private updatePeople(dt: number): void {
    const completedMoves: PersonInternal[] = [];
    for (const person of this.people.values()) {
      if (!person.move) continue;
      person.move.elapsed += dt;
      const progress = smoothstep(person.move.elapsed / person.move.duration);
      person.position.x = person.move.from.x + (person.move.to.x - person.move.from.x) * progress;
      person.position.y = person.move.from.y + (person.move.to.y - person.move.from.y) * progress;
      person.position.z = person.move.from.z + (person.move.to.z - person.move.from.z) * progress;
      if (person.move.elapsed + EPSILON >= person.move.duration) completedMoves.push(person);
    }
    for (const person of completedMoves) this.finishPersonMove(person);
  }

  private finishPersonMove(person: PersonInternal): void {
    if (!person.move) return;
    const previousState = person.state;
    person.position = { ...person.move.to };
    person.state = person.move.endState;
    person.move = null;

    if (previousState === 'walking') {
      this.registerHallCall(person);
    } else if (previousState === 'boarding') {
      const car = this.elevators.find((candidate) => candidate.id === person.assignedCar);
      if (!car || car.occupantIds.length >= this.config.elevator.capacity) {
        person.assignedCar = null;
        person.occupiedCar = null;
        person.slotIndex = null;
        person.state = 'waiting';
        this.registerHallCall(person);
        this.emit('warning', `Boarding recovery returned passenger ${person.id} to the queue.`, car?.id, person.id, person.origin);
        return;
      }
      person.occupiedCar = car.id;
      person.assignedCar = car.id;
      person.rideStartedAt = this.time;
      car.occupantIds.push(person.id);
      car.carCalls.add(person.destination);
      this.emit('car-call', `Passenger ${person.id} selected floor ${person.destination}.`, car.id, person.id, person.destination);
    } else if (previousState === 'exiting') {
      const side = person.id % 2 === 0 ? -1 : 1;
      const destination: Vec3 = { x: side * 6.5, y: this.floorY(person.destination), z: person.direction * -0.5 };
      this.beginMove(person, destination, Math.max(1, this.distance(person.position, destination) / this.config.traffic.walkSpeedMps), 'leaving');
    } else if (previousState === 'leaving') {
      this.people.delete(person.id);
      this.completed += 1;
      this.emit('completion', `Passenger ${person.id} completed the journey.`, undefined, person.id, person.destination);
    }
  }

  private registerHallCall(person: PersonInternal): void {
    if (person.hallCallAt === null) person.hallCallAt = this.time;
    const key = this.hallKey(person.origin, person.direction);
    let call = this.hallCalls.get(key);
    if (!call) {
      call = {
        key,
        floor: person.origin,
        direction: person.direction,
        createdAt: this.time,
        passengerIds: [],
        provisionalCar: null,
        committedCar: null,
      };
      this.hallCalls.set(key, call);
      this.emit('hall-call', `Floor ${person.origin} requested ${person.direction > 0 ? 'up' : 'down'}.`, undefined, person.id, person.origin);
    }
    if (!call.passengerIds.includes(person.id)) call.passengerIds.push(person.id);
    if (call.committedCar) {
      const car = this.elevators.find((candidate) => candidate.id === call?.committedCar);
      if (car) this.approachCar(person, car);
    }
  }

  private approachCar(person: PersonInternal, car: ElevatorInternal): void {
    if (person.state === 'boarding' || person.state === 'riding') return;
    person.assignedCar = car.id;
    person.state = 'approaching';
    const target = this.doorQueuePosition(car, person);
    this.beginMove(person, target, Math.max(0.55, this.distance(person.position, target) / this.config.traffic.walkSpeedMps), 'waiting');
  }

  private dispatch(): void {
    const oldAssignments = new Map<string, string | null>();
    for (const call of this.hallCalls.values()) {
      oldAssignments.set(call.key, call.provisionalCar);
      const targetingCar = this.elevators.find((car) => car.targetHallKey === call.key && car.targetKind === 'service');
      if (targetingCar) call.provisionalCar = targetingCar.id;
      else if (!call.committedCar) call.provisionalCar = null;
    }

    const calls = [...this.hallCalls.values()]
      .filter((call) => call.passengerIds.length > 0 && !call.committedCar && !this.elevators.some((car) => car.targetHallKey === call.key))
      .sort((a, b) => a.createdAt - b.createdAt || a.floor - b.floor || b.direction - a.direction);

    for (const call of calls) {
      let bestCar: ElevatorInternal | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const car of this.elevators) {
        const score = this.scoreAssignment(car, call);
        const workload = this.routeFor(car).length;
        const bestWorkload = bestCar ? this.routeFor(bestCar).length : Number.POSITIVE_INFINITY;
        if (score < bestScore - EPSILON || (Math.abs(score - bestScore) < EPSILON && (workload < bestWorkload || (workload === bestWorkload && car.id < (bestCar?.id ?? 'Z'))))) {
          bestCar = car;
          bestScore = score;
        }
      }
      if (bestCar) {
        call.provisionalCar = bestCar.id;
        if (oldAssignments.get(call.key) !== bestCar.id) {
          this.emit('assignment', `Call ${call.key} provisionally assigned to car ${bestCar.id}.`, bestCar.id, undefined, call.floor);
        }
      }
    }
  }

  private scoreAssignment(car: ElevatorInternal, call: HallCallInternal): number {
    const currentFloor = this.exactFloor(car.y);
    const waitAge = this.time - call.createdAt;
    const travelLimits = this.motionLimits();
    let pickupEta = estimateTravelSeconds(Math.abs(call.floor - currentFloor) * this.config.floorHeightM, travelLimits);
    if (car.motion && car.targetFloor !== null) {
      pickupEta = Math.max(0, car.motion.duration - car.motionTime)
        + estimateTravelSeconds(Math.abs(call.floor - car.targetFloor) * this.config.floorHeightM, travelLimits);
    }

    const existingStops = this.routeFor(car).filter((floor) => floor !== call.floor).length;
    const doorCycle = this.config.elevator.doorOpenSeconds + this.config.elevator.doorDwellSeconds + this.config.elevator.doorCloseSeconds;
    pickupEta += existingStops * doorCycle * 0.7;
    const requestedDirection = directionBetween(currentFloor, call.floor);
    const reversalPenalty = car.direction !== 0 && requestedDirection !== car.direction ? 6 : 0;
    const exitsAtPickup = car.occupantIds.some((id) => this.people.get(id)?.destination === call.floor);
    const capacityPenalty = car.occupantIds.length >= this.config.elevator.capacity && !exitsAtPickup ? 10 : 0;
    const addedRiderDelay = car.occupantIds.length * existingStops * doorCycle * 0.35;
    const bunching = this.elevators.some((other) => other.id !== car.id && other.direction === car.direction && car.direction !== 0 && Math.abs(this.exactFloor(other.y) - currentFloor) < 1.5);
    const bunchingPenalty = waitAge > 45 ? 0 : bunching ? 3 : 0;
    if (waitAge > 90) return pickupEta + capacityPenalty;
    return pickupEta + reversalPenalty + capacityPenalty + addedRiderDelay + bunchingPenalty;
  }

  private routeFor(car: ElevatorInternal): number[] {
    const floors = new Set<number>(car.carCalls);
    if (car.targetFloor !== null && car.targetKind === 'service') floors.add(car.targetFloor);
    for (const call of this.hallCalls.values()) {
      if ((call.committedCar ?? call.provisionalCar) === car.id && call.passengerIds.length > 0) floors.add(call.floor);
    }
    const current = this.exactFloor(car.y);
    const above = [...floors].filter((floor) => floor >= current - 0.01).sort((a, b) => a - b);
    const below = [...floors].filter((floor) => floor < current - 0.01).sort((a, b) => b - a);
    if (car.direction < 0) return [...below, ...above.reverse()];
    return [...above, ...below];
  }

  private chooseNextFloor(car: ElevatorInternal): number | null {
    const candidates = new Set<number>(car.carCalls);
    for (const call of this.hallCalls.values()) {
      if ((call.committedCar ?? call.provisionalCar) !== car.id || call.passengerIds.length === 0) continue;
      const hasExit = car.occupantIds.some((id) => this.people.get(id)?.destination === call.floor);
      if (car.occupantIds.length < this.config.elevator.capacity || hasExit) candidates.add(call.floor);
    }
    if (candidates.size === 0) return null;
    const current = this.exactFloor(car.y);
    const sameFloor = [...candidates].find((floor) => Math.abs(floor - current) < 0.01);
    if (sameFloor !== undefined) return sameFloor;
    if (car.direction === 0) {
      return [...candidates].sort((a, b) => Math.abs(a - current) - Math.abs(b - current) || a - b)[0] ?? null;
    }
    if (car.direction > 0) {
      const compatibleAhead = [...candidates]
        .filter((floor) => floor > current && (car.carCalls.has(floor) || this.hallCalls.get(this.hallKey(floor, 1))?.provisionalCar === car.id))
        .sort((a, b) => a - b);
      if (compatibleAhead[0] !== undefined) return compatibleAhead[0];
      const anyAhead = [...candidates].filter((floor) => floor > current).sort((a, b) => b - a);
      if (anyAhead[0] !== undefined) return anyAhead[0];
      return [...candidates].sort((a, b) => b - a)[0] ?? null;
    }
    const compatibleBelow = [...candidates]
      .filter((floor) => floor < current && (car.carCalls.has(floor) || this.hallCalls.get(this.hallKey(floor, -1))?.provisionalCar === car.id))
      .sort((a, b) => b - a);
    if (compatibleBelow[0] !== undefined) return compatibleBelow[0];
    const anyBelow = [...candidates].filter((floor) => floor < current).sort((a, b) => a - b);
    if (anyBelow[0] !== undefined) return anyBelow[0];
    return [...candidates].sort((a, b) => a - b)[0] ?? null;
  }

  private updateElevator(car: ElevatorInternal, dt: number): void {
    if (car.motion) {
      this.updateMotion(car, dt);
      return;
    }
    if (car.state === 'door-opening') {
      car.doorOpen = clamp(car.doorOpen + dt / this.config.elevator.doorOpenSeconds, 0, 1);
      if (car.doorOpen >= 1 - EPSILON) {
        car.doorOpen = 1;
        car.state = 'unloading';
        car.servicePhase = 'unload';
        car.actionCooldown = 0;
        this.emit('door', `Car ${car.id} doors opened.`, car.id, undefined, car.serviceFloor ?? undefined);
      }
      return;
    }
    if (car.state === 'unloading' || car.state === 'loading') {
      this.updateService(car, dt);
      return;
    }
    if (car.state === 'door-closing') {
      if (this.shouldReopen(car)) {
        car.state = 'door-opening';
        this.emit('door', `Car ${car.id} doors reopened for a late passenger.`, car.id, undefined, car.serviceFloor ?? undefined);
        return;
      }
      car.doorOpen = clamp(car.doorOpen - dt / this.config.elevator.doorCloseSeconds, 0, 1);
      if (car.doorOpen <= EPSILON) {
        car.doorOpen = 0;
        this.finalizeServedCall(car);
        this.startNextTrip(car);
      }
      return;
    }

    const nextFloor = this.chooseNextFloor(car);
    if (nextFloor !== null) {
      car.idleSeconds = 0;
      this.beginTrip(car, nextFloor, 'service');
      return;
    }

    car.idleSeconds += dt;
    car.velocity = 0;
    car.acceleration = 0;
    const desiredIdleFloor = this.desiredIdleFloor(car);
    if (car.idleSeconds > 6 && Math.abs(this.exactFloor(car.y) - desiredIdleFloor) > 0.01) {
      this.beginTrip(car, desiredIdleFloor, 'park');
    } else {
      car.direction = 0;
      car.state = Math.abs(this.exactFloor(car.y) - desiredIdleFloor) < 0.01 ? 'parked' : 'idle';
    }
  }

  private beginTrip(car: ElevatorInternal, floor: number, kind: Exclude<TargetKind, null>): void {
    const targetY = this.floorY(floor);
    car.targetFloor = floor;
    car.targetKind = kind;
    car.targetHallKey = null;
    car.targetCommitted = false;
    const tripDirection: Direction = Math.abs(targetY - car.y) < 0.005 ? car.direction : directionBetween(car.y, targetY);
    if (kind === 'service') {
      car.targetHallKey = [...this.hallCalls.values()]
        .filter((call) => call.floor === floor && (call.committedCar ?? call.provisionalCar) === car.id && call.passengerIds.length > 0)
        .sort((a, b) => {
          const aMatch = tripDirection !== 0 && a.direction === tripDirection ? 0 : 1;
          const bMatch = tripDirection !== 0 && b.direction === tripDirection ? 0 : 1;
          return aMatch - bMatch || a.createdAt - b.createdAt;
        })[0]?.key ?? null;
    }
    if (Math.abs(targetY - car.y) < 0.005) {
      car.y = targetY;
      car.displayedFloor = floor;
      if (kind === 'park') {
        car.targetFloor = null;
        car.targetKind = null;
        car.targetHallKey = null;
        car.direction = 0;
        car.state = 'parked';
      } else {
        this.commitTargetHallCall(car);
        this.arrive(car);
      }
      return;
    }
      car.direction = directionBetween(car.y, targetY);
    car.motion = new SCurveProfile(car.y, targetY, this.motionLimits());
    car.motionTime = 0;
    car.state = 'accelerating';
  }

  private updateMotion(car: ElevatorInternal, dt: number): void {
    if (!car.motion) return;
    car.motionTime += dt;
    const sample = car.motion.sample(car.motionTime);
    car.y = sample.position;
    car.velocity = sample.velocity;
    car.acceleration = sample.acceleration;
    car.state = sample.phase === 'complete' ? 'leveling' : sample.phase;
    const floor = clamp(Math.floor(this.exactFloor(car.y) + (car.direction > 0 ? 0.02 : 0.98)), 1, this.config.floors);
    car.displayedFloor = floor;
    if (!car.targetCommitted && (sample.phase === 'decelerating' || sample.phase === 'leveling')) this.commitTargetHallCall(car);
    if (sample.phase === 'complete') {
      const targetKind = car.targetKind;
      car.y = car.motion.end;
      car.displayedFloor = car.targetFloor ?? car.displayedFloor;
      car.velocity = 0;
      car.acceleration = 0;
      car.motion = null;
      car.motionTime = 0;
      if (targetKind === 'park') {
        car.targetFloor = null;
        car.targetKind = null;
        car.targetHallKey = null;
        car.direction = 0;
        car.state = 'parked';
      } else {
        this.commitTargetHallCall(car);
        this.arrive(car);
      }
    }
  }

  private commitTargetHallCall(car: ElevatorInternal): void {
    if (car.targetCommitted || car.targetFloor === null || car.targetKind !== 'service') return;
    const matching = car.targetHallKey ? this.hallCalls.get(car.targetHallKey) : undefined;
    if (matching) {
      matching.committedCar = car.id;
      matching.provisionalCar = car.id;
      car.serviceDirection = matching.direction;
      for (const id of matching.passengerIds) {
        const person = this.people.get(id);
        if (person) this.approachCar(person, car);
      }
      const exitsAtStop = car.occupantIds.filter((id) => this.people.get(id)?.destination === matching.floor).length;
      const expectedCapacity = Math.max(0, this.config.elevator.capacity - car.occupantIds.length + exitsAtStop);
      for (const id of matching.passengerIds.slice(0, expectedCapacity)) {
        const person = this.people.get(id);
        if (person) this.recordWait(person);
      }
      this.emit('commitment', `Car ${car.id} committed to ${matching.key}.`, car.id, undefined, matching.floor);
    }
    car.targetCommitted = true;
  }

  private arrive(car: ElevatorInternal): void {
    const floor = car.targetFloor;
    if (floor === null) return;
    car.serviceFloor = floor;
    car.carCalls.delete(floor);
    if (!car.serviceDirection) {
      const committed = [...this.hallCalls.values()].find((call) => call.floor === floor && call.committedCar === car.id);
      car.serviceDirection = committed?.direction ?? (car.direction === 0 ? 1 : car.direction);
    }
    if (car.serviceDirection !== car.direction && !this.hasRequestsAhead(car, car.direction)) car.direction = car.serviceDirection;
    car.targetFloor = null;
    car.targetKind = null;
    car.state = 'door-opening';
    car.servicePhase = null;
    car.dwellTimer = 0;
    this.emit('arrival', `Car ${car.id} arrived at floor ${floor}.`, car.id, undefined, floor);
  }

  private hasRequestsAhead(car: ElevatorInternal, direction: Direction): boolean {
    if (direction === 0) return false;
    const current = this.exactFloor(car.y);
    return this.routeFor(car).some((floor) => direction > 0 ? floor > current + 0.01 : floor < current - 0.01);
  }

  private updateService(car: ElevatorInternal, dt: number): void {
    car.actionCooldown = Math.max(0, car.actionCooldown - dt);
    const activeExits = [...this.people.values()].some((person) => person.state === 'exiting' && person.assignedCar === car.id);
    const activeBoards = [...this.people.values()].some((person) => person.state === 'boarding' && person.assignedCar === car.id);

    if (car.servicePhase === 'unload') {
      if (car.actionCooldown <= 0) {
        const exitingId = car.occupantIds.find((id) => this.people.get(id)?.destination === car.serviceFloor);
        if (exitingId !== undefined) this.startExit(car, exitingId);
        else if (!activeExits) {
          car.servicePhase = 'load';
          car.state = 'loading';
        }
      }
      return;
    }

    if (car.servicePhase === 'load') {
      const call = this.servedCall(car);
      const reservedBoarding = [...this.people.values()].filter((person) => person.state === 'boarding' && person.assignedCar === car.id).length;
      const hasCapacity = car.occupantIds.length + reservedBoarding < this.config.elevator.capacity;
      if (car.actionCooldown <= 0 && hasCapacity && call) {
        const ready = call.passengerIds
          .map((id) => this.people.get(id))
          .find((person): person is PersonInternal => Boolean(person && person.state === 'waiting' && person.assignedCar === car.id));
        if (ready) {
          this.startBoard(car, call, ready);
          return;
        }
      }
      const approaching = call?.passengerIds.some((id) => {
        const person = this.people.get(id);
        return person?.state === 'approaching' && person.assignedCar === car.id;
      }) ?? false;
      if (!activeBoards && (!hasCapacity || (!approaching && !this.hasReadyPassenger(car)))) {
        car.servicePhase = 'dwell';
        car.dwellTimer = 0;
      }
      return;
    }

    if (car.servicePhase === 'dwell') {
      if (this.hasReadyPassenger(car) && car.occupantIds.length < this.config.elevator.capacity) {
        car.servicePhase = 'load';
        return;
      }
      car.dwellTimer += dt;
      if (car.dwellTimer >= this.config.elevator.doorDwellSeconds) {
        car.state = 'door-closing';
        car.servicePhase = null;
      }
    }
  }

  private startExit(car: ElevatorInternal, personId: number): void {
    const person = this.people.get(personId);
    if (!person || car.serviceFloor === null) return;
    car.occupantIds = car.occupantIds.filter((id) => id !== personId);
    person.state = 'exiting';
    person.occupiedCar = null;
    person.position = this.interiorPosition(car, person.slotIndex ?? 0);
    const outer: Vec3 = { x: car.x + (person.id % 3 - 1) * 0.28, y: car.y, z: car.z + car.doorSign * 1.25 };
    this.beginMove(person, outer, 0.9, 'leaving');
    car.actionCooldown = this.config.traffic.boardingHeadwaySeconds;
    this.emit('exit', `Passenger ${person.id} exited car ${car.id}.`, car.id, person.id, car.serviceFloor);
  }

  private startBoard(car: ElevatorInternal, call: HallCallInternal, person: PersonInternal): void {
    const slot = this.nextInteriorSlot(car);
    if (slot === null) return;
    call.passengerIds = call.passengerIds.filter((id) => id !== person.id);
    person.state = 'boarding';
    person.assignedCar = car.id;
    person.slotIndex = slot;
    this.recordWait(person);
    this.beginMove(person, this.interiorPosition(car, slot), 1.05, 'riding');
    car.actionCooldown = this.config.traffic.boardingHeadwaySeconds;
    this.emit('boarding', `Passenger ${person.id} boarded car ${car.id}.`, car.id, person.id, car.serviceFloor ?? undefined);
  }

  private nextInteriorSlot(car: ElevatorInternal): number | null {
    const occupied = new Set<number>();
    for (const id of car.occupantIds) {
      const slot = this.people.get(id)?.slotIndex;
      if (slot !== null && slot !== undefined) occupied.add(slot);
    }
    for (const person of this.people.values()) {
      if (person.state === 'boarding' && person.assignedCar === car.id && person.slotIndex !== null) occupied.add(person.slotIndex);
    }
    for (let slot = 0; slot < this.config.elevator.capacity; slot += 1) if (!occupied.has(slot)) return slot;
    return null;
  }

  private servedCall(car: ElevatorInternal): HallCallInternal | undefined {
    if (car.serviceFloor === null || car.serviceDirection === null) return undefined;
    return this.hallCalls.get(this.hallKey(car.serviceFloor, car.serviceDirection));
  }

  private hasReadyPassenger(car: ElevatorInternal): boolean {
    const call = this.servedCall(car);
    return call?.passengerIds.some((id) => {
      const person = this.people.get(id);
      return person?.state === 'waiting' && person.assignedCar === car.id;
    }) ?? false;
  }

  private shouldReopen(car: ElevatorInternal): boolean {
    if (car.occupantIds.length >= this.config.elevator.capacity) return false;
    const call = this.servedCall(car);
    if (!call || call.committedCar !== car.id) return false;
    return call.passengerIds.some((id) => {
      const person = this.people.get(id);
      return person?.assignedCar === car.id && (person.state === 'waiting' || person.state === 'approaching');
    });
  }

  private finalizeServedCall(car: ElevatorInternal): void {
    const call = this.servedCall(car);
    if (call) {
      if (call.passengerIds.length === 0) this.hallCalls.delete(call.key);
      else {
        call.committedCar = null;
        call.provisionalCar = null;
        call.createdAt = Math.min(...call.passengerIds.map((id) => this.people.get(id)?.hallCallAt ?? this.time));
        for (const id of call.passengerIds) {
          const person = this.people.get(id);
          if (person) person.assignedCar = null;
        }
      }
    }
    car.serviceFloor = null;
    car.serviceDirection = null;
    car.servicePhase = null;
    car.targetHallKey = null;
    car.targetCommitted = false;
  }

  private startNextTrip(car: ElevatorInternal): void {
    const next = this.chooseNextFloor(car);
    if (next === null) {
      car.direction = 0;
      car.state = 'idle';
      car.idleSeconds = 0;
      return;
    }
    this.beginTrip(car, next, 'service');
  }

  private pruneCalls(): void {
    for (const [key, call] of this.hallCalls) {
      call.passengerIds = call.passengerIds.filter((id) => {
        const person = this.people.get(id);
        return Boolean(person && !['boarding', 'riding', 'exiting', 'leaving'].includes(person.state));
      });
      if (call.passengerIds.length === 0 && !call.committedCar) this.hallCalls.delete(key);
    }
  }

  private motionLimits() {
    return {
      maxSpeed: this.config.elevator.maxSpeedMps,
      maxAcceleration: this.config.elevator.maxAccelerationMps2,
      maxJerk: this.config.elevator.maxJerkMps3,
    };
  }

  private desiredIdleFloor(car: ElevatorInternal): number {
    const index = this.elevators.indexOf(car);
    const profiles: Record<TrafficProfile, number[]> = {
      balanced: this.config.cars.map((placement) => placement.idleFloor),
      morning: [1, 1, 1, 1, 6, 11],
      evening: [3, 5, 7, 9, 12, 15],
      interfloor: [2, 4, 6, 9, 12, 15],
    };
    return profiles[this.config.traffic.profile][index] ?? car.idleFloor;
  }

  private recordWait(person: PersonInternal): void {
    if (person.measuredWaitSeconds !== null) return;
    const wait = this.time - (person.hallCallAt ?? person.createdAt);
    person.measuredWaitSeconds = wait;
    this.waitTotal += wait;
    this.waitSamples += 1;
    this.waitHistory.push(wait);
    if (this.waitHistory.length > 4096) this.waitHistory.shift();
    const orderedWaits = [...this.waitHistory].sort((a, b) => a - b);
    this.p95Wait = orderedWaits[Math.max(0, Math.ceil(orderedWaits.length * 0.95) - 1)] ?? 0;
    this.maxWait = Math.max(this.maxWait, wait);
  }

  private snapshotElevator(car: ElevatorInternal): ElevatorSnapshot {
    const committedStop = [...this.hallCalls.values()].find((call) => call.committedCar === car.id)?.floor ?? null;
    return {
      id: car.id,
      x: car.x,
      y: car.y,
      z: car.z,
      doorSign: car.doorSign,
      displayedFloor: car.displayedFloor,
      exactFloor: this.exactFloor(car.y),
      velocityMps: car.velocity,
      accelerationMps2: car.acceleration,
      direction: car.direction,
      state: car.state,
      doorOpen: car.doorOpen,
      occupancy: car.occupantIds.length,
      capacity: this.config.elevator.capacity,
      route: this.routeFor(car),
      targetFloor: car.targetFloor,
      committedStop,
    };
  }

  private snapshotPerson(person: PersonInternal): PersonSnapshot {
    let position = { ...person.position };
    if (person.state === 'riding' && person.occupiedCar) {
      const car = this.elevators.find((candidate) => candidate.id === person.occupiedCar);
      if (car) position = this.interiorPosition(car, person.slotIndex ?? 0);
    }
    return {
      id: person.id,
      state: person.state,
      origin: person.origin,
      destination: person.destination,
      direction: person.direction,
      position,
      assignedCar: person.assignedCar,
      occupiedCar: person.occupiedCar,
      waitSeconds: person.measuredWaitSeconds ?? this.time - (person.hallCallAt ?? person.createdAt),
      rideSeconds: person.rideStartedAt === null ? 0 : this.time - person.rideStartedAt,
    };
  }

  private distance(a: Vec3, b: Vec3): number {
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  }

  private emit(type: SimulationEvent['type'], message: string, carId?: string, personId?: number, floor?: number): void {
    this.events.push({ time: this.time, type, message, carId, personId, floor });
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
  }
}
