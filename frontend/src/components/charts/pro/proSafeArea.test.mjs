// 专业版盖住全站顶栏，外壳要自己避开手机状态栏（2026-12-23：2.0 改版把旧的留白盖掉，App 里按钮压在时间下面）
// The pro terminal covers the site header, so its shell must clear the status bar itself
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const v2 = readFileSync(new URL('../../../styles/v2-pro.css', import.meta.url), 'utf8')

const body = (sel) => {
  const css = v2.replace(/\/\*[\s\S]*?\*\//g, '')
  const at = css.indexOf(sel + ' {')
  return at < 0 ? '' : css.slice(at + sel.length + 2, css.indexOf('}', at))
}

describe('专业版避开状态栏 / the pro shell clears the status bar', () => {
  it('上、左、右都让开 / top, left and right', () => {
    const p = /padding:([^;]+);/.exec(body('.term-shell.pt'))?.[1] ?? ''
    expect(p.trim()).toBe('env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px)')
  })
  it('手机那条只改下边，不把上面的盖掉 / the phone rule only touches the bottom', () => {
    expect(body('.term-shell.pt.pt-m')).toMatch(/padding-bottom:/)
    expect(body('.term-shell.pt.pt-m')).not.toMatch(/padding(-top)?:/)
  })
  it('手机全屏时画线栏浮着，不占位置 / in phone fullscreen the draw rail floats', () => {
    expect(body('.term-shell.pt .chart-fullscreen-container > .term-rail.ptr.ptr-pro')).toMatch(/position: absolute;/)
  })
})
