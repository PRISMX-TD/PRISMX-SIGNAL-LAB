// 2.0 信号页「策略介绍」（样稿 03 页面样稿/信号.html）：
//   列表——每条策略一整行，左边策略图往右淡出，中间名字、口号、说明和品种 / 周期 / 指标，右边适用行情、
//         典型持仓和风险回报比（同信号票据那条止损｜止盈尺）；
//   详情（/app/strategy/:id）——策略图长成页头；左栏规格、目录（读到哪一节亮哪一节）、「看进行中的信号」
//         「看它的时段胜率」；正文照后台写的排，「01 | 标题」这样的编号小节把编号拎到左边；最后是其他策略。
// 内容全部来自后台（GET /signals/platform-strategies）；后台没填的项目不出现，不留空格子。
// 刻意不放胜率、盈亏金额等业绩数字：风险回报比是下单时止损和止盈之比，是策略参数（见旧版注释）。
//
// Strategy guide for the 2.0 signals page: full-width rows, and a detail page whose image grows
// into the header, with a spec rail, a table of contents that follows the reading position, links
// to the strategy's live signals and its hourly win rate, the admin-written article, and the other
// strategies. Everything is admin content; missing fields are left out rather than shown empty.
import { Fragment, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { signalApi } from '../../api/client'
import type { AdminStrategyWinRate, PlatformStrategy } from '../../api/types'
import { displaySymbol, localizeApiError } from '../../api/utils'
import { useLive } from '../../store/live'
import { usePrefs } from '../../store/prefs'
import { announcementRichBody, imageDims, parseRichBody } from '../../utils/richText'
import { safeHttpUrl } from '../../utils/safeUrl'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import RichText from '../RichText'
import { effectiveStatus } from '../signals/SignalView'
import { resolveWinratePick } from '../winrate/useWinratePick'
import { pick } from '../strategyGuide'

/* ───────── 数据：列表、详情、页签上的条数共用 / shared by list, detail and tab count ───────── */

// 先给缓存、再重拉（stale-while-revalidate）：每次挂载（进信号页、切到「策略介绍」、打开详情）
// 都立刻显示上次拿到的列表，同时在后台重拉一次，后台新发布的策略不用整页刷新就会出现。
// 同一时刻多处挂载共用一个请求（inflight）；拉到新列表后通知所有正挂着的使用方。
// Stale-while-revalidate: every mount shows the cached list at once and refetches in the
// background, so newly published strategies appear without a full reload. Simultaneous mounts
// share one request (inflight); a fresh list is pushed to every mounted user.
let cache: PlatformStrategy[] | null = null
let inflight: Promise<PlatformStrategy[]> | null = null
const subs = new Set<(x: PlatformStrategy[]) => void>()
function loadGuides(): Promise<PlatformStrategy[]> {
  if (!inflight) {
    inflight = signalApi.platformStrategies()
      .then((r) => {
        const next = [...r.items].sort((a, b) => a.order - b.order)
        cache = next
        subs.forEach((f) => f(next))
        return next
      })
      .finally(() => { inflight = null })
  }
  return inflight
}
export function useGuides() {
  const [items, setItems] = useState<PlatformStrategy[] | null>(cache)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const onFresh = (x: PlatformStrategy[]) => { if (alive) { setItems(x); setError(null) } }
    subs.add(onFresh)
    loadGuides().catch((e: unknown) => {
      // 重拉失败时手上的缓存照常显示；没有缓存才落成空列表 + 原因
      // A failed refetch keeps showing the cache; only with nothing cached does it fall back to empty + reason
      if (alive) { setError(localizeApiError(e instanceof Error ? e.message : String(e))); setItems((v) => v ?? []) }
    })
    return () => { alive = false; subs.delete(onFresh) }
  }, [])
  return { items, error }
}

// 后台的介绍和信号上的策略名不是同一个字段（介绍里没有信号策略的 id）：「AIFT 超级突破系统」对「AIFT」、「棱镜突破」对「棱镜突破策略」。
// 先按名字精确对（去掉空格、忽略大小写后相等）；对不上才退回「一方包含另一方」，而且只在两头都唯一时才算：
// 只有一个信号名对得上这条介绍，且这个信号名不和别的介绍对得上。以前取「包含里最长的」，可能对到别的策略上。
// The write-up and the signals name strategies separately (the write-up carries no signal-strategy id). An exact name
// match (ignoring spaces and case) wins; otherwise fall back to one-contains-the-other only when it is unique both ways:
// one signal name fits this write-up and that name fits no other write-up. It used to take the longest containment,
// which could land on the wrong strategy.
const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase()
const ownNames = (s: PlatformStrategy) => [s.nameZh, s.nameEn].map(norm).filter(Boolean)
const loose = (s: PlatformStrategy, n: string) => { const k = norm(n); return !!k && ownNames(s).some((o) => o.includes(k) || k.includes(o)) }
export function signalNameOf(s: PlatformStrategy, names: string[], all: PlatformStrategy[] = [s]): string | null {
  const own = ownNames(s)
  const exact = names.find((n) => own.includes(norm(n)))
  if (exact) return exact
  const hit = names.filter((n) => loose(s, n) && !all.some((g) => g.id !== s.id && loose(g, n)))
  return hit.length === 1 ? hit[0] : null
}

/* ───────── 小部件 / pieces ───────── */

// 简介第一句当口号，后面的当说明 / the summary's first sentence is the tagline
function says(t: string) {
  const p = String(t || '').split(/\s{2,}|\n+/).map((x) => x.trim()).filter(Boolean)
  return { head: p[0] ?? '', rest: p.slice(1).join('') }
}

function Pic({ s, name, ext }: { s: PlatformStrategy; name: string; ext?: boolean }) {
  const src = safeHttpUrl(s.imageUrl)
  if (!src) return ext ? null : <div className="dsh-gx dsh-gx-t" aria-hidden="true">{name}</div>
  return (
    <div className="dsh-gx" aria-hidden="true">
      {ext && <span className="dsh-gx-x"><img src={src} alt="" loading="lazy" /></span>}
      {/* 宽高用上传时记在地址里的真实尺寸（#w=…&h=…）；没有就不写，占位交给 CSS 定好比例的框，不再假定 1254×1254 正方形
          Real size from the upload's URL fragment (#w=…&h=…); without one, no attributes and the CSS box keeps its ratio —
          no more assuming a 1254×1254 square */}
      <img className="dsh-gx-im" src={src} {...(imageDims(src) ?? {})} alt="" loading={ext ? undefined : 'lazy'} />
    </div>
  )
}

function RrBox({ raw }: { raw: string }) {
  const { t } = useTranslation()
  if (!raw) return null
  const m = /(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)/.exec(raw)
  if (!m || !(+m[1] > 0) || !(+m[2] > 0)) return <div className="dsh-gf dsh-rr"><dt>{t('signals.guide.riskReward')}</dt><dd>{raw}</dd></div>
  const k = String(Number((+m[2] / +m[1]).toFixed(2)))
  const e = Math.min(0.92, Math.max(0.08, 1 / (1 + +k)))
  return (
    <div className="dsh-gf dsh-rr">
      <dt>{t('signals.guide.riskReward')}</dt>
      <dd>
        <b className="num">1 : {k}</b>
        <span className="dsh-track" style={{ '--e': e.toFixed(4) } as CSSProperties} aria-hidden="true"><span className="dsh-track-risk" /><span className="dsh-track-rew" /><i className="dsh-track-entry" /></span>
        <span className="dsh-gf-k" aria-hidden="true"><span>{t('sig2.g.sl1')}</span><span>{t('sig2.g.tpK', { k })}</span></span>
      </dd>
    </div>
  )
}
const Fact = ({ k, v }: { k: string; v: ReactNode }) => (v ? <div className="dsh-gf"><dt>{k}</dt><dd>{v}</dd></div> : null)

function Chips({ s }: { s: PlatformStrategy }) {
  const { t } = useTranslation()
  const syms = s.symbols ?? [], tfs = s.timeframes ?? [], inds = s.indicators ?? []
  if (!syms.length && !tfs.length && !inds.length) return null
  return (
    <div className="dsh-gm">
      {syms.length > 0 && (
        <span className="dsh-gm-s" role="img" aria-label={t('sig2.g.symsAria', { list: syms.map(displaySymbol).join(t('sig2.g.listSep')) })}>
          {syms.map((c) => <span key={c} title={displaySymbol(c)}><SymbolLogo symbol={c} size={26} /></span>)}
        </span>
      )}
      {tfs.length > 0 && <span className="dsh-gm-t num">{tfs.map((x) => <span key={x}>{x}</span>)}</span>}
      {inds.length > 0 && <span className="dsh-gm-i">{inds.map((x) => <span key={x}>{x}</span>)}</span>}
    </div>
  )
}

/* ───────── 列表 / list ───────── */

function Card({ s, isZh }: { s: PlatformStrategy; isZh: boolean }) {
  const { t } = useTranslation()
  const name = pick(s.nameZh, s.nameEn, isZh)
  const sum = says(pick(s.summaryZh, s.summaryEn, isZh))
  return (
    <article className={`dsh-gc${safeHttpUrl(s.imageUrl) ? '' : ' dsh-no-im'}`}>
      <Pic s={s} name={name} ext />
      <div className="dsh-gc-main">
        <h2>{name}</h2>
        {sum.head && <p className="dsh-gc-tag">{sum.head}</p>}
        {sum.rest && <p className="dsh-gc-sum">{sum.rest}</p>}
        <Chips s={s} />
      </div>
      <dl className="dsh-gc-spec">
        <Fact k={t('signals.guide.marketRegime')} v={pick(s.marketRegimeZh, s.marketRegimeEn, isZh)} />
        <Fact k={t('signals.guide.holdingTime')} v={pick(s.holdingTimeZh, s.holdingTimeEn, isZh)} />
        <RrBox raw={s.riskReward} />
      </dl>
      <p className="dsh-gc-go">
        <Link className="dsh-link" to={`/app/strategy/${encodeURIComponent(s.id)}`} aria-label={t('sig2.g.readAria', { name })}>
          {t('signals.guide.readMore')}<Ic n="right" />
        </Link>
      </p>
    </article>
  )
}

export function StrategyList() {
  const { t, i18n } = useTranslation()
  const isZh = !!i18n.language?.startsWith('zh')
  const { items, error } = useGuides()
  if (items == null) return <div className="dsh-gl" aria-busy="true"><div className="dsh-gc dsh-sk" /><div className="dsh-gc dsh-sk" /></div>
  if (!items.length) return <p className="dsh-st-empty">{error ?? t('signals.guide.empty')}</p>
  return (
    <>
      <div className="dsh-gl">{items.map((s) => <Card key={s.id} s={s} isZh={isZh} />)}</div>
      <p className="dsh-st-disc">{t('signals.guide.disclaimer')}</p>
    </>
  )
}

/* ───────── 正文：按后台的富文本排 / the article ───────── */

type Part = { k: 'h2'; text: string; html: string } | { k: 'step'; no: string; title: string; html: string } | { k: 'html'; html: string }

// 把正文拆成几段：大标题（进目录）、编号小节、其余照原样。每段 HTML 仍交给 RichText 按白名单过一遍。
// Split the body into headings (for the TOC), numbered steps and plain runs; every run still
// goes through RichText's whitelist.
function splitArticle(html: string): Part[] {
  const body = parseRichBody(html)
  if (!body) return html ? [{ k: 'html', html }] : []
  const out: Part[] = []
  let step: Extract<Part, { k: 'step' }> | null = null
  let run: Extract<Part, { k: 'html' }> | null = null
  const push = (h: string) => {
    if (step) { step.html += h; return }
    if (!run) { run = { k: 'html', html: '' }; out.push(run) }
    run.html += h
  }
  for (const n of Array.from(body.childNodes)) {
    if (n.nodeType === 3) { if ((n.nodeValue ?? '').trim()) push(`<p>${(n.nodeValue ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</p>`); continue }
    if (n.nodeType !== 1) continue
    const el = n as Element
    const tag = el.tagName
    // 空段落去掉 / drop empty paragraphs
    if (tag === 'P' && !el.textContent?.trim() && !el.querySelector('img')) continue
    if (tag === 'H2') { step = null; run = null; out.push({ k: 'h2', text: el.textContent?.trim() ?? '', html: el.innerHTML }); continue }
    const m = tag === 'H3' ? /^\s*(\d{1,2})\s*[|｜]\s*(.+)$/.exec(el.textContent ?? '') : null
    if (m) { run = null; step = { k: 'step', no: m[1], title: m[2].trim(), html: '' }; out.push(step); continue }
    if (tag === 'H3') step = null
    push(el.outerHTML)
  }
  return out
}

function Article({ s, isZh, onToc }: { s: PlatformStrategy; isZh: boolean; onToc: (toc: string[]) => void }) {
  const { t } = useTranslation()
  const html = useMemo(() => {
    const rich = announcementRichBody(s.blocks, isZh ? 'zh' : 'en')
    if (rich) return rich
    const legacy = pick(s.detailZh, s.detailEn, isZh)
    return legacy ? legacy.split(/\n+/).filter(Boolean).map((p) => `<p>${p.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</p>`).join('') : ''
  }, [s, isZh])
  const parts = useMemo(() => splitArticle(html), [html])
  const toc = useMemo(() => parts.filter((p): p is Extract<Part, { k: 'h2' }> => p.k === 'h2').map((p) => p.text), [parts])
  useEffect(() => { onToc(toc) }, [toc, onToc])
  let h = 0
  return (
    <article className="dsh-gd-text">
      {parts.map((p, i) => {
        if (p.k === 'h2') { const id = `dsh-gs-${h++}`; return <h2 key={i} id={id}><RichText html={p.html} className="dsh-gd-run" /></h2> }
        if (p.k === 'step') {
          return (
            <section key={i} className="dsh-g-step">
              <span className="dsh-g-no num" aria-hidden="true">{p.no}</span>
              <div><h3>{p.title}</h3><RichText html={p.html} className="dsh-gd-run" /></div>
            </section>
          )
        }
        return <RichText key={i} html={p.html} className="dsh-gd-run" />
      })}
      <p className="dsh-gd-disc">{t('signals.guide.disclaimer')}</p>
    </article>
  )
}

/* ───────── 详情 / detail ───────── */

export function StrategyDetail2({ id }: { id: string }) {
  const { t, i18n } = useTranslation()
  const isZh = !!i18n.language?.startsWith('zh')
  const navigate = useNavigate()
  const { items, error } = useGuides()
  const { signals } = useLive()
  const { setPref } = usePrefs()
  const [names, setNames] = useState<string[]>([])
  const [wr, setWr] = useState<AdminStrategyWinRate | null>(null)
  const [toc, setToc] = useState<string[]>([])
  const [at, setAt] = useState(0)

  useEffect(() => {
    let alive = true
    signalApi.strategyNames().then((r) => { if (alive) setNames(r.names) }).catch(() => {})
    signalApi.strategyAnalysis().then((r) => { if (alive) setWr(r) }).catch(() => {})
    return () => { alive = false }
  }, [])
  useEffect(() => { window.scrollTo({ top: 0 }) }, [id])

  // 目录跟着读到哪一节走 / the TOC follows the reading position
  useEffect(() => {
    if (toc.length < 2) return
    const spy = () => {
      let k = 0
      toc.forEach((_, i) => { const el = document.getElementById(`dsh-gs-${i}`); if (el && el.getBoundingClientRect().top < 160) k = i })
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) k = toc.length - 1
      setAt(k)
    }
    spy()
    window.addEventListener('scroll', spy, { passive: true })
    return () => window.removeEventListener('scroll', spy)
  }, [toc])

  if (items == null) return <div className="dsh-gd-hero dsh-sk" aria-busy="true" />
  const s = items.find((x) => x.id === id)
  if (!s) {
    return (
      <div className="dsh-st-miss">
        <p>{error ?? t('signals.guide.notFound')}</p>
        <Link className="dsh-btn dsh-ghost" to="/app?tab=strategies">{t('signals.guide.backToList')}</Link>
      </div>
    )
  }
  const name = pick(s.nameZh, s.nameEn, isZh)
  const sum = says(pick(s.summaryZh, s.summaryEn, isZh))
  const sigName = signalNameOf(s, names.length ? names : (wr?.strategies.map((x) => x.strategy) ?? []), items)
  const now = Date.now()
  const liveN = sigName ? signals.filter((x) => x.indicator === sigName && effectiveStatus(x, now) !== 'EXPIRED').length : 0
  const wrRow = sigName ? wr?.strategies.find((x) => x.strategy === sigName) : undefined
  const syms = s.symbols ?? [], tfs = s.timeframes ?? [], inds = s.indicators ?? []

  const seeLive = () => {
    if (!sigName) return
    setPref('signals', 'strategiesF', [sigName])
    setPref('signals', 'symbolsF', [])
    navigate('/app')
  }
  const seeHours = () => {
    if (!wr || !wrRow) return
    const p = resolveWinratePick(wr, { strategy: wrRow.strategy })
    if (p) setPref('winrate', 'pick', p)
    navigate('/app?tab=analysis')
  }
  const jump = (i: number) => document.getElementById(`dsh-gs-${i}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  return (
    <>
      <Link className="dsh-link dsh-st-back" to="/app?tab=strategies"><Ic n="left" />{t('signals.guide.backToList')}</Link>
      <header className={`dsh-gd-hero${safeHttpUrl(s.imageUrl) ? '' : ' dsh-no-im'}`}>
        <Pic s={s} name={name} ext />
        <div className="dsh-gd-top">
          <h2>{name}</h2>
          {sum.head && <p className="dsh-gc-tag">{sum.head}</p>}
          {sum.rest && <p className="dsh-gc-sum">{sum.rest}</p>}
        </div>
      </header>
      <div className="dsh-gd-body">
        <aside className="dsh-gd-rail" aria-label={t('sig2.g.spec')}>
          <dl>
            <RrBox raw={s.riskReward} />
            <Fact k={t('signals.guide.marketRegime')} v={pick(s.marketRegimeZh, s.marketRegimeEn, isZh)} />
            <Fact k={t('signals.guide.holdingTime')} v={pick(s.holdingTimeZh, s.holdingTimeEn, isZh)} />
            <Fact k={t('signals.guide.symbols')} v={syms.length ? <span className="dsh-gm-n">{syms.map((c) => <span key={c}><SymbolLogo symbol={c} size={20} />{displaySymbol(c)}</span>)}</span> : null} />
            <Fact k={t('signals.guide.timeframes')} v={tfs.length ? <span className="dsh-gm-t num">{tfs.map((x) => <span key={x}>{x}</span>)}</span> : null} />
            <Fact k={t('signals.guide.indicators')} v={inds.join(t('sig2.g.listSep'))} />
          </dl>
          {toc.length > 1 && (
            <nav className="dsh-gd-toc" aria-label={t('sig2.g.toc')}>
              <h3>{t('sig2.g.toc')}</h3>
              {toc.map((x, i) => <button key={i} type="button" aria-current={i === at ? 'true' : undefined} onClick={() => jump(i)}>{x}</button>)}
            </nav>
          )}
          {(liveN > 0 || wrRow) && (
            <div className="dsh-gd-act">
              {liveN > 0 && <button className="dsh-btn dsh-ghost" type="button" onClick={seeLive}>{t('sig2.g.seeLive')}<span className="num">{liveN}</span></button>}
              {wrRow && <button className="dsh-btn dsh-ghost" type="button" onClick={seeHours}>{t('sig2.g.seeHours')}<Ic n="arrow" /></button>}
            </div>
          )}
        </aside>
        <Article s={s} isZh={isZh} onToc={setToc} />
      </div>
      {items.length > 1 && (
        <section className="dsh-gd-more" aria-labelledby="dsh-h-more">
          <h2 id="dsh-h-more">{t('sig2.g.more')}</h2>
          <div className="dsh-gd-row">
            {items.filter((x) => x.id !== s.id).map((x) => {
              const n = pick(x.nameZh, x.nameEn, isZh)
              return (
                <Fragment key={x.id}>
                  <Link className="dsh-gp" to={`/app/strategy/${encodeURIComponent(x.id)}`}>
                    <Pic s={x} name={n} />
                    <b>{n}</b>
                    <small>{pick(x.marketRegimeZh, x.marketRegimeEn, isZh)}</small>
                  </Link>
                </Fragment>
              )
            })}
          </div>
        </section>
      )}
    </>
  )
}
