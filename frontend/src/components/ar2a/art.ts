// 竞技场 2.0 的两套图案字符串（只给立体勋章当贴图、或平面时直接灌进 <svg>；全是静态标记，不含用户输入）：
//   medalSvg —— 产品勋章（components/badges/medal.ts），外面包一层完整的 <svg>；
//   podSvg   —— 排行榜领奖台的冠亚季军三枚，照搬样稿 arena-lb-v.js 的 pod()：中间名次数字、两边月桂、外圈刻字。
//              名次越高越华丽：冠军金色 36 道光芒三颗星，亚军银色 24 道两颗星，季军古铜滚花边一颗星。
//
// Two art builders for arena 2.0 (static markup only, used as GL textures or inlined): the product medal
// wrapped in a full <svg>, and the sample's champion / runner-up / third podium medals (pod()).
import { renderMedalInner } from '../badges/medal'

let seq = 0

export function medalSvg(id: string, tier: number, size: number, earned = true): string {
  const k = `a2m${++seq}`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">${renderMedalInner(id, tier, size, k, { earned })}</svg>`
}

const MET: Record<1 | 2 | 3, { rim: string[]; field: string[]; L: string; D: string; H: string; tick: string; inlay: string; word: string }> = {
  1: { rim: ['#FFF0B8', '#E4BE6A', '#8E6626'], field: ['#2A2216', '#0F0C07'], L: '#FFEBB0', D: '#8C672A', H: '#FFFBEA', tick: '#6A4E22', inlay: '#F3D68F', word: 'CHAMPION' },
  2: { rim: ['#FFFFFF', '#BCC1CC', '#6C7282'], field: ['#22232C', '#0D0E12'], L: '#F8F9FC', D: '#7A8090', H: '#FFFFFF', tick: '#4A505E', inlay: '#D5D9E2', word: 'RUNNER-UP' },
  3: { rim: ['#F3CBA3', '#C18A55', '#6B4322'], field: ['#26170F', '#100906'], L: '#F7D3AC', D: '#7C4E2C', H: '#FFEBD6', tick: '#5C3D27', inlay: '#DBA574', word: 'THIRD PLACE' },
}
const DIG: Record<1 | 2 | 3, string> = {
  1: 'M28.2 27.8L33.6 23V43.3',
  2: 'M26.6 28C26.6 24.8 29 22.9 32.2 22.9C35.5 22.9 37.7 24.9 37.7 27.8C37.7 30.3 36.3 31.9 33.9 33.9L27.1 39.2V41.2H38.6',
  3: 'M26.6 26C27.7 24 29.7 22.9 32.2 22.9C35.3 22.9 37.4 24.7 37.4 27.3C37.4 29.9 35.4 31.5 32.4 31.5C35.9 31.5 38.1 33.4 38.1 36.3C38.1 39.3 35.6 41.1 32.2 41.1C29.4 41.1 27.2 39.9 26.2 37.7',
}
const f2 = (v: number) => (+v).toFixed(2)
const pt = (r: number, a: number) => { const t = ((a - 90) * Math.PI) / 180; return f2(32 + r * Math.cos(t)) + ' ' + f2(32 + r * Math.sin(t)) }
const leaf = (x: number, y: number, rot: number, len: number, w: number) =>
  `<g transform="translate(${f2(x)} ${f2(y)}) rotate(${f2(rot)})"><path d="M0 0C${f2(len * 0.3)} ${f2(-w)} ${f2(len * 0.72)} ${f2(-w * 0.95)} ${f2(len)} 0C${f2(len * 0.72)} ${f2(w * 0.95)} ${f2(len * 0.3)} ${f2(w)} 0 0Z" fill="{G}"/><path d="M${f2(len * 0.12)} 0L${f2(len * 0.84)} 0" stroke="{D}" stroke-width=".3" opacity=".8"/></g>`

export function podSvg(k: 1 | 2 | 3, size: number, label: string): string {
  const m = MET[k], id = `a2p${++seq}`, big = size >= 90
  let i: number, a: number, s = ''
  const G = `url(#${id}g)`
  const defs = '<defs>'
    + `<linearGradient id="${id}r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${m.rim[0]}"/><stop offset=".5" stop-color="${m.rim[1]}"/><stop offset="1" stop-color="${m.rim[2]}"/></linearGradient>`
    + `<linearGradient id="${id}b" x1="1" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${m.rim[0]}"/><stop offset="1" stop-color="${m.rim[2]}"/></linearGradient>`
    + `<radialGradient id="${id}f" cx=".42" cy=".36" r=".8"><stop offset="0" stop-color="${m.field[0]}"/><stop offset="1" stop-color="${m.field[1]}"/></radialGradient>`
    + `<linearGradient id="${id}g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${m.H}"/><stop offset=".45" stop-color="${m.L}"/><stop offset="1" stop-color="${m.D}"/></linearGradient>`
    + `<clipPath id="${id}c"><circle cx="32" cy="32" r="20.3"/></clipPath>`
    + (big ? `<path id="${id}t" d="M${pt(22.4, -68)}A22.4 22.4 0 0 1 ${pt(22.4, 68)}"/><path id="${id}u" d="M${pt(24.8, 246)}A24.8 24.8 0 0 0 ${pt(24.8, 114)}"/>` : '')
    + '</defs>'
  // 外圈：冠军 36 道长短光芒、亚军 24 道，季军滚花边 / rim: rays for 1st and 2nd, a knurled edge for 3rd
  if (k < 3) {
    const nr = k === 1 ? 36 : 24, hw = k === 1 ? 2.6 : 2.9
    for (i = 0; i < nr; i++) { a = (i * 360) / nr + (k === 2 ? 7.5 : 0); const L = k === 1 ? (i % 3 ? 29.6 : 31.9) : 29.7; s += `<path d="M${pt(26.2, a - hw)}L${pt(L, a)}L${pt(26.2, a + hw)}Z"/>` }
    s = `<g fill="url(#${id}r)" stroke="${m.rim[2]}" stroke-width=".35">${s}</g><circle cx="32" cy="32" r="27" fill="url(#${id}r)"/><circle cx="32" cy="32" r="27" fill="none" stroke="${m.rim[2]}" stroke-width=".55" opacity=".8"/>`
  } else {
    let d = ''
    const nb = 40
    for (i = 0; i < nb; i++) { const a0 = (i * 360) / nb, a1 = ((i + 1) * 360) / nb; d += (i ? '' : 'M' + pt(26.9, a0)) + 'Q' + pt(28.5, (a0 + a1) / 2) + ' ' + pt(26.9, a1) }
    s = `<path d="${d}Z" fill="url(#${id}r)"/><path d="${d}Z" fill="none" stroke="${m.rim[2]}" stroke-width=".55" opacity=".8"/>`
  }
  let tk = ''
  for (i = 0; i < (big ? 72 : 36); i++) tk += `<line x1="32" y1="5.5" x2="32" y2="6.6" transform="rotate(${f2((i * 360) / (big ? 72 : 36))} 32 32)"/>`
  s += `<g stroke="${m.tick}" stroke-width=".7" opacity=".85">${tk}</g><circle cx="32" cy="32" r="25.1" fill="none" stroke="url(#${id}b)" stroke-width="1.1"/><circle cx="32" cy="32" r="24.4" fill="none" stroke="${m.H}" stroke-width=".4" opacity=".5"/>`
  if (big) {
    const T = 'font-family="Helvetica Neue, Arial, sans-serif" font-weight="700" font-size="3" letter-spacing=".75" text-anchor="middle"'
    const arc = (ref: string, txt: string) => `<text ${T} fill="${m.H}" opacity=".5" transform="translate(.22 .22)"><textPath href="#${id}${ref}" startOffset="50%">${txt}</textPath></text><text ${T} fill="${m.D}"><textPath href="#${id}${ref}" startOffset="50%">${txt}</textPath></text>`
    s += arc('t', 'SIGNAL LAB · ARENA') + arc('u', m.word)
    ;[90, 270].forEach((an) => { const p = pt(23.6, an).split(' '); s += `<path transform="translate(${p[0]} ${p[1]})" d="M0 -1.5L.45 -.45 1.5 0 .45 .45 0 1.5 -.45 .45 -1.5 0 -.45 -.45Z" fill="${m.D}"/>` })
  }
  s += `<circle cx="32" cy="32" r="21.2" fill="none" stroke="url(#${id}b)" stroke-width="1.4"/><circle cx="32" cy="32" r="20.4" fill="url(#${id}f)"/>`
  let gu = ''
  for (let rr = 2.2; rr < 20.4; rr += 1.25) gu += `<circle cx="32" cy="32" r="${f2(rr)}"/>`
  let sun = ''
  if (big) for (i = 0; i < 72; i++) sun += `<line x1="32" y1="29" x2="32" y2="11.6" transform="rotate(${i * 5} 32 32)"/>`
  s += `<g clip-path="url(#${id}c)" fill="none" stroke="${m.L}"><g stroke-width=".25" opacity=".11">${gu}</g><g stroke-width=".2" opacity=".045">${sun}</g></g><circle cx="32" cy="32" r="18.9" fill="none" stroke="${m.inlay}" stroke-width=".6" opacity=".7"/>`
  // 月桂：冠军 6 对叶、亚军 5 对、季军 4 对 / laurel: 6, 5, 4 pairs of leaves
  const nl = 7 - k, span = k === 1 ? 108 : k === 2 ? 94 : 80
  let br = `<path d="M${pt(15.2, 205)}A15.2 15.2 0 0 1 ${pt(15.2, 205 + span)}" fill="none" stroke="${G}" stroke-width=".8" stroke-linecap="round"/>`
  for (i = 0; i < nl; i++) {
    a = 210 + ((span - 8) * i) / Math.max(1, nl - 1)
    const t = ((a - 90) * Math.PI) / 180, x = 32 + 15.2 * Math.cos(t), y = 32 + 15.2 * Math.sin(t), len = 4.5 * (1 - i * 0.05)
    br += leaf(x, y, a - 34, len, 1.55) + leaf(x, y, a + 30, len * 0.9, 1.4)
  }
  br += `<path d="M${pt(15.2, 205)}Q29.4 47.4 32 47.5" fill="none" stroke="${G}" stroke-width=".8" stroke-linecap="round"/>`
  br = br.replace(/\{G\}/g, G).replace(/\{D\}/g, m.D)
  s += `<g>${br}<g transform="matrix(-1 0 0 1 64 0)">${br}</g><circle cx="32" cy="47.5" r="1" fill="${G}"/></g>`
  const ns = 4 - k
  for (i = 0; i < ns; i++) {
    const cx = 32 + (i - (ns - 1) / 2) * 4.4, cy = 16.9
    let sp = ''
    for (let j = 0; j < 10; j++) { const rj = j % 2 ? 0.66 : 1.6, tj = ((j * 36 - 90) * Math.PI) / 180; sp += (j ? 'L' : 'M') + f2(cx + rj * Math.cos(tj)) + ' ' + f2(cy + rj * Math.sin(tj)) }
    s += `<path d="${sp}Z" fill="${G}"/>`
  }
  const dg = DIG[k]
  s += `<g fill="none" stroke-linejoin="round"><path d="${dg}" stroke="#000" stroke-opacity=".5" stroke-width="4.6" transform="translate(.6 .9)"/><path d="${dg}" stroke="${m.rim[2]}" stroke-width="5.3"/><path d="${dg}" stroke="${G}" stroke-width="4.1"/><path d="${dg}" stroke="${m.H}" stroke-width=".5" opacity=".55" transform="translate(-.5 -.45)"/></g>`
  s += '<path d="M13.5 20.5A22 22 0 0 1 24 10.4" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round" opacity=".28"/>'
  const esc = label.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${esc}">${defs}${s}</svg>`
}
