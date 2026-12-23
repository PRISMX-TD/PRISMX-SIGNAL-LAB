import { describe, expect, it } from 'vitest'
import { hideWhenLost } from './lost'
import christmas from './christmas.ts?raw'
import midautumn from './midautumn.ts?raw'
import newyear from './newyear.ts?raw'
import spring from './spring.ts?raw'

const canvas = () => {
  const on: Record<string, (() => void)[]> = {}
  const c = { style: { visibility: '' }, addEventListener: (n: string, f: () => void) => { (on[n] ??= []).push(f) } }
  hideWhenLost(c as unknown as HTMLCanvasElement)
  return { c, fire: (n: string) => (on[n] ?? []).forEach((f) => f()) }
}

describe('节日画布不会闪白 / festival canvases never flash white', () => {
  it.each([['webglcontextlost', 'webglcontextrestored'], ['contextlost', 'contextrestored']])('%s：先藏起来，恢复了再露出来 / hidden until restored', (lost, back) => {
    const { c, fire } = canvas()
    fire(lost); expect(c.style.visibility).toBe('hidden')
    fire(back); expect(c.style.visibility).toBe('')
  })
  // 开场画布结束后还要淡出 0.8 秒、0.9 秒时才拿掉（core.ts stopIntro）：释放显卡画面要排在那之后
  // The intro canvas fades for 0.8 s and is removed at 0.9 s (core.ts stopIntro); its context may only be released after that
  it.each(Object.entries({ christmas, midautumn, newyear, spring }))('%s：画布拿掉之后才释放 / released only after the canvas is gone', (_, src) => {
    const waits = [...src.matchAll(/setTimeout\((?:clean|cleanup|free), (\d+)\)|loseContext\(\);\s*\}, (\d+)\)/g)].map((m) => Number(m[1] ?? m[2]))
    expect(waits.length).toBeGreaterThan(0)
    for (const ms of waits) expect(ms).toBeGreaterThanOrEqual(1000)
  })
})
