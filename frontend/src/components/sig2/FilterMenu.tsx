// 筛选钮：一颗实心胶囊，「品种 全部」「策略 2 个策略」；点开的多选菜单从钮里长出来，点一下就生效。
// 菜单照样稿（信号.html 的 menu() + v4.js 的 openMenu）：一块液态玻璃（LQ.pop），从筛选钮的位置、大小、圆角出发长成
// 332 宽的面板（手机上屏宽 − 24），靠右对齐；钮在面板长出去时藏起来，关上时原路缩回钮里。
// 页头写「品种 / 策略」带关闭钮；第一行「全部」= 清空选择；每行一个圆形图标（品种用它的标志），下面一行小字；最下面一句说明。
// Filter button with a multi-select menu that grows out of it as one liquid-glass panel (the sample's LQ.pop),
// laid out as in the sample: a header with a close button, an "all" row, icon + two-line rows, and a note.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import LQ from '../../lib/liquid/liquid.js'
import { useBackToClose } from '../../utils/hooks/useBackToClose'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import type { Opt } from './useSignalFilters'

interface LqPopInst {
  state: number
  panel: HTMLElement
  inner: HTMLElement
  ghost: HTMLElement
  from: unknown
  open(): void
  close(): void
}
const makePop = (o: Record<string, unknown>) => (LQ as unknown as { pop: (o: Record<string, unknown>) => LqPopInst }).pop(o)
const isPhone = () => window.matchMedia('(max-width: 760px)').matches
// 面板出发时的材质 = 钮自己的实心底色（样稿 V4.solidOf）/ the panel starts from the button's own solid fill
function solidOf(el: HTMLElement) {
  const m = /rgba?\(([^)]+)\)/.exec(getComputedStyle(el).backgroundColor)
  const p = m ? m[1].split(/[,\s/]+/).map(Number) : [16, 16, 19]
  return { blur: 0, dim: 1, tint: [p[0] || 0, p[1] || 0, p[2] || 0, 1] }
}

export default function FilterMenu({ kind, options, value, onChange }: {
  kind: 'sym' | 'strat'
  options: Opt[]
  value: string[]
  onChange: (v: string[]) => void
}) {
  const { t } = useTranslation()
  const isSym = kind === 'sym'
  const k = isSym ? t('signals.filterSymbol') : t('signals.filterStrategy')
  const label = t(isSym ? 'sig2.bySym' : 'sig2.byStrat')
  const shown = !value.length ? t('signals.all')
    : value.length === 1 ? (options.find((o) => o.value === value[0])?.label ?? value[0])
    : t(isSym ? 'sig2.nSyms' : 'sig2.nStrats', { n: value.length })
  // 全选了等于没选（和样稿一样）/ picking every option is the same as picking none
  const toggle = (v: string) => {
    const next = value.includes(v) ? value.filter((x) => x !== v) : [...value, v]
    onChange(next.length === options.length ? [] : next)
  }

  const btn = useRef<HTMLButtonElement>(null)
  const pop = useRef<LqPopInst | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const p = makePop({
      cls: 'menu dsh dsh-fpop', label, radius: 28, margin: 12, anchor: 'tr',
      width: (vw: number) => (isPhone() ? vw - 24 : 332),
      trigger: () => btn.current,
      onOpen: () => setOpen(true),
      onClose: () => setOpen(false),
    })
    pop.current = p
    setHost(p.inner)
    return () => {
      if (p.state === 1) p.close()
      if (btn.current) btn.current.style.visibility = ''
      p.panel.remove()
      pop.current = null
    }
    // 面板只建一次；文案换语言时下一次打开读的是新的 aria-label 也无妨 / built once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const close = () => pop.current?.close()
  useBackToClose(open, close)
  const onBtn = () => {
    const p = pop.current, b = btn.current
    if (!p || !b) return
    if (p.state !== 0) { if (p.state === 1) p.close(); return }
    p.from = solidOf(b)
    p.ghost.className = 'lq-pop-ghost dsh-g-chip'
    p.open()
  }

  return (
    <>
      <button ref={btn} type="button" className={`dsh-fbtn dsh-lq-live${value.length ? ' dsh-on' : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={onBtn}>
        <span className="dsh-fb-k">{k}</span><span>{shown}</span><Ic n="chevd" />
      </button>
      {host && createPortal(
        <div className="dsh-pp">
          <header className="dsh-pp-head">
            <h2>{k}</h2>
            <button type="button" className="dsh-xbtn dsh-lq-live" data-pop-close="" aria-label={t('sig2.closeFilter')}><Ic n="x" /></button>
          </header>
          <ul className="dsh-pp-list">
            <li>
              <button type="button" className="dsh-pp-row" aria-pressed={!value.length} onClick={() => onChange([])}>
                <span className="dsh-pp-ic"><Ic n="layers" /></span>
                <span className="dsh-pp-t"><b>{t(isSym ? 'sig2.allSyms' : 'sig2.allStrats')}</b></span>
                <span className="dsh-pp-check"><Ic n="check" /></span>
              </button>
            </li>
            {options.map((o) => (
              <li key={o.value}>
                <button type="button" className="dsh-pp-row" aria-pressed={value.includes(o.value)} onClick={() => toggle(o.value)}>
                  {isSym && o.symbol ? <SymbolLogo symbol={o.symbol} size={36} /> : <span className="dsh-pp-ic"><Ic n="target" /></span>}
                  <span className="dsh-pp-t"><b>{o.label}</b>{o.sub ? <small>{o.sub}</small> : null}</span>
                  <span className="dsh-pp-check"><Ic n="check" /></span>
                </button>
              </li>
            ))}
          </ul>
          <p className="dsh-pp-note">{t('sig2.fNote')}</p>
        </div>,
        host,
      )}
    </>
  )
}
