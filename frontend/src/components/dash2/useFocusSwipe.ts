// 仪表盘主卡左右滑换焦点品种（v1 SignalHero 的手势搬到 2.0，2026-12-21 用户要求补回）。
// 先走 10px 再定方向：竖向整段交给页面滚动；横向时卡里的内容 1:1 跟着手指走。
// 松手时滑过 45px、或短而快的一甩（超过 16px、平均快于 0.3px/ms）就切：左滑下一个、右滑上一个，
// 旧内容顺着手势再走 24px 淡出，新内容从另一侧淡入；不够就弹回。
// 动不动听账户偏好 LQ.calm（2.0 约定），不看系统的「减少动态效果」。
// Swipe the dashboard's main card to change the focus symbol (v1's SignalHero gesture, restored in 2.0).
// The axis is decided after 10px (vertical goes to page scroll); sideways the content follows the finger.
// Past 45px or a short fast flick switches (left = next, right = previous); otherwise it springs back.
// Motion follows the account preference LQ.calm, not the OS reduced-motion setting.
import { useEffect, useRef, type TouchEvent as RTouchEvent } from 'react'
import { swipeCommits, type SwipeRule } from '../../utils/swipe'
import LQ from '../../lib/liquid/liquid.js'

const RULE: SwipeRule = { distance: 45, flickMin: 16, flickVelocity: 0.3 }
const AXIS_SLOP = 10
const SHIFT = 24
const OUT_MS = 140
const OUT = 'transform 140ms cubic-bezier(.4,0,1,1), opacity 140ms cubic-bezier(.4,0,1,1)'
const IN = 'transform 240ms cubic-bezier(.2,.8,.2,1), opacity 240ms cubic-bezier(.2,.8,.2,1)'
const BACK = 'transform 240ms cubic-bezier(.2,.8,.2,1)'
// 跟着手指动的是这几块；区间切换和左右箭头留在原地 / these move with the finger; the range switch and arrows stay put
const MOVING = ':scope > :not(.dsh-seg):not(.dsh-fx-step)'

export function useFocusSwipe(onPrev: () => void, onNext: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  const start = useRef<{ x: number; y: number; t: number; axis: 'x' | 'y' | null } | null>(null)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const calm = () => !!(LQ as { calm?: boolean }).calm
  const paint = (x: number, opacity: string, transition: string) => {
    ref.current?.querySelectorAll<HTMLElement>(MOVING).forEach((el) => {
      el.style.transition = transition
      el.style.transform = x ? `translateX(${x}px)` : ''
      el.style.opacity = opacity
    })
  }
  const springBack = () => paint(0, '', calm() ? 'none' : BACK)

  const onTouchStart = (e: RTouchEvent<HTMLElement>) => {
    if (timer.current) return
    if (e.touches.length > 1) {
      if (start.current?.axis === 'x') springBack()
      start.current = null
      return
    }
    // 从按钮、区间切换、品种选择里起手的不算滑动 / gestures starting on controls aren't swipes
    if ((e.target as HTMLElement).closest('button, a, input, select, [role="dialog"], [role="listbox"]')) { start.current = null; return }
    const p = e.touches[0]
    start.current = { x: p.clientX, y: p.clientY, t: e.timeStamp, axis: null }
  }
  const onTouchMove = (e: RTouchEvent<HTMLElement>) => {
    const s = start.current
    if (!s) return
    const p = e.touches[0]
    const dx = p.clientX - s.x
    const dy = p.clientY - s.y
    if (!s.axis) {
      if (Math.hypot(dx, dy) < AXIS_SLOP) return
      s.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    }
    if (s.axis === 'x') paint(dx, '', 'none')
  }
  const onTouchEnd = (e: RTouchEvent<HTMLElement>) => {
    const s = start.current
    start.current = null
    if (!s || s.axis !== 'x') return
    const p = e.changedTouches[0]
    const dx = p.clientX - s.x
    const dy = p.clientY - s.y
    if (!swipeCommits(dx, dy, e.timeStamp - s.t, RULE)) { springBack(); return }
    const go = dx < 0 ? onNext : onPrev
    if (calm()) { paint(0, '', 'none'); go(); return }
    const dir = dx < 0 ? -1 : 1
    paint(dx + dir * SHIFT, '0', OUT)
    timer.current = window.setTimeout(() => {
      timer.current = 0
      go()
      paint(-dir * SHIFT, '0', 'none')
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => paint(0, '', IN)))
    }, OUT_MS)
  }
  const onTouchCancel = () => {
    if (start.current?.axis === 'x') springBack()
    start.current = null
  }
  return { ref, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel }
}
