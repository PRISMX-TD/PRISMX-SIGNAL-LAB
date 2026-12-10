// 基本面分析（2026-12-10，原名「经济数据面」）：每个品种一张卡，给出「偏多 / 中性 / 偏空」和主要原因，展开看每个因素。
// 数据全来自免费公开来源（美联储 / 财政部、CFTC、GDELT、FXSSI）和我们自己的财经日历、报价，见后端
// services/fundamentals。正式推出前只有管理员看得到：入口按 /auth/me 的 fundamentalsVisible 露，接口
// 对其他人回 404；管理员在页面顶部可以一键公开 / 收回。只做展示和分析，不接进信号或下单。
// Economic-data panel: one card per symbol with a bullish / neutral / bearish read and its main reasons,
// expandable per factor. Admin-only until launch (entry follows fundamentalsVisible, the API 404s for
// others); admins can publish / unpublish from the banner. Display only, never wired into signals.
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate } from 'react-router-dom'
import { fundamentalsApi } from '../api/client'
import type { FundBias, FundFactor, FundSymbol, FundamentalsData } from '../api/types'
import { useAuth } from '../store/auth'

const REFRESH_MS = 5 * 60 * 1000

const BIAS_CLS: Record<FundBias, string> = {
  strong_bull: 'bg-up/20 text-up border-up/40',
  bull: 'bg-up/10 text-up border-up/25',
  neutral: 'bg-white/[0.05] text-neutral-300 border-white/10',
  bear: 'bg-down/10 text-down border-down/25',
  strong_bear: 'bg-down/20 text-down border-down/40',
  insufficient: 'bg-white/[0.03] text-neutral-500 border-white/10',
}

const fmt = (v: unknown, digits = 2): string | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(digits) : String(v)
}
const signed = (v: unknown, digits = 2): string | null => {
  const s = fmt(v, digits)
  return s !== null && Number(v) > 0 ? `+${s}` : s
}

// 分数一律按百分比显示：-0.56 → -56%，+0.43 → +43%（Rex 2026-12-10）/ scores shown as percentages
const pct = (v: number | null | undefined): string | null => {
  if (v === null || v === undefined || !Number.isFinite(v)) return null
  const n = Math.round(v * 100)
  return `${n > 0 ? '+' : ''}${n}%`
}
// 中性区间 ±15%，与后端 scoring.MILD 一致 / neutral band, matches the backend's scoring.MILD
const NEUTRAL = 0.15
const toX = (v: number) => ((Math.max(-1, Math.min(1, v)) + 1) / 2) * 100

// 刻度条：左红（空）→ 中间暗（中性）→ 右绿（多），白色竖条标出当前分数，虚线标出中性区间。
// compact 用在每个因素下面：不带文字标签、细一些。
// Gauge: red (bearish) → dim (neutral) → green (bullish), a white tick at the score, dashed marks at the
// neutral band. `compact` is the slim, label-free version under each factor.
function Gauge({ score, compact = false }: { score: number | null | undefined; compact?: boolean }) {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const has = score !== null && score !== undefined && Number.isFinite(score)
  const h = compact ? 'h-1' : 'h-2'
  return (
    <div className="w-full">
      {!compact && (
        <div className="mb-1.5 flex items-center text-[11px] font-medium">
          <span className="text-down">▼ {tt('fundamentals.gauge.bear')} -100%</span>
          <span className="mx-auto text-neutral-400">{tt('fundamentals.gauge.neutral')} ±{NEUTRAL * 100}%</span>
          <span className="text-up">+100% {tt('fundamentals.gauge.bull')} ▲</span>
        </div>
      )}
      <div className={`relative ${h} w-full rounded-full ${has ? '' : 'opacity-40'}`}
        style={{ background: 'linear-gradient(90deg, rgb(var(--down-rgb)) 0%, rgb(var(--down-rgb) / .35) 30%, rgb(255 255 255 / .07) 50%, rgb(var(--up-rgb) / .35) 70%, rgb(var(--up-rgb)) 100%)' }}>
        {!compact && [toX(-NEUTRAL), toX(NEUTRAL)].map((x) => (
          <span key={x} className="absolute -top-0.5 -bottom-0.5 border-l border-dashed border-white/35" style={{ left: `${x}%` }} />
        ))}
        {has && (
          <span className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_6px_rgba(255,255,255,.6)] ${compact ? 'h-2.5 w-[3px]' : 'h-5 w-1'}`}
            style={{ left: `${toX(score as number)}%` }} />
        )}
      </div>
    </div>
  )
}

function useFactorText() {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const na = tt('fundamentals.na')
  const move = (v: unknown) =>
    v === null || v === undefined ? na : Number(v) > 0 ? tt('fundamentals.move.hike') : Number(v) < 0 ? tt('fundamentals.move.cut') : tt('fundamentals.move.hold')
  return (f: FundFactor): string => {
    const d = f.detail
    const o = (v: string | null) => v ?? na
    switch (f.key) {
      case 'real_yield':
      case 'inflation_exp':
        return tt(`fundamentals.d.${f.key}`, { v: o(fmt(d.value)), c: o(signed(d.change)) })
      case 'usd':
        return tt('fundamentals.d.usd', { c: o(signed(d.change)) })
      case 'fed_path':
        return tt('fundamentals.d.fed_path', { two: o(fmt(d.twoYear)), fed: o(fmt(d.fedUpper)), s: o(signed(d.spread)) })
      case 'stress':
        return tt('fundamentals.d.stress', { v: o(fmt(d.value)) })
      case 'geo':
        return tt('fundamentals.d.geo', { r: o(fmt(d.ratio)) })
      case 'cot':
        return tt('fundamentals.d.cot', { n: o(fmt(d.netPct, 1)), p: o(fmt(d.percentile === null || d.percentile === undefined ? null : Number(d.percentile) * 100, 0)) })
      case 'retail':
        return tt('fundamentals.d.retail', { l: o(fmt(d.longPct, 0)) })
      case 'surprise':
        return tt('fundamentals.d.surprise', { base: d.base, quote: d.quote, b: o(pct(d.baseScore === null || d.baseScore === undefined ? null : Number(d.baseScore))), q: o(pct(d.quoteScore === null || d.quoteScore === undefined ? null : Number(d.quoteScore))), bn: d.baseN ?? 0, qn: d.quoteN ?? 0 })
      case 'policy':
        return tt('fundamentals.d.policy', { base: d.base, quote: d.quote, b: move(d.baseMove), q: move(d.quoteMove) })
      case 'rate_diff':
        return tt('fundamentals.d.rate_diff', { base: d.base, quote: d.quote, b: o(fmt(d.baseRate)), q: o(fmt(d.quoteRate)) })
      case 'gold_drivers':
        return tt('fundamentals.d.gold_drivers', { s: o(pct(d.score === null || d.score === undefined ? null : Number(d.score))) })
      case 'industry':
        return tt('fundamentals.d.industry', { a: d.above ?? 0, b: d.below ?? 0 })
      case 'gsr':
        return tt('fundamentals.d.gsr', { r: o(fmt(d.ratio)), z: o(signed(d.z)) })
      default:
        return ''
    }
  }
}

function SymbolCard({ s }: { s: FundSymbol }) {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const [open, setOpen] = useState(false)
  const text = useFactorText()
  if (s.status === 'unsupported') {
    return (
      <div className="card glass p-4 sm:p-5 opacity-70">
        <div className="flex items-baseline gap-2">
          <span className="text-base font-bold text-white">{s.symbol}</span>
          <span className="text-xs text-neutral-500">{tt(`fundamentals.sym.${s.symbol}`)}</span>
        </div>
        <p className="mt-3 text-xs text-neutral-500">{tt('fundamentals.unsupported')}</p>
      </div>
    )
  }
  const bias = s.bias ?? 'insufficient'
  const reasons = (keys: string[] | undefined) => (keys ?? []).map((k) => tt(`fundamentals.f.${k}`)).join(tt('fundamentals.sep'))
  return (
    <div className="card glass p-4 sm:p-5">
      <div className="flex items-center gap-2">
        <span className="text-base font-bold text-white">{s.symbol}</span>
        <span className="text-xs text-neutral-500">{tt(`fundamentals.sym.${s.symbol}`)}</span>
        <span className={`ml-auto rounded-md border px-2 py-0.5 text-xs font-semibold ${BIAS_CLS[bias]}`}>
          {tt(`fundamentals.bias.${bias}`)}
        </span>
      </div>
      <div className="mt-3 flex items-end gap-3">
        <Gauge score={s.score} />
        <span className={`num w-14 shrink-0 text-right text-base font-semibold ${(s.score ?? 0) >= NEUTRAL ? 'text-up' : (s.score ?? 0) <= -NEUTRAL ? 'text-down' : 'text-neutral-300'}`}>
          {pct(s.score) ?? '—'}
        </span>
      </div>
      <div className="mt-3 space-y-1 text-xs">
        {!!s.drivers?.up.length && (
          <p><span className="text-up">▲ {tt('fundamentals.up')}</span> <span className="text-neutral-300">{reasons(s.drivers.up)}</span></p>
        )}
        {!!s.drivers?.down.length && (
          <p><span className="text-down">▼ {tt('fundamentals.down')}</span> <span className="text-neutral-300">{reasons(s.drivers.down)}</span></p>
        )}
        <p className="text-neutral-500">{tt('fundamentals.coverage', { n: Math.round((s.coverage ?? 0) * 100) })}</p>
      </div>
      <button type="button" onClick={() => setOpen((v) => !v)} className="btn-ghost mt-3 px-3 py-1.5 text-xs" aria-expanded={open}>
        {open ? tt('fundamentals.hide') : tt('fundamentals.show')}
      </button>
      {open && (
        <ul className="mt-3 space-y-2.5 border-t border-white/[0.07] pt-3">
          {(s.factors ?? []).map((f) => (
            <li key={f.key} className="text-xs">
              <div className="flex items-center gap-2">
                <span className="font-medium text-neutral-200">{tt(`fundamentals.f.${f.key}`)}</span>
                <span className="text-[10px] text-neutral-500">{tt('fundamentals.weight', { n: Math.round(f.weight * 100) })}</span>
                <span className={`num ml-auto ${f.score === null ? 'text-neutral-500' : f.score > 0.01 ? 'text-up' : f.score < -0.01 ? 'text-down' : 'text-neutral-300'}`}>
                  {f.score === null ? tt('fundamentals.na') : pct(f.score)}
                </span>
              </div>
              <div className="mt-1.5"><Gauge score={f.score} compact /></div>
              <p className="mt-1 text-neutral-400">
                {text(f)}
                {f.asOf && <span className="ml-1 text-neutral-600">· {f.asOf}</span>}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function AdminBar({ data, onChange }: { data: FundamentalsData; onChange: (d: FundamentalsData) => void }) {
  const { t } = useTranslation()
  const tt = (k: string) => String(t(k))
  const [busy, setBusy] = useState<'pub' | 'refresh' | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const togglePublic = async () => {
    const next = !data.public
    if (!window.confirm(tt(next ? 'fundamentals.admin.confirmOpen' : 'fundamentals.admin.confirmClose'))) return
    setBusy('pub'); setErr(null)
    try {
      const s = await fundamentalsApi.saveSettings({ public: next })
      onChange({ ...data, public: s.public })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(null) }
  }
  const refresh = async () => {
    setBusy('refresh'); setErr(null)
    try {
      const d = await fundamentalsApi.refresh()
      onChange({ ...d, ready: true, public: data.public })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(null) }
  }
  return (
    <div className={`mb-4 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2.5 text-xs ${data.public ? 'border-up/30 bg-up/[0.06]' : 'border-amber-400/30 bg-amber-400/[0.06]'}`}>
      <span className={data.public ? 'text-up' : 'text-amber-300'}>
        {tt(data.public ? 'fundamentals.admin.isPublic' : 'fundamentals.admin.isHidden')}
      </span>
      <button type="button" className="btn-ghost ml-auto px-3 py-1.5 text-xs" disabled={busy !== null} onClick={() => void refresh()}>
        {busy === 'refresh' ? tt('fundamentals.admin.refreshing') : tt('fundamentals.admin.refresh')}
      </button>
      <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={busy !== null} onClick={() => void togglePublic()}>
        {tt(data.public ? 'fundamentals.admin.close' : 'fundamentals.admin.open')}
      </button>
      {err && <span className="basis-full text-down">{err}</span>}
    </div>
  )
}

export default function FundamentalsPage() {
  const { t } = useTranslation()
  const tt = (k: string, o?: Record<string, unknown>) => String(t(k, o))
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const [data, setData] = useState<FundamentalsData | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await fundamentalsApi.get())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    if (!user?.fundamentalsVisible) return
    void load()
    const id = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(id)
  }, [load, user?.fundamentalsVisible])

  if (user && !user.fundamentalsVisible) return <Navigate to="/dashboard" replace />

  const updated = data?.updatedAt ? new Date(data.updatedAt).toLocaleString() : null
  return (
    <div className="mx-auto max-w-[1520px]">
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="text-xl font-bold text-white">{tt('nav.fundamentals')}</h1>
        <p className="text-xs text-neutral-400">{tt('fundamentals.subtitle')}</p>
        {updated && <span className="ml-auto text-xs text-neutral-500">{tt('fundamentals.updated', { t: updated })}</span>}
      </div>
      {isAdmin && data && <AdminBar data={data} onChange={setData} />}
      {error && !data && <p className="sup-msg err">{error}</p>}
      {!data && !error && <div className="skeleton h-40 rounded-xl" />}
      {data && !data.ready && <p className="text-sm text-neutral-400">{tt('fundamentals.notReady')}</p>}
      {data?.ready && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {(data.symbols ?? []).map((s) => <SymbolCard key={s.symbol} s={s} />)}
        </div>
      )}
      {data?.ready && (
        <div className="mt-6 space-y-2 text-[11px] leading-relaxed text-neutral-500">
          <p>{tt('fundamentals.howto')}</p>
          <p>{tt('fundamentals.disclaimer')}</p>
          <p>
            {tt('fundamentals.sources')}{' '}
            {(data.credits ?? []).map((c, i) => (
              <span key={c.key}>
                {i > 0 && ' · '}
                {c.url ? <a href={c.url} target="_blank" rel="noopener noreferrer" className="underline hover:text-neutral-300">{c.name}</a> : c.name}
              </span>
            ))}
          </p>
        </div>
      )}
    </div>
  )
}
