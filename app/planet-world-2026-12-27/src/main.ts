import * as THREE from 'three'
import './style.css'
import { createSky, createStars, installAtmosphericFog, patchPlanetMaterial, sunDirection } from './atmosphere.ts'
import { MAX_OCEAN_DEPTH, MAX_TERRAIN_HEIGHT, PLANET_RADIUS } from './config.ts'
import { element, Hud } from './hud.ts'
import { Input } from './input.ts'
import { Player } from './player.ts'
import { createWaterGeometry, findSpawn, Terrain } from './terrain.ts'
import { Forest } from './trees.ts'

const PHYSICS_STEP = 1 / 120
const MAX_FRAME_TIME = 0.1
const SHADOW_RANGE = 45
const SHADOW_SIZE = 2048

function start() {
  const canvas = element<HTMLCanvasElement>('view')
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.shadowMap.enabled = true

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(65, 1, 0.1, 1000)
  installAtmosphericFog(scene)

  const groundMaterial = new THREE.MeshLambertMaterial({ vertexColors: true })
  patchPlanetMaterial(groundMaterial, { grain: 0.34, facet: true })
  const waterMaterial = new THREE.MeshPhongMaterial({
    color: '#2f86b5',
    specular: '#6f8792',
    shininess: 220,
    transparent: true,
    opacity: 0.78,
  })
  patchPlanetMaterial(waterMaterial, { grain: 0.16 })
  const treeMaterial = new THREE.MeshLambertMaterial({ vertexColors: true })
  patchPlanetMaterial(treeMaterial, { grain: 0.12 })

  const terrain = new Terrain(groundMaterial)
  const water = new THREE.Mesh(createWaterGeometry(), waterMaterial)
  water.receiveShadow = true

  const spawn = findSpawn(terrain)
  const spawnForward = chooseSpawnForward(terrain, spawn)
  // 太陽放在玩家側後方約 48° 高，出生時正面受光，從軌道看也有明暗交界。
  const spawnRight = new THREE.Vector3().crossVectors(spawnForward, spawn)
  sunDirection
    .copy(spawn)
    .multiplyScalar(0.95)
    .addScaledVector(spawnForward, -0.5)
    .addScaledVector(spawnRight, -0.7)
    .normalize()

  const forest = new Forest(terrain, treeMaterial, spawn, spawnForward)
  const player = new Player(terrain, forest, spawn, spawnForward)
  const input = new Input(canvas, element('zoom-out'), element('zoom-in'), element('chop'))
  const hud = new Hud()
  const stars = createStars()

  const sun = new THREE.DirectionalLight('#fff3dc', 2.7)
  sun.castShadow = true
  sun.shadow.mapSize.set(SHADOW_SIZE, SHADOW_SIZE)
  sun.shadow.bias = -0.0006
  sun.shadow.normalBias = 0.04
  Object.assign(sun.shadow.camera, {
    left: -SHADOW_RANGE,
    right: SHADOW_RANGE,
    top: SHADOW_RANGE,
    bottom: -SHADOW_RANGE,
    near: 1,
    far: 240,
  })
  const ambient = new THREE.AmbientLight('#a9c4e6', 0.95)

  scene.add(createSky(), stars.points, terrain.group, water, forest.group, sun, sun.target, ambient)

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio, 2)
    renderer.setPixelRatio(ratio)
    renderer.setSize(window.innerWidth, window.innerHeight, false)
    camera.aspect = window.innerWidth / window.innerHeight
    // 直式視窗加大垂直視角，確保軌道上仍看得到完整星球。
    camera.fov = camera.aspect >= 1 ? 65 : Math.min(100, 65 / camera.aspect)
    stars.uniforms.uPixelRatio.value = ratio
  }
  window.addEventListener('resize', resize)
  resize()

  const cullables = [...terrain.chunks, ...forest.buckets].map((mesh) => {
    const sphere = (mesh instanceof THREE.InstancedMesh ? mesh : mesh.geometry).boundingSphere as THREE.Sphere
    const distance = sphere.center.length()
    return {
      mesh,
      direction: sphere.center.clone().divideScalar(distance),
      angle: Math.asin(Math.min(1, sphere.radius / distance)),
    }
  })
  const viewDirection = new THREE.Vector3()
  /** 地平線剔除：星球自身會擋住的地形區塊與樹群不送進 GPU。 */
  const cullBeyondHorizon = () => {
    const inner = PLANET_RADIUS - MAX_OCEAN_DEPTH
    const distance = camera.position.length()
    viewDirection.copy(camera.position).divideScalar(distance)
    const horizon = Math.acos(inner / distance) + Math.acos(inner / (PLANET_RADIUS + MAX_TERRAIN_HEIGHT + 10))
    for (const { mesh, direction, angle } of cullables) {
      mesh.visible = viewDirection.angleTo(direction) - angle < horizon
    }
  }

  const lightRotation = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().lookAt(sunDirection, new THREE.Vector3(), sun.up),
  )
  const lightRotationInverse = lightRotation.clone().invert()
  const texel = (SHADOW_RANGE * 2) / SHADOW_SIZE
  /** 陰影範圍跟著玩家，並對齊陰影貼圖格點以免移動時邊緣閃爍。 */
  const updateShadow = () => {
    renderer.shadowMap.autoUpdate = player.altitude < 90
    const target = sun.target.position.copy(player.position).applyQuaternion(lightRotationInverse)
    target.x = Math.round(target.x / texel) * texel
    target.y = Math.round(target.y / texel) * texel
    target.applyQuaternion(lightRotation)
    sun.position.copy(target).addScaledVector(sunDirection, 120)
  }

  let accumulator = 0
  let previous = performance.now()
  renderer.setAnimationLoop(() => {
    const now = performance.now()
    const dt = Math.min((now - previous) / 1000, MAX_FRAME_TIME)
    previous = now

    player.update(dt, input)
    const target = player.mode === 'surface' ? forest.findTarget(player.position, player.forward) : null
    if (input.takeChop() && target) forest.chop(target, player.position)

    accumulator += dt
    while (accumulator >= PHYSICS_STEP) {
      forest.step(PHYSICS_STEP)
      accumulator -= PHYSICS_STEP
    }

    player.applyToCamera(camera)
    stars.uniforms.uVisibility.value = THREE.MathUtils.smoothstep(player.altitude, 60, 420)
    cullBeyondHorizon()
    updateShadow()
    renderer.render(scene, camera)

    const move = input.move
    hud.update({
      mode: player.mode,
      altitude: player.altitude,
      zoom: player.zoom,
      canChop: target?.standing === true,
      wantsToWalk: move.x !== 0 || move.y !== 0,
    })
  })

  // 唯讀診斷資訊，供自動化驗證讀取。
  Object.defineProperty(window, 'planetWorld', {
    value: {
      snapshot: () => ({
        mode: player.mode,
        zoom: player.zoom,
        altitude: player.altitude,
        position: player.position.toArray(),
        up: player.up.toArray(),
        forward: player.forward.toArray(),
        camera: camera.position.toArray(),
        cameraClearance: camera.position.length() - terrain.surfaceRadius(player.up),
        standingTrees: forest.trees.filter((tree) => tree.standing).length,
        fallen: forest.fallen.map(({ angle, contactAngle, bounces, settled }) => ({
          angle,
          contactAngle,
          bounces,
          settled,
        })),
        triangles: renderer.info.render.triangles,
        drawCalls: renderer.info.render.calls,
      }),
    },
  })
}

/** 讓出生視線朝向視野較開闊、又看得到地形起伏的一側。 */
function chooseSpawnForward(terrain: Terrain, spawn: THREE.Vector3): THREE.Vector3 {
  const tangent = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), spawn).normalize()
  const direction = new THREE.Vector3()
  const probe = new THREE.Vector3()
  const best = new THREE.Vector3()
  const home = terrain.surfaceRadius(spawn)
  let bestScore = -Infinity
  for (let i = 0; i < 24; i++) {
    direction.copy(tangent).applyAxisAngle(spawn, (i / 24) * Math.PI * 2)
    let score = 0
    for (const distance of [6, 12, 20, 30]) {
      probe.copy(spawn).addScaledVector(direction, distance / PLANET_RADIUS).normalize()
      const rise = terrain.surfaceRadius(probe) - home
      score -= Math.abs(rise) * 0.4
    }
    for (const distance of [90, 140, 190]) {
      probe.copy(spawn).addScaledVector(direction, distance / PLANET_RADIUS).normalize()
      score += Math.min(25, terrain.surfaceRadius(probe) - home) * 0.12
    }
    if (score > bestScore) {
      bestScore = score
      best.copy(direction)
    }
  }
  return best
}

// 等瀏覽器先畫出「正在生成」再開始同步運算。
requestAnimationFrame(() =>
  setTimeout(() => {
    try {
      start()
    } catch (error) {
      console.error(error)
      element('notice').textContent = '無法啟動 3D 畫面，請確認瀏覽器已啟用 WebGL 2。'
    }
  }),
)
