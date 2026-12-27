export interface LookDelta {
  x: number
  y: number
}

const MOVE_KEYS: Record<string, [number, number]> = {
  KeyW: [0, 1],
  ArrowUp: [0, 1],
  KeyS: [0, -1],
  ArrowDown: [0, -1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
}

const WHEEL_SENSITIVITY = 0.00045
const CLICK_SLOP = 5

/** 收集鍵盤、滑鼠與畫面按鈕輸入；每幀由主迴圈取走累積量。 */
export class Input {
  private readonly keys = new Set<string>()
  private readonly canvas: HTMLCanvasElement
  private look: LookDelta = { x: 0, y: 0 }
  private zoomImpulse = 0
  private zoomHold = 0
  private chopRequested = false
  private drag: { id: number; x: number; y: number; travelled: number } | null = null

  constructor(canvas: HTMLCanvasElement, zoomOut: HTMLElement, zoomIn: HTMLElement, chop: HTMLElement) {
    this.canvas = canvas

    window.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (event.code === 'KeyF' || event.code === 'Space') {
        if (!event.repeat) this.chopRequested = true
      } else if (!(event.code in MOVE_KEYS) && event.code !== 'KeyZ' && event.code !== 'KeyX') {
        return
      }
      this.keys.add(event.code)
      event.preventDefault()
    })
    window.addEventListener('keyup', (event) => this.keys.delete(event.code))
    window.addEventListener('blur', () => this.release())
    document.addEventListener('visibilitychange', () => this.release())

    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.locked) return
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, travelled: 0 }
      canvas.setPointerCapture(event.pointerId)
    })
    canvas.addEventListener('pointermove', (event) => {
      if (this.locked || this.drag?.id !== event.pointerId) return
      const dx = event.clientX - this.drag.x
      const dy = event.clientY - this.drag.y
      this.drag.x = event.clientX
      this.drag.y = event.clientY
      this.drag.travelled += Math.abs(dx) + Math.abs(dy)
      // 拖曳是「抓住畫面」，方向與鎖定滑鼠相反。
      this.look.x -= dx * 1.5
      this.look.y -= dy * 1.5
    })
    canvas.addEventListener('pointerup', (event) => {
      if (this.drag?.id !== event.pointerId) return
      const clicked = this.drag.travelled < CLICK_SLOP && event.pointerType === 'mouse'
      this.drag = null
      if (clicked) this.lockPointer()
    })
    canvas.addEventListener('pointercancel', () => (this.drag = null))
    document.addEventListener('mousemove', (event) => {
      if (!this.locked) return
      this.look.x += event.movementX
      this.look.y += event.movementY
    })

    window.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault()
        const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1
        const delta = Math.max(-240, Math.min(240, event.deltaY * unit))
        this.zoomImpulse += delta * WHEEL_SENSITIVITY
      },
      { passive: false },
    )

    this.bindZoomButton(zoomOut, 1)
    this.bindZoomButton(zoomIn, -1)
    chop.addEventListener('click', () => {
      this.chopRequested = true
    })
  }

  private get locked() {
    return document.pointerLockElement === this.canvas
  }

  private lockPointer() {
    // 部分環境（iframe、無頭瀏覽器）會拒絕鎖定；拖曳轉向仍可使用。
    const request = this.canvas.requestPointerLock() as Promise<void> | undefined
    request?.catch(() => {})
  }

  private bindZoomButton(button: HTMLElement, direction: number) {
    button.addEventListener('pointerdown', (event) => {
      button.setPointerCapture(event.pointerId)
      this.zoomHold = direction
    })
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      button.addEventListener(type, () => (this.zoomHold = 0))
    }
    button.addEventListener('click', (event) => {
      // detail 為 0 代表由鍵盤觸發，沒有「按住」可言，改為固定步進。
      this.zoomImpulse += direction * (event.detail === 0 ? 0.15 : 0.04)
    })
  }

  private release() {
    this.keys.clear()
    this.zoomHold = 0
    this.drag = null
  }

  /** x 為右、y 為前，長度不超過 1。 */
  get move(): { x: number; y: number } {
    let x = 0
    let y = 0
    for (const code of this.keys) {
      const direction = MOVE_KEYS[code]
      if (!direction) continue
      x += direction[0]
      y += direction[1]
    }
    x = Math.sign(x)
    y = Math.sign(y)
    const length = Math.hypot(x, y) || 1
    return { x: x / length, y: y / length }
  }

  /** 正值為拉遠。 */
  get zoomDirection(): number {
    const keyboard = Number(this.keys.has('KeyZ')) - Number(this.keys.has('KeyX'))
    return Math.sign(keyboard + this.zoomHold)
  }

  takeLook(): LookDelta {
    const look = this.look
    this.look = { x: 0, y: 0 }
    return look
  }

  takeZoomImpulse(): number {
    const impulse = this.zoomImpulse
    this.zoomImpulse = 0
    return impulse
  }

  takeChop(): boolean {
    const requested = this.chopRequested
    this.chopRequested = false
    return requested
  }
}
