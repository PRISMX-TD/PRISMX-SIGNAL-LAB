import { describe, expect, it } from 'vitest'
import { trackKeyboardNav } from './keyboardFocus'

function fake() {
  const on: Record<string, (e: { key?: string }) => void> = {}
  const cls = new Set<string>()
  const doc = {
    documentElement: { classList: { add: (n: string) => cls.add(n), remove: (n: string) => cls.delete(n), contains: (n: string) => cls.has(n) } },
    addEventListener: (k: string, f: (e: { key?: string }) => void) => { on[k] = f },
  }
  trackKeyboardNav(doc as unknown as Document)
  return { on, has: () => cls.has('kb-nav') }
}

describe('trackKeyboardNav', () => {
  it('安卓返回键、Esc、软键盘的按键不算键盘导航 / back, Escape and soft-keyboard keys do not count', () => {
    const { on, has } = fake()
    for (const key of ['BrowserBack', 'GoBack', 'Escape', 'Unidentified', 'Enter', 'a']) on.keydown({ key })
    expect(has()).toBe(false)
  })
  it('按 Tab 或方向键打开，手指一碰关掉 / Tab or arrows turn it on, a touch turns it off', () => {
    const { on, has } = fake()
    on.keydown({ key: 'Tab' }); expect(has()).toBe(true)
    on.pointerdown({}); expect(has()).toBe(false)
    on.keydown({ key: 'ArrowDown' }); expect(has()).toBe(true)
  })
})
