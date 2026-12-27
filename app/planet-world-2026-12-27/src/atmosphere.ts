import * as THREE from 'three'
import { PLANET_RADIUS } from './config.ts'
import { createRandom } from './random.ts'

/** 全場景共用的太陽方向（世界座標，單位向量）。 */
export const sunDirection = new THREE.Vector3(0, 0, 1)

const f = (n: number) => n.toFixed(4)

/**
 * 天空、地表霧化與太空中的大氣光暈共用同一個散射積分，
 * 因此鏡頭從地表升到軌道時不需要切換任何天空盒。
 */
const SCATTER_GLSL = /* glsl */ `
const float ATMO_R = ${f(PLANET_RADIUS)};
const float ATMO_TOP = ${f(PLANET_RADIUS * 1.16)};
const float ATMO_H = ${f(PLANET_RADIUS * 0.036)};
const vec3 ATMO_BETA = vec3(0.0030, 0.0072, 0.0160);

vec3 atmoScatter(vec3 ro, vec3 rd, float tMax, vec3 sun, float strength, int steps, out vec3 transmit) {
  transmit = vec3(1.0);
  float b = dot(ro, rd);
  float disc = b * b - dot(ro, ro) + ATMO_TOP * ATMO_TOP;
  if (disc <= 0.0) return vec3(0.0);
  float s = sqrt(disc);
  float t0 = max(-b - s, 0.0);
  float t1 = min(-b + s, tMax);
  if (t1 <= t0) return vec3(0.0);
  float dt = (t1 - t0) / float(steps);
  vec3 beta = ATMO_BETA * strength;
  vec3 light = vec3(0.0);
  float depth = 0.0;
  for (int i = 0; i < steps; i++) {
    vec3 p = ro + rd * (t0 + dt * (float(i) + 0.5));
    float r = length(p);
    float d = exp(-max(r - ATMO_R, 0.0) / ATMO_H) * dt;
    float day = smoothstep(-0.28, 0.35, dot(p, sun) / r);
    vec3 tint = mix(vec3(1.0, 0.45, 0.25), vec3(1.0, 0.98, 0.95), day);
    light += d * day * tint * exp(-beta * (depth + d * 0.5));
    depth += d;
  }
  transmit = exp(-beta * depth);
  return light * beta * 1.35;
}
`

/** 讓所有內建材質（scene.fog 開啟時）改用上面的大氣散射，而非距離霧。 */
export function installAtmosphericFog(scene: THREE.Scene) {
  scene.fog = new THREE.Fog(0xffffff, 1, 2)
  const chunk = THREE.ShaderChunk
  chunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
  varying vec3 vFogView;
#endif`
  chunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG
  vFogView = mvPosition.xyz;
#endif`
  chunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
  varying vec3 vFogView;
  uniform vec3 uSun;
  ${SCATTER_GLSL}
#endif`
  chunk.fog_fragment = ''
  // 必須在色彩空間轉換之前混合，否則大氣色會與天空不一致。
  chunk.opaque_fragment += /* glsl */ `
#ifdef USE_FOG
  {
    float fogLength = length(vFogView);
    vec3 fogDir = (vec4(vFogView / fogLength, 0.0) * viewMatrix).xyz;
    vec3 fogTransmit;
    vec3 fogLight = atmoScatter(cameraPosition, fogDir, fogLength, uSun, 0.42, 5, fogTransmit);
    gl_FragColor.rgb = gl_FragColor.rgb * fogTransmit + fogLight;
  }
#endif`
}

/**
 * 為 Lambert / Phong 材質加上：太陽方向、背光面遮蔽，以及隨距離淡出的地面顆粒。
 * grain 給沒有貼圖的地面提供移動時的視覺參照。
 */
export function patchPlanetMaterial(
  material: THREE.Material,
  options: { grain?: number; facet?: boolean } = {},
) {
  const grain = options.grain ?? 0
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSun = { value: sunDirection }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPlanetPos;')
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
  vec4 planetPos = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    planetPos = instanceMatrix * planetPos;
  #endif
  vPlanetPos = (modelMatrix * planetPos).xyz;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
varying vec3 vPlanetPos;
float grainHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float grainNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 w = fract(p);
  w = w * w * (3.0 - 2.0 * w);
  return mix(
    mix(mix(grainHash(i), grainHash(i + vec3(1, 0, 0)), w.x),
        mix(grainHash(i + vec3(0, 1, 0)), grainHash(i + vec3(1, 1, 0)), w.x), w.y),
    mix(mix(grainHash(i + vec3(0, 0, 1)), grainHash(i + vec3(1, 0, 1)), w.x),
        mix(grainHash(i + vec3(0, 1, 1)), grainHash(i + vec3(1, 1, 1)), w.x), w.y), w.z);
}`,
      )
      .replace(
        '#include <color_fragment>',
        grain === 0
          ? '#include <color_fragment>'
          : /* glsl */ `#include <color_fragment>
  {
    float grainDistance = length(vViewPosition);
    float coarse = grainNoise(vPlanetPos * 0.9) - 0.5;
    float fine = grainNoise(vPlanetPos * 6.0) - 0.5;
    diffuseColor.rgb *= 1.0 + ${f(grain)} * (
      coarse * (1.0 - smoothstep(60.0, 220.0, grainDistance)) +
      fine * (1.0 - smoothstep(8.0, 32.0, grainDistance)));
  }`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        options.facet
          ? /* glsl */ `#include <normal_fragment_maps>
  {
    vec3 facetNormal = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
    normal = normalize(mix(facetNormal, normal, smoothstep(40.0, 260.0, length(vViewPosition)) * 0.7 + 0.3));
  }`
          : '#include <normal_fragment_maps>',
      )
      .replace(
        '#include <lights_fragment_end>',
        /* glsl */ `#include <lights_fragment_end>
  {
    // 平行光會穿過星球；夜側的樹與地面不該被地平線下的太陽照亮。
    float daylight = smoothstep(-0.08, 0.12, dot(normalize(vPlanetPos), uSun));
    reflectedLight.directDiffuse *= daylight;
    reflectedLight.directSpecular *= daylight;
  }`,
      )
  }
  material.customProgramCacheKey = () => `planet-${grain}-${options.facet ?? false}`
}

export function createSky(): THREE.Mesh {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
  const material = new THREE.ShaderMaterial({
    uniforms: { uSun: { value: sunDirection } },
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec3 vRay;
      void main() {
        vec3 viewRay = vec3(position.x / projectionMatrix[0][0], position.y / projectionMatrix[1][1], -1.0);
        vRay = (vec4(viewRay, 0.0) * viewMatrix).xyz;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vRay;
      uniform vec3 uSun;
      ${SCATTER_GLSL}
      void main() {
        vec3 rd = normalize(vRay);
        vec3 transmit;
        vec3 color = vec3(0.004, 0.006, 0.014);
        float glow = max(dot(rd, uSun), 0.0);
        color += vec3(1.0, 0.93, 0.8) * (smoothstep(0.9993, 0.9997, glow) * 3.0 + pow(glow, 600.0) * 0.5);
        vec3 light = atmoScatter(cameraPosition, rd, 1e6, uSun, 1.0, 12, transmit);
        gl_FragColor = vec4(color * transmit + light, 1.0);
        #include <colorspace_fragment>
      }`,
  })
  const sky = new THREE.Mesh(geometry, material)
  sky.frustumCulled = false
  sky.renderOrder = -2
  return sky
}

export function createStars(count = 2600) {
  const random = createRandom(4242)
  const positions = new Float32Array(count * 3)
  const sizes = new Float32Array(count)
  const v = new THREE.Vector3()
  for (let i = 0; i < count; i++) {
    const y = random() * 2 - 1
    const angle = random() * Math.PI * 2
    const r = Math.sqrt(1 - y * y)
    v.set(Math.cos(angle) * r, y, Math.sin(angle) * r).toArray(positions, i * 3)
    sizes[i] = 1 + random() ** 8 * 2.6
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1))
  const material = new THREE.ShaderMaterial({
    uniforms: { uVisibility: { value: 0 }, uPixelRatio: { value: 1 } },
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float size;
      uniform float uPixelRatio;
      varying float vBrightness;
      void main() {
        vec3 p = mat3(viewMatrix) * position;
        gl_Position = projectionMatrix * vec4(p, 1.0);
        gl_Position.z = 0.0;
        gl_PointSize = size * uPixelRatio * 1.3;
        vBrightness = 0.35 + size * 0.2;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uVisibility;
      varying float vBrightness;
      void main() {
        float d = length(gl_PointCoord - 0.5) * 2.0;
        gl_FragColor = vec4(vec3(0.9, 0.95, 1.0), (1.0 - d * d) * vBrightness * uVisibility);
        if (gl_FragColor.a <= 0.0) discard;
      }`,
  })
  const points = new THREE.Points(geometry, material)
  points.frustumCulled = false
  points.renderOrder = -1
  return { points, uniforms: material.uniforms }
}
