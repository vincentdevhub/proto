import type { ViewMode } from './player.ts'

const MODE_LABEL: Record<ViewMode, string> = {
  surface: '地表',
  ascent: '大氣層',
  orbit: '太空軌道',
}

export function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`找不到介面元素 #${id}`)
  return found as T
}

function setText(target: HTMLElement, text: string) {
  if (target.textContent !== text) target.textContent = text
}

export class Hud {
  private readonly mode = element('mode')
  private readonly altitude = element('altitude')
  private readonly marker = element('zoom-marker')
  private readonly chop = element<HTMLButtonElement>('chop')
  private readonly notice = element('notice')

  update(state: { mode: ViewMode; altitude: number; zoom: number; canChop: boolean; wantsToWalk: boolean }) {
    document.body.dataset.mode = state.mode
    setText(this.mode, MODE_LABEL[state.mode])
    setText(
      this.altitude,
      state.altitude < 100 ? `${state.altitude.toFixed(1)} m` : `${Math.round(state.altitude)} m`,
    )
    this.marker.style.bottom = `${(state.zoom * 100).toFixed(1)}%`
    this.chop.hidden = !state.canChop
    this.showNotice(state.mode !== 'surface' && state.wantsToWalk ? '拉近回到地表後才能移動' : '')
  }

  showNotice(text: string) {
    setText(this.notice, text)
  }
}
