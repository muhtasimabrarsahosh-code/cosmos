// components/Globe.tsx
"use client";

import { useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";
import type { ContentItem } from "@/lib/feeds/types";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** One node on the globe. The id is stable, so it can map to content later. */
export type GlobeNode = {
  id: number;
  position: THREE.Vector3;
  /** Diameter in CSS pixels (before the responsive scale is applied). */
  size: number;
  /** 0 to 1. */
  brightness: number;
  /** Highlighted nodes get a soft white halo. */
  isHighlight: boolean;
};

export type GlobeLayout = {
  nodes: GlobeNode[];
  /** Pairs of node indices joined by a line. */
  edges: [number, number][];
  /** Item id for each node, in node order. Empty in decorative mode. */
  itemIds: string[];
};

export type GlobeProps = {
    /**
   * Content items to show as nodes, one node per item, capped at MAX_ITEM_NODES.
   * Positions come from each item's id. `undefined` keeps the decorative globe.
   * An empty array renders zero nodes.
   */
  items?: ContentItem[];
  /** Extra classes for the outer container (controls size and placement). */
  className?: string;
  /** Number of nodes on the sphere (clamped to 2 to 200). */
  nodeCount?: number;
  /** Changes the layout. The same seed always gives the same layout. */
  seed?: number;
  /** Maximum distance (on a unit sphere) for two nodes to connect. */
  connectionDistance?: number;
  /** Maximum connections considered per node. */
  maxConnectionsPerNode?: number;
  /** Chance (0 to 1) that a candidate connection is kept. Lower is sparser. */
  connectionChance?: number;
  /** Chance (0 to 1) that a kept connection carries an animated pulse. */
  pulseChance?: number;
  /** Whether the globe turns slowly when nobody is interacting with it. */
  autoRotate?: boolean;
  /** Idle rotation speed in radians per second. */
  autoRotateSpeed?: number;
  /** Show the thin connecting lines. */
  showConnections?: boolean;
  /** Show the faint outer glow. */
  showGlow?: boolean;
};

type LayoutOptions = {
  nodeCount: number;
  seed: number;
  connectionDistance: number;
  maxConnectionsPerNode: number;
  connectionChance: number;
  pulseChance: number;
  /**
   * true: one node per entry in itemIds (zero nodes if itemIds is empty).
   * false: decorative golden-spiral nodes, used when `items` was not supplied.
   */
  contentMode: boolean;
  /** Item ids in order, already capped at MAX_ITEM_NODES. Used only in content mode. */
  itemIds: string[];
};

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

const DEFAULTS = {
  nodeCount: 120,
  seed: 7,
  connectionDistance: 0.45,
  maxConnectionsPerNode: 3,
  connectionChance: 0.5,
  pulseChance: 0.35,
  autoRotateSpeed: 0.09,
};
/** Upper limit on content nodes, so large feeds stay fast to render. */
const MAX_ITEM_NODES = 200;

const SPHERE_RADIUS = 1;
// The occluder sits just inside the node layer. It hides the far side and
// is the same colour as the background, so it isn't visible on its own.
const OCCLUDER_RADIUS = 0.985;
const BACKGROUND_COLOR = "#000000";
const EDGE_SEGMENTS = 8; // smoothness of each connecting line

const CAMERA_Z = 3.2;
const CAMERA_FOV = 40;
const CAMERA_NEAR = 0.1;
const CAMERA_FAR = 20;

// Node sizes (CSS pixels before scaling) and brightness levels.
const SIZE_SMALL = 2.4;
const SIZE_MEDIUM = 3.8;
const SIZE_HIGHLIGHT = 6.5;

// Connecting lines: visible even without pulses, and thin.
const LINE_OPACITY = 0.3;
const PULSE_SPEEDS = [0.07, 0.12, 0.19]; // cycles per second
const PULSE_BRIGHTNESS = [0.7, 0.85, 1.0]; // peak contribution of a pulse
const PULSE_WIDTH_SQ = 0.012; // squared width of the bright pulse core
const PULSE_GLOW_WIDTH_SQ = 0.05; // squared width of the broader, softer glow
const PULSE_GLOW_STRENGTH = 0.35; // how much of the peak the soft glow adds

const GLOW_OPACITY = 0.2;
const GLOW_PLANE_Z = -0.3; // behind the globe, so the occluder hides its centre

const DRAG_SENSITIVITY = 0.0075; // radians per pixel of drag
const VELOCITY_SMOOTHING = 0.5; // 0 to 1, higher reacts faster to the drag
const MAX_VELOCITY = 0.12; // radians per 60 fps frame, caps very fast flicks
const INERTIA_FRICTION = 0.93; // speed kept per 60 fps frame
const RELEASE_TIMEOUT_MS = 90; // if the pointer rested this long, no inertia
const IDLE_VELOCITY_THRESHOLD = 0.0005;
const IDLE_BLEND_RATE = 1.5; // how quickly idle spin fades in or out
const MAX_FRAME_DELTA = 0.1; // seconds, prevents jumps after a tab was hidden
const KEY_STEP = 0.1; // radians per arrow key press
const INITIAL_TILT = 0.3; // radians, a gentle starting angle

// Silhouette of the occluder, measured on the glow plane. The glow starts
// exactly at the globe's edge whatever the screen size.
const PLANE_DISTANCE = CAMERA_Z - GLOW_PLANE_Z;
const OCCLUDER_EDGE =
  PLANE_DISTANCE *
  (OCCLUDER_RADIUS / Math.sqrt(CAMERA_Z * CAMERA_Z - OCCLUDER_RADIUS * OCCLUDER_RADIUS));
const GLOW_PLANE_SIZE = OCCLUDER_EDGE * 3.2;

/* Shared axes and scratch objects. They are never returned or stored, so
   reusing them across calls is safe and avoids per-frame allocations. */
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const scratchAxis = new THREE.Vector3();
const scratchStep = new THREE.Vector3();
const scratchDelta = new THREE.Quaternion();

/* ------------------------------------------------------------------ */
/* Shaders                                                             */
/* ------------------------------------------------------------------ */

// Nodes: shaded by how directly they face the camera. Rear nodes fade out,
// and front nodes stay the brightest.
const POINT_VERTEX = /* glsl */ `
  attribute float aSize;
  attribute float aBrightness;
  attribute float aHalo;
  uniform float uPixelRatio;
  uniform float uViewScale;
  varying float vAlpha;
  varying float vHalo;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vec3 toCamera = normalize(cameraPosition - world.xyz);
    float facing = dot(normalize(world.xyz), toCamera);

    // Rear nodes are hidden; front nodes are the brightest and largest.
    float front = smoothstep(0.0, 0.2, facing);
    float depth = smoothstep(-0.2, 0.9, facing);

    vAlpha = clamp(aBrightness * front * mix(0.45, 1.0, depth), 0.0, 1.0);
    vHalo = aHalo * front * mix(0.5, 1.0, depth);
    gl_PointSize = aSize * 4.0 * uPixelRatio;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const POINT_FRAGMENT = /* glsl */ `
  varying float vAlpha;
  varying float vHalo;

  void main() {
    vec2 p = gl_PointCoord - vec2(0.5);
    float d = length(p) * 2.0; // 0 at the centre, 1 at the edge of the sprite

    float core = 1.0 - smoothstep(0.55, 0.9, d); // crisp solid dot
    // Soft white halo, only on highlighted nodes.
    float halo = pow(1.0 - clamp(d, 0.0, 1.0), 2.5) * 0.45 * vHalo;

    float alpha = clamp((core + halo) * vAlpha, 0.0, 1.0);
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(vec3(1.0), alpha);
  }
`;

// Connecting lines with travelling pulses. Each vertex knows its position along
// its edge (aT) and the pulse settings for that edge (aPulse = speed, phase, brightness).
const LINE_VERTEX = /* glsl */ `
  attribute float aT;
  attribute vec3 aPulse;
  varying float vT;
  varying vec3 vPulse;
  varying float vFacing;

  void main() {
    vT = aT;
    vPulse = aPulse;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vec3 toCamera = normalize(cameraPosition - world.xyz);
    vFacing = dot(normalize(world.xyz), toCamera);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const LINE_FRAGMENT = /* glsl */ `
  uniform float uOpacity;
  uniform float uTime;
  uniform float uPulseStrength;
  uniform float uPulseWidthSq;
  uniform float uPulseGlowWidthSq;
  uniform float uPulseGlowStrength;
  varying float vT;
  varying vec3 vPulse;
  varying float vFacing;

  void main() {
    // Fade toward the limb so lines never show through from the far side.
    float fade = smoothstep(0.02, 0.25, vFacing);

    // The pulse head moves from one end of the edge to the other, then restarts.
    float head = mix(-0.15, 1.15, fract(uTime * vPulse.x + vPulse.y));
    float d = vT - head;
    float dSq = d * d;

    // Bright narrow core plus a broader, dimmer glow around it.
    float core = exp(-dSq / uPulseWidthSq);
    float glow = exp(-dSq / uPulseGlowWidthSq) * uPulseGlowStrength;
    float pulse = (core + glow) * vPulse.z * uPulseStrength;

    float alpha = clamp((uOpacity + pulse) * fade, 0.0, 1.0);
    if (alpha < 0.002) discard;
    gl_FragColor = vec4(vec3(1.0), alpha);
  }
`;

// Outer glow: a flat plane behind the globe. Its centre is hidden by the
// occluder, so only the soft rim is visible.
const GLOW_VERTEX = /* glsl */ `
  varying vec2 vP;

  void main() {
    vP = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const GLOW_FRAGMENT = /* glsl */ `
  uniform float uEdge;
  uniform float uOpacity;
  varying vec2 vP;

  void main() {
    float r = length(vP) / uEdge; // 1.0 at the globe's edge
    float alpha = exp(-max(r - 1.0, 0.0) * 7.0) * uOpacity;
    if (alpha < 0.002) discard;
    gl_FragColor = vec4(vec3(1.0), alpha);
  }
`;
/* ------------------------------------------------------------------ */
/* Stable hashing (client-safe, no node:crypto)                        */
/* ------------------------------------------------------------------ */

function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function stableUnitPair(id: string): [number, number] {
  const a = hashString(`pos-a:${id}`) / 4294967296;
  const b = hashString(`pos-b:${id}`) / 4294967296;
  return [a, b];
}

function stablePositionForId(id: string): THREE.Vector3 {
  const [u, v] = stableUnitPair(id);
  const z = 1 - 2 * u;
  const theta = 2 * Math.PI * v;
  const ring = Math.sqrt(Math.max(0, 1 - z * z));

  return new THREE.Vector3(
    Math.cos(theta) * ring,
    z,
    Math.sin(theta) * ring
  ).multiplyScalar(SPHERE_RADIUS);
}
/* ------------------------------------------------------------------ */
/* Layout (pure data, no React)                                        */
/* ------------------------------------------------------------------ */

/** Small seeded random generator (mulberry32), so layouts are repeatable. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds node positions, sizes, and connections. Exported for future content mapping. */

export function createGlobeLayout(options: LayoutOptions): GlobeLayout {
  const random = createRandom(options.seed);
  const nodes: GlobeNode[] = [];
  const itemIds: string[] = [];

  if (options.contentMode) {
    // One node per item, or zero nodes for an empty list.
    const ids = options.itemIds.slice(0, MAX_ITEM_NODES);

    ids.forEach((id, index) => {
      const position = stablePositionForId(id);
      const [, highlightRoll] = stableUnitPair(`style:${id}`);
      const isHighlight = highlightRoll < 0.06;
      const size = isHighlight ? SIZE_HIGHLIGHT : SIZE_MEDIUM;
      const brightness = isHighlight ? 1 : 0.85;

      nodes.push({ id: index, position, size, brightness, isHighlight });
      itemIds.push(id);
    });
  } else {
    // Original decorative golden-spiral layout.
    const nodeCount = Math.max(2, Math.min(200, Math.round(options.nodeCount)));
    const golden = Math.PI * (3 - Math.sqrt(5));

    for (let i = 0; i < nodeCount; i++) {
      const y = 1 - (i / (nodeCount - 1)) * 2;
      const ring = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = golden * i + (random() - 0.5) * 0.25;

      const position = new THREE.Vector3(
        Math.cos(theta) * ring,
        y,
        Math.sin(theta) * ring
      ).multiplyScalar(SPHERE_RADIUS);

      const roll = random();
      const isHighlight = roll < 0.06;
      const isMedium = !isHighlight && roll < 0.25;

      const size = isHighlight ? SIZE_HIGHLIGHT : isMedium ? SIZE_MEDIUM : SIZE_SMALL;
      const brightness = isHighlight
        ? 1
        : isMedium
          ? 0.85 + random() * 0.15
          : 0.6 + random() * 0.3;

      nodes.push({ id: i, position, size, brightness, isHighlight });
    }
  }

  // Original connection-generation logic.
  const edges: [number, number][] = [];
  const seen = new Set<string>();

  nodes.forEach((a, i) => {
    const nearest = nodes
      .map((b, j) => ({ j, distance: a.position.distanceTo(b.position) }))
      .filter(({ j, distance }) => j !== i && distance <= options.connectionDistance)
      .sort((x, y) => x.distance - y.distance)
      .slice(0, options.maxConnectionsPerNode);

    for (const { j } of nearest) {
      const key = i < j ? `${i}-${j}` : `${j}-${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (random() < options.connectionChance) {
        edges.push([i, j]);
      }
    }
  });

  return { nodes, edges, itemIds };
}


/** Turns the layout into GPU buffers. Called once per layout. */
function buildGeometries(layout: GlobeLayout, pulseChance: number, seed: number) {
  const { nodes, edges } = layout;

  const positions = new Float32Array(nodes.length * 3);
  const sizes = new Float32Array(nodes.length);
  const brightness = new Float32Array(nodes.length);
  const halo = new Float32Array(nodes.length);

  nodes.forEach((node, i) => {
    positions[i * 3] = node.position.x;
    positions[i * 3 + 1] = node.position.y;
    positions[i * 3 + 2] = node.position.z;
    sizes[i] = node.size;
    brightness[i] = node.brightness;
    halo[i] = node.isHighlight ? 1 : 0;
  });

  const pointGeometry = new THREE.BufferGeometry();
  pointGeometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  pointGeometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  pointGeometry.setAttribute("aBrightness", new THREE.BufferAttribute(brightness, 1));
  pointGeometry.setAttribute("aHalo", new THREE.BufferAttribute(halo, 1));

  // Lines follow the sphere's surface, so they sit on the front face only.
  // Each vertex also carries its position along the edge and the edge's pulse settings.
  const linePoints: number[] = [];
  const lineT: number[] = [];
  const linePulse: number[] = [];
  const random = createRandom(seed + 101);
  const from = new THREE.Vector3();
  const to = new THREE.Vector3();
  const previous = new THREE.Vector3();
  const current = new THREE.Vector3();

  for (const [i, j] of edges) {
    from.copy(nodes[i].position).normalize();
    to.copy(nodes[j].position).normalize();

    // Decide once per edge whether it carries a pulse, and which kind.
    let pulseSpeed = 0;
    let pulsePhase = 0;
    let pulseBrightness = 0;
    if (random() < pulseChance) {
      pulseSpeed = PULSE_SPEEDS[Math.floor(random() * PULSE_SPEEDS.length)];
      pulsePhase = random();
      pulseBrightness = PULSE_BRIGHTNESS[Math.floor(random() * PULSE_BRIGHTNESS.length)];
    }

    previous.copy(from).multiplyScalar(SPHERE_RADIUS);
    for (let s = 1; s <= EDGE_SEGMENTS; s++) {
      current.copy(from).lerp(to, s / EDGE_SEGMENTS).normalize().multiplyScalar(SPHERE_RADIUS);
      linePoints.push(previous.x, previous.y, previous.z, current.x, current.y, current.z);
      lineT.push((s - 1) / EDGE_SEGMENTS, s / EDGE_SEGMENTS);
      linePulse.push(
        pulseSpeed, pulsePhase, pulseBrightness,
        pulseSpeed, pulsePhase, pulseBrightness
      );
      previous.copy(current);
    }
  }

  const edgeGeometry = new THREE.BufferGeometry();
  edgeGeometry.setAttribute("position", new THREE.Float32BufferAttribute(linePoints, 3));
  edgeGeometry.setAttribute("aT", new THREE.Float32BufferAttribute(lineT, 1));
  edgeGeometry.setAttribute("aPulse", new THREE.Float32BufferAttribute(linePulse, 3));

  return { pointGeometry, edgeGeometry };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Rotates the orientation quaternion by `angle` radians around a unit `axis`.
 * Premultiplying applies the rotation in screen/world space, so it stacks
 * naturally without Euler angles or gimbal lock.
 */
function applyRotation(quat: THREE.Quaternion, axis: THREE.Vector3, angle: number): void {
  if (angle === 0) return;
  scratchDelta.setFromAxisAngle(axis, angle);
  quat.premultiply(scratchDelta);
}

/* ------------------------------------------------------------------ */
/* 3D scene                                                            */
/* ------------------------------------------------------------------ */

type SceneProps = {
  layoutOptions: LayoutOptions;
  autoRotate: boolean;
  autoRotateSpeed: number;
  showConnections: boolean;
  showGlow: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
};

function GlobeScene({
  layoutOptions,
  autoRotate,
  autoRotateSpeed,
  showConnections,
  showGlow,
  containerRef,
}: SceneProps) {
  const groupRef = useRef<THREE.Group>(null);
  const gl = useThree((state) => state.gl);

  // Latest settings for the frame loop and event handlers, without re-binding them.
  const config = useRef({ autoRotate, autoRotateSpeed });
  useEffect(() => {
    config.current = { autoRotate, autoRotateSpeed };
  }, [autoRotate, autoRotateSpeed]);

  // Orientation and motion live in a ref, so animation never re-renders React.
  // The orientation is a quaternion, so rotation has no tilt limit or gimbal lock.
  const motion = useMemo(() => {
    const quat = new THREE.Quaternion().setFromAxisAngle(AXIS_X, INITIAL_TILT);
    return {
      quat,
      dragging: false,
      pointerId: -1,
      lastX: 0,
      lastY: 0,
      lastMoveAt: 0,
      // Angular velocity: axis times speed, in radians per 60 fps frame.
      angVel: new THREE.Vector3(),
      idleWeight: 0,
      reducedMotion: false,
    };
  }, []);

  useEffect(() => {
    motion.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }, [motion]);

  // Layout and geometry are rebuilt only when layout settings change.
  const layout = useMemo(() => createGlobeLayout(layoutOptions), [layoutOptions]);
  console.log("Globe diagnostic:", {
  contentMode: layoutOptions.contentMode,
  itemIds: layoutOptions.itemIds.length,
  nodes: layout.nodes.length,
  edges: layout.edges.length,
});
  const geometries = useMemo(
    () => buildGeometries(layout, layoutOptions.pulseChance, layoutOptions.seed),
    [layout, layoutOptions.pulseChance, layoutOptions.seed]
  );

  // Materials and the glow plane are created once. They are passed to R3F as
  // props (not declared in JSX), so they are disposed manually below.
  const pointMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: POINT_VERTEX,
        fragmentShader: POINT_FRAGMENT,
        uniforms: {
          uPixelRatio: { value: 1 },
          uViewScale: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    []
  );

  // Additive blending makes pulses read as light, while the base lines stay thin.
  const lineMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: LINE_VERTEX,
        fragmentShader: LINE_FRAGMENT,
        uniforms: {
          uOpacity: { value: LINE_OPACITY },
          uTime: { value: 0 },
          uPulseStrength: { value: 1 },
          uPulseWidthSq: { value: PULSE_WIDTH_SQ },
          uPulseGlowWidthSq: { value: PULSE_GLOW_WIDTH_SQ },
          uPulseGlowStrength: { value: PULSE_GLOW_STRENGTH },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    []
  );

  const glowMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: GLOW_VERTEX,
        fragmentShader: GLOW_FRAGMENT,
        uniforms: {
          uEdge: { value: OCCLUDER_EDGE },
          uOpacity: { value: GLOW_OPACITY },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    []
  );

  const glowGeometry = useMemo(
    () => new THREE.PlaneGeometry(GLOW_PLANE_SIZE, GLOW_PLANE_SIZE),
    []
  );

  // Dispose only the resources created above with `new`. Each cleanup runs
  // once when its dependency changes or the component unmounts. The occluder's
  // geometry and material are declared in JSX, so R3F disposes them itself.
  useEffect(() => {
    return () => {
      geometries.pointGeometry.dispose();
      geometries.edgeGeometry.dispose();
    };
  }, [geometries]);

  useEffect(() => {
    return () => {
      pointMaterial.dispose();
      lineMaterial.dispose();
      glowMaterial.dispose();
      glowGeometry.dispose();
    };
  }, [pointMaterial, lineMaterial, glowMaterial, glowGeometry]);

  // Mouse, touch, and pen dragging.
  useEffect(() => {
    const element = gl.domElement;
    const state = motion;

    element.style.touchAction = "none";
    element.style.cursor = "grab";

    const endDrag = (event: PointerEvent) => {
      if (!state.dragging || event.pointerId !== state.pointerId) return;
      state.dragging = false;
      state.pointerId = -1;

      // If the pointer rested before release, don't carry the old speed.
      if (performance.now() - state.lastMoveAt > RELEASE_TIMEOUT_MS) {
        state.angVel.set(0, 0, 0);
      }

      try {
        if (element.hasPointerCapture(event.pointerId)) {
          element.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Capture was already released by the browser.
      }
      element.style.cursor = "grab";
    };

    const handlePointerDown = (event: PointerEvent) => {
      // Only one pointer drives the globe, so extra fingers are ignored.
      if (state.dragging) return;
      // Only the primary mouse button starts a drag.
      if (event.pointerType === "mouse" && event.button !== 0) return;

      state.dragging = true;
      state.pointerId = event.pointerId;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      state.lastMoveAt = performance.now();
      state.angVel.set(0, 0, 0);

      try {
        element.setPointerCapture(event.pointerId);
      } catch {
        // Capture can fail if the pointer has already left; dragging still works.
      }
      element.style.cursor = "grabbing";
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (!state.dragging || event.pointerId !== state.pointerId) return;

      const now = performance.now();
      const dx = event.clientX - state.lastX;
      const dy = event.clientY - state.lastY;
      state.lastX = event.clientX;
      state.lastY = event.clientY;

      // Time since the last move, in 60 fps frames, so speed is independent of pointer rate.
      const frameSpan = Math.max(now - state.lastMoveAt, 1) / (1000 / 60);
      state.lastMoveAt = now;

            if (dx === 0 && dy === 0) return;

      // Horizontal drag spins around the screen's vertical axis (unchanged).
      // Vertical drag now uses the opposite sign, so the globe moves in the
      // reverse of its previous vertical direction.
      applyRotation(state.quat, AXIS_Y, dx * DRAG_SENSITIVITY);
      applyRotation(state.quat, AXIS_X, dy * DRAG_SENSITIVITY);

      // Track the smoothed angular velocity so inertia matches the flick.
      // The components match the rotations above, so inertia follows the same direction.
      scratchStep.set(
        (dy * DRAG_SENSITIVITY) / frameSpan,
        (dx * DRAG_SENSITIVITY) / frameSpan,
        0
      );
      state.angVel.lerp(scratchStep, VELOCITY_SMOOTHING).clampLength(0, MAX_VELOCITY);
    };

    element.addEventListener("pointerdown", handlePointerDown);
    element.addEventListener("pointermove", handlePointerMove);
    element.addEventListener("pointerup", endDrag);
    element.addEventListener("pointercancel", endDrag);
    element.addEventListener("lostpointercapture", endDrag);

    return () => {
      element.removeEventListener("pointerdown", handlePointerDown);
      element.removeEventListener("pointermove", handlePointerMove);
      element.removeEventListener("pointerup", endDrag);
      element.removeEventListener("pointercancel", endDrag);
      element.removeEventListener("lostpointercapture", endDrag);
      element.style.cursor = "";
    };
  }, [gl, motion]);

  // Keyboard rotation: arrow keys nudge the globe when its container has focus.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const state = motion;

    const handleKeyDown = (event: KeyboardEvent) => {
      let handled = true;

      switch (event.key) {
        case "ArrowLeft":
          applyRotation(state.quat, AXIS_Y, -KEY_STEP);
          break;
        case "ArrowRight":
          applyRotation(state.quat, AXIS_Y, KEY_STEP);
          break;
        case "ArrowUp":
          applyRotation(state.quat, AXIS_X, -KEY_STEP);
          break;
        case "ArrowDown":
          applyRotation(state.quat, AXIS_X, KEY_STEP);
          break;
        default:
          handled = false;
      }

      if (handled) {
        // Stop any drag inertia so the key press is the only movement.
        event.preventDefault();
        state.angVel.set(0, 0, 0);
      }
    };

    container.addEventListener("keydown", handleKeyDown);
    return () => {
      container.removeEventListener("keydown", handleKeyDown);
    };
  }, [containerRef, motion]);

  // Runs every frame: inertia, idle rotation, pulses, and applying the rotation.
  useFrame((frame, delta) => {
    const state = motion;
    const { autoRotate: allowIdle, autoRotateSpeed: idleSpeed } = config.current;
    const dt = Math.min(delta, MAX_FRAME_DELTA);
    const frames = dt * 60; // normalise motion to a 60 fps frame

    // Keep the point shader in step with the real pixel ratio and container size.
    pointMaterial.uniforms.uPixelRatio.value = frame.gl.getPixelRatio();
    pointMaterial.uniforms.uViewScale.value = clamp(
      Math.min(frame.size.width, frame.size.height) / 480,
      0.7,
      1.25
    );

    // Pulses use the clock; with reduced motion they are switched off instead.
    lineMaterial.uniforms.uTime.value = frame.clock.elapsedTime;
    lineMaterial.uniforms.uPulseStrength.value = state.reducedMotion ? 0 : 1;

    // Inertia: keep rotating around the last angular velocity, then slow down.
    const speed = state.angVel.length();
    if (!state.dragging && speed > 0) {
      scratchAxis.copy(state.angVel).divideScalar(speed);
      applyRotation(state.quat, scratchAxis, speed * frames);
      state.angVel.multiplyScalar(Math.pow(INERTIA_FRICTION, frames));
      if (state.angVel.lengthSq() < 1e-10) state.angVel.set(0, 0, 0);
    }

    // Idle spin fades in only once inertia has settled, and out while dragging.
    const settled = state.angVel.length() < IDLE_VELOCITY_THRESHOLD;
    const idleTarget = !state.dragging && allowIdle && !state.reducedMotion && settled ? 1 : 0;
    state.idleWeight += (idleTarget - state.idleWeight) * (1 - Math.exp(-dt * IDLE_BLEND_RATE));
    if (state.idleWeight > 0.001) {
      applyRotation(state.quat, AXIS_Y, idleSpeed * dt * state.idleWeight);
    }

    // Quaternions can drift slightly over many small steps, so keep them unit length.
    state.quat.normalize();

    if (groupRef.current) {
      groupRef.current.quaternion.copy(state.quat);
    }
  });

  return (
    <>
      <group ref={groupRef}>
        {/* Black occluder: hides the far side, matches the background */}
        <mesh>
          <sphereGeometry args={[OCCLUDER_RADIUS, 64, 64]} />
          <meshBasicMaterial color={BACKGROUND_COLOR} />
        </mesh>

        {/* Thin connecting lines with travelling pulses, front face only */}
        {showConnections && (
          <lineSegments geometry={geometries.edgeGeometry} material={lineMaterial} />
        )}

        {/* Nodes */}
        <points geometry={geometries.pointGeometry} material={pointMaterial} />
      </group>

      {/* Very subtle outer glow, fixed in place behind the globe */}
      {showGlow && (
        <mesh position={[0, 0, GLOW_PLANE_Z]} geometry={glowGeometry} material={glowMaterial} />
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Public component                                                    */
/* ------------------------------------------------------------------ */


export function Globe({
  className = "",
  items,
  nodeCount = DEFAULTS.nodeCount,
  seed = DEFAULTS.seed,
  connectionDistance = DEFAULTS.connectionDistance,
  maxConnectionsPerNode = DEFAULTS.maxConnectionsPerNode,
  connectionChance = DEFAULTS.connectionChance,
  pulseChance = DEFAULTS.pulseChance,
  autoRotate = true,
  autoRotateSpeed = DEFAULTS.autoRotateSpeed,
  showConnections = true,
  showGlow = true,
}: GlobeProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  // Undefined keeps decorative mode. Any array, including an empty one, is content mode.
  const contentMode = items !== undefined;

  // Keep only the capped list of IDs. JSON.stringify safely handles arbitrary ID characters.
  const itemIdKey = useMemo(
    () =>
      items === undefined
        ? ""
        : JSON.stringify(items.slice(0, MAX_ITEM_NODES).map((item) => item.id)),
    [items]
  );

  const itemIds = useMemo(
    () => (itemIdKey === "" ? [] : (JSON.parse(itemIdKey) as string[])),
    [itemIdKey]
  );

  const layoutOptions = useMemo<LayoutOptions>(
    () => ({
      nodeCount,
      seed,
      connectionDistance,
      maxConnectionsPerNode,
      connectionChance,
      pulseChance,
      contentMode,
      itemIds,
    }),
    [
      nodeCount,
      seed,
      connectionDistance,
      maxConnectionsPerNode,
      connectionChance,
      pulseChance,
      contentMode,
      itemIds,
    ]
  );

  return (
    <div
      ref={containerRef}
      role="group"
      aria-roledescription="rotatable globe"
      aria-label="Interactive globe of connected nodes. Drag to rotate, or focus this area and use the arrow keys."
      tabIndex={0}
      className={`relative aspect-square w-full touch-none select-none overflow-hidden rounded-full bg-black focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${className}`}
    >
      {/* The canvas is decorative; the container above carries the accessible name. */}
      <div aria-hidden="true" className="absolute inset-0">
        <Canvas
          dpr={[1, 2]}
          camera={{
            position: [0, 0, CAMERA_Z],
            fov: CAMERA_FOV,
            near: CAMERA_NEAR,
            far: CAMERA_FAR,
          }}
          gl={{
            antialias: true,
            alpha: true,
            powerPreference: "high-performance",
          }}
        >
          <GlobeScene
            layoutOptions={layoutOptions}
            autoRotate={autoRotate}
            autoRotateSpeed={autoRotateSpeed}
            showConnections={showConnections}
            showGlow={showGlow}
            containerRef={containerRef}
          />
        </Canvas>
      </div>
    </div>
  );
}

export default Globe;