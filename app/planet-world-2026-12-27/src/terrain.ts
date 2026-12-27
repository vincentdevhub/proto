import * as THREE from 'three'
import { SimplexNoise } from 'three/addons/math/SimplexNoise.js'
import { MAX_OCEAN_DEPTH, MAX_TERRAIN_HEIGHT, PLANET_RADIUS } from './config.ts'
import { createRandom } from './random.ts'

const { smoothstep, lerp } = THREE.MathUtils

const FACE_SEGMENTS = 256
const CHUNK_SEGMENTS = 32
const WATER_SEGMENTS = 64

const X = new THREE.Vector3(1, 0, 0)
const Y = new THREE.Vector3(0, 1, 0)
const Z = new THREE.Vector3(0, 0, 1)
const neg = (v: THREE.Vector3) => v.clone().negate()

/** 立方體球的六個面；每面都滿足 u × v = n，因此三角形一律朝外。 */
const FACES = [
  { n: X, u: Y, v: Z },
  { n: Y, u: Z, v: X },
  { n: Z, u: X, v: Y },
  { n: neg(X), u: Z, v: Y },
  { n: neg(Y), u: X, v: Z },
  { n: neg(Z), u: Y, v: X },
]

const random = createRandom(20261227)
const simplex = new SimplexNoise({ random })

function fbm(d: THREE.Vector3, frequency: number, octaves: number, offset: number): number {
  let sum = 0
  let amplitude = 0.5
  let f = frequency
  for (let i = 0; i < octaves; i++) {
    sum += amplitude * simplex.noise3d(d.x * f + offset, d.y * f - offset, d.z * f + offset * 0.5)
    amplitude *= 0.5
    f *= 2.03
  }
  return sum
}

/** 程序化地形：相對海平面的高度（公尺）。 */
function proceduralHeight(d: THREE.Vector3): number {
  const continent = fbm(d, 1.5, 5, 11.3) + 0.03
  if (continent < 0) {
    return Math.max(-MAX_OCEAN_DEPTH, continent * 110)
  }
  const inland = smoothstep(continent, 0.02, 0.3)
  const hills = (fbm(d, 9, 3, 47.1) + 0.35) * 14 * inland
  const ridge = 1 - Math.abs(fbm(d, 4.5, 4, 83.7)) * 2.4
  const mountains = Math.max(0, ridge) ** 3 * 42 * smoothstep(continent, 0.16, 0.42)
  return Math.min(MAX_TERRAIN_HEIGHT, continent * 26 + hills + mountains)
}

/** 森林密度，供植樹與地表著色共用。 */
export function forestDensity(d: THREE.Vector3): number {
  return smoothstep(fbm(d, 7, 3, 131.9), -0.08, 0.28)
}

const COLORS = {
  deep: new THREE.Color('#123a63'),
  shallow: new THREE.Color('#4fb3b0'),
  sand: new THREE.Color('#dcc88f'),
  grass: new THREE.Color('#86b257'),
  forest: new THREE.Color('#4f8a45'),
  rock: new THREE.Color('#8b8078'),
  snow: new THREE.Color('#f1f4f5'),
}

function surfaceColor(d: THREE.Vector3, height: number, flatness: number, out: THREE.Color) {
  if (height < 0) {
    return out.copy(COLORS.shallow).lerp(COLORS.deep, smoothstep(-height, 0.5, 16))
  }
  out.copy(COLORS.sand)
  out.lerp(COLORS.grass, smoothstep(height, 0.9, 2.2))
  out.lerp(COLORS.forest, forestDensity(d) * smoothstep(height, 2, 5) * 0.85)
  out.lerp(COLORS.rock, Math.max(smoothstep(height, 24, 34), 1 - smoothstep(flatness, 0.8, 0.9)))
  const snowLine = lerp(38, 6, smoothstep(Math.abs(d.y), 0.72, 0.95))
  return out.lerp(COLORS.snow, smoothstep(height, snowLine, snowLine + 5))
}

function cubeDirection(face: (typeof FACES)[number], a: number, b: number, out: THREE.Vector3) {
  return out
    .copy(face.n)
    .addScaledVector(face.u, Math.tan((Math.PI / 4) * a))
    .addScaledVector(face.v, Math.tan((Math.PI / 4) * b))
    .normalize()
}

function gridIndices(segments: number): number[] {
  const indices: number[] = []
  const row = segments + 1
  for (let j = 0; j < segments; j++) {
    for (let i = 0; i < segments; i++) {
      const p00 = j * row + i
      const p10 = p00 + 1
      const p01 = p00 + row
      const p11 = p01 + 1
      indices.push(p00, p10, p11, p00, p11, p01)
    }
  }
  return indices
}

export class Terrain {
  readonly group = new THREE.Group()
  readonly chunks: THREE.Mesh[] = []
  /** 每面 (N+1)² 個頂點位置；渲染與踩地共用同一份資料，所以腳底不會與畫面錯位。 */
  private readonly positions: Float32Array[] = []

  constructor(material: THREE.Material) {
    const row = FACE_SEGMENTS + 1
    const d = new THREE.Vector3()
    const near = new THREE.Vector3()
    const tangent = new THREE.Vector3()
    const bitangent = new THREE.Vector3()
    const normal = new THREE.Vector3()
    const color = new THREE.Color()
    const index = new THREE.BufferAttribute(new Uint16Array(gridIndices(CHUNK_SEGMENTS)), 1)
    const step = 2 / PLANET_RADIUS

    for (const face of FACES) {
      const positions = new Float32Array(row * row * 3)
      const normals = new Float32Array(row * row * 3)
      const colors = new Float32Array(row * row * 3)

      for (let j = 0; j < row; j++) {
        for (let i = 0; i < row; i++) {
          const o = (j * row + i) * 3
          cubeDirection(face, (2 * i) / FACE_SEGMENTS - 1, (2 * j) / FACE_SEGMENTS - 1, d)
          const height = proceduralHeight(d)
          d.toArray(positions, o)
          for (let k = 0; k < 3; k++) positions[o + k] *= PLANET_RADIUS + height

          // 切線座標系只由方向決定，立方體面接縫兩側的法線才會一致。
          tangent.crossVectors(Math.abs(d.y) < 0.9 ? Y : X, d).normalize()
          bitangent.crossVectors(d, tangent)
          const dt = proceduralHeight(near.copy(d).addScaledVector(tangent, step).normalize()) - height
          const db = proceduralHeight(near.copy(d).addScaledVector(bitangent, step).normalize()) - height
          normal.copy(d).addScaledVector(tangent, -dt / 2).addScaledVector(bitangent, -db / 2).normalize()
          normal.toArray(normals, o)
          surfaceColor(d, height, normal.dot(d), color).toArray(colors, o)
        }
      }

      this.positions.push(positions)
      for (let cj = 0; cj < FACE_SEGMENTS; cj += CHUNK_SEGMENTS) {
        for (let ci = 0; ci < FACE_SEGMENTS; ci += CHUNK_SEGMENTS) {
          const slice = (source: Float32Array) => {
            const size = CHUNK_SEGMENTS + 1
            const out = new Float32Array(size * size * 3)
            for (let j = 0; j < size; j++) {
              const start = ((cj + j) * row + ci) * 3
              out.set(source.subarray(start, start + size * 3), j * size * 3)
            }
            return new THREE.BufferAttribute(out, 3)
          }
          const geometry = new THREE.BufferGeometry()
          geometry.setIndex(index)
          geometry.setAttribute('position', slice(positions))
          geometry.setAttribute('normal', slice(normals))
          geometry.setAttribute('color', slice(colors))
          geometry.computeBoundingSphere()
          const mesh = new THREE.Mesh(geometry, material)
          mesh.receiveShadow = true
          this.chunks.push(mesh)
          this.group.add(mesh)
        }
      }
    }
  }

  private readonly corners = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  private readonly edgeA = new THREE.Vector3()
  private readonly edgeB = new THREE.Vector3()

  /**
   * 從星球中心沿 dir 射出，回傳與地形網格三角形的精確交點半徑。
   * 若提供 normalOut，會寫入該三角形的法線。
   */
  surfaceRadius(dir: THREE.Vector3, normalOut?: THREE.Vector3): number {
    let faceIndex = 0
    let best = -Infinity
    for (let i = 0; i < FACES.length; i++) {
      const value = FACES[i].n.dot(dir)
      if (value > best) {
        best = value
        faceIndex = i
      }
    }
    const face = FACES[faceIndex]
    const cell = (component: number) => {
      const s = (Math.atan2(component, best) * 4) / Math.PI
      return THREE.MathUtils.clamp(Math.floor(((s + 1) / 2) * FACE_SEGMENTS), 0, FACE_SEGMENTS - 1)
    }
    const i = cell(face.u.dot(dir))
    const j = cell(face.v.dot(dir))
    const row = FACE_SEGMENTS + 1
    const p = this.positions[faceIndex]
    const [a, b, c] = this.corners
    const p00 = j * row + i
    a.fromArray(p, p00 * 3)
    c.fromArray(p, (p00 + row + 1) * 3)
    if (this.edgeA.crossVectors(a, c).dot(dir) > 0) {
      b.copy(c)
      c.fromArray(p, (p00 + row) * 3)
    } else {
      b.fromArray(p, (p00 + 1) * 3)
    }
    const normal = this.edgeA.subVectors(b, a).cross(this.edgeB.subVectors(c, a)).normalize()
    normalOut?.copy(normal)
    return normal.dot(a) / normal.dot(dir)
  }
}

export function createWaterGeometry(): THREE.BufferGeometry {
  const row = WATER_SEGMENTS + 1
  const positions: number[] = []
  const indices: number[] = []
  const cellIndices = gridIndices(WATER_SEGMENTS)
  const d = new THREE.Vector3()
  FACES.forEach((face, f) => {
    for (let j = 0; j < row; j++) {
      for (let i = 0; i < row; i++) {
        cubeDirection(face, (2 * i) / WATER_SEGMENTS - 1, (2 * j) / WATER_SEGMENTS - 1, d)
        positions.push(d.x, d.y, d.z)
      }
    }
    for (const index of cellIndices) indices.push(index + f * row * row)
  })
  const geometry = new THREE.BufferGeometry()
  const unit = new THREE.Float32BufferAttribute(positions, 3)
  geometry.setAttribute('normal', unit)
  geometry.setAttribute('position', unit.clone().applyMatrix4(new THREE.Matrix4().makeScale(PLANET_RADIUS, PLANET_RADIUS, PLANET_RADIUS)))
  geometry.setIndex(indices)
  return geometry
}

/** 找一塊平坦、近海且低海拔的草地當出生點。 */
export function findSpawn(terrain: Terrain): THREE.Vector3 {
  const samples = 6000
  const candidate = new THREE.Vector3()
  const probe = new THREE.Vector3()
  const normal = new THREE.Vector3()
  const side = new THREE.Vector3()
  const best = new THREE.Vector3(0, 0, 1)
  let bestScore = -Infinity
  for (let i = 0; i < samples; i++) {
    const y = 1 - (2 * (i + 0.5)) / samples
    if (Math.abs(y) > 0.55) continue
    const angle = i * Math.PI * (3 - Math.sqrt(5))
    const r = Math.sqrt(1 - y * y)
    candidate.set(Math.cos(angle) * r, y, Math.sin(angle) * r)
    const height = terrain.surfaceRadius(candidate, normal) - PLANET_RADIUS
    if (height < 3.5 || height > 12) continue

    let score = normal.dot(candidate) * 4
    side.crossVectors(Y, candidate).normalize()
    for (let ring = 1; ring <= 2; ring++) {
      for (let k = 0; k < 8; k++) {
        const distance = ring === 1 ? 14 : 90
        probe
          .copy(side)
          .applyAxisAngle(candidate, (k * Math.PI) / 4)
          .multiplyScalar(distance / PLANET_RADIUS)
          .add(candidate)
          .normalize()
        const h = terrain.surfaceRadius(probe, normal) - PLANET_RADIUS
        if (ring === 1) score -= Math.abs(h - height) * 0.5
        else score += h < 0 ? 0.35 : Math.min(h, 30) * 0.02
      }
    }
    if (score > bestScore) {
      bestScore = score
      best.copy(candidate)
    }
  }
  return best
}
