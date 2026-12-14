import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ElevatorSnapshot, SimulationConfig, SystemSnapshot } from '../simulation/types';
import { createScannerMaterial, createShellMaterial, type ScannerMaterial, type ShellMaterial } from './shaders';
import { calculateOverviewPose } from './camera';

interface CarVisual {
  id: string;
  root: THREE.Group;
  leftDoor: THREE.Mesh;
  rightDoor: THREE.Mesh;
  edgeMaterial: THREE.LineBasicMaterial;
  shellMaterial: ShellMaterial;
  indicator: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  indicatorCanvas: HTMLCanvasElement;
  indicatorTexture: THREE.CanvasTexture;
  indicatorValue: string;
  hit: THREE.Mesh;
  trail: THREE.Group;
  trailGeometry: THREE.BufferGeometry;
  trailPositions: Float32Array;
  history: number[];
  doorSign: number;
  baseX: number;
  baseZ: number;
}

interface CameraTransition {
  fromPosition: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toPosition: THREE.Vector3;
  toTarget: THREE.Vector3;
  elapsed: number;
  duration: number;
}

interface ScannerFrame {
  core: THREE.Points<THREE.InstancedBufferGeometry, ScannerMaterial>;
  aura: THREE.Points<THREE.InstancedBufferGeometry, ScannerMaterial>;
  geometry: THREE.InstancedBufferGeometry;
  positions: THREE.InstancedBufferAttribute;
  scales: THREE.InstancedBufferAttribute;
  rotations: THREE.InstancedBufferAttribute;
  colors: THREE.InstancedBufferAttribute;
  seeds: THREE.InstancedBufferAttribute;
}

interface ScannerFrames {
  idle: ScannerFrame[];
  walk: ScannerFrame[];
}

export interface SceneOptions {
  onSelectionChanged: (carId: string | null) => void;
  onWebGLFailure: (failed: boolean) => void;
}

const CYAN = new THREE.Color(0x6fffea);
const AMBER = new THREE.Color(0xffd36f);
const PALE = new THREE.Color(0xd7fff9);
const MAGENTA = new THREE.Color(0xef79bc);
const THERMAL_RED = new THREE.Color(0xff416c);
const THERMAL_HOT = new THREE.Color(0xffa05f);
const THERMAL_RIDING = new THREE.Color(0xff6b72);
const TRAIL_POINTS = 180;
const MAX_PEOPLE = 1400;
const MAX_CALLS = 30;
const WALK_FRAME_COUNT = 12;
const IDLE_FRAME_COUNT = 6;
const PERSON_VERTEX_SAMPLES = 720;

function easeInOutCubic(value: number): number {
  const t = THREE.MathUtils.clamp(value, 0, 1);
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
}

function personHash(id: number, salt: number): number {
  const value = Math.sin(id * 12.9898 + salt * 78.233) * 43758.5453123;
  return value - Math.floor(value);
}

function makeTextCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawIndicator(canvas: HTMLCanvasElement, value: string, selected: boolean): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = 'rgba(2, 12, 13, .92)';
  context.fillRect(2, 2, canvas.width - 4, canvas.height - 4);
  context.strokeStyle = selected ? 'rgba(195,255,247,.9)' : 'rgba(111,255,234,.5)';
  context.lineWidth = 2;
  context.strokeRect(3, 3, canvas.width - 6, canvas.height - 6);
  context.fillStyle = selected ? '#d9fff9' : '#6fffea';
  context.font = '500 64px IBM Plex Mono, monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.shadowBlur = 18;
  context.shadowColor = '#6fffea';
  context.fillText(value, canvas.width / 2, canvas.height / 2 + 2);
}

function createFloorLabel(text: string): THREE.Sprite {
  const canvas = makeTextCanvas(128, 64);
  const context = canvas.getContext('2d');
  if (context) {
    context.fillStyle = '#6fffea';
    context.font = '400 28px IBM Plex Mono, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(text, 64, 32);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, opacity: 0.48, depthWrite: false });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(1.4, 0.7, 1);
  return sprite;
}

function bakeCurrentPose(root: THREE.Object3D): THREE.BufferGeometry {
  const pieces: THREE.BufferGeometry[] = [];
  const vertex = new THREE.Vector3();
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    if (!(object instanceof THREE.SkinnedMesh)) return;
    const source = object.geometry;
    const sourcePosition = source.getAttribute('position');
    const positions = new Float32Array(sourcePosition.count * 3);
    for (let index = 0; index < sourcePosition.count; index += 1) {
      object.getVertexPosition(index, vertex);
      vertex.applyMatrix4(object.matrixWorld);
      positions[index * 3] = vertex.x;
      positions[index * 3 + 1] = vertex.y;
      positions[index * 3 + 2] = vertex.z;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    if (source.index) geometry.setIndex(source.index.clone());
    geometry.computeVertexNormals();
    pieces.push(geometry);
  });
  if (pieces.length === 0) throw new Error('The person model does not contain a skinned mesh.');
  if (pieces.length === 1) return pieces[0]!;
  const merged = mergeGeometries(pieces, false);
  for (const piece of pieces) piece.dispose();
  if (!merged) throw new Error('The animated person meshes could not be merged.');
  return merged;
}

export class SceneController {
  private readonly container: HTMLElement;
  private readonly options: SceneOptions;
  private readonly config: SimulationConfig;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly composer: EffectComposer;
  private readonly bloomPass: UnrealBloomPass;
  private readonly clock = new THREE.Clock();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly cars = new Map<string, CarVisual>();
  private readonly peopleCoreMaterial: ScannerMaterial;
  private readonly peopleAuraMaterial: ScannerMaterial;
  private peopleFrames: ScannerFrames | null = null;
  private readonly previousPersonPositions = new Map<number, THREE.Vector3>();
  private readonly personHeadings = new Map<number, number>();
  private readonly callMesh: THREE.InstancedMesh;
  private readonly routeLine: THREE.Line;
  private readonly routeStopMesh: THREE.InstancedMesh;
  private readonly routePositions: Float32Array;
  private readonly overviewPosition = new THREE.Vector3(38, 24.5, 45);
  private readonly overviewTarget = new THREE.Vector3(0, 24.5, 0);
  private selectedId: string | null = null;
  private followId: string | null = null;
  private lastFollowPosition: THREE.Vector3 | null = null;
  private transition: CameraTransition | null = null;
  private lastSnapshot: SystemSnapshot | null = null;
  private pointerDown: { x: number; y: number } | null = null;
  private trailsEnabled = true;
  private reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor(container: HTMLElement, config: SimulationConfig, options: SceneOptions) {
    this.container = container;
    this.config = config;
    this.options = options;

    this.camera = new THREE.PerspectiveCamera(48, container.clientWidth / Math.max(1, container.clientHeight), 0.05, 220);
    this.camera.position.copy(this.overviewPosition);

    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      options.onWebGLFailure(true);
      throw new Error('WebGL renderer could not be created.');
    }
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.reducedMotion ? 1.25 : 1.8));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.copy(this.overviewTarget);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.055;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 180;
    this.controls.maxPolarAngle = Math.PI * 0.88;
    this.controls.update();

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(container.clientWidth, container.clientHeight), this.reducedMotion ? 0.22 : 0.52, 0.42, 0.74);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.scene.background = new THREE.Color(0x010405);
    this.scene.fog = new THREE.FogExp2(0x02090a, 0.012);
    this.createAtmosphere();
    this.createFloorDatum();
    this.createRailsAndCars();

    this.peopleCoreMaterial = createScannerMaterial(0.32);
    this.peopleAuraMaterial = createScannerMaterial(0.065, 1);
    this.loadPersonModel();

    this.callMesh = new THREE.InstancedMesh(
      new THREE.OctahedronGeometry(0.095, 0),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 }),
      MAX_CALLS,
    );
    this.callMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.callMesh);

    this.routePositions = new Float32Array((config.floors + 1) * 3);
    const routeGeometry = new THREE.BufferGeometry();
    const routeAttribute = new THREE.BufferAttribute(this.routePositions, 3);
    routeAttribute.setUsage(THREE.DynamicDrawUsage);
    routeGeometry.setAttribute('position', routeAttribute);
    routeGeometry.setDrawRange(0, 0);
    this.routeLine = new THREE.Line(routeGeometry, new THREE.LineBasicMaterial({ color: 0xffd36f, transparent: true, opacity: 0.72 }));
    this.routeLine.visible = false;
    this.scene.add(this.routeLine);

    this.routeStopMesh = new THREE.InstancedMesh(
      new THREE.OctahedronGeometry(0.12, 0),
      new THREE.MeshBasicMaterial({ color: AMBER, transparent: true, opacity: 0.92, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false }),
      config.floors,
    );
    this.routeStopMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.routeStopMesh.count = 0;
    this.routeStopMesh.visible = false;
    this.routeStopMesh.renderOrder = 7;
    this.scene.add(this.routeStopMesh);

    this.bindEvents();
  }

  update(snapshot: SystemSnapshot, realDelta?: number): void {
    this.lastSnapshot = snapshot;
    const dt = Math.min(realDelta ?? this.clock.getDelta(), 0.1);
    for (const elevator of snapshot.elevators) this.updateCar(elevator, snapshot.time);
    this.updatePeople(snapshot);
    this.updateCalls(snapshot);
    this.updateRoute(snapshot);
    this.updateCamera(snapshot, dt);
    this.controls.update();
    this.composer.render();
  }

  selectCarById(id: string): void {
    const car = this.lastSnapshot?.elevators.find((candidate) => candidate.id === id);
    if (!car) return;
    this.selectedId = id;
    this.followId = id;
    this.options.onSelectionChanged(id);
    const target = new THREE.Vector3(car.x, car.y + this.config.elevator.heightM / 2 + 0.2, car.z);
    const offset = new THREE.Vector3(5.5, 3.5, car.doorSign * 7.2);
    this.startCameraTransition(target.clone().add(offset), target, this.reducedMotion ? 0.18 : 1.2);
    this.lastFollowPosition = target.clone();
  }

  showOverview(): void {
    const overview = calculateOverviewPose(
      this.camera.position,
      this.controls.target,
      this.config,
      this.camera.aspect,
      this.camera.fov,
    );
    this.selectedId = null;
    this.followId = null;
    this.lastFollowPosition = null;
    this.options.onSelectionChanged(null);
    this.startCameraTransition(overview.position, overview.target, this.reducedMotion ? 0.18 : 1.1);
  }

  setBloomEnabled(enabled: boolean): void {
    this.bloomPass.enabled = enabled;
  }

  setTrailsEnabled(enabled: boolean): void {
    this.trailsEnabled = enabled;
    for (const visual of this.cars.values()) visual.trail.visible = enabled;
  }

  resetTrails(): void {
    for (const visual of this.cars.values()) visual.history = [];
  }

  private createAtmosphere(): void {
    const count = 520;
    const positions = new Float32Array(count * 3);
    let seed = 1931;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let index = 0; index < count; index += 1) {
      positions[index * 3] = (random() - 0.5) * 58;
      positions[index * 3 + 1] = random() * this.config.floorHeightM * (this.config.floors - 1);
      positions[index * 3 + 2] = (random() - 0.5) * 45;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({ color: 0x236b68, size: 0.026, transparent: true, opacity: 0.42, depthWrite: false });
    this.scene.add(new THREE.Points(geometry, material));
  }

  private createFloorDatum(): void {
    const group = new THREE.Group();
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0x2eaaa0, transparent: true, opacity: 0.16 });
    for (let floor = 1; floor <= this.config.floors; floor += 1) {
      const y = (floor - 1) * this.config.floorHeightM;
      const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-4.25, y, -3.7), new THREE.Vector3(-3.4, y, -3.7),
        new THREE.Vector3(3.4, y, -3.7), new THREE.Vector3(4.25, y, -3.7),
        new THREE.Vector3(-4.25, y, 3.7), new THREE.Vector3(-3.4, y, 3.7),
        new THREE.Vector3(3.4, y, 3.7), new THREE.Vector3(4.25, y, 3.7),
      ]);
      group.add(new THREE.LineSegments(geometry, lineMaterial));
      const label = createFloorLabel(String(floor).padStart(2, '0'));
      label.position.set(-5.05, y + 0.08, 0);
      group.add(label);

      const queueDots = new THREE.Points(
        new THREE.BufferGeometry().setFromPoints(Array.from({ length: 7 }, (_, index) => new THREE.Vector3(-3 + index, y + 0.015, 0))),
        new THREE.PointsMaterial({ color: 0x4bc9bf, size: 0.045, transparent: true, opacity: 0.2 }),
      );
      group.add(queueDots);
    }
    const callLaneMaterial = new THREE.LineBasicMaterial({ color: 0x7fffe9, transparent: true, opacity: 0.075 });
    for (const z of [-0.24, 0.24]) {
      group.add(new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(-4.18, 0, z),
          new THREE.Vector3(-4.18, (this.config.floors - 1) * this.config.floorHeightM, z),
        ]),
        callLaneMaterial,
      ));
    }
    this.scene.add(group);
  }

  private createRailsAndCars(): void {
    const maxY = (this.config.floors - 1) * this.config.floorHeightM + 2.5;
    for (const placement of this.config.cars) {
      const railMaterial = new THREE.LineBasicMaterial({ color: 0x1c817a, transparent: true, opacity: 0.34 });
      const railPoints: THREE.Vector3[] = [];
      for (const dx of [-0.72, 0.72]) {
        railPoints.push(new THREE.Vector3(placement.x + dx, -0.6, placement.z));
        railPoints.push(new THREE.Vector3(placement.x + dx, maxY, placement.z));
      }
      const rail = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(railPoints), railMaterial);
      this.scene.add(rail);
      this.cars.set(placement.id, this.createCar(placement.id, placement.x, placement.z, placement.doorSign));
    }
  }

  private createCar(id: string, x: number, z: number, doorSign: number): CarVisual {
    const root = new THREE.Group();
    root.position.set(x, 0, z);
    if (doorSign < 0) root.rotation.y = Math.PI;
    this.scene.add(root);

    const box = new THREE.BoxGeometry(this.config.elevator.widthM, this.config.elevator.heightM, this.config.elevator.depthM);
    const shellMaterial = createShellMaterial();
    const shell = new THREE.Mesh(box, shellMaterial);
    root.add(shell);

    const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x5ee6d9, transparent: true, opacity: 0.62 });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), edgeMaterial);
    root.add(edges);

    const width = this.config.elevator.widthM;
    const depth = this.config.elevator.depthM;
    const height = this.config.elevator.heightM;
    const structureMaterial = new THREE.MeshBasicMaterial({ color: 0x48c9c0, transparent: true, opacity: 0.34 });
    const brightStructureMaterial = new THREE.MeshBasicMaterial({ color: 0xa9fff5, transparent: true, opacity: 0.58, blending: THREE.AdditiveBlending, depthWrite: false });
    const addBeam = (size: THREE.Vector3, position: THREE.Vector3, material = structureMaterial) => {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), material);
      beam.position.copy(position);
      root.add(beam);
      return beam;
    };

    // Load-bearing cage: corner posts, roof/floor perimeter, sill, lintel and rear bracing.
    for (const cornerX of [-1, 1]) {
      for (const cornerZ of [-1, 1]) {
        addBeam(
          new THREE.Vector3(0.045, height * 1.04, 0.045),
          new THREE.Vector3(cornerX * (width / 2 - 0.045), 0, cornerZ * (depth / 2 - 0.045)),
        );
      }
    }
    for (const yFrame of [-height / 2, height / 2]) {
      addBeam(new THREE.Vector3(width + 0.1, 0.055, 0.055), new THREE.Vector3(0, yFrame, -depth / 2));
      addBeam(new THREE.Vector3(width + 0.1, 0.055, 0.055), new THREE.Vector3(0, yFrame, depth / 2));
      addBeam(new THREE.Vector3(0.055, 0.055, depth), new THREE.Vector3(-width / 2, yFrame, 0));
      addBeam(new THREE.Vector3(0.055, 0.055, depth), new THREE.Vector3(width / 2, yFrame, 0));
    }
    addBeam(new THREE.Vector3(0.05, height * 0.88, 0.05), new THREE.Vector3(-width / 2 - 0.015, -0.03, depth / 2 + 0.03), brightStructureMaterial);
    addBeam(new THREE.Vector3(0.05, height * 0.88, 0.05), new THREE.Vector3(width / 2 + 0.015, -0.03, depth / 2 + 0.03), brightStructureMaterial);
    addBeam(new THREE.Vector3(width + 0.14, 0.055, 0.065), new THREE.Vector3(0, height / 2 - 0.08, depth / 2 + 0.03), brightStructureMaterial);
    addBeam(new THREE.Vector3(width + 0.12, 0.045, 0.14), new THREE.Vector3(0, -height / 2 + 0.035, depth / 2 + 0.06), brightStructureMaterial);

    const rearBraceGeometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-width / 2 + 0.06, -height / 2 + 0.08, -depth / 2 - 0.012),
      new THREE.Vector3(width / 2 - 0.06, height / 2 - 0.08, -depth / 2 - 0.012),
      new THREE.Vector3(width / 2 - 0.06, -height / 2 + 0.08, -depth / 2 - 0.014),
      new THREE.Vector3(-width / 2 + 0.06, height / 2 - 0.08, -depth / 2 - 0.014),
    ]);
    root.add(new THREE.LineSegments(rearBraceGeometry, new THREE.LineBasicMaterial({ color: 0x55d9ce, transparent: true, opacity: 0.34 })));

    const doorMaterial = new THREE.MeshBasicMaterial({ color: 0x5debdc, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false });
    const doorGeometry = new THREE.BoxGeometry(this.config.elevator.widthM * 0.48, this.config.elevator.heightM * 0.88, 0.035);
    const leftDoor = new THREE.Mesh(doorGeometry, doorMaterial.clone());
    const rightDoor = new THREE.Mesh(doorGeometry, doorMaterial.clone());
    leftDoor.position.set(-this.config.elevator.widthM * 0.245, -0.04, this.config.elevator.depthM / 2 + 0.025);
    rightDoor.position.set(this.config.elevator.widthM * 0.245, -0.04, this.config.elevator.depthM / 2 + 0.025);
    const leftDoorEdges = new THREE.LineSegments(new THREE.EdgesGeometry(doorGeometry), edgeMaterial);
    const rightDoorEdges = new THREE.LineSegments(new THREE.EdgesGeometry(doorGeometry), edgeMaterial);
    leftDoor.add(leftDoorEdges);
    rightDoor.add(rightDoorEdges);
    root.add(leftDoor, rightDoor);

    for (const handrailX of [-width * 0.43, width * 0.43]) {
      const handrail = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, depth * 0.68, 6), brightStructureMaterial);
      handrail.rotation.x = Math.PI / 2;
      handrail.position.set(handrailX, -height * 0.12, -depth * 0.04);
      root.add(handrail);
    }

    const interiorGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(this.config.elevator.widthM * 0.88, this.config.elevator.depthM * 0.82),
      new THREE.MeshBasicMaterial({ color: 0x4cd9cb, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    interiorGlow.rotation.x = -Math.PI / 2;
    interiorGlow.position.y = -this.config.elevator.heightM / 2 + 0.03;
    root.add(interiorGlow);

    const indicatorCanvas = makeTextCanvas(192, 96);
    drawIndicator(indicatorCanvas, '01', false);
    const indicatorTexture = new THREE.CanvasTexture(indicatorCanvas);
    indicatorTexture.colorSpace = THREE.SRGBColorSpace;
    const indicator = new THREE.Mesh(
      new THREE.PlaneGeometry(1.44, 0.72),
      new THREE.MeshBasicMaterial({ map: indicatorTexture, transparent: true, depthWrite: false }),
    );
    indicator.position.set(0, this.config.elevator.heightM / 2 + 0.44, this.config.elevator.depthM / 2 + 0.04);
    root.add(indicator);

    const hit = new THREE.Mesh(
      new THREE.BoxGeometry(this.config.elevator.widthM * 1.35, this.config.elevator.heightM * 1.4, this.config.elevator.depthM * 1.35),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
    );
    hit.userData.carId = id;
    root.add(hit);

    const trailPositions = new Float32Array(TRAIL_POINTS * 3);
    const trailColors = new Float32Array(TRAIL_POINTS * 3);
    for (let index = 0; index < TRAIL_POINTS; index += 1) {
      const strength = index / (TRAIL_POINTS - 1);
      trailColors[index * 3] = 0.1 + strength * 0.25;
      trailColors[index * 3 + 1] = 0.25 + strength * 0.75;
      trailColors[index * 3 + 2] = 0.25 + strength * 0.65;
    }
    const trailGeometry = new THREE.BufferGeometry();
    trailGeometry.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
    trailGeometry.setAttribute('color', new THREE.BufferAttribute(trailColors, 3));
    const trail = new THREE.Group();
    const trailLine = new THREE.Line(trailGeometry, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }));
    trailLine.frustumCulled = false;
    trail.add(trailLine);
    for (const xOffset of [-0.055, 0, 0.055]) {
      const trailPoints = new THREE.Points(
        trailGeometry,
        new THREE.PointsMaterial({ vertexColors: true, size: xOffset === 0 ? 0.13 : 0.085, sizeAttenuation: true, transparent: true, opacity: xOffset === 0 ? 0.95 : 0.58, blending: THREE.AdditiveBlending, depthWrite: false }),
      );
      trailPoints.position.x = xOffset;
      trailPoints.frustumCulled = false;
      trail.add(trailPoints);
    }
    trail.visible = false;
    this.scene.add(trail);

    return { id, root, leftDoor, rightDoor, edgeMaterial, shellMaterial, indicator, indicatorCanvas, indicatorTexture, indicatorValue: '01', hit, trail, trailGeometry, trailPositions, history: [], doorSign, baseX: x, baseZ: z };
  }

  private updateCar(elevator: ElevatorSnapshot, time: number): void {
    const visual = this.cars.get(elevator.id);
    if (!visual) return;
    const visualY = elevator.y + this.config.elevator.heightM / 2;
    visual.root.position.y = visualY;
    const selected = this.selectedId === elevator.id;
    visual.edgeMaterial.color.copy(selected ? PALE : CYAN);
    visual.edgeMaterial.opacity = selected ? 0.96 : 0.56;
    visual.shellMaterial.uniforms.uTime.value = this.reducedMotion ? 0 : time;
    visual.shellMaterial.uniforms.uSelected.value = THREE.MathUtils.lerp(visual.shellMaterial.uniforms.uSelected.value, selected ? 1 : 0, 0.12);
    visual.shellMaterial.uniforms.uDoorOpen.value = elevator.doorOpen;

    const doorEase = easeInOutCubic(elevator.doorOpen);
    visual.leftDoor.position.x = -this.config.elevator.widthM * 0.245 - doorEase * this.config.elevator.widthM * 0.43;
    visual.rightDoor.position.x = this.config.elevator.widthM * 0.245 + doorEase * this.config.elevator.widthM * 0.43;

    const arrow = elevator.direction > 0 ? '↑' : elevator.direction < 0 ? '↓' : '·';
    const indicatorText = `${String(elevator.displayedFloor).padStart(2, '0')} ${arrow}`;
    const indicatorValue = `${indicatorText}:${selected ? 1 : 0}`;
    if (indicatorValue !== visual.indicatorValue) {
      visual.indicatorValue = indicatorValue;
      drawIndicator(visual.indicatorCanvas, indicatorText, selected);
      visual.indicatorTexture.needsUpdate = true;
    }

    visual.history.push(visualY);
    if (visual.history.length > TRAIL_POINTS) visual.history.shift();
    const oldest = visual.history[0] ?? visualY;
    for (let index = 0; index < TRAIL_POINTS; index += 1) {
      const sourceIndex = Math.max(0, visual.history.length - TRAIL_POINTS + index);
      const y = visual.history[sourceIndex] ?? oldest;
      visual.trailPositions[index * 3] = visual.baseX;
      visual.trailPositions[index * 3 + 1] = y;
      visual.trailPositions[index * 3 + 2] = visual.baseZ;
    }
    visual.trailGeometry.attributes.position!.needsUpdate = true;
    const historyExtent = visual.history.length > 1 ? Math.max(...visual.history) - Math.min(...visual.history) : 0;
    visual.trail.visible = this.trailsEnabled && historyExtent > 0.025;
  }

  private loadPersonModel(): void {
    new GLTFLoader().load(
      '/models/person.glb',
      (gltf) => {
        try {
          const idleClip = gltf.animations.find((clip) => clip.name.toLowerCase() === 'idle') ?? gltf.animations[0];
          const walkClip = gltf.animations.find((clip) => clip.name.toLowerCase() === 'walk') ?? gltf.animations[0];
          if (!idleClip || !walkClip) throw new Error('The person model has no animation clips.');
          const idleGeometries = this.bakeAnimation(gltf.scene, idleClip, IDLE_FRAME_COUNT);
          const walkGeometries = this.bakeAnimation(gltf.scene, walkClip, WALK_FRAME_COUNT);

          const bounds = new THREE.Box3().setFromBufferAttribute(idleGeometries[0]!.getAttribute('position') as THREE.BufferAttribute);
          const center = bounds.getCenter(new THREE.Vector3());
          const height = Math.max(0.001, bounds.max.y - bounds.min.y);
          const normalizeScale = 1 / height;
          for (const geometry of [...idleGeometries, ...walkGeometries]) {
            geometry.translate(-center.x, -bounds.min.y, -center.z);
            geometry.scale(normalizeScale, normalizeScale, normalizeScale);
            geometry.computeBoundingSphere();
          }

          this.peopleFrames = {
            idle: idleGeometries.map((geometry) => this.createScannerFrame(geometry)),
            walk: walkGeometries.map((geometry) => this.createScannerFrame(geometry)),
          };
        } catch (error) {
          console.error('Could not prepare the animated scanner people.', error);
        }
      },
      undefined,
      (error) => console.error('Could not load the animated person model.', error),
    );
  }

  private bakeAnimation(root: THREE.Object3D, clip: THREE.AnimationClip, frameCount: number): THREE.BufferGeometry[] {
    const mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(clip).reset().play();
    const geometries: THREE.BufferGeometry[] = [];
    for (let frame = 0; frame < frameCount; frame += 1) {
      mixer.setTime((frame / frameCount) * clip.duration);
      geometries.push(bakeCurrentPose(root));
    }
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    return geometries;
  }

  private createScannerFrame(geometry: THREE.BufferGeometry): ScannerFrame {
    const pointGeometry = new THREE.InstancedBufferGeometry();
    const sourcePositions = geometry.getAttribute('position');
    const pointCount = Math.min(PERSON_VERTEX_SAMPLES, sourcePositions.count);
    const sampledPositions = new Float32Array(pointCount * 3);
    for (let pointIndex = 0; pointIndex < pointCount; pointIndex += 1) {
      const sourceIndex = Math.min(sourcePositions.count - 1, Math.floor((pointIndex / pointCount) * sourcePositions.count));
      sampledPositions[pointIndex * 3] = sourcePositions.getX(sourceIndex);
      sampledPositions[pointIndex * 3 + 1] = sourcePositions.getY(sourceIndex);
      sampledPositions[pointIndex * 3 + 2] = sourcePositions.getZ(sourceIndex);
    }
    pointGeometry.setAttribute('position', new THREE.BufferAttribute(sampledPositions, 3));
    const positions = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PEOPLE * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const scales = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PEOPLE * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const rotations = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PEOPLE), 1).setUsage(THREE.DynamicDrawUsage);
    const colors = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PEOPLE * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const seeds = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PEOPLE), 1).setUsage(THREE.DynamicDrawUsage);
    pointGeometry.setAttribute('aInstancePosition', positions);
    pointGeometry.setAttribute('aInstanceScale', scales);
    pointGeometry.setAttribute('aInstanceRotation', rotations);
    pointGeometry.setAttribute('aInstanceColor', colors);
    pointGeometry.setAttribute('aPersonSeed', seeds);
    pointGeometry.instanceCount = 0;
    geometry.dispose();

    const core = new THREE.Points(pointGeometry, this.peopleCoreMaterial);
    const aura = new THREE.Points(pointGeometry, this.peopleAuraMaterial);
    for (const points of [aura, core]) {
      points.frustumCulled = false;
      this.scene.add(points);
    }
    aura.renderOrder = 4;
    core.renderOrder = 5;
    return { core, aura, geometry: pointGeometry, positions, scales, rotations, colors, seeds };
  }

  private updatePeople(snapshot: SystemSnapshot): void {
    if (!this.peopleFrames) return;
    const allFrames = [...this.peopleFrames.idle, ...this.peopleFrames.walk];
    for (const frame of allFrames) {
      frame.geometry.instanceCount = 0;
    }

    const visible = snapshot.people.slice(0, MAX_PEOPLE);
    const visibleIds = new Set<number>();
    this.peopleCoreMaterial.uniforms.uTime.value = this.reducedMotion ? snapshot.time * 0.18 : snapshot.time;
    this.peopleAuraMaterial.uniforms.uTime.value = this.reducedMotion ? snapshot.time * 0.12 : snapshot.time;
    for (const person of visible) {
      visibleIds.add(person.id);
      const walking = person.state === 'walking' || person.state === 'approaching' || person.state === 'boarding' || person.state === 'exiting' || person.state === 'leaving';
      const frames = walking ? this.peopleFrames.walk : this.peopleFrames.idle;
      const animationVariation = 0.82 + personHash(person.id, 11) * 0.38;
      const playbackRate = (walking ? 12 : 1.15) * animationVariation;
      const frameIndex = Math.floor(snapshot.time * playbackRate + personHash(person.id, 12) * frames.length) % frames.length;
      const frame = frames[frameIndex]!;
      const instanceIndex = frame.geometry.instanceCount;
      frame.geometry.instanceCount += 1;

      const previous = this.previousPersonPositions.get(person.id);
      let heading = this.personHeadings.get(person.id) ?? person.id * 0.91;
      if (walking && previous) {
        const deltaX = person.position.x - previous.x;
        const deltaZ = person.position.z - previous.z;
        if (deltaX * deltaX + deltaZ * deltaZ > 0.000001) heading = Math.atan2(deltaX, deltaZ);
      }
      if (previous) previous.set(person.position.x, person.position.y, person.position.z);
      else this.previousPersonPositions.set(person.id, new THREE.Vector3(person.position.x, person.position.y, person.position.z));

      const appearance = person.state === 'spawning' ? 0.3 : 1;
      const transitionScale = person.state === 'boarding' || person.state === 'exiting' ? 1.03 : 1;
      const width = THREE.MathUtils.lerp(0.54, 0.75, personHash(person.id, 21));
      const height = THREE.MathUtils.lerp(0.86, 1.06, personHash(person.id, 22));
      const depth = THREE.MathUtils.lerp(0.46, 0.63, personHash(person.id, 23));
      const position = new THREE.Vector3(person.position.x, person.position.y, person.position.z);

      if (person.state === 'waiting') {
        const phase = snapshot.time * THREE.MathUtils.lerp(0.34, 0.62, personHash(person.id, 25)) + personHash(person.id, 26) * Math.PI * 2;
        const motionScale = this.reducedMotion ? 0.28 : 1;
        position.x += (personHash(person.id, 27) - 0.5) * 0.18 + Math.sin(phase) * 0.018 * motionScale;
        position.z += (personHash(person.id, 28) - 0.5) * 0.1 + Math.cos(phase * 0.71) * 0.012 * motionScale;
        const facing = position.z >= 0 ? 0 : Math.PI;
        heading = facing + (personHash(person.id, 29) - 0.5) * 0.78 + Math.sin(phase * 0.42) * 0.12 * motionScale;
      } else if (person.state === 'riding' && person.occupiedCar) {
        const car = snapshot.elevators.find((candidate) => candidate.id === person.occupiedCar);
        if (car) {
          const phase = snapshot.time * THREE.MathUtils.lerp(0.3, 0.52, personHash(person.id, 30)) + person.id;
          const motionScale = this.reducedMotion ? 0.25 : 1;
          position.x += (personHash(person.id, 31) - 0.5) * 0.15 + Math.sin(phase) * 0.01 * motionScale;
          position.z += (personHash(person.id, 32) - 0.5) * 0.13 + Math.cos(phase * 0.83) * 0.009 * motionScale;
          position.x = THREE.MathUtils.clamp(position.x, car.x - this.config.elevator.widthM * 0.34, car.x + this.config.elevator.widthM * 0.34);
          position.z = THREE.MathUtils.clamp(position.z, car.z - this.config.elevator.depthM * 0.34, car.z + this.config.elevator.depthM * 0.34);
          heading = (car.doorSign > 0 ? 0 : Math.PI)
            + (personHash(person.id, 33) - 0.5) * 1.05
            + Math.sin(phase * 0.39) * 0.1 * motionScale;
        }
      }
      this.personHeadings.set(person.id, heading);

      const pulse = 1 + Math.sin(snapshot.time * 3.4 + person.id * 1.731) * (this.reducedMotion ? 0.002 : 0.009);
      frame.positions.setXYZ(instanceIndex, position.x, position.y, position.z);
      frame.scales.setXYZ(
        instanceIndex,
        width * appearance * transitionScale * pulse,
        height * appearance * transitionScale,
        depth * appearance * transitionScale * pulse,
      );
      frame.rotations.setX(instanceIndex, heading);
      const color = person.state === 'waiting' || person.state === 'walking'
        ? THERMAL_RED
        : person.state === 'approaching' || person.state === 'boarding'
          ? THERMAL_HOT
          : person.state === 'exiting' || person.state === 'leaving'
            ? MAGENTA
            : THERMAL_RIDING;
      frame.colors.setXYZ(instanceIndex, color.r, color.g, color.b);
      frame.seeds.setX(instanceIndex, person.id + personHash(person.id, 41));
    }

    for (const id of this.previousPersonPositions.keys()) {
      if (!visibleIds.has(id)) {
        this.previousPersonPositions.delete(id);
        this.personHeadings.delete(id);
      }
    }
    for (const frame of allFrames) {
      frame.positions.needsUpdate = true;
      frame.scales.needsUpdate = true;
      frame.rotations.needsUpdate = true;
      frame.colors.needsUpdate = true;
      frame.seeds.needsUpdate = true;
    }
  }

  private updateCalls(snapshot: SystemSnapshot): void {
    const dummy = new THREE.Object3D();
    const calls = snapshot.hallCalls.slice(0, MAX_CALLS);
    this.callMesh.count = calls.length;
    calls.forEach((call, index) => {
      const age = snapshot.time - call.createdAt;
      const pulse = 0.85 + Math.sin(snapshot.time * 3.2 + call.floor) * 0.18;
      // Hall calls always occupy one stable lane beside the floor numbers. Direction
      // is encoded in depth and rotation, never by swapping sides of the bank.
      dummy.position.set(-4.18, (call.floor - 1) * this.config.floorHeightM + 0.16, call.direction * 0.24);
      dummy.scale.setScalar(pulse * (1 + Math.min(0.9, call.waitingCount * 0.08)));
      dummy.rotation.set(call.direction > 0 ? Math.PI / 4 : -Math.PI / 4, snapshot.time, Math.PI / 4);
      dummy.updateMatrix();
      this.callMesh.setMatrixAt(index, dummy.matrix);
      this.callMesh.setColorAt(index, age > 45 ? AMBER : CYAN);
    });
    this.callMesh.instanceMatrix.needsUpdate = true;
    if (this.callMesh.instanceColor) this.callMesh.instanceColor.needsUpdate = true;
  }

  private updateRoute(snapshot: SystemSnapshot): void {
    if (!this.selectedId) {
      this.routeLine.visible = false;
      this.routeStopMesh.visible = false;
      this.routeStopMesh.count = 0;
      return;
    }
    const car = snapshot.elevators.find((candidate) => candidate.id === this.selectedId);
    if (!car || car.route.length === 0) {
      this.routeLine.visible = false;
      this.routeStopMesh.visible = false;
      this.routeStopMesh.count = 0;
      return;
    }
    const route = [car.exactFloor, ...car.route];
    for (let index = 0; index < route.length; index += 1) {
      this.routePositions[index * 3] = car.x;
      this.routePositions[index * 3 + 1] = index === 0
        ? car.y + this.config.elevator.heightM / 2
        : ((route[index] ?? 1) - 1) * this.config.floorHeightM + this.config.elevator.heightM / 2;
      this.routePositions[index * 3 + 2] = car.z;
    }
    this.routeLine.geometry.setDrawRange(0, route.length);
    this.routeLine.geometry.attributes.position!.needsUpdate = true;
    this.routeLine.visible = true;

    const stopDummy = new THREE.Object3D();
    const stops = car.route.slice(0, this.config.floors);
    this.routeStopMesh.count = stops.length;
    stops.forEach((floor, index) => {
      const pulse = 1 + Math.sin(snapshot.time * 4.4 + floor * 0.71) * (this.reducedMotion ? 0.025 : 0.12);
      const committed = floor === car.committedStop || (car.committedStop === null && index === 0);
      const scale = pulse * (committed ? 1.38 : 1);
      stopDummy.position.set(car.x, (floor - 1) * this.config.floorHeightM + this.config.elevator.heightM / 2, car.z);
      stopDummy.scale.setScalar(scale);
      stopDummy.rotation.set(Math.PI / 4, snapshot.time * 0.7 + index, Math.PI / 4);
      stopDummy.updateMatrix();
      this.routeStopMesh.setMatrixAt(index, stopDummy.matrix);
    });
    this.routeStopMesh.instanceMatrix.needsUpdate = true;
    this.routeStopMesh.visible = stops.length > 0;
  }

  private startCameraTransition(position: THREE.Vector3, target: THREE.Vector3, duration: number): void {
    this.transition = {
      fromPosition: this.camera.position.clone(),
      fromTarget: this.controls.target.clone(),
      toPosition: position.clone(),
      toTarget: target.clone(),
      elapsed: 0,
      duration,
    };
    this.controls.enabled = false;
  }

  private updateCamera(snapshot: SystemSnapshot, dt: number): void {
    if (this.transition) {
      if (this.followId) {
        const followedCar = snapshot.elevators.find((candidate) => candidate.id === this.followId);
        if (followedCar) {
          const liveTarget = new THREE.Vector3(
            followedCar.x,
            followedCar.y + this.config.elevator.heightM / 2 + 0.2,
            followedCar.z,
          );
          this.transition.toPosition.add(liveTarget.clone().sub(this.transition.toTarget));
          this.transition.toTarget.copy(liveTarget);
        }
      }
      this.transition.elapsed += dt;
      const t = easeInOutCubic(this.transition.elapsed / this.transition.duration);
      this.camera.position.lerpVectors(this.transition.fromPosition, this.transition.toPosition, t);
      this.controls.target.lerpVectors(this.transition.fromTarget, this.transition.toTarget, t);
      if (this.transition.elapsed >= this.transition.duration) {
        this.camera.position.copy(this.transition.toPosition);
        this.controls.target.copy(this.transition.toTarget);
        if (this.followId) this.lastFollowPosition = this.transition.toTarget.clone();
        this.transition = null;
        this.controls.enabled = true;
      }
      return;
    }
    if (!this.followId) return;
    const car = snapshot.elevators.find((candidate) => candidate.id === this.followId);
    if (!car) return;
    const next = new THREE.Vector3(car.x, car.y + this.config.elevator.heightM / 2 + 0.2, car.z);
    if (this.lastFollowPosition) {
      const delta = next.clone().sub(this.lastFollowPosition);
      this.camera.position.add(delta);
      this.controls.target.add(delta);
    }
    this.lastFollowPosition = next;
  }

  private bindEvents(): void {
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', (event) => {
      this.pointerDown = { x: event.clientX, y: event.clientY };
    });
    canvas.addEventListener('pointerup', (event) => {
      if (!this.pointerDown) return;
      const moved = Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y) > 5;
      this.pointerDown = null;
      if (moved) return;
      const rect = canvas.getBoundingClientRect();
      this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const hits = this.raycaster.intersectObjects([...this.cars.values()].map((car) => car.hit), false);
      const id = hits[0]?.object.userData.carId as string | undefined;
      if (id) this.selectCarById(id);
      else if (this.selectedId || this.followId) this.showOverview();
    });
    window.addEventListener('resize', () => this.resize());
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.options.onWebGLFailure(true);
    });
    canvas.addEventListener('webglcontextrestored', () => this.options.onWebGLFailure(false));
  }

  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.reducedMotion ? 1.25 : 1.8));
    const pixelRatio = this.renderer.getPixelRatio();
    this.peopleCoreMaterial.uniforms.uPixelRatio.value = pixelRatio;
    this.peopleAuraMaterial.uniforms.uPixelRatio.value = pixelRatio;
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
  }
}
