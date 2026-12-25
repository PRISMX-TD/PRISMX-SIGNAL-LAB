// 账户 · 偏好里的语言菜单（样稿 acct.js 的 langPop = LQ.pop）：一块玻璃从那颗钮里长出来，靠右上对齐、宽 240，
// 一边长一边从钮的材质变厚成磨砂；选完或点外面、Esc、安卓返回键原路缩回去。内容照常用 React 写，渲染进引擎面板里的容器。
// The language menu in Preferences (sample langPop = LQ.pop): glass grows out of the button, top-right anchored,
// 240 wide, thickening from the button's material; content is React, portalled into a host inside the engine panel.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import LQ from '../../lib/liquid/liquid.js'
import { matOf } from '../pops/GlassPop'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import { APP_LANGS, type AppLang } from '../../i18n'
import Ic from '../dash2/Ic'

interface PopInst { state: number; panel: HTMLElement; from: unknown; open(): void; close(): void }
const makePop = (o: Record<string, unknown>) => (LQ as unknown as { pop: (o: Record<string, unknown>) => PopInst }).pop(o)

export default function LangPop({ lang, label, onPick }: { lang: AppLang; label: string; onPick: (l: AppLang) => void }) {
  const btn = useRef<HTMLButtonElement>(null)
  const pop = useRef<PopInst | null>(null)
  const [open, setOpen] = useState(false)
  const [host] = useState<HTMLDivElement | null>(() => (typeof document === 'undefined' ? null : document.createElement('div')))

  useEffect(() => {
    if (!host) return
    host.className = 'dsh dsh-ac-pp'
    const p = makePop({
      cls: 'menu', label, radius: 26, margin: 12, anchor: 'tr', width: () => 240,
      trigger: () => btn.current,
      render: (inner: HTMLElement) => { if (host.parentNode !== inner) inner.appendChild(host) },
      onOpen: () => setOpen(true),
      onClose: () => setOpen(false),
    })
    pop.current = p
    return () => {
      if (p.state === 1) p.close()
      if (btn.current) btn.current.style.visibility = ''   // 引擎打开时藏起了钮 / the engine hides the trigger while open
      p.panel.remove()
      pop.current = null
    }
  }, [host, label])

  const close = () => { if (pop.current?.state === 1) pop.current.close() }
  useBackToClose(open, close)
  const toggle = () => {
    const p = pop.current
    if (!p) return
    if (p.state === 1) p.close()
    else if (p.state === 0) { p.from = matOf(btn.current); p.open() }
  }

  return (
    <>
      <button ref={btn} type="button" className="dsh-tbtn" aria-haspopup="true" aria-expanded={open} onClick={toggle}>
        {APP_LANGS.find((l) => l.code === lang)?.label}<Ic n="chevd" />
      </button>
      {host && createPortal(
        <ul className="dsh-ac-pp-list">
          {APP_LANGS.map((l) => (
            <li key={l.code}>
              <button type="button" className="dsh-ac-pp-row" lang={l.code} aria-pressed={l.code === lang} onClick={() => { close(); if (l.code !== lang) onPick(l.code) }}>
                <span className="dsh-ac-pp-t"><b>{l.label}</b></span><Ic n="check" />
              </button>
            </li>
          ))}
        </ul>,
        host,
      )}
    </>
  )
}
