import * as THREE from 'three'
import {
  EYE_HEIGHT,
  MAX_OCEAN_DEPTH,
  MAX_TERRAIN_HEIGHT,
  ORBIT_ALTITUDE,
  PLANET_RADIUS,
  WADE_DEPTH,
  WALK_SPEED,
} from './config.ts'
import type { Input } from './input.ts'
import type { Terrain } from './terrain.ts'
import type { Forest } from './trees.ts'

const { clamp, smoothstep, lerp } = THREE.MathUtils

const LOOK_SPEED = 0.0024
const ORBIT_DRAG_SPEED = 0.0035
const MAX_PITCH = 1.45
const ZOOM_RATE = 0.27

const LOCAL_UP = new THREE.Vector3(0, 1, 0)
const LOCAL_FORWARD = new THREE.Vector3(0, 0, -1)
const LOCAL_RIGHT = new THREE.Vector3(1, 0, 0)
const IDENTITY = new THREE.Quaternion()

export type ViewMode = 'surface' | 'ascent' | 'orbit'

/**
 * 玩家與鏡頭。
 *
 * `frame` 是當地座標系：+Y 為球面法線、-Z 為前方。行走時整個座標系繞
 * 「法線 × 移動方向」轉動，也就是沿大圓平行傳輸，因此在兩極也沒有奇異點。
 */
export class Player {
  readonly frame = new THREE.Quaternion()
  readonly up = new THREE.Vector3()
  readonly forward = new THREE.Vector3()
  readonly right = new THREE.Vector3()
  /** 腳底位置。 */
  readonly position = new THREE.Vector3()
  /** 0 = 地表，1 = 太空軌道。 */
  zoom = 0
  altitude = EYE_HEIGHT
  pitch = 0.05

  private zoomTarget = 0
  private readonly velocity = new THREE.Vector2()
  /** 在軌道上拖曳時，鏡頭相對玩家正上方的繞行旋轉；拉近時會平滑歸零。 */
  private readonly orbitOffset = new THREE.Quaternion()
  private readonly terrain: Terrain
  private readonly forest: Forest

  private readonly turn = new THREE.Quaternion()
  private readonly axis = new THREE.Vector3()
  private readonly displacement = new THREE.Vector3()
  private readonly viewFrame = new THREE.Quaternion()

  constructor(terrain: Terrain, forest: Forest, spawn: THREE.Vector3, forward: THREE.Vector3) {
    this.terrain = terrain
    this.forest = forest
    const back = forward.clone().negate()
    const right = new THREE.Vector3().crossVectors(spawn, back)
    this.frame.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, spawn, back))
    this.syncBasis()
  }

  get mode(): ViewMode {
    if (this.altitude < 6) return 'surface'
    return this.altitude < PLANET_RADIUS * 0.75 ? 'ascent' : 'orbit'
  }

  update(dt: number, input: Input) {
    this.updateZoom(dt, input)
    this.updateLook(input)
    this.updateMovement(dt, input)
  }

  private updateZoom(dt: number, input: Input) {
    this.zoomTarget = clamp(
      this.zoomTarget + input.takeZoomImpulse() + input.zoomDirection * ZOOM_RATE * dt,
      0,
      1,
    )
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.exp(-5 * dt))
    if (Math.abs(this.zoomTarget - this.zoom) < 1e-4) this.zoom = this.zoomTarget
    // 高度以指數變化，從 1.7 公尺到軌道的視覺縮放速度才會均勻。
    this.altitude = EYE_HEIGHT * (ORBIT_ALTITUDE / EYE_HEIGHT) ** this.zoom
    if (this.zoom === 0) this.orbitOffset.identity()
  }

  private get orbitWeight() {
    return smoothstep(this.zoom, 0.72, 0.98)
  }

  private updateLook(input: Input) {
    const look = input.takeLook()
    if (look.x === 0 && look.y === 0) return
    if (this.orbitWeight > 0.5) {
      this.axis.copy(this.forward).applyQuaternion(this.orbitOffset)
      const vertical = this.turn.setFromAxisAngle(this.axis, look.x * ORBIT_DRAG_SPEED).clone()
      this.axis.copy(this.right).applyQuaternion(this.orbitOffset)
      this.turn.setFromAxisAngle(this.axis, look.y * ORBIT_DRAG_SPEED)
      this.orbitOffset.premultiply(vertical).premultiply(this.turn).normalize()
      return
    }
    this.pitch = clamp(this.pitch - look.y * LOOK_SPEED, -MAX_PITCH, MAX_PITCH)
    this.frame.multiply(this.turn.setFromAxisAngle(LOCAL_UP, -look.x * LOOK_SPEED)).normalize()
    this.syncBasis()
  }

  private updateMovement(dt: number, input: Input) {
    const grounded = 1 - smoothstep(this.zoom, 0.01, 0.1)
    const wading = this.position.length() < PLANET_RADIUS - WADE_DEPTH * 0.6 ? 0.55 : 1
    const move = input.move
    const speed = WALK_SPEED * grounded * wading
    const blend = 1 - Math.exp(-12 * dt)
    this.velocity.x += (move.x * speed - this.velocity.x) * blend
    this.velocity.y += (move.y * speed - this.velocity.y) * blend
    if (this.velocity.lengthSq() < 1e-6) this.velocity.set(0, 0)

    this.displacement
      .copy(this.right)
      .multiplyScalar(this.velocity.x * dt)
      .addScaledVector(this.forward, this.velocity.y * dt)
    this.displacement.multiplyScalar(this.slopeFactor(this.displacement))
    this.transport(this.displacement)
    if (grounded > 0) {
      this.forest.resolveCollision(this.position, this.up, this.displacement)
      this.transport(this.displacement)
    }
  }

  private groundRadius(up: THREE.Vector3) {
    return Math.max(this.terrain.surfaceRadius(up), PLANET_RADIUS - WADE_DEPTH)
  }

  /** 把水平位移換算成沿坡面的位移，陡坡上才不會每幀垂直彈跳好幾公尺。 */
  private slopeFactor(tangent: THREE.Vector3) {
    const distance = tangent.length()
    if (distance < 1e-7) return 1
    let steepest = 0
    // 分別取步伐前段與終點，跨越三角形稜線時才不會低估坡度。
    for (const fraction of [0.25, 1]) {
      this.axis.copy(this.position).addScaledVector(tangent, fraction).normalize()
      const rise = Math.abs(this.groundRadius(this.axis) - this.position.length())
      steepest = Math.max(steepest, rise / (distance * fraction))
    }
    return 1 / Math.hypot(1, steepest)
  }

  /** 沿切向量移動並把當地座標系一起平行傳輸過去。 */
  private transport(tangent: THREE.Vector3) {
    const distance = tangent.length()
    if (distance < 1e-7) return
    this.axis.crossVectors(this.up, tangent).divideScalar(distance)
    this.turn.setFromAxisAngle(this.axis, distance / this.position.length())
    this.frame.premultiply(this.turn).normalize()
    this.syncBasis()
  }

  private syncBasis() {
    this.up.copy(LOCAL_UP).applyQuaternion(this.frame)
    this.forward.copy(LOCAL_FORWARD).applyQuaternion(this.frame)
    this.right.copy(LOCAL_RIGHT).applyQuaternion(this.frame)
    this.position.copy(this.up).multiplyScalar(this.groundRadius(this.up))
  }

  applyToCamera(camera: THREE.PerspectiveCamera) {
    this.turn.slerpQuaternions(IDENTITY, this.orbitOffset, this.orbitWeight)
    this.viewFrame.multiplyQuaternions(this.turn, this.frame)
    camera.position
      .copy(LOCAL_UP)
      .applyQuaternion(this.viewFrame)
      .multiplyScalar(this.position.length() + this.altitude)
    const pitch = lerp(this.pitch, -Math.PI / 2, smoothstep(this.zoom, 0.1, 0.66))
    camera.quaternion.copy(this.viewFrame).multiply(this.turn.setFromAxisAngle(LOCAL_RIGHT, pitch))

    // 近/遠裁切面隨高度連續變化，維持 24-bit 深度精度，避免海岸線 z-fighting。
    const inner = PLANET_RADIUS - MAX_OCEAN_DEPTH
    const outer = PLANET_RADIUS + MAX_TERRAIN_HEIGHT + 10
    const distance = camera.position.length()
    camera.near = 0.1 + Math.max(0, distance - outer) * 0.5
    camera.far = Math.sqrt(distance ** 2 - inner ** 2) + Math.sqrt(outer ** 2 - inner ** 2)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
  }
}
