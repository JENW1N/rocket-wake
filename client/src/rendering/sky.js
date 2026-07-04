// Rocket Wake — golden-hour sky (DESIGN §9 sky.js).
// Hand-rolled gradient dome + HDR sun disc + drifting cirrus, PMREM environment
// for reflections, shadow-casting sun light fit to the arena, hemisphere fill,
// and horizon-matched fog. No DOM access; safe to import in plain Node.

import {
  BackSide,
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  Mesh,
  PMREMGenerator,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector3
} from 'three';
import { ARENA } from '../../../shared/constants.js';

const SUN_ELEVATION = (35 * Math.PI) / 180; // late afternoon
const SUN_AZIMUTH = -2.35;                  // rad — sun over the (-x, -z) corner, raking light
const SUN_DISTANCE = 230;                   // directional light position along sunDir
const DOME_RADIUS = 900;

// Shared GLSL: hash/value-noise helpers + the sky gradient. water.js splices this
// into its fragment shader so the fresnel-reflection fallback and the horizon fade
// match the dome exactly. Colors are linear-sRGB (working color space).
export const SKY_SHADER_LIB = /* glsl */ `
float rwHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float rwNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(rwHash(i), rwHash(i + vec2(1.0, 0.0)), u.x),
    mix(rwHash(i + vec2(0.0, 1.0)), rwHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
vec3 rwSkyColor(vec3 dir, vec3 sunDir) {
  float h = clamp(dir.y, -1.0, 1.0);
  vec3 zenith  = vec3(0.062, 0.170, 0.330);
  vec3 mid     = vec3(0.270, 0.430, 0.590);
  vec3 horizon = vec3(0.980, 0.700, 0.410);
  vec3 col = mix(mid, zenith, smoothstep(0.10, 0.70, h));
  col = mix(horizon, col, smoothstep(-0.015, 0.22, h));
  float sunAmt = max(dot(dir, sunDir), 0.0);
  col += vec3(1.00, 0.55, 0.22) * pow(sunAmt, 8.0) * 0.38;
  col += vec3(1.00, 0.76, 0.46) * pow(sunAmt, 64.0) * 0.60;
  // Below the horizon: deep sea haze (keeps PMREM sensible for down-facing rays).
  col = mix(col, vec3(0.095, 0.150, 0.185), smoothstep(-0.02, -0.30, h));
  return col;
}
`;

const DOME_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 clipPos = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  // Pin the dome to the far plane so it renders behind everything regardless of
  // the camera's far distance (same trick as three's cube background).
  clipPos.z = clipPos.w;
  gl_Position = clipPos;
}
`;

const DOME_FRAGMENT = /* glsl */ `
uniform vec3 uSunDir;
uniform float uTime;
varying vec3 vDir;
${SKY_SHADER_LIB}
void main() {
  vec3 dir = normalize(vDir);
  vec3 sunDir = normalize(uSunDir);
  vec3 col = rwSkyColor(dir, sunDir);

  // HDR sun disc — deliberately bright so the PMREM env carries real glints.
  float cosSun = dot(dir, sunDir);
  float disc = smoothstep(0.99940, 0.99985, cosSun);
  col += vec3(1.00, 0.86, 0.62) * disc * 24.0;

  // Drifting cirrus streaks, squashed toward the horizon band.
  float band = smoothstep(0.03, 0.14, dir.y) * (1.0 - smoothstep(0.45, 0.85, dir.y));
  if (band > 0.001) {
    vec2 cuv = dir.xz / (dir.y + 0.10);
    float n = rwNoise(cuv * vec2(0.55, 1.90) + vec2(uTime * 0.0060, uTime * 0.0023));
    n += 0.55 * rwNoise(cuv * vec2(1.30, 4.20) + vec2(-uTime * 0.0040, uTime * 0.0050));
    float cl = smoothstep(0.92, 1.35, n) * band;
    float sunAmt = pow(max(cosSun, 0.0), 6.0);
    vec3 cloudCol = mix(vec3(0.80, 0.62, 0.52), vec3(1.35, 0.95, 0.70), sunAmt);
    col = mix(col, cloudCol, min(cl * 0.5, 0.5));
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createSky(renderer, scene) {
  const sunDir = new Vector3(
    Math.cos(SUN_ELEVATION) * Math.cos(SUN_AZIMUTH),
    Math.sin(SUN_ELEVATION),
    Math.cos(SUN_ELEVATION) * Math.sin(SUN_AZIMUTH)
  ).normalize();

  const uniforms = {
    uSunDir: { value: sunDir },
    uTime: { value: 0 }
  };

  const domeGeometry = new SphereGeometry(DOME_RADIUS, 48, 24);
  const domeMaterial = new ShaderMaterial({
    vertexShader: DOME_VERTEX,
    fragmentShader: DOME_FRAGMENT,
    uniforms,
    side: BackSide,
    depthWrite: false
  });

  // Bake the environment BEFORE adding the dome to the main scene (a mesh can
  // only have one parent, so the capture uses its own throwaway mesh + scene).
  const pmrem = new PMREMGenerator(renderer);
  const envScene = new Scene();
  envScene.add(new Mesh(domeGeometry, domeMaterial));
  const envRT = pmrem.fromScene(envScene, 0.04, 0.1, DOME_RADIUS * 1.3);
  pmrem.dispose();
  scene.environment = envRT.texture;

  const dome = new Mesh(domeGeometry, domeMaterial);
  dome.name = 'skyDome';
  dome.frustumCulled = false; // depth is pinned to far plane; never cull
  scene.add(dome);

  // Sun — warm key light with a shadow frustum fit to the whole arena volume.
  const sunLight = new DirectionalLight(0xffd2a1, 2.8);
  sunLight.position.copy(sunDir).multiplyScalar(SUN_DISTANCE);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  const arenaRadius = Math.hypot(ARENA.halfWidth, ARENA.halfLength, ARENA.ceiling);
  const shadowCam = sunLight.shadow.camera;
  shadowCam.left = -(arenaRadius + 10);
  shadowCam.right = arenaRadius + 10;
  shadowCam.top = arenaRadius + 10;
  shadowCam.bottom = -(arenaRadius + 10);
  shadowCam.near = SUN_DISTANCE - (arenaRadius + 30);
  shadowCam.far = SUN_DISTANCE + (arenaRadius + 30);
  shadowCam.updateProjectionMatrix();
  sunLight.shadow.bias = -0.0003;
  sunLight.shadow.normalBias = 0.8;
  sunLight.target.position.set(0, 0, 0);
  scene.add(sunLight);
  scene.add(sunLight.target);

  // Cool-blue sky fill over deep-teal water bounce.
  const hemiLight = new HemisphereLight(0xc6d3e6, 0x10424e, 0.55);
  scene.add(hemiLight);

  // Subtle fog matching the dome's horizon band; the water shader mirrors these
  // values (read via onBeforeRender) so the outer ring melts into the sky.
  scene.fog = new Fog(new Color().setRGB(0.82, 0.62, 0.43), 260, 840);

  function update(t) {
    uniforms.uTime.value = t;
  }

  function dispose() {
    scene.remove(dome, sunLight, sunLight.target, hemiLight);
    if (scene.environment === envRT.texture) scene.environment = null;
    envRT.dispose();
    domeGeometry.dispose();
    domeMaterial.dispose();
    sunLight.dispose();
    hemiLight.dispose();
  }

  return { sunDir, sunLight, hemiLight, dome, update, dispose };
}
