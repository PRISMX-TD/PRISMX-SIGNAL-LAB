// 2.0 起止日期（交易页「历史」和「日志」共用）：两颗胶囊钮，点一颗从它下面长出一张自己画的月历，
// 不用浏览器自带的日期框（那个日历没法配色，12-21 用户要求补上设计）。
// 起止之间连成一段淡紫，选中的那天是紫色实心，今天带一圈细环；选起始时截止之后的日子不能点，反之亦然，未来不能点。
// 键盘：方向键按天 / 按周走，PageUp / PageDown 翻月，Enter 选中，Esc 关上。值是 'YYYY-MM-DD'，空串 = 不设。
//
// 2.0 from–to date range (shared by the trade page's History and Log tabs): two pill buttons, each growing
// a hand-drawn month calendar instead of the browser's unstyleable date picker. The span between the two
// dates is tinted, the picked day is solid violet, today has a ring; days that would invert the range or lie
// in the future are disabled. Arrows move by day / week, PageUp / PageDown by month, Enter picks, Esc closes.
// Values are 'YYYY-MM-DD'; '' means unset.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { LOCALE_TAG, currentLang } from '../../i18n'
import { usePop } from '../dash2/Pop'
import Ic from '../dash2/Ic'

const p2 = (n: number) => String(n).padStart(2, '0')
export const isoOf = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
const dateOf = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d) }
const addDays = (s: string, n: number) => { const d = dateOf(s); d.setDate(d.getDate() + n); return isoOf(d) }
const addMonths = (s: string, n: number) => {
  const d = dateOf(s)
  const day = d.getDate()
  d.setDate(1); d.setMonth(d.getMonth() + n)
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  d.setDate(Math.min(day, last))
  return isoOf(d)
}
const clamp = (s: string, lo: string, hi: string) => (lo && s < lo ? lo : hi && s > hi ? hi : s)

function Chev({ d }: { d: 'l' | 'r' }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d === 'l' ? 'm15 6-6 6 6 6' : 'm9 6 6 6-6 6'} />
    </svg>
  )
}

/** 一张月历 / one month calendar */
function Cal({ value, from, to, min, max, onPick, onClear, label }: {
  value: string; from: string; to: string; min: string; max: string
  onPick: (iso: string) => void; onClear: () => void; label: string
}) {
  const { t } = useTranslation()
  const today = isoOf(new Date())
  const [focus, setFocus] = useState(() => clamp(value || (max && max < today ? max : today), min, max))
  const view = focus.slice(0, 7)
  const grid = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  useEffect(() => {
    // 打开时焦点落在选中 / 今天那格；之后键盘走到哪焦点跟到哪 / focus the active day on open and after keyboard moves
    grid.current?.querySelector<HTMLButtonElement>(`[data-d="${focus}"]`)?.focus({ preventScroll: !moved.current })
    moved.current = true
  }, [focus])

  const tag = LOCALE_TAG[currentLang()]
  const title = new Intl.DateTimeFormat(tag, { year: 'numeric', month: 'long' }).format(dateOf(`${view}-01`))
  // 周一开头 / weeks start on Monday
  const wk = useMemo(() => {
    const f = new Intl.DateTimeFormat(tag, { weekday: 'narrow' })
    return Array.from({ length: 7 }, (_, i) => f.format(new Date(2024, 0, 1 + i)))   // 2024-01-01 是周一
  }, [tag])
  const days = useMemo(() => {
    const first = dateOf(`${view}-01`)
    const lead = (first.getDay() + 6) % 7
    const start = new Date(first); start.setDate(1 - lead)
    return Array.from({ length: 42 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return isoOf(d) })
  }, [view])
  const off = (d: string) => (!!min && d < min) || (!!max && d > max)
  const lo = from || '', hi = to || ''

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, () => string> = {
      ArrowLeft: () => addDays(focus, -1), ArrowRight: () => addDays(focus, 1),
      ArrowUp: () => addDays(focus, -7), ArrowDown: () => addDays(focus, 7),
      PageUp: () => addMonths(focus, -1), PageDown: () => addMonths(focus, 1),
      Home: () => addDays(focus, -((dateOf(focus).getDay() + 6) % 7)), End: () => addDays(focus, 6 - ((dateOf(focus).getDay() + 6) % 7)),
    }
    const f = step[e.key]
    if (!f) return
    e.preventDefault()
    setFocus(clamp(f(), min, max))
  }
  const monthOk = (n: number) => {
    const m = addMonths(`${view}-01`, n).slice(0, 7)
    return !(min && m < min.slice(0, 7)) && !(max && m > max.slice(0, 7))
  }

  return (
    <div className="dsh-dp-cal">
      <header className="dsh-dp-h">
        <b aria-live="polite">{title}</b>
        <button type="button" className="dsh-dp-nav" disabled={!monthOk(-1)} aria-label={t('tr2.dp.prevMonth')} onClick={() => setFocus(clamp(addMonths(focus, -1), min, max))}><Chev d="l" /></button>
        <button type="button" className="dsh-dp-nav" disabled={!monthOk(1)} aria-label={t('tr2.dp.nextMonth')} onClick={() => setFocus(clamp(addMonths(focus, 1), min, max))}><Chev d="r" /></button>
      </header>
      <div className="dsh-dp-wk" aria-hidden="true">{wk.map((w, i) => <span key={i} className={i >= 5 ? 'dsh-dp-we' : undefined}>{w}</span>)}</div>
      <div ref={grid} className="dsh-dp-g" role="grid" aria-label={`${label} · ${title}`} onKeyDown={onKey}>
        {days.map((d) => {
          const inMonth = d.slice(0, 7) === view
          const inSpan = !!lo && !!hi && d > lo && d < hi
          const edge = d === lo || d === hi
          return (
            <button
              key={d}
              type="button"
              data-d={d}
              role="gridcell"
              tabIndex={d === focus ? 0 : -1}
              disabled={off(d)}
              aria-selected={d === value}
              aria-current={d === today ? 'date' : undefined}
              aria-label={new Intl.DateTimeFormat(tag, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(dateOf(d))}
              className={[
                'dsh-dp-d num',
                !inMonth && 'dsh-dp-out',
                inSpan && 'dsh-dp-in',
                edge && lo && hi && lo !== hi && (d === lo ? 'dsh-dp-lo' : 'dsh-dp-hi'),
                d === value && 'dsh-dp-on',
                d === today && 'dsh-dp-td',
              ].filter(Boolean).join(' ')}
              onClick={() => onPick(d)}
            >
              <span>{Number(d.slice(8))}</span>
            </button>
          )
        })}
      </div>
      <footer className="dsh-dp-f">
        <button type="button" disabled={!value} onClick={onClear}>{t('tr2.h.clear')}</button>
        <button type="button" disabled={off(today)} onClick={() => onPick(today)}>{t('tr2.h.today')}</button>
      </footer>
    </div>
  )
}

/** 一颗日期钮 + 它的月历 / one date button and its calendar */
function DateBtn({ value, from, to, min, max, label, onChange }: {
  value: string; from: string; to: string; min: string; max: string; label: string
  onChange: (v: string) => void
}) {
  const pop = usePop()
  // 关上时留一拍给收回的动画 / keep it mounted for the closing animation
  const [shown, setShown] = useState(false)
  // 朝哪边长：右边放得下就靠左对齐往右长，放不下就靠右对齐往左长 / grow rightwards if it fits, else leftwards
  const [align, setAlign] = useState<'left' | 'right'>('left')
  useEffect(() => {
    if (pop.open) { setShown(true); return }
    const id = window.setTimeout(() => setShown(false), 180)
    return () => window.clearTimeout(id)
  }, [pop.open])
  const tag = LOCALE_TAG[currentLang()]
  const text = value ? new Intl.DateTimeFormat(tag, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(dateOf(value)) : label
  const pick = (v: string) => { onChange(v); pop.close() }
  return (
    <span className="dsh-dp">
      <button
        ref={pop.btn}
        type="button"
        className={`dsh-dp-b${value ? ' dsh-dp-set' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        aria-label={value ? `${label} ${text}` : label}
        onClick={() => {
          const r = pop.btn.current?.getBoundingClientRect()
          if (r && !pop.open) setAlign(r.left + Math.min(320, window.innerWidth - 24) > document.documentElement.clientWidth - 12 ? 'right' : 'left')
          pop.setOpen((o) => !o)
        }}
      >
        <Ic n="cal" /><span className="num">{text}</span>
      </button>
      {shown && (
        <div ref={pop.panel} role="dialog" aria-label={label} className={`dsh-dp-pop dsh-dp-${align}${pop.open ? ' dsh-on' : ''}`}>
          <Cal value={value} from={from} to={to} min={min} max={max} label={label} onPick={pick} onClear={() => pick('')} />
        </div>
      )}
    </span>
  )
}

export default function DateRange({ from, to, onFrom, onTo, fromLabel, toLabel, max }: {
  from: string; to: string
  onFrom: (v: string) => void; onTo: (v: string) => void
  fromLabel: string; toLabel: string
  /** 最晚能选到哪天，默认今天 / latest selectable day, today by default */
  max?: string
}) {
  const last = max ?? isoOf(new Date())
  return (
    <div className="dsh-dr" role="group">
      <DateBtn value={from} from={from} to={to} min="" max={to && to < last ? to : last} label={fromLabel} onChange={onFrom} />
      <span className="dsh-dr-sep" aria-hidden="true">–</span>
      <DateBtn value={to} from={from} to={to} min={from} max={last} label={toLabel} onChange={onTo} />
    </div>
  )
}
