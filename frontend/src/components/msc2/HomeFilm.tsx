// 2.0 首页的影片（样稿 03 页面样稿/首页.html 的 #film，home.js 的 film_ / frame / chapter）：
// 滚动条就是时间——首屏是走完的行情，往下滚先倒回信号发出的那一刻，再往前走到下单、持仓、平仓、判定。
// 立体行情由 homeEngine（样稿的 home-film.js + home-story.js 原样搬来）画在背后一张固定的画布上，
// 这里负责压在上面的字、卡片、贴在价位线上的标签、滑动确认和底下的五段进度条。
// 每一帧的变化直接改 DOM（和样稿一样），不走 React 渲染，免得滚动时整页重绘。
// 首屏的大标题和按钮是普通的 React 标记：预渲染和没有 JS 时照样看得到。
//
// 2.0 home film (sample #film; home.js film_/frame/chapter): the scrollbar is the playhead — the
// first screen is a finished market, scrolling rewinds to the moment the signal fired, then walks
// through order, position, close and verdict. The 3D market is drawn by homeEngine (the sample's
// home-film.js + home-story.js, verbatim) on a fixed canvas behind; this component owns the copy,
// cards, price tags, slide-to-confirm and the five-step bar. Per-frame changes write the DOM
// directly (as the sample does) instead of re-rendering React. The hero is plain markup, so the
// prerender and no-JS visitors still see it.
import { Fragment, useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import SymbolLogo from '../charts/pro/SymbolLogo'
import Ic from '../dash2/Ic'
import { homeStory, type HomeStoryApi } from './homeEngine'
import type { LqConfirm, LqLens } from '../../lib/liquid/liquid.js'
import { lq } from './GlassMenu'

const cls = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')
const ENDS = ['win', 'loss', 'both', 'void'] as const
const VOID_Y = 12.2
// 价位都由引擎的同一套坐标算出来（入场 4,205.50 / 止损 4,198.50 / 止盈 4,219.50），和画面上的线对得上
// Prices come from the engine's own coordinates so they line up with the lines drawn.
const P = (y: number) => (4196.5 + y).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

export function prefersCalm(): boolean {
  // 动不动听产品里的「减少动效」（LQ.calm / html.lq-calm），不看系统设置
  // follow the in-app "reduce motion" choice (LQ.calm / html.lq-calm), not the OS setting
  if (typeof document === 'undefined') return false
  return !!lq()?.calm || document.documentElement.classList.contains('lq-calm')
}

// 滑动确认的钮里两颗图标（样稿 icon('arrow','go') + icon('check','ok')）/ the knob's two icons
const SVG = (d: string, c: string) => `<svg class="dsh-i ${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`
const KNOB = SVG('M5 12h14M13 6l6 6-6 6', 'go') + SVG('m5 12.5 4.5 4.5L19 7.5', 'ok')
// 引擎里的弹簧，类型里没写 / the engine's spring, not in the typings
type Cf = LqConfirm & { down: unknown; F: { snap(v: number): void } }

/** 跳到页面上的一段；「怎么运作」跳过首屏，直接到第一段 / jump to a section; "how it works" skips the hero */
export function jumpTo(id: string) {
  const el = document.getElementById(id)
  if (!el && id !== 'top') return
  let y = id === 'top' || !el ? 0 : el.getBoundingClientRect().top + window.pageYOffset
  if (id === 'film') {
    const st = document.querySelector<HTMLElement>('.dsh-fm-st')
    y += homeStory().GO[1] * (st?.offsetHeight ?? window.innerHeight)
  }
  window.scrollTo({ top: y, behavior: prefersCalm() ? 'auto' : 'smooth' })
}

/** 一行标题按逗号拆成几段，换行只发生在段与段之间 / split a heading at commas so it only wraps between parts */
export function Split({ text, block }: { text: string; block?: boolean }) {
  // 英文逗号后的空格要放在两个 span 之间，放进 inline-block 里会被吃掉
  // the space after an English comma goes between the spans; inside an inline-block it would collapse
  const parts = text.match(/[^，,]+[，,]?\s*/g) ?? [text]
  return <>{parts.map((p, i) => (
    <Fragment key={i}>
      <span className={block ? 'dsh-blk' : undefined}>{p.trim()}</span>
      {i < parts.length - 1 && /(,|\s)$/.test(p) ? ' ' : null}
    </Fragment>
  ))}</>
}

export default function HomeFilm({ endRef, regTo }: { endRef: RefObject<HTMLElement>; regTo: string }) {
  const { t } = useTranslation()
  const sky = useRef<HTMLDivElement>(null)
  const film = useRef<HTMLElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const hero = useRef<HTMLDivElement>(null)
  const tags = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const slide = useRef<HTMLDivElement>(null)
  const slok = useRef<HTMLParagraphElement>(null)
  const storyRef = useRef<HomeStoryApi | null>(null)
  const userK = useRef<string | null>(null)
  const [flat, setFlat] = useState(false)
  const ch = (i: number) => t(`msc2.pub.hm.ch.c${i}`, { returnObjects: true }) as { n: string; h: string; p: string }

  // 滑动确认 = 样稿的 LQ.confirm：钮跟着滚动走，也可以自己拖到头（拖的时候钮变成透镜，没拖到头松手弹回去）
  // slide-to-confirm = the sample's LQ.confirm: follows the scroll, or drag it home (the knob turns into a lens
  // while held and springs back if let go early)
  const sl = useRef<Cf | null>(null)
  const vDone = useRef(false)
  const segRef = useRef<HTMLDivElement>(null)
  const lens = useRef<LqLens | null>(null)
  const slideText = t('msc2.pub.hm.slide')
  useEffect(() => {
    const el = slide.current
    if (!el || sl.current) return
    sl.current = (lq()?.confirm(el, {
      text: slideText, icon: KNOB,
      onConfirm: () => {
        vDone.current = true
        const story = storyRef.current, st = stage.current
        if (story && st && story.pos() < 2.9) window.scrollTo({ top: window.pageYOffset + (2.94 - story.pos()) * st.offsetHeight, behavior: prefersCalm() ? 'auto' : 'smooth' })
      },
    }) ?? null) as Cf | null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 换语言时只换轨道上的字 / on a language switch only the track label changes
  useEffect(() => { const x = slide.current?.querySelector('.lq-cf-text'); if (x) x.textContent = slideText }, [slideText])
  // 五段进度条的透镜（样稿 LQ.lens(#seg, { bar: #bar, dwell: 1400 })）/ the five-step bar's lens
  useEffect(() => {
    if (!segRef.current || lens.current) return
    lens.current = lq()?.lens(segRef.current, { items: 'button', bar: bar.current, dwell: 1400 }) ?? null
  }, [])

  useEffect(() => {
    const skyEl = sky.current, filmEl = film.current, stageEl = stage.current, endEl = endRef.current
    if (!skyEl || !filmEl || !stageEl || !endEl) return
    const $ = (s: string) => filmEl.querySelector<HTMLElement>(s)
    const $$ = (s: string) => Array.from(filmEl.querySelectorAll<HTMLElement>(s))
    const calm = prefersCalm()
    let phone = window.innerWidth <= 760, lim = 1e4, shown = -9, okShown: boolean | null = null

    type El = HTMLElement & { _on?: boolean; _t?: string }
    const put = (el: El, p: number[] | null, on: boolean) => {
      if (on && p && p[1] > lim) on = false
      if (on && p) el.style.transform = `translate3d(${p[0].toFixed(1)}px,${p[1].toFixed(1)}px,0)`
      if (on !== el._on) { el._on = on; el.classList.toggle('dsh-on', on) }
    }
    const txt = (el: El | null, s: string) => { if (el && el._t !== s) { el._t = s; el.textContent = s } }
    const ends = (k: string) => $$('[data-end]').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-end') === k)))
    const chapter = (c: number) => {
      if (c === shown) return
      shown = c
      hero.current?.classList.toggle('dsh-on', c === 0)
      if (c !== 0) hero.current?.classList.remove('dsh-first')
      $$('.dsh-fm-p').forEach((p) => {
        const i = Number(p.getAttribute('data-c'))
        p.classList.toggle('dsh-on', i === c)
        p.classList.toggle('dsh-past', i < c)
      })
      bar.current?.classList.toggle('dsh-on', c >= 1)
      stageEl.classList.toggle('dsh-go', c >= 1)
      if (c >= 1) { $$('[data-go]').forEach((b, i) => b.setAttribute('aria-pressed', String(i + 1 === c))); lens.current?.sync(true) }
    }
    type R = { s: number; T: number; tr: number; pr: number; stp: number; k: number; ext: number; rule: boolean }
    type Q = { en: number; sl: number; tp: number; a: number; z: number; vk: string; tw: boolean }
    const frame = (c: number, r: R | null, pr: (x: number, y: number, z: number) => number[], q: Q) => {
      const tg = tags.current?.children as unknown as El[] | undefined
      if (!tg) return
      if (!r) { for (let j = 0; j < 5; j++) put(tg[j], null, false); chapter(-2); return }
      chapter(c)
      const act = $('.dsh-fm-p.dsh-on')
      lim = phone && act ? act.offsetTop - 18 : 1e4
      const s = r.s, on = s > 1.26 && c >= 1, z = -0.5
      const hit = (r.T >= q.z + 1 && !r.rule) || (r.rule && q.vk === 'win' && !q.tw)
      put(tg[0], pr(r.ext, q.tp, z), on); tg[0].classList.toggle('dsh-hit', hit)
      put(tg[1], pr(r.ext, q.en, z), on)
      put(tg[2], pr(r.ext, r.stp, z), on && Math.abs(r.stp - q.en) > 1.4); txt(tg[2].querySelector('b'), P(r.stp))
      const liveP = s > 3.3 && r.T < q.z + 1 && !r.rule
      put(tg[3], liveP ? pr(Math.ceil(r.T) - 0.6, r.pr, 0.3) : null, liveP && r.tr > 0.2)
      if (liveP) {
        txt(tg[3].querySelector('span'), P(r.pr))
        const py = pr(Math.ceil(r.T) - 0.6, r.pr, 0.3)[1]
        ;[q.tp, q.en, r.stp].forEach((y, i) => { tg[i].style.opacity = phone && tg[i]._on && Math.abs(pr(r.ext, y, z)[1] - py) < 22 ? '0' : '' })
      } else [0, 1, 2].forEach((i) => { if (tg[i].style.opacity) tg[i].style.opacity = '' })
      put(tg[4], r.rule && q.vk === 'void' ? pr(q.a + 7.6, VOID_Y, z) : null, r.rule && q.vk === 'void' && !q.tw)
      const S = sl.current
      if (S && c === 2) {
        const f = Math.max(0, Math.min(1, (s - 2.46) / 0.42))
        if (vDone.current && s > 2.86) vDone.current = false
        if (!S.down) {
          const v = vDone.current ? 1 : f
          if (S.done && v < 0.98) { S.done = false; S.el.classList.remove('is-done'); S.el.removeAttribute('aria-disabled') }
          S.F.snap(v); S.paint()
        }
        const ok = s > 2.9
        if (ok !== okShown) { okShown = ok; if (slide.current) slide.current.hidden = ok; if (slok.current) slok.current.hidden = !ok }
      }
      if (c === 3) {
        const m = (r.pr - q.en) * 10, el = $('[data-fl]') as El | null, big = r.T >= q.z + 1 ? 140 : m
        if (el) { txt(el, (big < 0 ? '−$' : '+$') + Math.abs(big).toFixed(2)); el.classList.toggle('dsh-is-up', big >= 0); el.classList.toggle('dsh-is-down', big < 0) }
        $$('[data-stp] li').forEach((li, i) => li.classList.toggle('dsh-on', i <= r.k))
      }
      const story = storyRef.current
      if (!story) return
      if (s > 5.9) { const k = userK.current || 'loss'; if (q.vk !== k) { story.variant(k); ends(k) } }
      else if (q.vk !== 'win') { userK.current = null; story.variant('win'); ends('win') }
    }

    const cv = document.createElement('canvas')
    cv.className = 'dsh-hm-cv'
    skyEl.appendChild(cv)
    let story: HomeStoryApi | null = null
    // 自己卸载时 dispose 会主动丢上下文，那次「丢失」不算，不然会误切成平面版
    // our own dispose loses the context on purpose; ignore that one or we would fall back to flat
    let closed = false
    try {
      story = homeStory().make(cv, { film: filmEl, end: endEl, stage: stageEl, calm, flat, on: frame, lost: () => { if (!closed) setFlat(true) } })
    } catch (e) {
      console.warn('[home] film engine failed', e)
    }
    storyRef.current = story
    let rz = 0
    const onResize = () => { phone = window.innerWidth <= 760; clearTimeout(rz); rz = window.setTimeout(() => storyRef.current?.size(), 120) }
    window.addEventListener('resize', onResize)
    return () => {
      closed = true
      window.removeEventListener('resize', onResize)
      clearTimeout(rz)
      story?.destroy()
      storyRef.current = null
      skyEl.innerHTML = ''
    }
  }, [endRef, flat])

  const pick = (k: string) => {
    userK.current = k
    storyRef.current?.variant(k)
    film.current?.querySelectorAll('[data-end]').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-end') === k)))
  }

  const head = (sub: string, right?: React.ReactNode) => (
    <div className="dsh-hf-h">
      <SymbolLogo symbol="XAUUSD" size={40} />
      <div><b>XAUUSD <span className="dsh-hf-s">{t('msc2.pub.hm.buy')}</span></b><small>{sub}</small></div>
      {right}
    </div>
  )
  const panel = (i: number, body: React.ReactNode) => {
    const c = ch(i + 1)
    return (
      <article key={i} className="dsh-fm-p" data-c={i + 1} aria-label={c.n}>
        <h2><Split text={c.h} /></h2>
        <p>{c.p}</p>
        {body}
      </article>
    )
  }
  const card = (b: React.ReactNode) => <div className="dsh-fm-c gl">{b}</div>

  return (
    <>
      <div className="dsh-hm-sky" ref={sky} aria-hidden="true" />
      <section className="dsh-fm" id="film" ref={film}>
        <div className="dsh-fm-st" ref={stage}>
          <div className="dsh-fm-tags" ref={tags} aria-hidden="true">
            <div className="dsh-tg-tp"><span><Ic n="check" />{t('msc2.pub.hm.tp')} <b className="num">{P(23)}</b></span></div>
            <div className="dsh-tg-en"><span>{t('msc2.pub.hm.en')} <b className="num">{P(9)}</b></span></div>
            <div className="dsh-tg-sl"><span>{t('msc2.pub.hm.sl')} <b className="num" /></span></div>
            <div className="dsh-tg-px"><span className="num" /></div>
            <div className="dsh-tg-cut"><span>{t('msc2.pub.hm.cut')}</span></div>
          </div>

          <div className="dsh-hm-g dsh-fm-hero dsh-on dsh-first" ref={hero}>
            <h1><span>{t('msc2.pub.hm.h1a')}</span><span>{t('msc2.pub.hm.h1b')}</span></h1>
            <p className="dsh-fm-lead">{t('msc2.pub.hm.lead')}</p>
            <div className="dsh-fm-cta"><Link className="dsh-hm-b dsh-lg" data-lq="pill" data-lq-tone="violet" data-lq-live="" to={regTo}>{t('msc2.pub.pb.reg')}</Link></div>
            <p className="dsh-fm-free">{t('msc2.pub.hm.free')}</p>
          </div>

          <div className="dsh-hm-g dsh-fm-cols">
            {panel(0, card(<>
              {head(`${t('msc2.pub.hm.strat')} · ${t('msc2.pub.hm.ago')}`, <div className="dsh-hf-r">{t('msc2.pub.hm.left')}<b className="num">09:58</b></div>)}
              <dl className="dsh-hf-l">
                <div><dt>{t('msc2.pub.hm.en')}</dt><dd className="num">{P(9)}</dd></div>
                <div><dt>{t('msc2.pub.hm.sl')}</dt><dd className="num"><small className="dsh-is-down">−7.00</small>{P(2)}</dd></div>
                <div><dt>{t('msc2.pub.hm.tp')}</dt><dd className="num"><small className="dsh-is-up">+14.00</small>{P(23)}</dd></div>
              </dl>
              <div className="dsh-hf-rr" role="img" aria-label={`${t('msc2.pub.hm.rr')} 1 : 2`}><i /><i /></div>
            </>))}
            {panel(1, card(<>
              {head(t('msc2.pub.hm.acc'))}
              <dl className="dsh-hf-l">
                <div><dt>{t('msc2.pub.hm.lots')}</dt><dd className="num">0.10</dd></div>
                <div><dt>{t('msc2.pub.hm.risk')}</dt><dd className="num dsh-is-down">−$70.00</dd></div>
                <div><dt>{t('msc2.pub.hm.win')}</dt><dd className="num dsh-is-up">+$140.00</dd></div>
              </dl>
              {/* 里面由引擎画（LQ.confirm）/ the engine fills it (LQ.confirm) */}
              <div className="dsh-slc" ref={slide} aria-label={slideText} />
              <p className="dsh-hf-ok" ref={slok} hidden><Ic n="check" />{t('msc2.pub.hm.sent')} <span className="num">{P(9)}</span></p>
            </>))}
            {panel(2, card(<>
              {head(`0.10 · ${t('msc2.pub.hm.open')}`)}
              <p className="dsh-hf-big num" data-fl="">+$0.00</p>
              <small className="dsh-hf-sub">{t('msc2.pub.hm.float')}</small>
              <ul className="dsh-hf-st" data-stp="">
                <li><i><Ic n="check" /></i>{t('msc2.pub.hm.be')}<b className="num">{P(9)}</b></li>
                <li><i><Ic n="check" /></i>{t('msc2.pub.hm.trail')}<b className="num">{P(13.4)}</b></li>
                <li><i><Ic n="check" /></i>{t('msc2.pub.hm.trail')}<b className="num">{P(17)}</b></li>
              </ul>
            </>))}
            {panel(3, card(<>
              {head(`0.10 · ${t('msc2.pub.hm.closed')}`)}
              <p className="dsh-hf-big num dsh-is-up">+$140.00</p>
              <small className="dsh-hf-sub">{t('msc2.pub.hm.hit')}</small>
              <dl className="dsh-hf-l">
                <div><dt>{t('msc2.pub.hm.from')}</dt><dd className="num">{P(9)}</dd></div>
                <div><dt>{t('msc2.pub.hm.to')}</dt><dd className="num">{P(23)}</dd></div>
                <div><dt>{t('msc2.pub.hm.held')}</dt><dd>{t('msc2.pub.hm.heldv')}</dd></div>
              </dl>
              <p className="dsh-hf-ck"><Ic n="check" />{t('msc2.pub.hm.deal')}</p>
            </>))}
            {panel(4, (
              <div className="dsh-fm-o">
                {ENDS.map((k) => (
                  <button key={k} type="button" data-end={k} aria-pressed="false" onClick={() => pick(k)}>
                    {t(`msc2.pub.hm.rules.${k}.a`)}
                    <b className={k === 'win' ? 'dsh-w' : k === 'void' ? undefined : 'dsh-l'}>{t(`msc2.pub.hm.rules.${k}.b`)}</b>
                    <p>{t(`msc2.pub.hm.rules.${k}.c`)}</p>
                  </button>
                ))}
              </div>
            ))}
          </div>

          <div className={cls('dsh-fm-bar gl')} ref={bar}>
            <div ref={segRef} role="group" aria-label={t('msc2.pub.hm.chAria')}>
              {[1, 2, 3, 4, 5].map((i) => (
                <button key={i} type="button" data-go={i} aria-pressed="false" onClick={() => storyRef.current?.go(i)}>{ch(i).n}</button>
              ))}
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
