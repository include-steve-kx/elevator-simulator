# Vertical Transit — Elevator Simulator

An interactive six-car, fifteen-floor elevator traffic simulation rendered with Three.js. The project combines a deterministic domain model with an abstract wireframe visualization: there is no building shell, only cars, rails, people, calls, routes, floor datum, and live system telemetry.

## Run it

Requirements: Node.js 20 or newer and npm.

```bash
npm install
npm run dev
```

Open the URL printed by Vite. Create a production build with `npm run build` and serve it locally with `npm run preview`.

## Controls

- Drag to orbit, scroll or pinch to zoom.
- Click an elevator or press `1`–`6` to follow cars A–F.
- Click empty scene space, press `Escape`, or use **Overview** to release the camera. Overview preserves the current orbit angle and pulls back just far enough to frame the full bank.
- Press `Space` to pause or resume when focus is not inside a form control.
- Use the bottom bar to select simulation speed and traffic profile.
- Use the bottom-left bank map for a top-down read of every car's floor, motion, and occupancy; select a car from the map or collapse it with the `− / +` control.
- Open **Parameters** to change live arrival rate, stage equipment settings for restart, inject a passenger, or toggle bloom and trails. Motion trails are the cyan dotted wakes that persist briefly behind moving cars; they are separate from the selected car's amber future-route line.

The selected car's amber route line carries a live marker centered directly on the path at every scheduled stop. The markers are rebuilt from each simulation snapshot, so dispatch additions, removals, and reassignment are reflected without stale waypoints. Hall-call markers occupy one fixed lane immediately beside the floor-number column; depth and orientation distinguish up from down without moving the marker across the scene.

## Model

The simulation advances at a fixed 60 Hz with a seeded pseudo-random generator. Rendering consumes immutable snapshots and cannot modify traffic behavior.

- Fifteen floors, 3.5 meters apart.
- Six cars in one coordinated bank, with three facing three.
- Eight-person default capacity, 1.6 m/s maximum speed, 1.0 m/s² acceleration, and 1.2 m/s³ jerk.
- Seven-segment jerk-limited S-curve travel with automatically shortened profiles for short trips.
- Conventional up/down hall calls, in-car destination calls, directional collective routing, continuously evaluated group assignment, capacity bypass, and idle distribution.
- Poisson-like seeded arrivals in batches of one to four, with balanced, morning, evening, and interfloor traffic patterns.
- Deterministic queue slots, doorway headway, exit-before-entry sequencing, and back-to-front car slots.

These parameters are plausible inputs for a visualization, not a certified elevator control or life-safety model.

## Architecture

- `src/simulation` contains all state, routing, motion, traffic, passenger, door, and metric logic.
- `src/visualization` owns Three.js objects, custom shaders, postprocessing, picking, trails, labels, and camera behavior.
- `src/ui` owns the DOM controls and telemetry.
- `tests` covers motion limits, determinism, capacity, traffic profiles, stress behavior, and browser interactions.

People use Quaternius's CC0 **Animated Human Low Poly** rig rather than generated primitives. The retained Idle and Walk skeletal clips are baked into sampled pose frames, then rendered as instanced GPU point clouds rather than triangle skins. Each person has a stable body profile, particle density, scan rhythm, motion phase, and stance; time-varying vertex dropout and displacement leave incomplete patches in every volumetric capture. Waiting passengers shift weight and vary their orientation, while riders use bounded, irregular offsets and subtly changing door-facing poses instead of rigid rows. Asset provenance is recorded in `public/models/PERSON_MODEL_LICENSE.md`.

Elevator cars expose cage posts, perimeter beams, rear bracing, door framing, and side-wall handrails beneath their translucent shell. The oversized floor-and-direction display is intentionally legible from the overview camera; decorative roof pulleys, cable drops, and guide cubes are omitted.

## Verification

```bash
npm run typecheck
npm test
npm run test:coverage
npm run build
npx playwright install
npm run test:e2e
```

## Deliberate non-goals

The model does not implement fire service, emergency evacuation, equipment failures, destination-dispatch keypads, counterweights, cable dynamics, energy calculations, or code-certified safety behavior.
