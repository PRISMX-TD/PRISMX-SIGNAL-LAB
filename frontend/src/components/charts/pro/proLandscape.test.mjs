// 专业版手机横屏（2026-12-23）：两排顶栏 + 底栏把图表压到 150 高，改成一排顶栏 + 右竖栏。守住几条容易被后来的样式盖掉的
// The pro phone in landscape: guards for the few rules later styles could easily override
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
const css = read('../../../styles/v2-pro.css').replace(/\/\*[\s\S]*?\*\//g, '')
const mq = /PRO_LAND_MQ = '([^']+)'/.exec(read('./proPrefs.ts'))?.[1] ?? ''

// 只认这条查询用到的四个条件 / just the four conditions this query uses
const matches = (w, h) => mq.split(' and ').every((c) => {
  const [, k, v] = /\(([a-z-]+): ([\w.]+)\)/.exec(c)
  if (k === 'orientation') return (w > h ? 'landscape' : 'portrait') === v
  const [side, dim] = k.split('-')
  const n = dim === 'width' ? w : h
  return side === 'min' ? n >= parseFloat(v) : n <= parseFloat(v)
})
const body = (sel) => {
  const at = css.indexOf(sel + ' {')
  return at < 0 ? '' : css.slice(at + sel.length + 2, css.indexOf('}', at))
}

describe('专业版手机横屏 / the pro phone in landscape', () => {
  it('手机横着拿才进 / only phones held sideways', () => {
    for (const [w, h] of [[568, 320], [667, 375], [740, 360], [852, 393], [881, 405], [932, 430]]) expect(matches(w, h), w + 'x' + h).toBe(true)
  })
  it('竖屏、竖屏弹出键盘、平板、电脑都不进 / not portrait, portrait with a keyboard, tablets or desktops', () => {
    for (const [w, h] of [[393, 852], [430, 380], [768, 1024], [1024, 768], [1280, 500]]) expect(matches(w, h), w + 'x' + h).toBe(false)
  })
  it('样式里的弹窗规则用同一条查询 / the dialog rules use the same query', () => {
    expect(css).toContain('@media ' + mq + ' {')
  })
  it('图表通到底：只留底部安全区，不留底栏的高度 / the chart reaches the bottom: only the safe area is kept', () => {
    expect(body('.term-shell.pt.pt-m.pt-land')).toMatch(/padding-bottom: env\(safe-area-inset-bottom, 0px\);/)
  })
  it('抽屉让开竖栏和刘海 / the side panel clears the strip and the notch', () => {
    expect(body('.term-sheet.pt-side')).toMatch(/right: calc\(60px \+ env\(safe-area-inset-right, 0px\)\);/)
    expect(body('.term-sheet.pt-side')).toMatch(/padding: env\(safe-area-inset-top, 0px\)/)
  })
})
