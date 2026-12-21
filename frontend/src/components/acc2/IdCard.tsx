// 2.0 账户页的身份卡「雕版」（样稿 03 页面样稿/账户.html，assets/acct-card.js + acct-card.css，用户定稿 G）：
//   一块黑色金属版上的机刻花纹——三股编织的花边、左边十二瓣的扭索花（佩戴的勋章盖在花心上）、背面一条编带坐三枚勋章。
//   正面是自己看的，翻过来是别人在公开主页看到的；花纹按屏幕真实像素算，线不到半个像素就会糊，所以普通屏线少而粗、高分屏多而细。
//   卡上的尺寸都按卡宽算：样稿用 cqw，这里换成 JS 量出来的 --q（卡宽的 1%），老内核也排得对。
//
// 2.0 account page identity card "engraved" (approved design G): machine-engraved guilloché on a black plate — a
// three-strand border, a twelve-petal rosette with the equipped medal as its seal, and a band on the back carrying
// three medals. Front is what you see, back is what others see on your public profile. The pattern is computed for
// the real device pixels. Sizes scale with the card width through --q (1% of the card width, measured in JS) instead
// of cqw, so older engines lay it out too.
import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import Ic from '../dash2/Ic'
import LQ from '../../lib/liquid/liquid.js'

const PI2 = Math.PI * 2
const f1 = (v: number) => Math.round(v * 10) / 10
const f2 = (v: number) => Math.round(v * 100) / 100
// 0° 朝上，顺时针 / 0° points up, clockwise
const pol = (r: number, deg: number) => { const a = ((deg - 90) * Math.PI) / 180; return f1(r * Math.cos(a)) + ' ' + f1(r * Math.sin(a)) }

type Pt = [number, number, number, number]
/* 沿圆角矩形走一圈，每隔 step 取一个点，带上朝外的方向 / walk a rounded rect, one point per step with its outward normal */
function ring(x0: number, y0: number, x1: number, y1: number, r: number, step: number): { pts: Pt[]; L: number } {
  type Seg = { c?: false; ax: number; ay: number; bx: number; by: number; nx: number; ny: number; len: number } | { c: true; cx: number; cy: number; a0: number; len: number }
  const sg: Seg[] = []
  const ln = (ax: number, ay: number, bx: number, by: number, nx: number, ny: number) => sg.push({ ax, ay, bx, by, nx, ny, len: Math.abs(bx - ax) + Math.abs(by - ay) })
  const cn = (cx: number, cy: number, a0: number) => sg.push({ c: true, cx, cy, a0, len: (Math.PI / 2) * r })
  ln(x0 + r, y0, x1 - r, y0, 0, -1); cn(x1 - r, y0 + r, -90); ln(x1, y0 + r, x1, y1 - r, 1, 0); cn(x1 - r, y1 - r, 0)
  ln(x1 - r, y1, x0 + r, y1, 0, 1); cn(x0 + r, y1 - r, 90); ln(x0, y1 - r, x0, y0 + r, -1, 0); cn(x0 + r, y0 + r, 180)
  const L = sg.reduce((s, q) => s + q.len, 0)
  const n = Math.round(L / step)
  const pts: Pt[] = []
  for (let i = 0; i < n; i++) {
    let d = (L * i) / n, k = 0
    for (; k < sg.length - 1 && d > sg[k].len; k++) d -= sg[k].len
    const s = sg[k], t = Math.min(1, d / s.len)
    if (!s.c) pts.push([s.ax + (s.bx - s.ax) * t, s.ay + (s.by - s.ay) * t, s.nx, s.ny])
    else { const a = ((s.a0 + 90 * t) * Math.PI) / 180; pts.push([s.cx + r * Math.cos(a), s.cy + r * Math.sin(a), Math.cos(a), Math.sin(a)]) }
  }
  return { pts, L }
}
function braid(pts: Pt[], amp: number, waves: number, ph: number) {
  const n = pts.length
  let d = ''
  for (let i = 0; i < n; i++) { const o = amp * Math.sin((PI2 * waves * i) / n + ph); d += (i ? 'L' : 'M') + f1(pts[i][0] + pts[i][2] * o) + ' ' + f1(pts[i][1] + pts[i][3] * o) }
  return d + 'Z'
}
/* 一圈扭索带：N 条 L 瓣的曲线错开相位；外沿按 e 鼓成十二个花瓣 / a guilloché band of N phase-shifted L-lobed curves */
function band(Rin: number, a: number, L: number, N: number, e: number) {
  let s = ''
  const n = L * 30
  for (let k = 0; k < N; k++) {
    let d = ''
    for (let i = 0; i < n; i++) { const t = (360 * i) / n, A = a * (1 + e * Math.cos((12 * t * Math.PI) / 180)); d += (i ? 'L' : 'M') + pol(Rin + A * (1 + Math.sin((L * t * Math.PI) / 180 + (PI2 * k) / N)), t) }
    s += '<path d="' + d + 'Z"/>'
  }
  return s
}
function dots(cx: number, cy: number, r: number, n: number, br: number, a0 = 0) {
  let s = ''
  for (let i = 0; i < n; i++) { const a = (PI2 * i) / n + a0; s += '<circle cx="' + f1(cx + r * Math.sin(a)) + '" cy="' + f1(cy - r * Math.cos(a)) + '" r="' + br + '"/>' }
  return s
}
function img(x0: number, y0: number, x1: number, y1: number, body: string) {
  return 'url("data:image/svg+xml;base64,' + window.btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + x0 + ' ' + y0 + ' ' + (x1 - x0) + ' ' + (y1 - y0) + '" preserveAspectRatio="none"><defs><linearGradient id="s" gradientUnits="userSpaceOnUse" x1="' + x0 + '" y1="' + y0 + '" x2="' + x1 + '" y2="' + y1 + '">'
    + '<stop offset="0" stop-color="#f7f7fa"/><stop offset=".5" stop-color="#a9abb6"/><stop offset="1" stop-color="#eeeef2"/></linearGradient></defs>' + body + '</svg>') + '")'
}

/* 三张花纹图按卡宽和屏幕像素比算好，作为 CSS 变量交给卡面 / the three engravings, computed for this width and DPR */
function engrave(w: number, dprIn: number): Record<string, string> {
  const dpr = Math.min(3, Math.max(1, dprIn || 1))
  const cu = w / 1000, fine = dpr >= 1.5
  const line = (0.95 + 0.3 * (dpr - 1)) / dpr            // 一根刻线多粗（CSS 像素）/ stroke width in CSS px
  const cell = (1.6 + 3.6 / dpr) * 0.8                    // 相邻两根线最少隔多远 / minimum gap between lines
  const pitch = 2.2 + 2.7 / dpr, bead = Math.max(0.5, line * 0.7)
  const sw = (q: number) => f2((line * q) / cu)
  const out: Record<string, string> = { '--ic-hair': f2(Math.max(1, Math.round(line * dpr)) / dpr) + 'px' }

  /* 花边：三股编在一起；高分屏再压两股细的 / border: three strands, plus two fine ones on high-DPI */
  const { pts, L } = ring(31, 31, 969, 599.5, Math.max(12, 22 / cu - 31), fine ? 2.4 : 3)
  const waves = Math.round(L / (fine ? 46 : 56))
  let s = '<g fill="none" stroke="url(#s)" stroke-linejoin="round" stroke-width="' + sw(0.9) + '">'
  for (let i = 0; i < 3; i++) s += '<path d="' + braid(pts, 9, waves, (i * PI2) / 3) + '"/>'
  if (fine) for (let i = 0; i < 2; i++) s += '<path d="' + braid(pts, 4, waves * 2, i * Math.PI) + '" stroke-width="' + sw(0.7) + '" stroke-opacity=".7"/>'
  out['--ic-frame'] = img(0, 0, 1000, 630.5, s + '</g>')

  /* 扭索花：放勋章的花心、一圈小珠、紫色的一圈、银色的十二瓣、外圈 / rosette: seal well, beads, violet band, silver petals, rims */
  const lu = (0.38 * w) / 472
  const sl = (q: number) => f2((line * q) / lu)
  const nFor = (Rm: number, Lb: number) => Math.max(2, Math.round((PI2 * Rm) / ((Lb * cell) / lu)))
  s = '<g fill="none" stroke="url(#s)" stroke-linejoin="round" stroke-width="' + sl(0.85) + '">' + band(146, 33, 12, nFor(179, 12), 0.2)
    + '<g stroke="#9886ff">' + band(116, 11, 18, nFor(127, 18), 0) + '</g>'
    + '<circle r="142.5" stroke-width="' + sl(0.8) + '" stroke-opacity=".5"/><circle r="230" stroke-width="' + sl(1) + '" stroke-opacity=".85"/>'
    + (fine ? '<circle r="234.4" stroke-width="' + sl(0.7) + '" stroke-opacity=".4"/>' : '')
    + '<circle r="104" fill="#09090c" stroke-width="' + sl(1.1) + '"/></g>'
    + '<g fill="#e6e6ec">' + dots(0, 0, 110.5, Math.max(12, Math.round((PI2 * 110.5 * lu) / pitch / 12) * 12), f2(bead / lu)) + dots(0, 0, 213.5, 12, f2((bead * 1.2) / lu), Math.PI / 12) + '</g>'
  out['--ic-rose'] = img(-236, -236, 236, 236, s)

  /* 背面：一条横的编带，三枚勋章各坐一个带珠边的圆座 / back: a woven band with three beaded medal seats */
  const Y = 184, K = fine ? 6 : 4, dp = cu * dpr
  const sy = (u: number) => f2((Math.round(u * dp - 0.5) + 0.5) / dp)
  s = '<g fill="none" stroke="url(#s)" stroke-linejoin="round"><path d="M45 ' + sy(Y - 32) + 'H955M45 ' + sy(Y + 32) + 'H955" stroke-width="' + sw(1) + '" stroke-opacity=".9"/>'
    + (fine ? '<path d="M45 ' + sy(Y - 36.5) + 'H955M45 ' + sy(Y + 36.5) + 'H955" stroke-width="' + sw(0.7) + '" stroke-opacity=".45"/>' : '')
  for (let k = 0; k < K; k++) {
    let d = ''
    for (let x = 45; x <= 955; x += 2.5) d += (x > 45 ? 'L' : 'M') + x + ' ' + f1(Y + 24 * Math.sin((PI2 * (x - 500)) / 86 + (k * PI2) / K))
    s += '<path d="' + d + '" stroke-width="' + sw(0.9) + '"' + (k % 2 ? ' stroke="#9886ff"' : '') + '/>'
  }
  s += '</g>'
  ;[[500, 84], [322, 62], [678, 62]].forEach(([cx, r]) => {
    const c = 'cx="' + cx + '" cy="' + Y + '"'
    s += '<circle ' + c + ' r="' + (r + 11) + '" fill="#09090c"/><g fill="none" stroke="url(#s)"><circle ' + c + ' r="' + (r + 11) + '" stroke-width="' + sw(0.8) + '" stroke-opacity=".5"/><circle ' + c + ' r="' + r + '" stroke-width="' + sw(1.1) + '"/></g>'
      + '<g fill="#e6e6ec">' + dots(cx, Y, r + 5.6, Math.max(12, Math.round((PI2 * (r + 5.6) * cu) / pitch / 12) * 12), f2(bead / cu)) + '</g>'
  })
  out['--ic-band'] = img(0, 0, 1000, 630.5, s)
  return out
}

/* Logo 的烧瓶，画成线 / the logo flask as line art */
export function Flask() {
  return (
    <svg className="dsh-ic-fl" viewBox="0 0 48 48" aria-hidden="true">
      <path d="M17.5 5.5h13M20.2 5.5v13.2L9.6 37.4a3.2 3.2 0 0 0 2.8 4.8h23.2a3.2 3.2 0 0 0 2.8-4.8L27.8 18.7V5.5" />
      <path className="dsh-ic-fl-l" d="M14.3 29.2h19.4" />
      <path d="m15.6 36.2 5.4-4.6 5 3 6.2-6" />
      <circle cx="21" cy="31.6" r="1.3" /><circle cx="26" cy="34.6" r="1.3" /><circle cx="32.2" cy="28.6" r="1.3" />
    </svg>
  )
}

/* 每张花纹图叠两层：暗的打底，亮的只在有光的地方露出来 / two layers per engraving: dim base, lit where the light is */
function GL({ k, children }: { k: 'frame' | 'rose' | 'band'; children?: ReactNode }) {
  return (
    <>
      <i className={`dsh-ic-gl dsh-is-${k}`} aria-hidden="true">{children}</i>
      <i className={`dsh-ic-gl dsh-is-${k} dsh-is-hi`} aria-hidden="true">{children}</i>
    </>
  )
}
/* 底边一行微缩字，像钞票边上的 / microtext along the bottom edge */
function Leg() {
  const S = ['SIGNAL LAB', 'MEMBER', 'SIGNAL LAB', 'MEMBER', 'SIGNAL LAB']
  return <b className="dsh-ic-leg">{S.map((x, i) => <Fragment key={i}>{i > 0 && <i />}<span>{x}</span></Fragment>)}</b>
}

export interface CardFace {
  gray: boolean          // FREE：整张换成银灰 / FREE: the whole card in silver-grey
  gm: boolean            // 等级开放了 / gamification visible
  tag: string            // 铭牌：PRO / PRO 试用 / FREE
  nick: string
  lv: number | null
  title: string
  since: string
  sinceM: string
  untilK: string
  until: string
  left: number           // >0：快到期，标签换成「N 天后到期」/ days left when expiring soon
  out: boolean           // 退出了排行榜 / opted out of leaderboards
  pub: boolean           // 公开交易画像 / stats public
  rate: string
  n: string
  seal: ReactNode | null // 佩戴中的勋章 / the equipped medal
  medals: [ReactNode | null, ReactNode | null, ReactNode | null]   // 背面：中、左、右 / back: centre, left, right
}

/* 昵称字号：从大到小试，正面最大那一号只许一行、其余两行；背面一律一行 / name size ladder, measured */
const LAD = { f: [['', 1], ['dsh-is-l', 2], ['dsh-is-xl', 2], ['dsh-is-xxl', 2], ['dsh-is-min', 9]], b: [['', 1], ['dsh-is-l', 1], ['dsh-is-xl', 1], ['dsh-is-xxl', 1], ['dsh-is-min', 9]] } as const
function fitName(el: HTMLElement | null, back: boolean) {
  if (!el) return
  const lad = back ? LAD.b : LAD.f
  for (const [c, lines] of lad) {
    el.className = 'dsh-ic-nm' + (c ? ' ' + c : '')
    const cs = window.getComputedStyle(el)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2
    if (Math.round(el.offsetHeight / lh) <= lines) break
  }
}

export default function IdCard({ face, flip, onFlip }: { face: CardFace; flip: boolean; onFlip: () => void }) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)
  const nmF = useRef<HTMLElement>(null)
  const nmB = useRef<HTMLElement>(null)
  const [vars, setVars] = useState<Record<string, string>>({})
  const keyRef = useRef('')

  // 量卡宽：花纹按宽度和像素比重算（宽度每变 6px 才重算一次），--q 跟着走
  // Measure the card: re-engrave per ~6px of width and DPR change; --q follows the width.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let tm = 0
    const read = () => {
      const w = el.clientWidth || 424
      const dpr = window.devicePixelRatio || 1
      el.style.setProperty('--q', w / 100 + 'px')
      const key = Math.round(w / 6) + '@' + dpr.toFixed(2)
      if (key !== keyRef.current) { keyRef.current = key; setVars(engrave(w, dpr)) }
      fitName(nmF.current, false); fitName(nmB.current, true)
    }
    read()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { window.clearTimeout(tm); tm = window.setTimeout(read, 120) }) : null
    ro?.observe(el)
    return () => { ro?.disconnect(); window.clearTimeout(tm) }
  }, [])
  // 昵称、字体变了再量一次 / re-fit when the name changes or fonts arrive
  useLayoutEffect(() => {
    fitName(nmF.current, false); fitName(nmB.current, true)
    let alive = true
    document.fonts?.ready.then(() => { if (alive) { fitName(nmF.current, false); fitName(nmB.current, true) } })
    return () => { alive = false }
  }, [face.nick, face.gm, face.out])

  // 指针倾斜 + 光跟着走；松开滑回去。只在有悬停的设备上（照样稿 bindTilt）。动不动听液态玻璃引擎的 LQ.calm，和全站一致
  // Tilt and light follow the pointer on hover devices (as the sample's bindTilt); motion obeys the glass engine's LQ.calm.
  const hover = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (LQ.calm || !hover || e.pointerType === 'touch') return
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const x = ((e.clientX - r.left) / r.width) * 2 - 1, y = ((e.clientY - r.top) / r.height) * 2 - 1
    el.style.setProperty('--tx', (-y * 4.5).toFixed(2) + 'deg'); el.style.setProperty('--ty', (x * 6).toFixed(2) + 'deg')
    el.style.setProperty('--mx', ((x + 1) * 50).toFixed(1) + '%'); el.style.setProperty('--my', ((y + 1) * 50).toFixed(1) + '%')
  }
  const onLeave = () => {
    const el = ref.current
    if (!el || !hover) return
    el.style.setProperty('--tx', '0deg'); el.style.setProperty('--ty', '0deg'); el.style.setProperty('--mx', '30%'); el.style.setProperty('--my', '20%')
  }

  const f = face
  const cls = 'dsh-ic' + (f.gray ? ' dsh-is-gray' : '') + (f.gm ? '' : ' dsh-is-nog')
  const pips = (
    <i className="dsh-ic-pips" aria-hidden="true">{[1, 2, 3, 4, 5, 6].map((i) => <i key={i} className={f.lv != null && i <= f.lv ? 'dsh-is-on' : undefined} />)}</i>
  )
  const lvl = (withPips: boolean) => (f.gm && f.lv != null ? <span className="dsh-ic-lv"><b className="num">L{f.lv}</b><span>{f.title}</span>{withPips && pips}</span> : null)
  const cells: [string, string, boolean?][] = f.pub
    ? [[t('acc2.card.since'), f.sinceM], [t('acc2.card.rate'), f.rate], [t('acc2.card.trades'), f.n]]
    : [[t('acc2.card.since'), f.sinceM], [t('acc2.card.persona'), t('acc2.card.notPublic'), true]]

  return (
    <div
      ref={ref}
      className={'dsh-ac-pass' + (flip ? ' dsh-is-flip' : '')}
      style={vars as CSSProperties}
      onPointerMove={onMove}
      onPointerLeave={onLeave}
    >
      <div className="dsh-ac-in" onClick={f.gm ? onFlip : undefined} role={f.gm ? 'button' : undefined} tabIndex={f.gm ? 0 : undefined}
        aria-label={f.gm ? t('acc2.card.flipAria') : undefined}
        onKeyDown={f.gm ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onFlip() } } : undefined}>
        <div className={'dsh-ac-side dsh-is-front ' + cls} aria-hidden={flip}>
          <GL k="frame"><Leg /></GL>
          <GL k="rose" />
          <div className="dsh-ic-top"><span className="dsh-ic-wm"><Flask /><b>SIGNAL LAB</b></span><span className="dsh-ic-plan">{f.tag}</span></div>
          <div className="dsh-ic-id">
            <b ref={nmF} className="dsh-ic-nm">{f.nick}</b>
            <i className="dsh-ic-rule" aria-hidden="true" />
            {lvl(true)}
          </div>
          <dl className="dsh-ic-dl num">
            <div><dt>{t('acc2.card.since')}</dt><dd>{f.since}</dd></div>
            {f.left > 0
              ? <div className="dsh-is-warn"><dt>{t('acc2.card.leftDays', { count: f.left })}</dt><dd>{f.until}</dd></div>
              : <div><dt>{f.untilK}</dt><dd>{f.until}</dd></div>}
          </dl>
          <span className={'dsh-ic-seal' + (f.seal ? '' : ' dsh-is-fl')}>{f.seal || <Flask />}</span>
        </div>
        <div className={'dsh-ac-side dsh-is-back ' + cls} aria-hidden={!flip}>
          {f.out ? (
            <>
              <GL k="frame"><Leg /></GL>
              <div className="dsh-ic-shut"><Ic n="eyeoff" /><b>{t('acc2.card.shutT')}</b><span>{t('acc2.card.shutD')}</span></div>
            </>
          ) : (
            <>
              <GL k="frame"><Leg /></GL>
              <GL k="band" />
              <span className="dsh-ic-row">
                <span className="dsh-ic-md dsh-is-s1">{f.medals[1]}</span>
                <span className="dsh-ic-md dsh-is-s0">{f.medals[0]}</span>
                <span className="dsh-ic-md dsh-is-s2">{f.medals[2]}</span>
              </span>
              <div className="dsh-ic-id"><b ref={nmB} className="dsh-ic-nm">{f.nick}</b>{lvl(false)}</div>
              <i className="dsh-ic-orn" aria-hidden="true" />
              <dl className="dsh-ic-cells num">
                {cells.map(([k, v, no]) => <div key={k} className={no ? 'dsh-is-no' : undefined}><dt>{k}</dt><dd>{v}</dd></div>)}
              </dl>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
