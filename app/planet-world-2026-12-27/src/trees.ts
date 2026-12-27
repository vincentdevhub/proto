import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { GRAVITY, PLANET_RADIUS } from './config.ts'
import { createRandom } from './random.ts'
import { forestDensity, type Terrain } from './terrain.ts'

const TREE_COUNT = 5200
const MIN_SPACING = 5.6
const CUT_HEIGHT = 0.4
const ROOT_DEPTH = 0.7
const CHOP_REACH = 5
const RESTITUTION = 0.3

const UP = new THREE.Vector3(0, 1, 0)

interface Species {
  height: number
  canopyRadius: number
  canopyBase: number
  /** 完整的樹（樹樁 + 上段），供 InstancedMesh 使用。 */
  whole: THREE.BufferGeometry
  stump: THREE.BufferGeometry
  /** 切口以上的部分；與 whole 使用相同座標，砍伐瞬間替換不會有位移。 */
  upper: THREE.BufferGeometry
}

interface Tree {
  dir: THREE.Vector3
  base: THREE.Vector3
  species: Species
  scale: number
  matrix: THREE.Matrix4
  mesh: THREE.InstancedMesh
  index: number
  standing: boolean
}

interface FallenTree {
  tree: Tree
  mesh: THREE.Mesh
  pivot: THREE.Vector3
  axis: THREE.Vector3
  angle: number
  velocity: number
  /** 樹幹或樹冠碰到地形時的角度。 */
  contactAngle: number
  bounces: number
  settled: boolean
  /** 碰撞用的樹幹線段，隨傾倒更新。 */
  start: THREE.Vector3
  end: THREE.Vector3
}

function paint(geometry: THREE.BufferGeometry, color: string): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry
  flat.deleteAttribute('uv')
  flat.computeVertexNormals()
  const c = new THREE.Color(color)
  const count = flat.getAttribute('position').count
  const colors = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) c.toArray(colors, i * 3)
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  return flat
}

function log(bottom: number, top: number, y0: number, y1: number, bark: string) {
  const height = y1 - y0
  const side = new THREE.CylinderGeometry(top, bottom, height, 8, 1, true).translate(0, y0 + height / 2, 0)
  return paint(side, bark)
}

function cutFace(radius: number, y: number, facingUp: boolean) {
  const outer = new THREE.CircleGeometry(radius, 8).rotateX(facingUp ? -Math.PI / 2 : Math.PI / 2)
  const ring = new THREE.CircleGeometry(radius * 0.55, 8).rotateX(facingUp ? -Math.PI / 2 : Math.PI / 2)
  // CircleGeometry 與 CylinderGeometry 的起始角差 90°；八邊形剛好對齊。
  return [
    paint(outer.translate(0, y, 0), '#e3bf86'),
    paint(ring.translate(0, y + (facingUp ? 0.012 : -0.012), 0), '#cf9f62'),
  ]
}

function createSpecies(kind: 'conifer' | 'broadleaf'): Species {
  const conifer = kind === 'conifer'
  const bark = conifer ? '#6b4a33' : '#7d5a3c'
  const cutRadius = 0.3
  const canopy: THREE.BufferGeometry[] = []
  if (conifer) {
    canopy.push(
      paint(new THREE.ConeGeometry(1.7, 2.6, 8).translate(0, 3.4, 0), '#2f6b45'),
      paint(new THREE.ConeGeometry(1.35, 2.3, 8).rotateY(0.4).translate(0, 4.8, 0), '#37784c'),
      paint(new THREE.ConeGeometry(0.95, 2.1, 8).rotateY(0.8).translate(0, 6.2, 0), '#438757'),
    )
  } else {
    canopy.push(
      paint(new THREE.IcosahedronGeometry(1.55, 1).scale(1, 0.85, 1).translate(0, 3.9, 0), '#5d9440'),
      paint(new THREE.IcosahedronGeometry(1.1, 1).translate(0.45, 5, 0.25), '#6ea54a'),
      paint(new THREE.IcosahedronGeometry(0.9, 1).translate(-0.6, 4.7, -0.35), '#669d45'),
    )
  }
  const trunkTop = conifer ? 5.4 : 4.4
  const stump = mergeGeometries([
    log(0.42, cutRadius, -ROOT_DEPTH, CUT_HEIGHT, bark),
    ...cutFace(cutRadius, CUT_HEIGHT, true),
  ])
  const upper = mergeGeometries([
    log(cutRadius, 0.13, CUT_HEIGHT, trunkTop, bark),
    ...cutFace(cutRadius, CUT_HEIGHT, false),
    ...canopy,
  ])
  const whole = mergeGeometries([
    log(0.42, cutRadius, -ROOT_DEPTH, CUT_HEIGHT, bark),
    log(cutRadius, 0.13, CUT_HEIGHT, trunkTop, bark),
    ...canopy,
  ])
  return {
    height: conifer ? 7.2 : 6,
    canopyRadius: 1.7,
    canopyBase: conifer ? 2.1 : 2.6,
    whole,
    stump,
    upper,
  }
}

export class Forest {
  readonly group = new THREE.Group()
  readonly buckets: THREE.InstancedMesh[] = []
  readonly trees: Tree[] = []
  readonly fallen: FallenTree[] = []
  private readonly terrain: Terrain
  private readonly material: THREE.Material

  constructor(terrain: Terrain, material: THREE.Material, spawn: THREE.Vector3, spawnForward: THREE.Vector3) {
    this.terrain = terrain
    this.material = material
    const random = createRandom(777)
    const species = [createSpecies('conifer'), createSpecies('broadleaf')]
    const grid = new Map<string, THREE.Vector3[]>()
    const planned: { dir: THREE.Vector3; species: number; scale: number; yaw: number }[] = []

    const cellOf = (v: number) => Math.floor((v * PLANET_RADIUS) / MIN_SPACING)
    const tryPlace = (dir: THREE.Vector3, kind: number, scale: number) => {
      const [cx, cy, cz] = [cellOf(dir.x), cellOf(dir.y), cellOf(dir.z)]
      for (let x = cx - 1; x <= cx + 1; x++)
        for (let y = cy - 1; y <= cy + 1; y++)
          for (let z = cz - 1; z <= cz + 1; z++)
            for (const other of grid.get(`${x},${y},${z}`) ?? [])
              if (other.distanceTo(dir) * PLANET_RADIUS < MIN_SPACING) return
      const key = `${cx},${cy},${cz}`
      const list = grid.get(key)
      if (list) list.push(dir)
      else grid.set(key, [dir])
      planned.push({ dir, species: kind, scale, yaw: random() * Math.PI * 2 })
    }

    // 出生點前方的樹：[向前公尺, 向右公尺, 樹種, 縮放]
    const right = new THREE.Vector3().crossVectors(spawnForward, spawn)
    const nearby: [number, number, number, number][] = [
      [8, 1.6, 0, 1],
      [12, -5.5, 1, 1.05],
      [15.5, 6.5, 1, 0.95],
      [20, -10.5, 0, 1.1],
      [22, 12, 0, 0.9],
      [9, 11, 1, 1],
    ]
    for (const [ahead, side, kind, scale] of nearby) {
      const dir = spawn
        .clone()
        .addScaledVector(spawnForward, ahead / PLANET_RADIUS)
        .addScaledVector(right, side / PLANET_RADIUS)
        .normalize()
      tryPlace(dir, kind, scale)
    }

    const normal = new THREE.Vector3()
    for (let attempt = 0; attempt < 90000 && planned.length < TREE_COUNT; attempt++) {
      const y = random() * 2 - 1
      const angle = random() * Math.PI * 2
      const r = Math.sqrt(1 - y * y)
      const dir = new THREE.Vector3(Math.cos(angle) * r, y, Math.sin(angle) * r)
      if (random() > 0.06 + forestDensity(dir) * 0.94) continue
      const height = terrain.surfaceRadius(dir, normal) - PLANET_RADIUS
      if (height < 1.8 || height > 27 || normal.dot(dir) < 0.88) continue
      if (dir.distanceTo(spawn) * PLANET_RADIUS < 26) continue
      const conifer = random() < 0.35 + height / 40 + Math.abs(dir.y) * 0.3
      tryPlace(dir, conifer ? 0 : 1, 0.8 + random() * 0.45)
    }

    // 依方位分桶，讓視野與地平線剔除能略過大部分的樹。
    const bucketOf = (dir: THREE.Vector3) => {
      const q = (v: number) => Math.min(3, Math.floor((v + 1) * 2))
      return q(dir.x) * 16 + q(dir.y) * 4 + q(dir.z)
    }
    const buckets = new Map<string, typeof planned>()
    for (const item of planned) {
      const key = `${bucketOf(item.dir)}:${item.species}`
      const list = buckets.get(key)
      if (list) list.push(item)
      else buckets.set(key, [item])
    }
    const yaw = new THREE.Quaternion()
    for (const items of buckets.values()) {
      const kind = species[items[0].species]
      const mesh = new THREE.InstancedMesh(kind.whole, material, items.length)
      mesh.castShadow = true
      mesh.receiveShadow = true
      items.forEach((item, index) => {
        const base = item.dir.clone().multiplyScalar(terrain.surfaceRadius(item.dir))
        const rotation = new THREE.Quaternion()
          .setFromUnitVectors(UP, item.dir)
          .multiply(yaw.setFromAxisAngle(UP, item.yaw))
        const matrix = new THREE.Matrix4().compose(base, rotation, new THREE.Vector3().setScalar(item.scale))
        mesh.setMatrixAt(index, matrix)
        this.trees.push({ dir: item.dir, base, species: kind, scale: item.scale, matrix, mesh, index, standing: true })
      })
      mesh.computeBoundingSphere()
      this.buckets.push(mesh)
      this.group.add(mesh)
    }
  }

  /** 找出玩家面前、伸手可及且最近的一棵直立的樹。 */
  findTarget(position: THREE.Vector3, forward: THREE.Vector3): Tree | null {
    let best: Tree | null = null
    let bestDistance = CHOP_REACH
    const offset = new THREE.Vector3()
    for (const tree of this.trees) {
      if (!tree.standing) continue
      offset.subVectors(tree.base, position)
      const distance = offset.length()
      if (distance < bestDistance && offset.dot(forward) > distance * 0.35) {
        best = tree
        bestDistance = distance
      }
    }
    return best
  }

  chop(tree: Tree, from: THREE.Vector3) {
    if (!tree.standing) return
    tree.standing = false
    tree.mesh.setMatrixAt(tree.index, new THREE.Matrix4().makeScale(0, 0, 0))
    tree.mesh.instanceMatrix.needsUpdate = true

    const place = (geometry: THREE.BufferGeometry) => {
      const mesh = new THREE.Mesh(geometry, this.material)
      mesh.matrixAutoUpdate = false
      mesh.matrix.copy(tree.matrix)
      mesh.castShadow = true
      mesh.receiveShadow = true
      this.group.add(mesh)
      return mesh
    }
    place(tree.species.stump)

    const fallDir = this.chooseFallDirection(tree, from)
    const pivot = tree.base
      .clone()
      .addScaledVector(tree.dir, CUT_HEIGHT * tree.scale)
      .addScaledVector(fallDir, 0.28 * tree.scale)
    const fallen: FallenTree = {
      tree,
      mesh: place(tree.species.upper),
      pivot,
      // 切平面上的水平軸；繞它正轉會把當地法線帶向 fallDir。
      axis: new THREE.Vector3().crossVectors(tree.dir, fallDir).normalize(),
      angle: 0.03,
      velocity: 0.16,
      contactAngle: 0,
      bounces: 0,
      settled: false,
      start: new THREE.Vector3(),
      end: new THREE.Vector3(),
    }
    fallen.contactAngle = this.findContactAngle(fallen)
    this.pose(fallen)
    this.fallen.push(fallen)
  }

  /** 倒向玩家的側前方，看得到整段樹幹又不會壓到人；若被別的樹擋住就換一側。 */
  private chooseFallDirection(tree: Tree, from: THREE.Vector3): THREE.Vector3 {
    const away = new THREE.Vector3().subVectors(tree.base, from).projectOnPlane(tree.dir).normalize()
    const length = tree.species.height * tree.scale + 1
    const offset = new THREE.Vector3()
    const candidate = new THREE.Vector3()
    for (const degrees of [60, -60, 75, -75, 40, -40, 20, -20, 0]) {
      candidate.copy(away).applyAxisAngle(tree.dir, THREE.MathUtils.degToRad(degrees))
      const blocked = this.trees.some((other) => {
        if (other === tree || !other.standing) return false
        offset.subVectors(other.base, tree.base)
        const along = offset.dot(candidate)
        return along > 0 && along < length && offset.addScaledVector(candidate, -along).length() < 1.9
      })
      if (!blocked) return candidate
    }
    return away
  }

  /** 樹幹軸線上的點，在傾倒 angle 之後的世界座標。 */
  private pointOnTrunk(f: FallenTree, localY: number, angle: number, out: THREE.Vector3) {
    return out
      .copy(f.tree.base)
      .addScaledVector(f.tree.dir, localY * f.tree.scale)
      .sub(f.pivot)
      .applyAxisAngle(f.axis, angle)
      .add(f.pivot)
  }

  private findContactAngle(f: FallenTree): number {
    const { species, scale } = f.tree
    const p = new THREE.Vector3()
    const dir = new THREE.Vector3()
    const samples = 10
    for (let angle = 0.1; angle < 2.6; angle += 0.004) {
      for (let i = 1; i <= samples; i++) {
        const y = THREE.MathUtils.lerp(CUT_HEIGHT, species.height, i / samples)
        // 枝葉落地會被壓縮，所以接觸半徑只取樹冠的一部分，並往樹梢收窄。
        const taper = 1 - (y - species.canopyBase) / (species.height - species.canopyBase)
        const radius = y > species.canopyBase ? 0.15 + species.canopyRadius * 0.45 * taper : 0.2
        this.pointOnTrunk(f, y, angle, p)
        const r = p.length()
        if (r - radius * scale < this.terrain.surfaceRadius(dir.copy(p).divideScalar(r))) return angle
      }
    }
    return Math.PI / 2
  }

  private readonly rotation = new THREE.Matrix4()
  private readonly shift = new THREE.Matrix4()

  private pose(f: FallenTree) {
    const { pivot } = f
    f.mesh.matrix
      .makeTranslation(pivot.x, pivot.y, pivot.z)
      .multiply(this.rotation.makeRotationAxis(f.axis, f.angle))
      .multiply(this.shift.makeTranslation(-pivot.x, -pivot.y, -pivot.z))
      .multiply(f.tree.matrix)
    f.mesh.matrixWorldNeedsUpdate = true
    this.pointOnTrunk(f, CUT_HEIGHT, f.angle, f.start)
    this.pointOnTrunk(f, f.tree.species.height, f.angle, f.end)
  }

  /** 均勻細桿繞底端轉動：θ'' = (3g / 2L)·sinθ，撞地後以恢復係數回彈直到停靠。 */
  step(dt: number) {
    for (const f of this.fallen) {
      if (f.settled) continue
      const length = f.tree.species.height * f.tree.scale
      f.velocity += ((1.5 * GRAVITY) / length) * Math.sin(f.angle) * dt
      f.angle += f.velocity * dt
      if (f.angle >= f.contactAngle) {
        f.angle = f.contactAngle
        f.velocity *= -RESTITUTION
        f.bounces++
        if (Math.abs(f.velocity) < 0.05) {
          f.velocity = 0
          f.settled = true
        }
      }
      this.pose(f)
    }
  }

  private readonly segment = new THREE.Line3()
  private readonly closest = new THREE.Vector3()

  /** 把玩家推出樹幹、樹樁與倒木；回傳切平面上的修正位移。 */
  resolveCollision(position: THREE.Vector3, up: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    out.set(0, 0, 0)
    const push = (obstacle: THREE.Vector3, radius: number) => {
      const away = this.closest.subVectors(position, obstacle).projectOnPlane(up)
      const distance = away.length()
      if (distance < radius && distance > 1e-5) out.addScaledVector(away, (radius - distance) / distance)
    }
    for (const tree of this.trees) {
      if (Math.abs(tree.base.x - position.x) > 4 || tree.base.distanceToSquared(position) > 16) continue
      // 直立時以樹冠為界，拉遠時鏡頭才不會垂直穿過枝葉。
      push(tree.base, tree.standing ? tree.species.canopyRadius * tree.scale + 0.35 : 0.75)
    }
    for (const f of this.fallen) {
      this.segment.set(f.start, f.end)
      const t = this.segment.closestPointToPointParameter(position, true)
      const obstacle = this.segment.at(t, new THREE.Vector3())
      if (obstacle.distanceToSquared(position) > 25) continue
      const localY = THREE.MathUtils.lerp(CUT_HEIGHT, f.tree.species.height, t)
      const inCanopy = localY > f.tree.species.canopyBase - 0.4
      push(obstacle, (inCanopy ? f.tree.species.canopyRadius : 0.4) * f.tree.scale + 0.4)
    }
    return out
  }
}
