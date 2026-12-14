import * as THREE from 'three';

export interface ShellMaterial extends THREE.ShaderMaterial {
  uniforms: {
    uTime: { value: number };
    uSelected: { value: number };
    uDoorOpen: { value: number };
  };
}

export interface ScannerMaterial extends THREE.ShaderMaterial {
  uniforms: {
    uTime: { value: number };
    uOpacity: { value: number };
    uAura: { value: number };
    uPixelRatio: { value: number };
  };
}

export function createShellMaterial(): ShellMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uSelected: { value: 0 },
      uDoorOpen: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vWorld;
      varying vec3 vView;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vView = normalize(cameraPosition - world.xyz);
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uSelected;
      uniform float uDoorOpen;
      varying vec3 vNormal;
      varying vec3 vWorld;
      varying vec3 vView;
      void main() {
        float fresnel = pow(1.0 - abs(dot(normalize(vNormal), normalize(vView))), 2.35);
        float scan = 0.5 + 0.5 * sin(vWorld.y * 18.0 - uTime * 2.0);
        float bands = smoothstep(0.76, 1.0, scan) * 0.06;
        float inner = 0.025 + uDoorOpen * 0.014;
        vec3 base = mix(vec3(0.05, 0.55, 0.52), vec3(0.55, 1.0, 0.93), uSelected);
        float alpha = inner + fresnel * (0.12 + uSelected * 0.19) + bands;
        gl_FragColor = vec4(base, alpha);
      }
    `,
  }) as ShellMaterial;
}

export function createScannerMaterial(opacity: number, aura = 0): ScannerMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: opacity },
      uAura: { value: aura },
      uPixelRatio: { value: Math.min(window.devicePixelRatio, 1.8) },
    },
    vertexShader: /* glsl */ `
      attribute vec3 aInstancePosition;
      attribute vec3 aInstanceScale;
      attribute vec3 aInstanceColor;
      attribute float aInstanceRotation;
      attribute float aPersonSeed;

      varying vec3 vColor;
      varying float vPulse;
      varying float vCaptured;
      uniform float uTime;
      uniform float uAura;
      uniform float uPixelRatio;

      float hash11(float value) {
        return fract(sin(value * 127.1) * 43758.5453123);
      }

      void main() {
        float seedA = hash11(aPersonSeed + 1.7);
        float seedB = hash11(aPersonSeed + 9.2);
        float seedC = hash11(aPersonSeed + 23.6);
        float phase = seedA * 6.2831853;

        vec3 scannerPosition = position;
        float bodyHeight = clamp(scannerPosition.y, 0.0, 1.0);
        float torsoProfile = smoothstep(0.24, 0.5, bodyHeight) * (1.0 - smoothstep(0.73, 0.93, bodyHeight));
        float shoulderShape = 1.0 + torsoProfile * mix(-0.12, 0.18, seedB);
        scannerPosition.x *= shoulderShape;
        scannerPosition *= aInstanceScale;

        // Each scan has its own imperfect calibration and temporal drift. The
        // displacement is deliberately strongest at the silhouette and never
        // changes the person's planted floor position.
        float drift = sin(uTime * mix(1.2, 2.4, seedB) + phase + scannerPosition.y * 15.0);
        float chatter = sin(uTime * mix(4.4, 7.2, seedC) + phase * 2.0 + scannerPosition.x * 34.0);
        scannerPosition.x += (drift * 0.008 + chatter * 0.003) * (1.0 + uAura * 1.8) * bodyHeight;
        scannerPosition.z += sin(uTime * 1.7 + phase + scannerPosition.y * 19.0) * 0.006 * (1.0 + uAura) * bodyHeight;
        scannerPosition.y += abs(chatter) * 0.0025 * (1.0 + uAura) * bodyHeight;

        float cosine = cos(aInstanceRotation);
        float sine = sin(aInstanceRotation);
        scannerPosition.xz = mat2(cosine, -sine, sine, cosine) * scannerPosition.xz;
        scannerPosition += aInstancePosition;

        vec4 world = modelMatrix * vec4(scannerPosition, 1.0);
        vec4 viewPosition = viewMatrix * world;
        vColor = aInstanceColor;
        vPulse = drift;

        // Hide individual vertices in changing, person-specific capture
        // epochs. This is actual point geometry rather than a perforated skin.
        float epoch = floor(uTime * mix(2.0, 3.6, seedA));
        float vertexKey = dot(position, vec3(91.7, 157.3, 63.1));
        float capture = hash11(vertexKey + aPersonSeed * 19.17 + epoch * 7.13);
        float threshold = mix(0.18, 0.38, seedC) + uAura * 0.12;
        vCaptured = step(threshold, capture);

        float distanceScale = 90.0 / max(1.0, -viewPosition.z);
        float personPointSize = mix(1.8, 2.6, seedB) * (1.0 + uAura * 0.72);
        gl_PointSize = clamp(personPointSize * uPixelRatio * distanceScale, 0.0, mix(5.8, 7.0, uAura)) * vCaptured;
        gl_Position = projectionMatrix * viewPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      uniform float uAura;
      varying vec3 vColor;
      varying float vPulse;
      varying float vCaptured;

      float hash(vec3 p) {
        p = fract(p * 0.3183099 + vec3(.1, .7, .3));
        p *= 17.0;
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
      }

      void main() {
        if (vCaptured < 0.5) discard;
        vec2 point = gl_PointCoord - 0.5;
        float radius = length(point);
        if (radius > 0.5) discard;
        float particle = 1.0 - smoothstep(mix(0.12, 0.02, uAura), 0.5, radius);
        float captureEpoch = floor(uTime * mix(3.1, 1.8, uAura));
        float flicker = 0.68 + 0.32 * hash(vec3(floor(gl_FragCoord.xy * 0.5), captureEpoch));
        float shimmer = 0.82 + 0.18 * sin(uTime * 2.7 + vPulse * 2.2);
        float energy = (0.58 + particle * 0.22 + vPulse * 0.06) * shimmer;
        float alpha = uOpacity * energy * particle * flicker * mix(1.0, 0.58, uAura);
        vec3 thermal = mix(vColor * 0.7, vColor * 1.55 + vec3(0.18, 0.045, 0.0), particle * 0.4 + flicker * 0.12);
        gl_FragColor = vec4(thermal, clamp(alpha, 0.0, 0.9));
      }
    `,
  }) as ScannerMaterial;
}
