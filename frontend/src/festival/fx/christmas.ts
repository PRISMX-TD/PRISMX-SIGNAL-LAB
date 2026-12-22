// @ts-nocheck
// 节日特效：christmas。从样稿 02 仪表盘样稿/assets/fx/fx-christmas.js 移植，样稿用 SLFX.register 注册，这里接住它、作为默认导出。
// Festival effect: christmas, ported from the design sample; the sample registers through SLFX.register, caught here.
import type { FxDef } from './core'
import { pacer } from './pace'
import { liftLoops } from './lift'
import { linker, veil, warmUp } from './warm'

const w = window as any
const prev = w.SLFX
let DEF: FxDef = {}
w.SLFX = { register: (_k: string, d: FxDef) => { DEF = d } };

/* 圣诞 · 「冬夜景深」
   开场（WebGL2，约 5 秒）：黑暗里雪花一片片接住光（真实景深的散景）→ 几颗手工吹制的玻璃球坠着金线垂进画面、转动
   （折射、暖光反射、金色球帽、细刻纹）→ 一串暖金色的小灯被一根线拉过屏幕 → 灯珠汇成一棵光之树，树顶的星点亮 →
   「圣诞快乐」→ 红色玻璃球脱线飞向 Logo，挂在那里（变成挂饰）。
   常驻：慢速、分层视差的落雪和散景，顶边一层很淡的暖光。
   挂饰：Logo 旁一颗小玻璃球、头像上一顶丝绒圣诞帽、铃铛上一枝冬青、底栏当前页一颗小星、页脚上沿一道积雪和小灯。 */
(function (g) {
  'use strict';
  if (!g.SLFX) return;
  var doc = g.document, P = 'fxchristmas-';
  /* 会循环动的小零件：放好以后各自提成一个小图层，不再每帧重画整条花环（见 lift.ts）/ looping parts, each lifted onto its own layer once placed */
  var LOOPS = ['bl', 'sp', 'sw', 'tw'].map(function (c) { return '.' + P + c; }).join(',');

  /* ───────────────────────── 小工具 ───────────────────────── */
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function sat(x) { return clamp(x, 0, 1); }
  function mix(a, b, t) { return a + (b - a) * t; }
  function sstep(a, b, x) { var t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }
  function eInOut(t) { t = sat(t); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function eOut(t) { t = sat(t); return 1 - Math.pow(1 - t, 3); }
  function rnd(seed) { var s = seed >>> 0; return function () { s = (s + 0x6D2B79F5) >>> 0; var t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function roman(n) { var v = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1], s = ['M', 'CM', 'D', 'CD', 'C', 'XC', 'L', 'XL', 'X', 'IX', 'V', 'IV', 'I'], o = ''; for (var i = 0; i < v.length; i++) while (n >= v[i]) { o += s[i]; n -= v[i]; } return o; }

  /* ───────────────────────── 样式（挂饰） ───────────────────────── */
  var CSS = [
    /* 入场：开场期间藏着，开场结束（或直接打开节日）后依次落下、淡入 */
    '.' + P + 'p { opacity: .001; transform: translateY(-7px); transition: opacity .8s cubic-bezier(.3,.7,.4,1), transform 1.1s cubic-bezier(.2,.9,.25,1.15); }',
    '.' + P + 'p.' + P + 'first { transform: none; }',
    '.' + P + 'p.' + P + 'in { opacity: 1; transform: none; }',
    'html.fx-intro-on .' + P + 'p, html.' + P + 'hold .' + P + 'p { opacity: .001; transition: none; }', /* 不用 0：先在底下画好，露出来时不用现画 / not 0, so it is already painted when revealed */
    ['', ' *', '::before'].map(function (x) { return 'html.fx-intro-on .' + P + 'p' + x + ', html.' + P + 'hold .' + P + 'p' + x; }).join(', ') + ' { animation-play-state: paused !important; }',
    '.' + P + 'layer { position: absolute !important; left: 0 !important; top: 0 !important; width: 0; height: 0; pointer-events: none; z-index: 3 !important; }',
    '.' + P + 'layer > .' + P + 'p, .' + P + 'q { position: absolute; display: block; pointer-events: none; }',
    '.' + P + 'q svg, .' + P + 'layer svg { display: block; overflow: visible; }',
    '.' + P + 'orn { width: 16px; height: 34px; z-index: 3; }',
    '.' + P + 'sw { transform-box: view-box; animation: ' + P + 'sway 5.2s cubic-bezier(.45,0,.55,1) infinite alternate; }',
    '.' + P + 'orn .' + P + 'sw { transform-origin: 16px 0; }',
    '@keyframes ' + P + 'sway { from { transform: rotate(4.5deg); } to { transform: rotate(-4.5deg); } }',
    '.' + P + 'hat { width: 34px; height: 30px; right: -10px; top: -15px; }',
    '.' + P + 'holly { width: 27px; height: 22px; left: -8px; top: -8px; }',
    '.' + P + 'bl { animation: ' + P + 'bulb 3s ease-in-out infinite; }',
    '.' + P + 'sp { transform-box: fill-box; transform-origin: 50% 50%; animation: ' + P + 'tw 3.6s ease-in-out infinite; }',
    '.' + P + 'rim { height: 1px; background: linear-gradient(90deg, rgba(255,196,128,0), rgba(255,206,150,.5) 30%, rgba(255,226,190,.62) 50%, rgba(255,206,150,.5) 70%, rgba(255,196,128,0)); }',
    '.' + P + 'glint { inset: 0; border-radius: inherit; overflow: hidden; }',
    '.' + P + 'glint::before { content: ""; position: absolute; top: -20%; bottom: -20%; left: -40%; width: 30%; background: linear-gradient(100deg, rgba(255,255,255,0), rgba(255,246,226,.26) 50%, rgba(255,255,255,0)); transform: translateX(-120%) skewX(-18deg); animation: ' + P + 'glint 7s cubic-bezier(.45,0,.3,1) 2.4s infinite; }',
    '@keyframes ' + P + 'glint { 0% { transform: translateX(0) skewX(-18deg); } 22%, 100% { transform: translateX(560%) skewX(-18deg); } }',
    '.' + P + 'hol2 svg { display: block; width: 24px; height: 20px; }',
    '.' + P + 'tab { width: 12px; height: 12px; right: 9px; top: 6px; }',
    '.' + P + 'tab .' + P + 'tw { transform-origin: 50% 50%; transform-box: fill-box; animation: ' + P + 'tw 3.4s ease-in-out infinite; }',
    '@keyframes ' + P + 'tw { 0%,100% { opacity: .55; transform: scale(.78) rotate(0deg); } 50% { opacity: 1; transform: scale(1) rotate(12deg); } }',
    '.' + P + 'foot { left: 0; right: 0; top: -8px; height: 22px; }',
    '.' + P + 'foot .' + P + 'b { animation: ' + P + 'bulb 3s ease-in-out infinite; }',
    '@keyframes ' + P + 'bulb { 0%,100% { opacity: 1; } 50% { opacity: .45; } }',
    '.lg-tab:not(.on) .' + P + 'tab, .lq-pop-ghost .' + P + 'p { display: none; }',
    'html.lq-calm .' + P + 'p, html.lq-calm .' + P + 'p * { animation: none !important; transition: none !important; }',
    'html.lq-calm .' + P + 'glint::before { display: none; }'
  ].join('\n');
  var styleEl = null;
  function injectStyle() { if (styleEl) return; styleEl = doc.createElement('style'); styleEl.setAttribute('data-fx', 'christmas'); styleEl.textContent = CSS; doc.head.appendChild(styleEl); }

  /* ───────────────────────── 挂饰 SVG ───────────────────────── */
  /* Logo 旁的小玻璃球：16×34（2 倍坐标） */
  var ORN = '<svg viewBox="0 0 32 68"><defs>'
    + '<radialGradient id="' + P + 'ob" cx=".36" cy=".3" r=".78"><stop offset="0" stop-color="#ffb3a6"/><stop offset=".16" stop-color="#e0384a"/><stop offset=".5" stop-color="#8e0d22"/><stop offset=".82" stop-color="#40040f"/><stop offset="1" stop-color="#1b0207"/></radialGradient>'
    + '<radialGradient id="' + P + 'oc" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ff9a78" stop-opacity=".7"/><stop offset="1" stop-color="#ff5a40" stop-opacity="0"/></radialGradient>'
    + '<linearGradient id="' + P + 'og" x1="0" x2="1"><stop offset="0" stop-color="#5a3a0e"/><stop offset=".35" stop-color="#f7dc98"/><stop offset=".6" stop-color="#c8963c"/><stop offset="1" stop-color="#4a300a"/></linearGradient>'
    + '<linearGradient id="' + P + 'or" x1=".2" y1=".1" x2=".85" y2=".95"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".6" stop-color="#ffb48c" stop-opacity="0"/><stop offset="1" stop-color="#ffc49a" stop-opacity=".75"/></linearGradient>'
    + '<radialGradient id="' + P + 'os" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>'
    + '</defs><g class="' + P + 'sw">'
    + '<line x1="16" y1="0" x2="16" y2="25" stroke="#d6b064" stroke-width="1" opacity=".85"/>'
    + '<circle cx="16" cy="24.6" r="1.7" fill="none" stroke="url(#' + P + 'og)" stroke-width=".9"/>'
    + '<path d="M12.4 26.4h7.2v4.6l-.8 1-.9-.8-.9.8-.9-.8-.9.8-.9-.8-.9.8-.9-.8-.8.8-.8-1z" fill="url(#' + P + 'og)"/>'
    + '<path d="M13.8 27v3.6M16 27v3.6M18.2 27v3.6" stroke="#5a3a0e" stroke-width=".4" opacity=".55"/>'
    + '<circle cx="16" cy="44" r="12.2" fill="url(#' + P + 'ob)"/>'
    + '<ellipse cx="20.4" cy="50" rx="6.4" ry="5.2" fill="url(#' + P + 'oc)"/>'
    + '<path d="M4.4 40.4Q16 45.6 27.6 40.4M4.1 47.2Q16 52.6 27.9 47.2" fill="none" stroke="#f1cf82" stroke-width=".6" opacity=".85"/>' + [7.2, 11.6, 16, 20.4, 24.8].map(function (x) { return '<circle cx="' + x + '" cy="' + (44.1 + 2.6 * (1 - Math.pow((x - 16) / 12, 2))).toFixed(2) + '" r=".55" fill="#f6dc9a"/>'; }).join('')
    + '<circle cx="16" cy="44" r="11.8" fill="none" stroke="url(#' + P + 'or)" stroke-width=".9"/>'
    + '<ellipse cx="11" cy="37.6" rx="3.6" ry="2.2" transform="rotate(-32 11 37.6)" fill="url(#' + P + 'os)" opacity=".85"/>'
    + '<circle cx="21.8" cy="38.4" r=".7" fill="#fff" opacity=".7"/>'
    + '</g></svg>';

  /* 头像上的丝绒圣诞帽：30×26 */
  var HAT = (function () {
    var fur = (function () {
      var d = 'M3.4 40', x, top = '', bot = '';
      for (x = 3.4; x < 46; x += 3.6) top += 'Q' + (x + 1.8).toFixed(1) + ' ' + (33.4 + (x % 7.2 < 3.6 ? 0 : 0.7)).toFixed(1) + ' ' + (x + 3.6).toFixed(1) + ' 35.4';
      for (x = 46.6; x > 4; x -= 3.6) bot += 'Q' + (x - 1.8).toFixed(1) + ' ' + (45.8 - (x % 7.2 < 3.6 ? 0 : 0.6)).toFixed(1) + ' ' + (x - 3.6).toFixed(1) + ' 43.6';
      d = 'M3.4 35.8' + top + 'Q49.6 36.4 49.4 39.6Q49 43.6 46.6 43.6' + bot + 'Q1.6 43.4 1.8 39.6Q2 36.4 3.4 35.8Z';
      return '<path d="' + d + '" fill="url(#' + P + 'hf)"/><path d="M5 37.6Q25 35.2 46.4 37.4" fill="none" stroke="#fff" stroke-width="1.1" opacity=".8" stroke-linecap="round"/><path d="M5 42.6Q25 44.6 46 42.4" fill="none" stroke="#8d97aa" stroke-width=".8" opacity=".55" stroke-linecap="round"/>';
    })();
    var pom = '<circle cx="54.6" cy="28.6" r="5.4" fill="url(#' + P + 'hp)"/><path d="M50 26.4q1-1.6 2.4-1.2M57.6 25.2q1.4.8 1.2 2.4M58.4 31.6q-.6 1.4-2.2 1.6" fill="none" stroke="#fff" stroke-width=".9" stroke-linecap="round" opacity=".85"/>';
    return '<svg viewBox="0 0 60 52"><defs>'
      + '<linearGradient id="' + P + 'hv" x1="0" y1="1" x2=".9" y2="0"><stop offset="0" stop-color="#4a0610"/><stop offset=".38" stop-color="#9c1428"/><stop offset=".62" stop-color="#c3263c"/><stop offset="1" stop-color="#5e0815"/></linearGradient>'
      + '<linearGradient id="' + P + 'hf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".5" stop-color="#eceff5"/><stop offset="1" stop-color="#a9b2c3"/></linearGradient><radialGradient id="' + P + 'hp" cx=".38" cy=".32" r=".72"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="#e9edf4"/><stop offset="1" stop-color="#a3adbf"/></radialGradient>'
      + '<linearGradient id="' + P + 'hs" x1="0" x2="1"><stop offset="0" stop-color="#ff8f9a" stop-opacity="0"/><stop offset=".5" stop-color="#ff9aa4" stop-opacity=".55"/><stop offset="1" stop-color="#ff8f9a" stop-opacity="0"/></linearGradient>'
      + '</defs><g transform="rotate(10 30 40)">'
      + '<path d="M7 40C8.5 25 18 10.5 33 7.6C44 5.6 52.5 12 54.4 24.6C50.8 19.4 45.6 17.4 41.2 18.8C39.8 26 41 33.4 44.6 40Z" fill="url(#' + P + 'hv)"/>'
      + '<path d="M41.2 18.8C39.8 26 41 33.4 44.6 40L38 40C35.6 33 36.4 24.6 41.2 18.8Z" fill="#3e0410" opacity=".55"/>'
      + '<path d="M12.5 35C15 22.6 22.6 13 33.4 10.6C41 9 47.8 12 51.4 18.4" fill="none" stroke="url(#' + P + 'hs)" stroke-width="1.6" stroke-linecap="round"/>'
      + pom + fur
      + '</g></svg>';
  })();

  /* 铃铛上的冬青：22×18 */
  var LEAF = 'M0 0C2-3 4-2 5-4.6C6.5-2.6 8.5-3.6 10-5.2C11-2.8 13-3 14.6-4.4C15-2 16.6-1.2 18.4 0C16.6 1.2 15 2 14.6 4.4C13 3 11 2.8 10 5.2C8.5 3.6 6.5 2.6 5 4.6C4 2 2 3 0 0Z';
  function berry(x, y, r) { return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="url(#' + P + 'hb)"/><circle cx="' + (x - r * 0.35) + '" cy="' + (y - r * 0.38) + '" r="' + (r * 0.22) + '" fill="#fff" opacity=".85"/>'; }
  var HOLLY = '<svg viewBox="0 0 44 36"><defs>'
    + '<linearGradient id="' + P + 'hl" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3f9670"/><stop offset=".5" stop-color="#1d5a43"/><stop offset="1" stop-color="#0a2a20"/></linearGradient>'
    + '<radialGradient id="' + P + 'hb" cx=".35" cy=".32" r=".75"><stop offset="0" stop-color="#ff9c90"/><stop offset=".4" stop-color="#d21c33"/><stop offset="1" stop-color="#4e0511"/></radialGradient>'
    + '</defs>'
    + '<g transform="translate(22 19) rotate(-152)"><path d="' + LEAF + '" fill="url(#' + P + 'hl)"/><path d="M1 0Q9 .6 17.6 0" stroke="#8fd1b0" stroke-width=".55" fill="none" opacity=".6"/></g>'
    + '<g transform="translate(22 19) rotate(-58)"><path d="' + LEAF + '" fill="url(#' + P + 'hl)"/><path d="M1 0Q9 .6 17.6 0" stroke="#8fd1b0" stroke-width=".55" fill="none" opacity=".6"/></g>'
    + berry(21.4, 21.4, 3.3) + berry(26.2, 20.6, 2.9) + berry(23.6, 25.4, 2.8)
    + '</svg>';

  /* 底栏当前页的小星 */
  var STAR = '<svg viewBox="0 0 22 22"><defs><radialGradient id="' + P + 'sg" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ffd58a" stop-opacity=".55"/><stop offset="1" stop-color="#ffb050" stop-opacity="0"/></radialGradient>'
    + '<linearGradient id="' + P + 'sf" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff6dc"/><stop offset=".5" stop-color="#f1cd7e"/><stop offset="1" stop-color="#b88530"/></linearGradient></defs>'
    + '<g class="' + P + 'tw"><circle cx="11" cy="11" r="10" fill="url(#' + P + 'sg)"/>'
    + '<path d="M11 1.6C11.5 8 13.9 10.5 20.4 11C13.9 11.5 11.5 14 11 20.4C10.5 14 8.1 11.5 1.6 11C8.1 10.5 10.5 8 11 1.6Z" fill="url(#' + P + 'sf)"/></g></svg>';

  /* 页脚上沿：一道积雪 + 一串小灯（按宽度生成，避免拉伸） */
  function footSvg(w) {
    var r = rnd(7), n = Math.max(2, Math.round(w / 86)), step = w / n, snow = 'M0 8.6', x, i, wire = '', bulbs = '';
    for (x = 0; x <= w + 12; x += 12) snow += 'L' + x.toFixed(1) + ' ' + (7.4 - r() * 2.2 - Math.sin(x * 0.031) * 0.5).toFixed(2);
    snow += 'L' + w + ' 9.2L0 9.2Z';
    for (i = 0; i < n; i++) {
      var a = i * step, b = a + step, m = a + step / 2;
      wire += 'M' + a.toFixed(1) + ' 8.2Q' + m.toFixed(1) + ' 17.6 ' + b.toFixed(1) + ' 8.2';
      [0.3, 0.7].forEach(function (k, j) {
        var t = k, bx = (1 - t) * (1 - t) * a + 2 * (1 - t) * t * m + t * t * b, by = (1 - t) * (1 - t) * 8.2 + 2 * (1 - t) * t * 17.6 + t * t * 8.2 + 1.6;
        var cool = (i * 2 + j) % 5 === 3, c = cool ? '#eef2ff' : '#ffd79c', gl = cool ? P + 'fgc' : P + 'fgw';
        bulbs += '<g class="' + P + 'b" style="animation-delay:-' + (r() * 3).toFixed(2) + 's;animation-duration:' + (2.4 + r() * 1.8).toFixed(2) + 's"><circle cx="' + bx.toFixed(1) + '" cy="' + by.toFixed(1) + '" r="4" fill="url(#' + gl + ')"/><circle cx="' + bx.toFixed(1) + '" cy="' + by.toFixed(1) + '" r="1.15" fill="' + c + '"/></g>';
      });
    }
    return '<svg width="' + w + '" height="22" viewBox="0 0 ' + w + ' 22"><defs>'
      + '<linearGradient id="' + P + 'fm" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".1" stop-color="#fff"/><stop offset=".9" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + P + 'fk" maskUnits="userSpaceOnUse" x="0" y="0" width="' + w + '" height="22"><rect width="' + w + '" height="22" fill="url(#' + P + 'fm)"/></mask>'
      + '<linearGradient id="' + P + 'fs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".92"/><stop offset="1" stop-color="#c3cde0" stop-opacity=".45"/></linearGradient>'
      + '<radialGradient id="' + P + 'fgw"><stop offset="0" stop-color="#ffc77a" stop-opacity=".6"/><stop offset="1" stop-color="#ff9a40" stop-opacity="0"/></radialGradient>'
      + '<radialGradient id="' + P + 'fgc"><stop offset="0" stop-color="#dfe6ff" stop-opacity=".5"/><stop offset="1" stop-color="#9fb0ff" stop-opacity="0"/></radialGradient>'
      + '</defs><g mask="url(#' + P + 'fk)">'
      + '<path d="' + wire + '" fill="none" stroke="#9a7a3c" stroke-width=".6" opacity=".75"/>'
      + '<path d="' + snow + '" fill="url(#' + P + 'fs)"/>'
      + bulbs + '</g></svg>';
  }

  /* Logo 小球在屏幕上的中心（去掉开场时页面那 0.985 的缩放，取开场结束后的真实位置） */
  var ornEl = null;
  function ornTarget() {
    if (!ornEl || !ornEl.isConnected) return null;
    var b = ornEl.getBoundingClientRect(); if (!b.width) return null;
    var p = { x: b.left + b.width * 0.5, y: b.top + b.height * (44 / 68) };
    var anc = ornEl.closest('.v2-brand, header.v2-top, main');
    if (anc) {
      var m = /matrix\(([^,]+),/.exec(getComputedStyle(anc).transform || ''), s = m ? parseFloat(m[1]) : 1;
      if (s && Math.abs(s - 1) > 1e-3) { var r = anc.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2; p.x = cx + (p.x - cx) / s; p.y = cy + (p.y - cy) / s; }
    }
    p.r = 6.1;
    return p;
  }

  /* ───────────────────────── 开场 · WebGL2 ───────────────────────── */
  var V_FULL = '#version 300 es\nout vec2 vUv;void main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));vUv=p;gl_Position=vec4(p*2.-1.,0.,1.);}';
  var HEAD = '#version 300 es\nprecision highp float;\n';
  var ACES = 'vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}\n';

  var F_BG = HEAD + 'in vec2 vUv;out vec4 o;uniform vec2 uCss;uniform float uT,uLight,uWarm;uniform vec2 uWarmPos;uniform float uWarmR;\n'
    + 'float h21(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}\n'
    + 'float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x),f.y);}\n'
    + 'float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*vn(p);p=p*2.02+vec2(1.7,9.2);a*=.5;}return s;}\n'
    + 'void main(){vec2 px=vec2(vUv.x,1.-vUv.y)*uCss;vec2 q=px/uCss.y;\n'
    + ' vec3 c=vec3(.0007,.0008,.0016);\n'
    + ' c+=vec3(.0030,.0026,.0075)*smoothstep(.35,1.,vUv.y)*uLight;\n'                       /* 夜空顶上一点冷紫 */
    + ' float h=fbm(q*2.4+vec2(uT*.035,-uT*.05));float h2=fbm(q*5.+vec2(-uT*.06,uT*.02)+h);\n'
    + ' c+=vec3(.0016,.0018,.0032)*h2*uLight;\n'                                               /* 冷雾 */
    + ' float d=length(px-uWarmPos)/uWarmR;\n'
    + ' float g=exp(-d*d*1.4);\n'
    + ' c+=vec3(1.,.5,.2)*uWarm*(g*(.018+.05*h*h2)+exp(-d*1.6)*.012);\n'                       /* 树的暖光把雾照亮 */
    + ' o=vec4(c,1.);}';

  var V_SPR = '#version 300 es\nlayout(location=0) in vec2 aP;layout(location=1) in vec4 aS;layout(location=2) in vec3 aC;uniform vec2 uCss;uniform float uScale;\n'
    + 'out vec2 vC;out float vR,vF,vK,vA;out vec3 vCol;\n'
    + 'void main(){vec2 c=vec2(float(gl_VertexID&1),float((gl_VertexID>>1)&1))*2.-1.;\n'
    + ' float sz=aS.x,coc=aS.y,k=aS.z;float R=sqrt(sz*sz+coc*coc);float ext=k>1.5?10.:(k>.5?3.2:1.12);\n'
    + ' vec2 p=aP+c*R*ext;gl_Position=vec4(p.x/uCss.x*2.-1.,1.-p.y/uCss.y*2.,0.,1.);\n'
    + ' vC=c*ext;vR=R*uScale;vF=(sz*sz)/(R*R);vK=k;vA=aS.w;vCol=aC;}';
  var F_SPR = HEAD + 'in vec2 vC;in float vR,vF,vK,vA;in vec3 vCol;out vec4 o;\n'
    + 'void main(){float d=length(vC);float f=vF;\n'
    + ' float e=max(1.3/vR,.05);float disc=1.-smoothstep(1.-e,1.,d);\n'
    + ' float rim=smoothstep(.45,.98,d);float ring=exp(-pow((d-.5)*7.,2.))*.06;\n'
    + ' float bok=disc*(.74+.42*rim+ring);\n'                                                   /* 散景：边缘略亮的圆盘 */
    + ' float foc=exp(-d*d*3.2);\n'
    + ' float sh=mix(bok,foc,f*f);float en=min(1.,f*1.5);\n'
    + ' vec3 col=vCol*sh*en;\n'
    + ' if(vK>.5){col+=vCol*en*(exp(-d*1.5)*.11+exp(-d*d*.5)*.03);}\n'
    + ' if(vK>1.5){float a=vA;vec2 u=mat2(cos(a),-sin(a),sin(a),cos(a))*vC;\n'
    + '  float sp=exp(-abs(u.y)*24.)*exp(-abs(u.x)*.5)+exp(-abs(u.x)*24.)*exp(-abs(u.y)*.5);\n'
    + '  vec2 v=mat2(.7071,-.7071,.7071,.7071)*u;sp+=.4*(exp(-abs(v.y)*34.)*exp(-abs(v.x)*1.1)+exp(-abs(v.x)*34.)*exp(-abs(v.y)*1.1));\n'
    + '  col+=vCol*sp*.5*smoothstep(10.,6.,d);}\n'
    + ' o=vec4(col,0.);}';

  var V_LINE = '#version 300 es\nlayout(location=0) in vec4 aAB;layout(location=1) in float aW;layout(location=2) in vec4 aCol;uniform vec2 uCss;\n'
    + 'out vec2 vP;out vec4 vA;out float vW;out vec4 vCo;\n'
    + 'void main(){vec2 a=aAB.xy,b=aAB.zw;vec2 d=b-a;float L=max(length(d),1e-3);vec2 t=d/L,n=vec2(-t.y,t.x);float h=aW*.5+1.5;\n'
    + ' int id=gl_VertexID;vec2 p=(id&1)==0?a-t*h:b+t*h;p+=n*((id>>1)==0?-h:h);\n'
    + ' vP=p;vA=aAB;vW=aW;vCo=aCol;gl_Position=vec4(p.x/uCss.x*2.-1.,1.-p.y/uCss.y*2.,0.,1.);}';
  var F_LINE = HEAD + 'in vec2 vP;in vec4 vA;in float vW;in vec4 vCo;uniform float uScale;out vec4 o;\n'
    + 'void main(){vec2 a=vA.xy,b=vA.zw,pa=vP-a,ba=b-a;float h=clamp(dot(pa,ba)/max(dot(ba,ba),1e-4),0.,1.);float d=length(pa-ba*h)*uScale;\n'
    + ' float w=max(vW*uScale,1.);float cov=clamp(w*.5+.5-d,0.,1.)*min(vW*uScale,1.);\n'
    + ' o=vec4(vCo.rgb*vCo.a*cov,vCo.a*cov);}';

  /* 玻璃球：在一张四边形上解析地「光线求交」一颗薄壳玻璃球 + 金属球帽 */
  var V_BAU = '#version 300 es\nuniform vec2 uCss,uC;uniform float uR,uSw,uPad;out vec2 vQ;\n'
    + 'void main(){vec2 c=vec2(float(gl_VertexID&1),float((gl_VertexID>>1)&1));\n'
    + ' vec2 q=mix(vec2(-1.-uPad,-1.-uPad),vec2(1.+uPad,1.34+uPad),c);vQ=q;\n'
    + ' float s=sin(uSw),co=cos(uSw);vec2 d=vec2(q.x,-q.y)*uR;d=vec2(co*d.x-s*d.y,s*d.x+co*d.y);vec2 p=uC+d;\n'
    + ' gl_Position=vec4(p.x/uCss.x*2.-1.,1.-p.y/uCss.y*2.,0.,1.);}';
  var F_BAU = HEAD + ACES + 'in vec2 vQ;out vec4 o;\n'
    + 'uniform vec3 uTint;uniform float uRot,uBlur,uR,uStyle,uLight,uWarm,uAlpha,uTone,uExp,uMetal;uniform vec2 uWarmDir;float uSoft=0.;\n'
    + 'const vec3 GOLD=vec3(1.,.70,.32);const float PI=3.14159265;\n'
    + 'float sdBox(vec2 p,vec2 b){vec2 d=abs(p)-b;return length(max(d,0.))+min(max(d.x,d.y),0.);}\n'
    + 'vec3 env(vec3 d){vec3 c=vec3(.0012,.0014,.0026)+vec3(.003,.003,.007)*max(d.y,0.);\n'
    + ' float az=atan(d.x,d.z),el=asin(clamp(d.y,-1.,1.));\n'
    + ' float sb=sdBox(vec2(az+.62,el-.50),vec2(.24,.14))-.05;\n'                                /* 左上方的柔光箱 */
    + ' c+=smoothstep(.03+uSoft,-.03-uSoft,sb)*vec3(1.,.93,.84)*(8.+6.*smoothstep(0.,-.12,sb))*uLight;\n'
    + ' float sb2=sdBox(vec2(az-1.1,el-.12),vec2(.04,.24))-.02;c+=smoothstep(.02,-.02,sb2)*vec3(.72,.78,1.)*1.8*uLight;\n'   /* 右侧一条冷色条灯 */
    + ' c+=vec3(.32,.36,.75)*.35*exp(-dot(vec2(az-2.5,el-.05),vec2(az-2.5,el-.05))*1.6)*uLight;\n'
    + ' vec3 wd=normalize(vec3(uWarmDir,.45));float k=max(dot(d,wd),0.);\n'
    + ' c+=vec3(1.,.52,.2)*uWarm*(pow(k,5.)*1.8+pow(k,90.)*16.);\n'                              /* 光之树的暖光 */
    + ' for(int i=0;i<5;i++){float fi=float(i);vec3 L=normalize(vec3(sin(fi*2.1+.7)*.9,cos(fi*1.7)*.35+.12,.55+.3*sin(fi*3.3)));c+=vec3(1.,.62,.3)*smoothstep(.9986,.9996,dot(d,L))*9.*uWarm;}\n'
    + ' return c;}\n'
    + 'float ln(float f,float w){float a=min(fwidth(f),.08)*.9+1e-4;return 1.-smoothstep(w-a,w+a,abs(f));}\n'
    + 'vec3 rotY(vec3 p,float a){float s=sin(a),c=cos(a);return vec3(c*p.x+s*p.z,p.y,-s*p.x+c*p.z);}\n'
    + 'vec3 rotX(vec3 p,float a){float s=sin(a),c=cos(a);return vec3(p.x,c*p.y-s*p.z,s*p.y+c*p.z);}\n'
    + 'float flake(vec2 t){float r=length(t);float a=atan(t.y,t.x);float m=abs(mod(a+PI/6.,PI/3.)-PI/6.);\n'
    + ' float arm=ln(r*sin(m),.0055)*step(r,.34);\n'
    + ' vec2 u=vec2(r*cos(m),r*sin(m));float br=0.;\n'
    + ' for(int i=0;i<2;i++){float c0=.13+.1*float(i);float l=.07-.02*float(i);vec2 w=u-vec2(c0,0.);float s=.5;vec2 dir=vec2(.5,.866);float h=clamp(dot(w,dir),0.,l);br+=ln(length(w-dir*h),.0045);}\n'
    + ' float hx=ln(r*cos(m)-.06,.004)*step(r,.08);\n'
    + ' return clamp(arm+br+hx,0.,1.);}\n'
    + 'void main(){vec2 q=vQ;float px=fwidth(q.x);float bl=uBlur/uR;float aa=px*.8+bl;\n'
    + ' float r=length(q);float cov=1.-smoothstep(1.-aa,1.+aa*.4,r);uSoft=bl*.6;\n'
    + ' vec3 col=vec3(0.);float a=0.;vec3 KL=normalize(vec3(-.5,.6,.62));\n'
    + ' if(cov>0.){vec2 qq=q/max(r,1.);vec3 n=vec3(qq,sqrt(max(1.-dot(qq,qq),0.)));\n'
    + '  vec3 nl=rotY(rotX(n,.22),uRot);float lat=asin(clamp(nl.y,-1.,1.)),lon=atan(nl.x,nl.z);\n'
    + '  if(uStyle>.5&&uStyle<1.5){n.x+=.075*sin(lon*14.)*(1.-abs(nl.y));n=normalize(n);}\n'          /* 吹制玻璃的竖向凹棱 */
    + '  float nz=max(n.z,0.);float F=uMetal+(1.-uMetal)*pow(1.-nz,5.);\n'
    + '  vec3 R=reflect(vec3(0.,0.,-1.),n);vec3 refl=env(R);\n'
    + '  float th=1./max(nz,.16);vec3 T=pow(uTint,vec3(th*1.15));\n'
    + '  vec3 inner=env(refract(vec3(0.,0.,-1.),n,.68))*.22;\n'
    + '  vec2 cp=vec2(.34,-.42);float ca=exp(-dot(q-cp,q-cp)*4.6)*.9*uLight+exp(-dot(q,q)*1.6)*.10*uLight;\n'   /* 背壁上的焦散亮斑 */
    + '  vec2 wp=-normalize(uWarmDir+vec2(1e-4))*.42;ca+=exp(-dot(q-wp,q-wp)*4.)*1.5*uWarm;\n'
    + '  vec3 body=T*(inner+vec3(1.,.88,.76)*ca);\n'
    + '  col=body*(1.-F)+refl*F;\n'
    + '  float fe=clamp(1.-bl*5.,0.,1.)*smoothstep(0.,.3,nz);float G=0.,E=0.;\n'
    + '  if(uStyle<.5){G=ln(abs(lat)-.33,.011)+ln(abs(lat)-.375,.0045);float w1=lat-.085*sin(lon*6.),w2=lat+.085*sin(lon*6.);\n'
    + '   G+=(ln(w1,.0065)+.8*ln(w2,.0055))*step(abs(lat),.31);float k=lon*6./PI;float lc=(fract(k)-.5)*(PI/6.)*cos(lat);float dd=length(vec2(lc,lat));\n'
    + '   G+=1.-smoothstep(.02-fwidth(dd),.02+fwidth(dd),dd);\n'
    + '   float k2=lon*12./PI;float lc2=(fract(k2)-.5)*(PI/12.)*cos(lat);G+=.8*(1.-smoothstep(.011-fwidth(lc2),.011+fwidth(lc2),length(vec2(lc2,abs(lat)-.42))));}\n'
    + '  else if(uStyle<1.5){G=ln(abs(lat)-.5,.008);E=.35*ln(abs(lat)-.47,.004);}\n'
    + '  else if(uStyle<2.5){float f1=fract(lon*7./(2.*PI)+lat*1.5)-.5,f2=fract(lon*7./(2.*PI)-lat*1.5)-.5;E=max(ln(f1,.022),ln(f2,.022))*step(abs(lat),.42);\n'
    + '   G=ln(abs(lat)-.45,.01)+ln(lat,.006);}\n'
    + '  else{E=nl.z>0.?flake(nl.xy):flake(vec2(-nl.x,nl.y));G=ln(abs(lat)-.62,.006)*.8;}\n'
    + '  G=clamp(G,0.,1.)*fe;E=clamp(E,0.,1.)*fe;\n'
    + '  float kd=max(dot(n,KL),0.);\n'
    + '  vec3 gold=GOLD*(env(R)*.85+.012+.22*uLight*kd+.4*uWarm*max(dot(n,normalize(vec3(uWarmDir,.4))),0.));\n'
    + '  vec3 frost=vec3(.88,.9,1.)*(.006+.16*uLight*kd+ca*.10)+vec3(1.,.6,.3)*.05*uWarm;\n'
    + '  col=mix(col,gold,G*.95);col=mix(col,frost,E*.75);\n'
    + '  a=cov*(.86+.14*F);col*=cov;}\n'
    /* 球帽：带竖纹的金属短圆筒 + 下沿的小齿 */
    + ' float cy0=.905+.03*abs(sin(q.x*44.));float wx=.165+.035*smoothstep(.99,.91,q.y);\n'
    + ' float capM=(1.-smoothstep(wx-aa,wx+aa,abs(q.x)))*smoothstep(cy0-aa,cy0+aa,q.y)*(1.-smoothstep(1.13-aa,1.13+aa,q.y));\n'
    + ' if(capM>0.){float nx=clamp(q.x/wx,-.97,.97);vec3 cn=vec3(nx,0.,sqrt(1.-nx*nx));vec3 cr=reflect(vec3(0.,0.,-1.),cn);\n'
    + '  vec3 cc=GOLD*(env(cr)*1.05+.02+.12*uLight*max(-nx,0.));cc*=.78+.22*cos(q.x*120.)*clamp(1.-bl*4.,0.,1.);\n'
    + '  cc*=1.-.4*smoothstep(1.07,1.12,q.y);cc+=GOLD*.3*uLight*ln(q.y-1.05,.006);\n'
    + '  col=cc*capM+col*(1.-capM);a=capM+a*(1.-capM);}\n'
    + ' float rd=abs(length(q-vec2(0.,1.205))-.058);float rM=(1.-smoothstep(.015-aa*.6,.015+aa*.6,rd))*step(1.12,q.y);\n'
    + ' if(rM>0.){vec3 rc=GOLD*(.08+.7*uLight*smoothstep(.04,-.06,q.x));col=rc*rM+col*(1.-rM);a=rM+a*(1.-rM);}\n'
    + ' if(uTone>.5){vec3 c=col/max(a,1e-4);c=pow(aces(c*uExp),vec3(1./2.2));col=c*a;}\n'
    + ' o=vec4(col,a)*uAlpha;}';

  var F_DOWN = HEAD + 'in vec2 vUv;out vec4 o;uniform sampler2D uSrc;uniform vec2 uTx;uniform float uPre;\n'
    + 'void main(){vec3 c=texture(uSrc,vUv).rgb*4.;c+=texture(uSrc,vUv+uTx*vec2(-1,-1)).rgb+texture(uSrc,vUv+uTx*vec2(1,-1)).rgb+texture(uSrc,vUv+uTx*vec2(-1,1)).rgb+texture(uSrc,vUv+uTx*vec2(1,1)).rgb;c/=8.;\n'
    + ' if(uPre>.5){float br=max(c.r,max(c.g,c.b));float th=.7,kn=.45;float s=clamp(br-th+kn,0.,2.*kn);s=s*s/(4.*kn+1e-4);c*=max(s,br-th)/max(br,1e-4);}\n'
    + ' o=vec4(c,1.);}';
  var F_UP = HEAD + 'in vec2 vUv;out vec4 o;uniform sampler2D uSrc;uniform vec2 uTx;\n'
    + 'void main(){vec3 c=texture(uSrc,vUv+uTx*vec2(-2,0)).rgb+texture(uSrc,vUv+uTx*vec2(2,0)).rgb+texture(uSrc,vUv+uTx*vec2(0,-2)).rgb+texture(uSrc,vUv+uTx*vec2(0,2)).rgb;\n'
    + ' c+=2.*(texture(uSrc,vUv+uTx*vec2(-1,-1)).rgb+texture(uSrc,vUv+uTx*vec2(1,-1)).rgb+texture(uSrc,vUv+uTx*vec2(-1,1)).rgb+texture(uSrc,vUv+uTx*vec2(1,1)).rgb);\n'
    + ' o=vec4(c/12.,1.);}';

  var F_COMP = HEAD + ACES + 'in vec2 vUv;out vec4 o;uniform sampler2D uScene,uBloom,uText;uniform vec2 uCss;uniform float uExp,uBloomK,uBgA,uFade,uT;\n'
    + 'uniform vec4 uTR;uniform vec2 uMainY;uniform float uRevX,uTextA,uSubA,uSweep,uRise;\n'
    + 'void main(){vec3 c=texture(uScene,vUv).rgb+texture(uBloom,vUv).rgb*uBloomK;\n'
    + ' c=aces(c*uExp);c=pow(c,vec3(1./2.2));\n'
    + ' vec2 px=vec2(vUv.x,1.-vUv.y)*uCss;vec2 vq=(vUv-.5)*vec2(uCss.x/uCss.y,1.);c*=1.-.5*smoothstep(.3,1.15,length(vq));\n'
    + ' float gr=fract(sin(dot(gl_FragCoord.xy+fract(uT*7.13)*97.,vec2(12.9898,78.233)))*43758.5453)-.5;c+=gr*.022*uBgA*(1.-dot(c,vec3(.33)));\n'   /* 胶片颗粒 */
    + ' c=max(c,0.);float a=max(uBgA,clamp(max(c.r,max(c.g,c.b))*1.15,0.,1.));\n'
    + ' vec2 tp=(px-uTR.xy-vec2(0.,uRise))/uTR.zw;\n'
    + ' if(tp.x>0.&&tp.y>0.&&tp.x<1.&&tp.y<1.){vec4 tx=texture(uText,tp);float m=tx.a*tx.r,s=tx.a*tx.g;\n'
    + '  float rm=clamp((uRevX-px.x)/150.,0.,1.);rm*=rm*(3.-2.*rm);\n'
    + '  vec2 o1=vec2(3.2)/uTR.zw;float gs=0.;for(int i=0;i<8;i++){float an=float(i)*.785;vec2 dd=vec2(cos(an),sin(an))*o1;vec4 t2=texture(uText,tp+dd);gs+=t2.a*t2.r;vec4 t3=texture(uText,tp+dd*2.4);gs+=t3.a*t3.r*.6;}gs/=12.8;\n'
    + '  c+=vec3(1.,.58,.26)*gs*.32*rm*uTextA;\n'
    + '  float gy=clamp((px.y-uRise-uMainY.x)/(uMainY.y-uMainY.x),0.,1.);vec3 gold=mix(vec3(1.,.95,.83),vec3(.80,.58,.30),gy);\n'
    + '  gold+=vec3(1.,.94,.82)*.6*exp(-pow((px.x-uSweep+(px.y-uMainY.x)*.4)/38.,2.));\n'
    + '  float mm=m*rm*uTextA;c=mix(c,gold,mm);a=max(a,mm);\n'
    + '  float ss=s*uSubA*.78;c=mix(c,vec3(.80,.82,.88),ss);a=max(a,ss);}\n'
    + ' o=vec4(c*uFade,a*uFade);}';

  function intro(ctx) {
    var canvas = ctx.canvas, W = ctx.w, H = ctx.h, DPR = ctx.dpr;
    var gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false });
    if (!gl) { var tid = setTimeout(ctx.done, 60); return function () { clearTimeout(tid); }; }
    var phone = W < 760, SC = Math.min(DPR, 1.5);
    doc.documentElement.classList.add(P + 'hold');   /* 挂饰等红球落到 Logo 上再出来 */
    var SW = Math.max(2, Math.round(W * SC)), SH = Math.max(2, Math.round(H * SC));
    var halfF = !!gl.getExtension('EXT_color_buffer_float');
    var IF = halfF ? gl.RGBA16F : gl.RGBA8, TY = halfF ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

    /* —— GL 工具 —— */
    var LK = linker(gl);
    function prog(vs, fs) {
      var p = LK.add(vs, fs), u = {}; p.u = function (n) { return n in u ? u[n] : (u[n] = gl.getUniformLocation(p, n)); }; return p;
    }
    function tex(w, h, ifmt, fmt, type) {
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }
    function target(w, h) { var t = tex(w, h, IF, gl.RGBA, TY), f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return { t: t, f: f, w: w, h: h }; }

    /* 先全部交给驱动编译，结果在预热时查 / start every compile now, check the results while warming up */
    var pBg = prog(V_FULL, F_BG), pSpr = prog(V_SPR, F_SPR), pLine = prog(V_LINE, F_LINE), pBau = prog(V_BAU, F_BAU),
      pDown = prog(V_FULL, F_DOWN), pUp = prog(V_FULL, F_UP), pComp = prog(V_FULL, F_COMP);

    var scene = target(SW, SH);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && halfF) { IF = gl.RGBA8; TY = gl.UNSIGNED_BYTE; scene = target(SW, SH); }
    var levels = [], lw = SW, lh = SH;
    for (var li = 0; li < 5; li++) { lw = Math.max(1, lw >> 1); lh = Math.max(1, lh >> 1); levels.push(target(lw, lh)); }
    var emptyVao = gl.createVertexArray();

    /* —— 实例缓冲：光点（雪、灯、星）和线段 —— */
    var SN = phone ? 900 : 2200, K = phone ? 54 : 84, DN = phone ? 300 : 560;
    var SPR_MAX = SN * 2 + K + DN + 8, sprData = new Float32Array(SPR_MAX * 9);
    var sprBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, sprBuf); gl.bufferData(gl.ARRAY_BUFFER, sprData.byteLength, gl.DYNAMIC_DRAW);
    var sprVao = gl.createVertexArray();
    function sprPointers(start) {
      gl.bindVertexArray(sprVao); gl.bindBuffer(gl.ARRAY_BUFFER, sprBuf);
      var o = start * 36;
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 36, o); gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 36, o + 8); gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 36, o + 24); gl.vertexAttribDivisor(2, 1);
    }
    var LINE_MAX = 260, lineData = new Float32Array(LINE_MAX * 9);
    var lineBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf); gl.bufferData(gl.ARRAY_BUFFER, lineData.byteLength, gl.DYNAMIC_DRAW);
    var lineVao = gl.createVertexArray();
    function linePointers(start) {
      gl.bindVertexArray(lineVao); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      var o = start * 36;
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 36, o); gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 36, o + 16); gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 36, o + 20); gl.vertexAttribDivisor(2, 1);
    }

    /* —— 摄像机：慢慢推近、轻微横移；对焦从近处的雪拉到玻璃球和树 —— */
    var FL = 1000, KCOC = phone ? 24 : 34, COCMAX = phone ? 40 : 58;
    function camAt(t) { var k = sat(t / 5.2); return { x: 16 * Math.sin(t * 0.45) - 8, y: -16 * k, z: 150 * (1 - Math.pow(1 - k, 2)) }; }
    var cam = camAt(0), REF = camAt(4.0);
    function sRef(z) { return FL / (z - REF.z); }
    function toWorld(sx, sy, z) { var s = sRef(z); return { x: (sx - W / 2) / s + REF.x, y: (sy - H / 2) / s + REF.y, z: z }; }
    var pj = { x: 0, y: 0, s: 1, zz: 1 };
    function proj(x, y, z) { var zz = Math.max(40, z - cam.z), s = FL / zz; pj.x = W / 2 + (x - cam.x) * s; pj.y = H / 2 + (y - cam.y) * s; pj.s = s; pj.zz = zz; return pj; }
    var focusZ = 520;
    function cocOf(zz) { return Math.min(COCMAX, KCOC * Math.abs(zz - focusZ) / zz); }

    /* —— 雪 —— */
    var R = rnd(1225), snow = [];
    for (var i = 0; i < SN; i++) {
      var z = 430 + 3800 * Math.pow(R(), 0.72), sc = sRef(z);
      var xw = ((R() * 2 - 1) * (W / 2 + 120)) / sc, yw = (-(H / 2 + 220) + R() * (H + 300)) / sc;
      snow.push({ x: xw, y: yw - 60 / sc, z: z, vy: 22 + R() * 30, ph: R() * 6.283, sw: 6 + R() * 14, r: 1.1 + R() * 2.2, d0: 0.08 + R() * 0.8, br: 0.3 + Math.pow(R(), 2.4) * 1.9, gl: R() < 0.12 ? 2 + R() * 4 : 0, gw: 1.5 + R() * 3, warm: R() });
    }
    snow.sort(function (a, b) { return b.z - a.z; });
    var SPLIT = 0; while (SPLIT < SN && snow[SPLIT].z > 760) SPLIT++;   /* 比玻璃球远的先画，近的最后画（挡在球前面） */

    /* —— 光之树和灯串的位置 —— */
    var TZ = 1000, TX = W / 2, TY0 = H * (phone ? 0.155 : 0.13), TH = H * (phone ? 0.35 : 0.46);
    TH = Math.min(TH, phone ? 300 : 430);
    var TRB = TH * (phone ? 0.37 : 0.35);
    var sT = sRef(TZ), treeTop = toWorld(TX, TY0, TZ), treeHw = TH / sT, treeRw = TRB / sT;
    var tCenter = { x: TX, y: TY0 + TH * 0.62 };
    function threadScreen(u) {
      var amp = phone ? 0.075 : 0.13, y0 = phone ? 0.27 : 0.25;
      return { x: (-0.06 + 1.12 * u) * W, y: (y0 + amp * Math.pow(Math.abs(Math.sin(u * Math.PI * 2)), 0.8) + 0.02 * Math.sin(u * 9.0)) * H, z: 880 + 220 * u };
    }
    var thread = [];
    for (i = 0; i <= 96; i++) { var ts = threadScreen(i / 96); thread.push(toWorld(ts.x, ts.y, ts.z)); }
    function threadAt(u) { var f = sat(u) * 96, k = Math.min(95, Math.floor(f)), t = f - k, a = thread[k], b = thread[k + 1]; return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), z: mix(a.z, b.z, t) }; }
    var bulbs = [];
    for (i = 0; i < K; i++) {
      var u = (i + 0.5) / K, s = i / (K - 1);
      var cool = i % 7 === 3, champ = i % 3 === 1;
      bulbs.push({ u: u, s: s, lit: -1, col: cool ? [0.85, 0.9, 1.0] : champ ? [1.0, 0.76, 0.44] : [1.0, 0.56, 0.22], ph: R() * 6.283, d: 0.3 * s, arc: (R() < 0.5 ? -1 : 1) * (0.5 + R() * 0.5) });
    }
    function headAt(tt) { return eInOut((tt - 1.0) / 1.35) * 1.02; }
    bulbs.forEach(function (bb) { var lo = 1.0, hi = 2.35; for (var n = 0; n < 30; n++) { var md = (lo + hi) / 2; if (headAt(md) >= bb.u) hi = md; else lo = md; } bb.lit = hi; });
    var dust = [];
    for (i = 0; i < DN; i++) {
      var onH = R() < 0.42, sd = onH ? R() : Math.sqrt(R()), white = R() < 0.22;
      dust.push({ s: sd, a: onH ? sd * 4.6 * 6.283 + 3.1416 + (R() - 0.5) * 0.12 : R() * 6.283, rr: onH ? 1 : 0.55 + R() * 0.47, t0: 2.5 + (1 - sd) * 0.62 + R() * 0.16, r: 0.8 + R() * 0.9, br: onH ? 0.7 + R() * 0.8 : 1.0 + R() * 2.2, col: white ? [0.9, 0.93, 1.0] : [1.0, 0.68, 0.32], ph: R() * 6.283 });
    }
    function treePos(s, ang, rrK, t) {
      var a = ang + t * 0.55, rr = treeRw * Math.pow(s, 0.92) * rrK;
      return { x: treeTop.x + rr * Math.sin(a), y: treeTop.y + s * treeHw, z: TZ - rr * Math.cos(a), f: 0.5 + 0.5 * Math.cos(a) };
    }

    /* —— 玻璃球 —— */
    var BD = phone ? [
      { fx: 0.2, fy: 0.245, z: 900, r: 40, tint: [0.92, 0.12, 0.15], st: 0, mt: 0.05, hand: true },
      { fx: 0.84, fy: 0.2, z: 1050, r: 33, tint: [0.42, 0.3, 0.98], st: 1, mt: 0.05 },
      { fx: 0.83, fy: 0.775, z: 760, r: 46, tint: [0.66, 0.6, 0.5], st: 3, mt: 0.04 },
      { fx: 0.07, fy: 0.86, z: 520, r: 62, tint: [1.0, 0.8, 0.45], st: 0, mt: 0.55 }
    ] : [
      { fx: 0.165, fy: 0.4, z: 900, r: 74, tint: [0.92, 0.12, 0.15], st: 0, mt: 0.05, hand: true },
      { fx: 0.845, fy: 0.3, z: 1050, r: 58, tint: [0.42, 0.3, 0.98], st: 1, mt: 0.05 },
      { fx: 0.305, fy: 0.16, z: 1900, r: 42, tint: [0.25, 0.82, 0.58], st: 2, mt: 0.05 },
      { fx: 0.745, fy: 0.665, z: 760, r: 80, tint: [0.66, 0.6, 0.5], st: 3, mt: 0.04 },
      { fx: 0.05, fy: 0.75, z: 520, r: 118, tint: [1.0, 0.8, 0.45], st: 0, mt: 0.55 },
      { fx: 0.945, fy: 0.82, z: 2500, r: 34, tint: [0.92, 0.12, 0.15], st: 2, mt: 0.05 }
    ];
    var baubles = BD.map(function (b, k) {
      var c = toWorld(b.fx * W, b.fy * H, b.z), sc2 = sRef(b.z), piv = toWorld(b.fx * W + (R() - 0.5) * 40, -70, b.z);
      var L = c.y - piv.y;
      return { d: b, px: piv.x, py: piv.y, z: b.z, L: L, rw: b.r / sc2, delay: 0.32 + k * 0.15, th0: (k % 2 ? 1 : -1) * (0.07 + R() * 0.06), ph: R() * 6.283, rot0: R() * 6.283, spin: (k % 2 ? -1 : 1) * (0.35 + R() * 0.25), drop: L + 140 / sc2 };
    });
    var hand = null; baubles.forEach(function (b) { if (b.d.hand) hand = b; });
    function spring(tau) { if (tau <= 0) return 0; var z = 0.62, w = 6.4, wd = w * Math.sqrt(1 - z * z); return 1 - Math.exp(-z * w * tau) * (Math.cos(wd * tau) + (z * w / wd) * Math.sin(wd * tau)); }
    function bauState(b, t) {
      var tau = t - b.delay, sp = spring(tau);
      var L = b.L - b.drop * (1 - sp);
      var th = b.th0 * Math.exp(-Math.max(tau, 0) / 1.7) * Math.cos(2.2 * Math.max(tau, 0) + b.ph) + 0.018 * Math.sin(0.9 * t + b.ph);
      var wx = b.px + L * Math.sin(th), wy = b.py + L * Math.cos(th);
      proj(wx, wy, b.z);
      var st = { x: pj.x, y: pj.y, r: b.rw * pj.s, blur: cocOf(pj.zz), th: th, rot: b.rot0 + b.spin * t + 1.8 * (1 - Math.exp(-Math.max(tau, 0) * 1.3)) * Math.sign(b.spin), a: sstep(0, 0.2, tau) };
      proj(b.px, b.py, b.z); st.pvx = pj.x; st.pvy = pj.y;
      return st;
    }

    /* —— 文字（画进一张小纹理，合成时再上金色渐变和扫光） —— */
    var FS = phone ? 38 : Math.round(clamp(W * 0.042, 46, 66)), SUBFS = phone ? 10.5 : 12.5;
    var mainY = phone ? H * 0.625 : Math.min(H * 0.715, TY0 + TH + FS * 1.55);
    /* 问候语已按语言翻好（ctx.text）；中日文逐字加字距，其余文字整行画（泰文、越南文的附加符号不能拆开）；
       放不下就把字号缩小，手机 375 宽也不出框。/ localised greeting; CJK is tracked per glyph, other scripts are
       drawn whole (Thai / Vietnamese marks must not be split); shrinks to fit so it never overflows at 375 px. */
    var TRw = W - 24, TRh = FS * 2.35, TRx = (W - TRw) / 2, TRy = mainY - FS * 0.85;
    var tc = doc.createElement('canvas'), tw = Math.round(TRw * DPR), th2 = Math.round(TRh * DPR);
    tc.width = tw; tc.height = th2;
    var c2 = tc.getContext('2d'); c2.scale(DPR, DPR);
    var serif = '"Songti SC","Noto Serif SC","Source Han Serif SC","STSong","SimSun",Georgia,"Times New Roman",serif';
    var latinSerif = 'Georgia,"Times New Roman","Songti SC","Noto Serif SC",serif';
    var sans = '"Helvetica Neue","Segoe UI",Arial,"Noto Sans Thai","Leelawadee UI","Hiragino Sans",sans-serif';
    var CJK = /^[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\s·！，。]+$/;
    function lineW(str, track, perGlyph) {
      if (!perGlyph) return c2.measureText(str).width + Math.max(0, str.length - 1) * track * (c2.letterSpacing != null ? 1 : 0);
      var tot = 0, ch = Array.from(str); for (var k = 0; k < ch.length; k++) tot += c2.measureText(ch[k]).width + (k < ch.length - 1 ? track : 0); return tot;
    }
    /* 画一行，居中；太宽就缩字号。返回实际宽度。/ draw one centred line, shrinking to fit; returns its width */
    function drawLine(str, weight, family, size, trackK, cy, color, minSize) {
      var perGlyph = CJK.test(str), maxW = TRw - 16, sz = size, tot = 0, track = 0;
      for (var it = 0; it < 6; it++) {
        track = perGlyph ? sz * trackK : sz * trackK * 0.25;
        c2.font = weight + ' ' + sz + 'px ' + family;
        if (!perGlyph && c2.letterSpacing != null) c2.letterSpacing = track + 'px';
        tot = lineW(str, track, perGlyph);
        if (tot <= maxW || sz <= minSize) break;
        sz = Math.max(minSize, Math.floor(sz * maxW / tot * 0.98));
      }
      c2.fillStyle = color; c2.textBaseline = 'middle';
      var x = (TRw - tot) / 2;
      if (perGlyph) { var ch = Array.from(str); for (var k = 0; k < ch.length; k++) { c2.fillText(ch[k], x, cy); x += c2.measureText(ch[k]).width + track; } }
      else c2.fillText(str, x, cy);
      if (c2.letterSpacing != null) c2.letterSpacing = '0px';
      return tot;
    }
    var title = (ctx.text && ctx.text.title) || 'Merry Christmas', subT = (ctx.text && ctx.text.sub) || '';
    var mainCy = FS * 0.85;
    var textW = drawLine(title, CJK.test(title) ? '500' : '400', CJK.test(title) ? serif : latinSerif, FS, 0.34, mainCy, '#ff0000', 18);
    c2.globalCompositeOperation = 'lighter';
    var subLine = (/[A-Za-z]/.test(subT) ? subT.toUpperCase() : subT);
    subLine = subLine ? subLine + '  ·  ' + roman(ctx.year || new Date().getFullYear()) : roman(ctx.year || new Date().getFullYear());
    drawLine(subLine, '400', sans, SUBFS, 0.42, FS * 0.85 + FS * 0.62 + SUBFS * 1.1, '#00ff00', 8);
    var textL = TRx + (TRw - textW) / 2;
    var txTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, txTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    tc.width = tc.height = 1;

    /* —— 交接：红色玻璃球飞去 Logo —— */
    var TF0 = 4.0, TF1 = 4.95, TEND = 5.0, flight = null;

    /* —— 每帧 —— */
    var t = 0, last = 0, raf = 0, ended = false;
    var nS = 0;
    function pushS(x, y, size, coc, kind, extra, r, gg, b) {
      var o = nS * 9; sprData[o] = x; sprData[o + 1] = y; sprData[o + 2] = size; sprData[o + 3] = coc; sprData[o + 4] = kind; sprData[o + 5] = extra; sprData[o + 6] = r; sprData[o + 7] = gg; sprData[o + 8] = b; nS++;
    }
    var nL = 0;
    function pushL(ax, ay, bx, by, w, r, gg, b, a) {
      if (nL >= LINE_MAX) return; var o = nL * 9; lineData[o] = ax; lineData[o + 1] = ay; lineData[o + 2] = bx; lineData[o + 3] = by; lineData[o + 4] = w; lineData[o + 5] = r; lineData[o + 6] = gg; lineData[o + 7] = b; lineData[o + 8] = a; nL++;
    }

    function drawBauble(st, b, light, warm, wdx, wdy, tone, alpha) {
      gl.useProgram(pBau);
      gl.uniform2f(pBau.u('uCss'), W, H); gl.uniform2f(pBau.u('uC'), st.x, st.y);
      gl.uniform1f(pBau.u('uR'), st.r); gl.uniform1f(pBau.u('uSw'), -st.th); gl.uniform1f(pBau.u('uPad'), st.blur / st.r + 0.06);
      gl.uniform3fv(pBau.u('uTint'), b.d.tint); gl.uniform1f(pBau.u('uRot'), st.rot); gl.uniform1f(pBau.u('uBlur'), st.blur);
      gl.uniform1f(pBau.u('uStyle'), b.d.st); gl.uniform1f(pBau.u('uLight'), light); gl.uniform1f(pBau.u('uWarm'), warm);
      gl.uniform2f(pBau.u('uWarmDir'), wdx, wdy); gl.uniform1f(pBau.u('uAlpha'), alpha); gl.uniform1f(pBau.u('uTone'), tone);
      gl.uniform1f(pBau.u('uExp'), 1.0); gl.uniform1f(pBau.u('uMetal'), b.d.mt);
      gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    /* 预热：画布先藏着，反复画 3.3 秒那一帧（所有着色器都用到，也没有副作用），稳了把时间拨回 0 开演（见 warm.ts）
       Warm-up: with the canvas hidden, paint the 3.3 s frame (every shader, no side effects), then rewind to 0 and start */
    var linked = false, warmed = false, unveil = veil(canvas);
    var warm = warmUp(gl, function () { t = 3.3; paint(); t = 0; });
    function frame(now) {
      raf = requestAnimationFrame(frame);
      if (!warmed) {
        if (!linked) {
          if (!LK.ready()) return;
          try { LK.check(); } catch (err) { if (g.console) console.warn('[fx-christmas]', err.message); cancelAnimationFrame(raf); ctx.done(); return; }
          linked = true;
        }
        if (!warm(now)) return;
        warmed = true; last = now; paint(); unveil(); if (ctx.ready) ctx.ready(); return;
      }
      var dt = last ? Math.min(0.05, (now - last) / 1000) : 0; last = now; t += dt;
      if (t >= TEND && !ended) { ended = true; ctx.done(); }
      paint();
    }
    function paint() {
      cam = camAt(t);
      focusZ = mix(520, TZ, eInOut((t - 0.85) / 1.15)) - cam.z;
      var light = sstep(0.05, 1.3, t), warm = sstep(2.3, 3.3, t) * (1 - 0.4 * sstep(4.3, 4.95, t));
      var bgA = sstep(0, 0.45, t) * 0.97 * (1 - sstep(4.25, 4.95, t)), fade = 1 - sstep(4.3, 4.95, t);
      var starOn = sstep(3.02, 3.13, t), flare = starOn * Math.exp(-Math.max(t - 3.13, 0) * 3.6);

      /* 光点 */
      nS = 0;
      var tcx = tCenter.x, tcy = tCenter.y, wr2 = Math.pow(Math.max(W, H) * 0.32, 2);
      for (var i = 0; i < SN; i++) {
        var f = snow[i];
        var x = f.x + Math.sin(t * 0.55 + f.ph) * f.sw + t * 9, y = f.y + f.vy * t;
        proj(x, y, f.z);
        if (pj.x < -80 || pj.x > W + 80 || pj.y < -80 || pj.y > H + 80) { pushS(-999, -999, 0, 0, 0, 0, 0, 0, 0); continue; }
        var size = Math.max(0.45, f.r * pj.s * 0.5), coc = cocOf(pj.zz);
        var ap = sstep(f.d0, f.d0 + 0.9, t) * light;
        var glint = f.gl ? f.gl * Math.pow(Math.max(0, Math.sin(t * f.gw + f.ph)), 24) : 0;
        var I = 1.05 * f.br * ap * (1 + glint) * mix(1, 0.5, (f.z - 260) / 3900);
        var dx = pj.x - tcx, dy = pj.y - tcy, wk = warm * Math.exp(-(dx * dx + dy * dy) / wr2) * (0.55 + 0.45 * f.warm);
        pushS(pj.x, pj.y, size, coc, 0, 0, I * mix(0.78, 1.0, wk), I * mix(0.86, 0.74, wk), I * mix(1.0, 0.46, wk));
      }
      var lightStart = nS;
      /* 灯串 / 光之树 */
      var head = headAt(t);
      for (i = 0; i < K; i++) {
        var bb = bulbs[i];
        if (t < bb.lit) continue;
        var age = t - bb.lit, A = threadAt(bb.u);
        var Bt = treePos(bb.s, bb.s * 4.6 * 6.283, 1, t);
        var e = eInOut((t - 2.2 - bb.d) / 0.62);
        var hx, hy, hz, ff = 1;
        if (e <= 0) { hx = A.x; hy = A.y + 5; hz = A.z; }
        else {
          var mx = Bt.x - A.x, my = Bt.y - A.y, ml = Math.sqrt(mx * mx + my * my) || 1, arc = Math.sin(Math.PI * e) * Math.min(ml * 0.3, 160) * bb.arc;
          hx = mix(A.x, Bt.x, e) - my / ml * arc; hy = mix(A.y + 5, Bt.y, e) + mx / ml * arc; hz = mix(A.z, Bt.z, e); ff = mix(1, Bt.f, e);
        }
        proj(hx, hy, hz);
        var tw = 0.86 + 0.14 * Math.sin(t * 3.1 + bb.ph);
        var Ib = 5.0 * (1 + 1.6 * Math.exp(-age * 7)) * tw * mix(0.4, 1, ff) * sstep(0, 0.06, age);
        pushS(pj.x, pj.y, Math.max(0.6, 3.0 * pj.s * 0.5) * mix(0.75, 1, ff), cocOf(pj.zz), 1, 0, bb.col[0] * Ib, bb.col[1] * Ib, bb.col[2] * Ib);
      }
      for (i = 0; i < DN; i++) {
        var dd = dust[i]; if (t < dd.t0) continue;
        var Dp = treePos(dd.s, dd.a, dd.rr, t), ag = t - dd.t0;
        proj(Dp.x, Dp.y, Dp.z);
        var Id = dd.br * sstep(0, 0.25, ag) * (1 + 1.2 * Math.exp(-ag * 5)) * (0.6 + 0.4 * Math.sin(t * 2.3 + dd.ph)) * mix(0.3, 1, Dp.f);
        pushS(pj.x, pj.y, Math.max(0.45, dd.r * pj.s * 0.5), cocOf(pj.zz), 1, 0, dd.col[0] * Id, dd.col[1] * Id, dd.col[2] * Id);
      }
      if (t > 1.0 && t < 2.45 && head < 1.0) {
        var Hd = threadAt(head); proj(Hd.x, Hd.y, Hd.z);
        var hi = 6 * (1 - sstep(2.2, 2.45, t));
        pushS(pj.x, pj.y, 1.6, cocOf(pj.zz), 1, 0, hi, hi * 0.78, hi * 0.5);
      }
      if (starOn > 0) {
        proj(treeTop.x, treeTop.y - 6, TZ);
        var Is = starOn * (5.5 + 16 * flare) * (1 + 0.06 * Math.sin(t * 8.3));
        pushS(pj.x, pj.y, 4.6, cocOf(pj.zz), 2, t * 0.18, Is, Is * 0.86, Is * 0.64);
        pushS(pj.x, pj.y, 9, 0, 1, 0, 0.35 * starOn, 0.2 * starOn, 0.08 * starOn);
      }
      var nearStart = nS;

      for (i = SPLIT; i < SN; i++) { var o = i * 9, o2 = nS * 9; for (var k = 0; k < 9; k++) sprData[o2 + k] = sprData[o + k]; nS++; }
      gl.bindBuffer(gl.ARRAY_BUFFER, sprBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, sprData, 0, nS * 9);

      /* 线：灯串的金线 + 玻璃球的吊线 */
      nL = 0;
      var wireA = (1 - sstep(2.2, 2.65, t)) * sstep(1.0, 1.1, t);
      if (wireA > 0) {
        var segs = Math.min(96, Math.ceil(head * 96)), prev = null;
        for (i = 0; i <= segs; i++) {
          var tp = threadAt(Math.min(head, i / 96)); proj(tp.x, tp.y, tp.z);
          var cur = { x: pj.x, y: pj.y };
          if (prev) pushL(prev.x, prev.y, cur.x, cur.y, 0.75, 0.32, 0.21, 0.08, 0.9 * wireA);
          prev = cur;
        }
      }
      var states = baubles.map(function (b) { return bauState(b, t); });
      var lineScene = nL;
      states.forEach(function (st, k) {
        var b = baubles[k]; if (b === hand || st.a <= 0) return;
        var ux = Math.sin(st.th), uy = -Math.cos(st.th), tl = 1.27 * st.r;
        pushL(st.pvx, st.pvy, st.x + ux * tl, st.y + uy * tl, Math.max(0.5, 0.9 * st.r / 70), 0.42, 0.3, 0.12, 0.85 * st.a);
      });
      var lineScene2 = nL;
      /* 交接球的吊线（直接画在最终画面上，不受淡出影响） */
      var hs = hand ? states[baubles.indexOf(hand)] : null;
      if (hs && t >= TF0 && !flight) {
        var tg = ornTarget() || (function () { var a = ctx.anchors(); return a && a.logo ? { x: a.logo.x + a.logo.w * 0.45, y: a.logo.y + a.logo.h * 0.3, r: 6 } : null; })();
        flight = { s: { x: hs.x, y: hs.y, r: hs.r, blur: hs.blur, th: hs.th, pvx: hs.pvx, pvy: hs.pvy, rot: hs.rot }, tg: tg };
        if (ctx.reveal) ctx.reveal(); /* 红球起飞前页面先亮起、变清楚 */
      }
      var hDraw = null;
      if (hs) {
        if (!flight) {
          hDraw = hs;
          var ux2 = Math.sin(hs.th), uy2 = -Math.cos(hs.th), tl2 = 1.27 * hs.r;
          if (hs.a > 0) pushL(hs.pvx, hs.pvy, hs.x + ux2 * tl2, hs.y + uy2 * tl2, Math.max(0.5, 0.9 * hs.r / 70), 0.62, 0.48, 0.24, 0.85 * hs.a);
        } else {
          var fs = flight.s, kf = sat((t - TF0) / (TF1 - TF0)), ef = eInOut(kf);
          var T = flight.tg || { x: fs.x, y: fs.y - 40, r: fs.r * 0.2 };
          var cx = mix(fs.x, T.x, 0.35), cy = Math.min(fs.y, T.y) - (phone ? 70 : 130);
          var bx = (1 - ef) * (1 - ef) * fs.x + 2 * (1 - ef) * ef * cx + ef * ef * T.x, by = (1 - ef) * (1 - ef) * fs.y + 2 * (1 - ef) * ef * cy + ef * ef * T.y;
          hDraw = { x: bx, y: by, r: Math.exp(mix(Math.log(fs.r), Math.log(T.r), eInOut(Math.min(1, kf * 1.15)))), blur: fs.blur * (1 - sat(kf * 2.5)), th: fs.th * (1 - ef), rot: fs.rot + (t - TF0) * 2.2 * (1 - kf * 0.6), a: flight.tg ? 1 : 1 - kf };
          /* 线断开后弹回上方 */
          var kr = eOut((t - TF0) / 0.4), ux3 = Math.sin(fs.th), uy3 = -Math.cos(fs.th), endx = fs.x + ux3 * 1.27 * fs.r, endy = fs.y + uy3 * 1.27 * fs.r;
          if (kr < 1) pushL(fs.pvx, fs.pvy, mix(endx, fs.pvx, kr), mix(endy, fs.pvy, kr), Math.max(0.5, 0.9 * fs.r / 70), 0.62, 0.48, 0.24, 0.85 * (1 - kr));
        }
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, lineData, 0, nL * 9);

      /* ── 场景 ── */
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.f); gl.viewport(0, 0, SW, SH);
      gl.disable(gl.BLEND);
      gl.useProgram(pBg); gl.bindVertexArray(emptyVao);
      gl.uniform2f(pBg.u('uCss'), W, H); gl.uniform1f(pBg.u('uT'), t); gl.uniform1f(pBg.u('uLight'), light); gl.uniform1f(pBg.u('uWarm'), warm * (1 + 0.6 * flare));
      gl.uniform2f(pBg.u('uWarmPos'), tcx, tcy); gl.uniform1f(pBg.u('uWarmR'), TH * 0.75);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.enable(gl.BLEND);
      /* 远处的雪 */
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(pSpr); gl.uniform2f(pSpr.u('uCss'), W, H); gl.uniform1f(pSpr.u('uScale'), SC);
      sprPointers(0); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, SPLIT);
      /* 吊线 + 玻璃球（远的先画） */
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(pLine); gl.uniform2f(pLine.u('uCss'), W, H); gl.uniform1f(pLine.u('uScale'), SC);
      if (lineScene2 > 0) { linePointers(0); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lineScene2); }
      var wdx = 0, wdy = 0;
      var order = baubles.map(function (b, k) { return k; }).sort(function (a, b) { return baubles[b].z - baubles[a].z; });
      order.forEach(function (k) {
        var b = baubles[k], st = states[k]; if (b === hand || st.a <= 0) return;
        var dx2 = tcx - st.x, dy2 = -(tcy - st.y), l2 = Math.sqrt(dx2 * dx2 + dy2 * dy2) || 1;
        drawBauble(st, b, light, warm, dx2 / l2, dy2 / l2, 0, st.a);
      });
      /* 灯、树、星 + 近处的雪 */
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(pSpr);
      sprPointers(lightStart); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nS - lightStart);

      /* ── 泛光：逐级缩小再逐级放大叠加 ── */
      gl.disable(gl.BLEND);
      gl.useProgram(pDown); gl.bindVertexArray(emptyVao);
      var src = scene;
      for (i = 0; i < levels.length; i++) {
        var L = levels[i]; gl.bindFramebuffer(gl.FRAMEBUFFER, L.f); gl.viewport(0, 0, L.w, L.h);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.t); gl.uniform1i(pDown.u('uSrc'), 0);
        gl.uniform2f(pDown.u('uTx'), 1 / src.w, 1 / src.h); gl.uniform1f(pDown.u('uPre'), i === 0 ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3); src = L;
      }
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(pUp);
      for (i = levels.length - 2; i >= 0; i--) {
        var Ld = levels[i], Ls = levels[i + 1]; gl.bindFramebuffer(gl.FRAMEBUFFER, Ld.f); gl.viewport(0, 0, Ld.w, Ld.h);
        gl.bindTexture(gl.TEXTURE_2D, Ls.t); gl.uniform1i(pUp.u('uSrc'), 0); gl.uniform2f(pUp.u('uTx'), 0.5 / Ls.w, 0.5 / Ls.h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      /* ── 合成到屏幕 ── */
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(pComp);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, scene.t); gl.uniform1i(pComp.u('uScene'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, levels[0].t); gl.uniform1i(pComp.u('uBloom'), 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, txTex); gl.uniform1i(pComp.u('uText'), 2);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform2f(pComp.u('uCss'), W, H); gl.uniform1f(pComp.u('uExp'), 1.0 + 0.25 * flare); gl.uniform1f(pComp.u('uBloomK'), 0.26 * (1 + 0.8 * flare));
      gl.uniform1f(pComp.u('uBgA'), bgA); gl.uniform1f(pComp.u('uFade'), fade); gl.uniform1f(pComp.u('uT'), t);
      gl.uniform4f(pComp.u('uTR'), TRx, TRy, TRw, TRh); gl.uniform2f(pComp.u('uMainY'), TRy + mainCy - FS * 0.5, TRy + mainCy + FS * 0.5);
      gl.uniform1f(pComp.u('uRevX'), mix(textL - 160, textL + textW + 170, eOut((t - 3.12) / 0.85)));
      gl.uniform1f(pComp.u('uTextA'), 1 - sstep(4.35, 4.85, t)); gl.uniform1f(pComp.u('uSubA'), sstep(3.55, 4.05, t) * (1 - sstep(4.3, 4.8, t)));
      gl.uniform1f(pComp.u('uSweep'), mix(textL - 220, textL + textW + 260, sat((t - 3.75) / 0.8))); gl.uniform1f(pComp.u('uRise'), 12 * (1 - eOut((t - 3.12) / 0.9)));
      gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3);

      /* ── 最上层：交接的那颗玻璃球（自己做色调映射，不跟着淡出） ── */
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (nL > lineScene2) { gl.useProgram(pLine); gl.uniform2f(pLine.u('uCss'), W, H); gl.uniform1f(pLine.u('uScale'), DPR); linePointers(lineScene2); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nL - lineScene2); }
      if (hDraw && hDraw.a > 0) {
        var dx3 = tcx - hDraw.x, dy3 = -(tcy - hDraw.y), l3 = Math.sqrt(dx3 * dx3 + dy3 * dy3) || 1;
        drawBauble(hDraw, hand, light, Math.max(warm, 0.5 * sstep(3, 4, t)), dx3 / l3, dy3 / l3, 1, hDraw.a);
      }
    }
    raf = requestAnimationFrame(frame);

    return function stop() {
      cancelAnimationFrame(raf); raf = 0; doc.documentElement.classList.remove(P + 'hold');
      var lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    };
  }

  /* ───────────────────────── 常驻：落雪 + 散景 + 顶边暖光 ───────────────────────── */
  function ambient(ctx) {
    var c = ctx.canvas, x2 = c.getContext('2d'), W, H, RS, raf = 0, last = 0, t = 0, acc = 0;
    var flakes = [], glow = null, spr = {};
    function sprite(r, kind, col) {
      var s = doc.createElement('canvas'), d = Math.ceil(r * 2 + 4); s.width = s.height = d;
      var q = s.getContext('2d'), cx = d / 2;
      if (kind === 'bok') {
        var gr = q.createRadialGradient(cx, cx, 0, cx, cx, r);
        gr.addColorStop(0, 'rgba(' + col + ',.55)'); gr.addColorStop(0.7, 'rgba(' + col + ',.68)'); gr.addColorStop(0.93, 'rgba(' + col + ',.95)'); gr.addColorStop(1, 'rgba(' + col + ',0)');
        q.fillStyle = gr; q.beginPath(); q.arc(cx, cx, r, 0, 6.283); q.fill();
      } else {
        var g2 = q.createRadialGradient(cx, cx, 0, cx, cx, r);
        g2.addColorStop(0, 'rgba(' + col + ',1)'); g2.addColorStop(0.35, 'rgba(' + col + ',.75)'); g2.addColorStop(1, 'rgba(' + col + ',0)');
        q.fillStyle = g2; q.fillRect(0, 0, d, d);
      }
      return s;
    }
    spr.dot = sprite(8, 'dot', '236,241,255'); spr.bc = sprite(48, 'bok', '226,234,255'); spr.bw = sprite(48, 'bok', '255,214,168');
    function seed() {
      var r = rnd(2512), phone = W < 760; flakes = [];
      var L = [
        { n: phone ? 26 : 60, r0: 0.6, r1: 1.2, a0: 0.22, a1: 0.42, v0: 7, v1: 12, par: 0.06, k: 'dot' },
        { n: phone ? 12 : 26, r0: 1.4, r1: 2.3, a0: 0.17, a1: 0.3, v0: 13, v1: 20, par: 0.16, k: 'dot' },
        { n: phone ? 4 : 8, r0: 16, r1: 40, a0: 0.03, a1: 0.06, v0: 18, v1: 27, par: 0.34, k: 'bok' }
      ];
      L.forEach(function (l) {
        for (var i = 0; i < l.n; i++) flakes.push({ x: r() * W, y: r() * H, rad: mix(l.r0, l.r1, r()), a: mix(l.a0, l.a1, r()), vy: mix(l.v0, l.v1, r()), par: l.par, k: l.k, ph: r() * 6.283, warm: l.k === 'bok' && r() < 0.35 });
      });
    }
    function setup(m) {
      W = m.w; H = m.h; RS = Math.min(m.dpr, 1.5);
      c.width = Math.round(W * RS); c.height = Math.round(H * RS);
      glow = doc.createElement('canvas'); var gh = Math.min(300, H * 0.4); glow.width = Math.max(2, Math.round(W * RS * 0.5)); glow.height = Math.max(2, Math.round(gh * RS * 0.5));
      var q = glow.getContext('2d'); q.setTransform(glow.width / W, 0, 0, glow.height / gh, 0, 0);
      q.save(); q.translate(W / 2, -gh * 0.12); q.scale(W * 0.62 / gh, 1);
      var gr = q.createRadialGradient(0, 0, 0, 0, 0, gh);
      gr.addColorStop(0, 'rgba(255,186,120,.1)'); gr.addColorStop(0.45, 'rgba(255,160,100,.035)'); gr.addColorStop(1, 'rgba(255,150,90,0)');
      q.fillStyle = gr; q.fillRect(-gh * 2, -gh, gh * 4, gh * 3); q.restore();
      glow.h = gh;
      seed();
    }
    function draw() {
      x2.setTransform(1, 0, 0, 1, 0, 0); x2.clearRect(0, 0, c.width, c.height);
      x2.setTransform(RS, 0, 0, RS, 0, 0);
      x2.globalAlpha = 0.88 + 0.12 * Math.sin(t * 0.45); x2.drawImage(glow, 0, 0, W, glow.h);
      var sy = g.pageYOffset || 0;
      for (var i = 0; i < flakes.length; i++) {
        var f = flakes[i], y = ((f.y - sy * f.par) % (H + 100) + H + 100) % (H + 100) - 50, x = f.x + Math.sin(t * 0.23 + f.ph) * (6 + f.rad * 0.8);
        x2.globalAlpha = f.a;
        if (f.k === 'dot') { var d = f.rad * 2.6; x2.drawImage(spr.dot, x - d, y - d, d * 2, d * 2); }
        else { var b = f.rad; x2.drawImage(f.warm ? spr.bw : spr.bc, x - b, y - b, b * 2, b * 2); }
      }
      x2.globalAlpha = 1;
    }
    function step(dt) {
      for (var i = 0; i < flakes.length; i++) { var f = flakes[i]; f.y += f.vy * dt; f.x += (Math.sin(t * 0.17 + f.ph) * 0.4 + 0.3) * f.vy * 0.25 * dt; if (f.x > W + 50) f.x -= W + 100; }
    }
    var pace = pacer(loop);
    function loop(now) {
      pace.next();
      if ((g.LQ && g.LQ.busy && g.LQ.busy())) { last = now; return; }   /* 弹窗正在长大：先停一下，见 liquid.js hold / a popup is animating: hold */
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now; acc += dt;
      if (acc < 1 / 31) return;
      t += acc; step(acc); acc = 0; draw();
    }
    setup(ctx);
    ctx.resize(function (m) { setup(m); draw(); });
    var onScroll = function () { if (ctx.calm) draw(); };
    if (ctx.calm) { draw(); g.addEventListener('scroll', onScroll, { passive: true }); }
    else pace.next();
    return function stop() { pace.stop(); g.removeEventListener('scroll', onScroll); };
  }

  /* ───────────────────────── 挂饰 ───────────────────────── */
  /* ───────────────────────── 挂饰 · 第二版：把整个画面装扮起来 ─────────────────────────
     顶栏：导航胶囊下沿一条带小灯的冷杉花环、两端各一颗玻璃球；状态胶囊上一层积雪；头像戴帽、铃铛冬青、Logo 小球。
     页面：通知条左端一枝冷杉 + 小球、上沿积雪；账户区中间空处垂下三颗玻璃球（桌面）；选中的行情卡、各面板上沿积雪 +
     一道暖色的玻璃边光；行情主面板上沿一条冷杉花环；几块面板角上一枝冷杉；信号卡的主按钮偶尔扫过一道光。
     底部：页脚一整条雪地带（冷杉、小灯、积雪）；手机底栏上沿积雪和小灯、搜索圆钮上一顶雪帽。
     全部 pointer-events:none，只压在边上、角上和空白处，不盖数字和文字。 */
  var uidN = 0;
  function uid() { return P + 'u' + (++uidN); }

  /* 冷杉：沿着几条枝干撒针叶，按朝向分深浅（上面受光）；一条枝干是一串点 */
  function fir(spines, o, r) {
    var b = ['', '', '', ''], snow = '', twig = '';
    var len = o.len || 6, step = o.step || 2, n = o.n || 4;
    spines.forEach(function (sp) {
      var tot = 0, k, segs = [];
      for (k = 0; k < sp.length - 1; k++) { var dx = sp[k + 1][0] - sp[k][0], dy = sp[k + 1][1] - sp[k][1], L = Math.sqrt(dx * dx + dy * dy) || 1; segs.push([sp[k][0], sp[k][1], dx / L, dy / L, L]); tot += L; }
      twig += 'M' + sp.map(function (p) { return p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join('L');
      var acc = 0;
      segs.forEach(function (sg) {
        for (var s = 0; s < sg[4]; s += step) {
          var f = (acc + s) / tot, taper = (0.45 + 0.55 * Math.min(1, (1 - f) * 3.2)) * (o.base ? Math.min(1, 0.55 + f * 2) : 1);
          var x = sg[0] + sg[2] * s, y = sg[1] + sg[3] * s;
          for (var j = 0; j < n; j++) {
            var side = j % 2 ? 1 : -1, a = side * (0.45 + r() * 1.0), ca = Math.cos(a), sa = Math.sin(a);
            var nx = sg[2] * ca - sg[3] * sa, ny = sg[2] * sa + sg[3] * ca, l = len * (0.65 + r() * 0.5) * taper;
            var bk = r() < 0.07 ? 3 : ny < -0.35 ? 2 : ny > 0.35 ? 0 : 1;
            b[bk] += 'M' + x.toFixed(1) + ' ' + y.toFixed(1) + 'l' + (nx * l).toFixed(1) + ' ' + (ny * l).toFixed(1);
            if (o.snow && ny < -0.45 && r() < o.snow) snow += 'M' + (x + nx * l * 0.35).toFixed(1) + ' ' + (y + ny * l * 0.35 - 0.4).toFixed(1) + 'l' + (nx * l * 0.5).toFixed(1) + ' ' + (ny * l * 0.3).toFixed(1);
          }
        }
        acc += sg[4];
      });
    });
    var w = o.w || 1.15;
    return (o.body ? '<path d="' + twig + '" fill="none" stroke="#071a13" stroke-width="' + o.body + '" stroke-linecap="round" stroke-linejoin="round" opacity=".9"/>' : '') + '<path d="' + twig + '" fill="none" stroke="#2c1f15" stroke-width="' + (w * 1.3) + '" stroke-linecap="round"/>'
      + '<path d="' + b[0] + '" stroke="#0a241b" stroke-width="' + (w * 1.25) + '" stroke-linecap="round"/>'
      + '<path d="' + b[1] + '" stroke="#17473a" stroke-width="' + w + '" stroke-linecap="round"/>'
      + '<path d="' + b[2] + '" stroke="#2b6e52" stroke-width="' + w + '" stroke-linecap="round"/>'
      + '<path d="' + b[3] + '" stroke="#78b993" stroke-width="' + (w * 0.8) + '" stroke-linecap="round"/>'
      + (snow ? '<path d="' + snow + '" stroke="#f3f6fb" stroke-width="' + (w * 1.05) + '" stroke-linecap="round" opacity=".85"/>' : '');
  }
  /* 一颗小灯：暖光晕 + 亮芯，闪烁节奏各不相同 */
  function bulbDefs(id) {
    return '<radialGradient id="' + id + 'w"><stop offset="0" stop-color="#ffd596" stop-opacity=".95"/><stop offset=".35" stop-color="#ffab5a" stop-opacity=".28"/><stop offset="1" stop-color="#ff8a3a" stop-opacity="0"/></radialGradient>'
      + '<radialGradient id="' + id + 'c"><stop offset="0" stop-color="#eef2ff" stop-opacity=".65"/><stop offset=".4" stop-color="#b9c6ff" stop-opacity=".2"/><stop offset="1" stop-color="#9fb0ff" stop-opacity="0"/></radialGradient>';
  }
  function bulb(id, x, y, r, cool, rr, size) {
    var s = size || 1;
    return '<g class="' + P + 'bl" style="animation-delay:-' + (rr() * 4).toFixed(2) + 's;animation-duration:' + (2.2 + rr() * 2.4).toFixed(2) + 's">'
      + '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + (6.6 * s).toFixed(1) + '" fill="url(#' + id + (cool ? 'c' : 'w') + ')"/>'
      + '<ellipse cx="' + x.toFixed(1) + '" cy="' + (y + 0.3).toFixed(1) + '" rx="' + (1.45 * s).toFixed(2) + '" ry="' + (1.85 * s).toFixed(2) + '" fill="' + (cool ? '#f4f6ff' : '#ffe2b0') + '"/>'
      + '<circle cx="' + (x - 0.4 * s).toFixed(1) + '" cy="' + (y - 0.4 * s).toFixed(1) + '" r="' + (0.45 * s).toFixed(2) + '" fill="#fff"/></g>';
  }
  /* 小玻璃球：径向渐变的玻璃体 + 背面焦散 + 金帽 + 高光 */
  var BCOL = { red: ['#ffb0a2', '#d8283c', '#7c0a1d', '#1d0207'], gold: ['#fff4d2', '#e9bd62', '#8a5a14', '#2a1904'], violet: ['#ddd4ff', '#7a5cff', '#3a1fa8', '#0d0628'], jade: ['#d8ffec', '#3fae84', '#135c42', '#03190f'], silver: ['#ffffff', '#c9d1df', '#5e6b80', '#151a24'] };
  function baubleDefs(id) {
    var s = '';
    Object.keys(BCOL).forEach(function (k) { var c = BCOL[k]; s += '<radialGradient id="' + id + k + '" cx=".36" cy=".3" r=".8"><stop offset="0" stop-color="' + c[0] + '"/><stop offset=".2" stop-color="' + c[1] + '"/><stop offset=".62" stop-color="' + c[2] + '"/><stop offset="1" stop-color="' + c[3] + '"/></radialGradient>'; });
    return s + '<linearGradient id="' + id + 'gc" x1="0" x2="1"><stop offset="0" stop-color="#5a3a0e"/><stop offset=".38" stop-color="#f7dc98"/><stop offset=".62" stop-color="#c8963c"/><stop offset="1" stop-color="#4a300a"/></linearGradient>'
      + '<radialGradient id="' + id + 'hl" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>'
      + '<radialGradient id="' + id + 'ca" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".38"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>';
  }
  function bauble(id, x, y, r, col, band) {
    var cw = r * 0.42, ch = r * 0.34;
    return '<rect x="' + (x - cw / 2).toFixed(2) + '" y="' + (y - r - ch + r * 0.12).toFixed(2) + '" width="' + cw.toFixed(2) + '" height="' + ch.toFixed(2) + '" rx="' + (r * 0.06).toFixed(2) + '" fill="url(#' + id + 'gc)"/>'
      + '<circle cx="' + x.toFixed(2) + '" cy="' + (y - r - ch + r * 0.02).toFixed(2) + '" r="' + (r * 0.12).toFixed(2) + '" fill="none" stroke="#d9b268" stroke-width="' + (r * 0.06).toFixed(2) + '"/>'
      + '<circle cx="' + x.toFixed(2) + '" cy="' + y.toFixed(2) + '" r="' + r.toFixed(2) + '" fill="url(#' + id + col + ')"/>'
      + '<ellipse cx="' + (x + r * 0.3).toFixed(2) + '" cy="' + (y + r * 0.38).toFixed(2) + '" rx="' + (r * 0.5).toFixed(2) + '" ry="' + (r * 0.38).toFixed(2) + '" fill="url(#' + id + 'ca)"/>'
      + (band ? '<path d="M' + (x - r * 0.96).toFixed(2) + ' ' + (y - r * 0.12).toFixed(2) + 'Q' + x.toFixed(2) + ' ' + (y + r * 0.34).toFixed(2) + ' ' + (x + r * 0.96).toFixed(2) + ' ' + (y - r * 0.12).toFixed(2) + '" fill="none" stroke="#f1cf82" stroke-width="' + (r * 0.07).toFixed(2) + '" opacity=".85"/>' : '')
      + '<ellipse cx="' + (x - r * 0.4).toFixed(2) + '" cy="' + (y - r * 0.45).toFixed(2) + '" rx="' + (r * 0.3).toFixed(2) + '" ry="' + (r * 0.19).toFixed(2) + '" transform="rotate(-32 ' + (x - r * 0.4).toFixed(2) + ' ' + (y - r * 0.45).toFixed(2) + ')" fill="url(#' + id + 'hl)"/>'
      + '<circle cx="' + (x + r * 0.45).toFixed(2) + '" cy="' + (y - r * 0.4).toFixed(2) + '" r="' + (r * 0.07).toFixed(2) + '" fill="#fff" opacity=".7"/>';
  }
  function sparkle(x, y, s, rr) {
    return '<path class="' + P + 'sp" style="animation-delay:-' + (rr() * 3.6).toFixed(2) + 's" d="M' + x + ' ' + (y - s) + 'C' + (x + s * 0.12) + ' ' + (y - s * 0.12) + ' ' + (x + s * 0.12) + ' ' + (y - s * 0.12) + ' ' + (x + s) + ' ' + y + 'C' + (x + s * 0.12) + ' ' + (y + s * 0.12) + ' ' + (x + s * 0.12) + ' ' + (y + s * 0.12) + ' ' + x + ' ' + (y + s) + 'C' + (x - s * 0.12) + ' ' + (y + s * 0.12) + ' ' + (x - s * 0.12) + ' ' + (y + s * 0.12) + ' ' + (x - s) + ' ' + y + 'C' + (x - s * 0.12) + ' ' + (y - s * 0.12) + ' ' + (x - s * 0.12) + ' ' + (y - s * 0.12) + ' ' + x + ' ' + (y - s) + 'Z" fill="#fff"/>';
  }

  /* 积雪：压在面板上沿的一层雪，底线 = 面板上沿（SVG 里 y=14）；可以带一串小灯 */
  var CAP_H = 22, CAP_BASE = 14;
  var CAP_PAD = 6;
  function edgeOf(W, H, rad) {
    var r = Math.max(0, Math.min(rad, W / 2, H / 2));
    return function (x) { var d = x < r ? r - x : x > W - r ? x - (W - r) : 0; if (d <= 0) return 0; d = Math.min(d, r); return r - Math.sqrt(r * r - d * d); };
  }
  function snowFit(W, H, rad, a, b, seed, o) {
    o = o || {};
    var kind = o.kind || 'drift', r = rnd(seed), id = uid(), E = edgeOf(W, H, rad), pad = CAP_PAD, B = CAP_BASE;
    /* 雪只停在不太陡的那段弧上：胶囊到 52°、圆钮到 62°、面板角到 40°，再往下就滑掉了 */
    var rr = Math.max(0, Math.min(rad, W / 2, H / 2)), maxA = kind === 'dome' ? 1.08 : kind === 'pillow' ? 0.9 : 0.7, xa = rr * (1 - Math.sin(maxA));
    a = Math.max(0, a, xa); b = Math.min(W, b, W - xa); if (b - a < 8) return '';
    var th = o.th || (kind === 'icicle' ? 3.4 : kind === 'pillow' ? 6 : kind === 'dome' ? 7 : 7.5);
    var n = Math.max(10, Math.round((b - a) / (kind === 'drift' ? 6 : 3.5))), top = [], base = [], ks = [], i, x;
    for (i = 0; i <= n; i++) {
      var u = i / n; x = a + (b - a) * u;
      var y0 = E(x), sl = E(Math.min(W, x + 0.6)) - E(Math.max(0, x - 0.6)), k = Math.pow(1 / Math.sqrt(1 + sl * sl / 1.44), 0.8);
      var s = Math.sin(Math.PI * u), env;
      if (kind === 'pillow') env = Math.pow(s, 0.45) * (0.9 + 0.1 * Math.sin(u * Math.PI * 2.4 + seed));
      else if (kind === 'dome') env = Math.pow(s, 0.5);
      else if (kind === 'icicle') env = Math.pow(s, 0.25) * (0.82 + 0.18 * r());
      else env = Math.pow(s, 0.55) * (0.72 + 0.14 * Math.sin(i * 1.7 + seed) + r() * 0.28);
      var t = th * env * k;
      top.push([pad + x, B + y0 - t]); base.push([pad + x, B + y0]); ks.push(k);
    }
    function f(v) { return v.toFixed(1); }
    /* 顶线：二次曲线过中点，圆滑 */
    var d = 'M' + f(base[0][0]) + ' ' + f(base[0][1]);
    for (i = 1; i < top.length; i++) { var p0 = top[i - 1], p1 = top[i]; d += 'Q' + f(p0[0]) + ' ' + f(p0[1]) + ' ' + f((p0[0] + p1[0]) / 2) + ' ' + f((p0[1] + p1[1]) / 2); }
    d += 'L' + f(base[n][0]) + ' ' + f(base[n][1]);
    /* 底线：顺着轮廓回去；平的地方偶尔垂一滴 */
    var drips = {};
    if (kind === 'drift' || kind === 'pillow') {
      var nd = kind === 'pillow' ? 1 : Math.max(1, Math.round((b - a) / 70));
      for (var j = 0; j < nd; j++) { var di = Math.round(n * (0.25 + 0.5 * ((j + 0.3 + r() * 0.4) / nd))); if (ks[di] > 0.9) drips[di] = { w: (kind === 'pillow' ? 2.4 : 3) + r() * 3, h: (kind === 'pillow' ? 1.4 : 1.6) + r() * 2.2 }; }
    }
    for (i = n - 1; i >= 0; i--) {
      if (drips[i]) { var q = drips[i], bx = base[i][0], by = base[i][1]; d += 'L' + f(bx + q.w) + ' ' + f(by) + 'Q' + f(bx + q.w * 0.5) + ' ' + f(by + q.h * 1.9) + ' ' + f(bx - q.w * 0.2) + ' ' + f(by); }
      else d += 'L' + f(base[i][0]) + ' ' + f(base[i][1]);
    }
    d += 'Z';
    /* 雪下面的影子、雪面上的亮线：只画雪够厚的那一段 */
    var sh = '', hi = '', on = false, on2 = false;
    for (i = 0; i <= n; i++) {
      var tt = base[i][1] - top[i][1];
      if (tt > 1.2) { sh += (on ? 'L' : 'M') + f(base[i][0]) + ' ' + f(base[i][1] + 1); on = true; } else on = false;
      if (tt > 2.2) { hi += (on2 ? 'L' : 'M') + f(top[i][0]) + ' ' + f(top[i][1] + 0.6); on2 = true; } else on2 = false;
    }
    var maxY = 0; for (i = 0; i <= n; i++) maxY = Math.max(maxY, base[i][1]);
    var Hs = Math.ceil(maxY + 14), Ws = W + pad * 2;
    var s2 = '<svg width="' + Ws + '" height="' + Hs + '" style="width:' + Ws + 'px;height:' + Hs + 'px;max-width:none" viewBox="0 0 ' + Ws + ' ' + Hs + '"><defs>'
      + '<linearGradient id="' + id + 'v" x1="0" y1="' + f(B - th - 1) + '" x2="0" y2="' + f(maxY) + '" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="#e8edf6"/><stop offset="1" stop-color="#aab6cc"/></linearGradient>'
      + '<linearGradient id="' + id + 'i" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f8ff" stop-opacity=".95"/><stop offset=".55" stop-color="#cfe0f6" stop-opacity=".7"/><stop offset="1" stop-color="#bcd3f2" stop-opacity="0"/></linearGradient>'
      + (o.lights ? bulbDefs(id) : '') + '</defs>'
      + (sh ? '<path d="' + sh + '" fill="none" stroke="#000" stroke-opacity=".3" stroke-width="2" stroke-linecap="round"/>' : '');
    /* 冰凌：挂在平的那段 */
    if (kind === 'icicle') {
      var ni = Math.max(2, Math.round((b - a) / 15));
      for (i = 0; i < ni; i++) {
        var ii = Math.round(n * (0.1 + 0.8 * (i + 0.2 + r() * 0.6) / ni)); if (ks[ii] < 0.92) continue;
        var ix = base[ii][0], iy = base[ii][1] - 0.4, iw = 1.6 + r() * 1.6, ih = 3.5 + r() * (i % 3 === 1 ? 7 : 4);
        s2 += '<path d="M' + f(ix - iw) + ' ' + f(iy) + 'Q' + f(ix - iw * 0.3) + ' ' + f(iy + ih * 0.55) + ' ' + f(ix) + ' ' + f(iy + ih) + 'Q' + f(ix + iw * 0.25) + ' ' + f(iy + ih * 0.5) + ' ' + f(ix + iw) + ' ' + f(iy) + 'Z" fill="url(#' + id + 'i)"/>'
          + '<path d="M' + f(ix - iw * 0.35) + ' ' + f(iy + 0.6) + 'L' + f(ix - iw * 0.05) + ' ' + f(iy + ih * 0.7) + '" stroke="#fff" stroke-width=".5" opacity=".8" stroke-linecap="round"/>';
      }
    }
    s2 += '<path d="' + d + '" fill="url(#' + id + 'v)"/>'
      + (hi ? '<path d="' + hi + '" fill="none" stroke="#fff" stroke-width=".8" opacity=".9" stroke-linecap="round"/>' : '');
    /* 闪光：pillow / dome 一颗在最高处附近，drift 按长度撒几颗 */
    var nsp = kind === 'drift' ? Math.max(1, Math.round((b - a) / 60)) : kind === 'icicle' ? 0 : 1;
    for (i = 0; i < nsp; i++) { var si = Math.round(n * (kind === 'drift' ? 0.15 + 0.7 * r() : 0.36 + r() * 0.12)); s2 += sparkle(+f(top[si][0]), +f(top[si][1] + 1.2), kind === 'drift' ? 1.6 + r() * 1.2 : 1.5, r); }
    if (o.lights) {
      var nb = Math.max(2, Math.round((b - a) / 26)), wire = 'M', bl = '';
      for (i = 0; i < nb; i++) { var li = Math.round(n * (i + 0.5) / nb), lx = top[li][0], ly = top[li][1] + 2.2; wire += (i ? 'L' : '') + f(lx) + ' ' + f(ly); bl += bulb(id, lx, ly, 0, i % 5 === 2, r, 0.9); }
      s2 += '<path d="' + wire + '" fill="none" stroke="#7a5d2a" stroke-width=".5" opacity=".6"/>' + bl;
    }
    return s2 + '</svg>';
  }
  function radOf(t) {
    var v = getComputedStyle(t).borderTopLeftRadius, m = Math.min(t.offsetWidth || 0, t.offsetHeight || 0);
    return /%$/.test(v) ? parseFloat(v) / 100 * m * 2 : parseFloat(v) || 0;
  }

  /* 一条冷杉花环（躺在面板上沿，略有起伏），带小灯、红果和几颗小球；高 30，中线 y=15 */
  var GAR_H = 34, GAR_MID = 16;
  function garland(w, seed, o) {
    o = o || {};
    var r = rnd(seed), id = uid(), pts = [], n = Math.max(6, Math.round(w / 14)), amp = o.amp == null ? 2.2 : o.amp, swag = o.swag || 0;
    for (var i = 0; i <= n; i++) { var u = i / n; pts.push([u * w, GAR_MID + Math.sin(u * Math.PI * (o.waves || 3) + seed) * amp + swag * Math.sin(u * Math.PI)]); }
    var spines = [pts, pts.map(function (p, i) { return [p[0], p[1] + Math.sin(i * 0.9) * 1.6]; })];
    var g = '<svg width="' + w + '" height="' + GAR_H + '" viewBox="0 0 ' + w + ' ' + GAR_H + '"><defs>' + bulbDefs(id) + baubleDefs(id)
      + '<linearGradient id="' + id + 'f" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".05" stop-color="#fff"/><stop offset=".95" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + id + 'm" maskUnits="userSpaceOnUse" x="-20" y="-20" width="' + (w + 40) + '" height="' + (GAR_H + 40) + '"><rect x="-20" y="-20" width="' + (w + 40) + '" height="' + (GAR_H + 40) + '" fill="url(#' + id + 'f)"/></mask></defs>'
      + '<g mask="url(#' + id + 'm)">' + fir(spines, { len: o.len || 9, step: 1.7, n: 5, snow: 0.1, body: (o.len || 9) * 0.9, w: 1.25 }, r);
    function at(u) { var f = u * n, k = Math.min(n - 1, Math.floor(f)), t = f - k; return [mix(pts[k][0], pts[k + 1][0], t), mix(pts[k][1], pts[k + 1][1], t)]; }
    /* 红果 */
    var nb = Math.max(2, Math.round(w / 90));
    for (i = 0; i < nb; i++) { var pb = at((i + 0.3 + r() * 0.4) / nb); for (var j = 0; j < 3; j++) { var bx = pb[0] + (j - 1) * 2.6, by = pb[1] - 1 + (j === 1 ? -2 : 0.6); g += '<circle cx="' + bx.toFixed(1) + '" cy="' + by.toFixed(1) + '" r="1.9" fill="url(#' + id + 'red)"/><circle cx="' + (bx - 0.6).toFixed(1) + '" cy="' + (by - 0.7).toFixed(1) + '" r=".45" fill="#fff" opacity=".85"/>'; } }
    /* 小灯 */
    var nl = Math.max(3, Math.round(w / (o.lightGap || 34)));
    for (i = 0; i < nl; i++) { var pl = at((i + 0.5) / nl); g += bulb(id, pl[0] + (r() - 0.5) * 4, pl[1] + (r() - 0.5) * 6, 0, i % 6 === 3, r, 1); }
    /* 躺在花环上的几组小球 */
    if (o.clusters !== false) { var nc = Math.max(1, Math.round(w / 240)), cols = ['red', 'gold', 'violet', 'silver', 'jade']; for (i = 0; i < nc; i++) { var pc = at((i + 0.5) / nc + (r() - 0.5) * 0.06); g += bauble(id, pc[0] - 4.5, pc[1] + 3.5, 5.2, cols[i % 5], true) + bauble(id, pc[0] + 4.8, pc[1] + 2.5, 4.2, cols[(i + 1) % 5], false); } }
    g += '</g>';
    /* 挂在花环下面的小球（只在给定的位置） */
    (o.hang || []).forEach(function (h, k) {
      var ph = at(h.u), len = h.len || 6;
      g += '<g class="' + P + 'sw" style="transform-origin:' + ph[0].toFixed(1) + 'px ' + ph[1].toFixed(1) + 'px;animation-duration:' + (4.2 + k * 0.7) + 's;animation-delay:-' + (k * 1.3) + 's">'
        + '<line x1="' + ph[0].toFixed(1) + '" y1="' + ph[1].toFixed(1) + '" x2="' + ph[0].toFixed(1) + '" y2="' + (ph[1] + len).toFixed(1) + '" stroke="#d6b064" stroke-width=".6"/>'
        + bauble(id, ph[0], ph[1] + len + h.r * 1.32, h.r, h.col, true) + '</g>';
    });
    return g + '</svg>';
  }

  /* 角上的一枝：两三根短枝 + 红果 + 一颗小金球 + 雪；以面板角为原点，dir=1 左上角，-1 右上角 */
  function cornerSprig(seed, dir, size) {
    var r = rnd(seed), id = uid(), W = 74, H = 40, s = size || 1;
    var ox = dir > 0 ? 22 : W - 22, oy = 26;
    function sp(ang, L) { var pts = [], cx = ox, cy = oy; for (var i = 0; i <= 6; i++) { var a = ang + Math.sin(i * 0.8) * 0.08; pts.push([cx, cy]); cx += Math.cos(a) * L / 6; cy += Math.sin(a) * L / 6; } return pts; }
    var A = dir > 0 ? 0 : Math.PI;
    var spines = [sp(A - dir * 0.22, 44), sp(A + Math.PI - dir * 0.5 + (dir > 0 ? 0 : 0), 20), sp(A - dir * 0.75, 26)];
    var g = '<svg width="' + (W * s) + '" height="' + (H * s) + '" viewBox="0 0 ' + W + ' ' + H + '"><defs>' + baubleDefs(id) + '</defs>'
      + fir(spines, { len: 6.5, step: 1.7, n: 4, snow: 0.5 }, r);
    for (var j = 0; j < 3; j++) { var bx = ox + dir * (2 + j * 3.2), by = oy - 2 + (j === 1 ? -2.6 : 0.4); g += '<circle cx="' + bx.toFixed(1) + '" cy="' + by.toFixed(1) + '" r="2.4" fill="url(#' + id + 'red)"/><circle cx="' + (bx - 0.7).toFixed(1) + '" cy="' + (by - 0.8).toFixed(1) + '" r=".55" fill="#fff" opacity=".85"/>'; }
    g += bauble(id, ox - dir * 7, oy + 6, 5.4, 'gold', true);
    return g + '</svg>';
  }

  /* 一串垂下来的玻璃球（桌面账户区中间的空处） */
  function hangingTrio() {
    var id = uid(), W = 150, H = 150;
    var items = [[30, 52, 13, 'red'], [74, 96, 16.5, 'gold'], [118, 66, 12, 'violet']];
    var g = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><defs>' + baubleDefs(id) + '</defs>';
    items.forEach(function (it, k) {
      var x = it[0], len = it[1], rr = it[2];
      g += '<g class="' + P + 'sw" style="transform-origin:' + x + 'px 0px;animation-duration:' + (4.6 + k * 0.9) + 's;animation-delay:-' + (k * 1.7) + 's">'
        + '<line x1="' + x + '" y1="0" x2="' + x + '" y2="' + (len - rr - rr * 0.3) + '" stroke="#d6b064" stroke-width=".8" opacity=".85"/>'
        + bauble(id, x, len, rr, it[3], true) + '</g>';
    });
    return g + '</svg>';
  }

  /* 页脚的雪地带：冷杉林、积雪、一串小灯；底线 = 页脚的分隔线（SVG 里 y=H-6） */
  var FOOT_H = 62;
  function footBand(w, seed) {
    var r = rnd(seed), id = uid(), H = FOOT_H, base = H - 6, g = '', i;
    g += '<svg width="' + w + '" height="' + H + '" viewBox="0 0 ' + w + ' ' + H + '"><defs>' + bulbDefs(id) + baubleDefs(id)
      + '<linearGradient id="' + id + 's" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".5" stop-color="#e4e9f3"/><stop offset="1" stop-color="#9fabc2"/></linearGradient>'
      + '<linearGradient id="' + id + 'f" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".06" stop-color="#fff"/><stop offset=".94" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<radialGradient id="' + id + 'g" cx=".5" cy="1" r=".9"><stop offset="0" stop-color="#ffb46a" stop-opacity=".16"/><stop offset="1" stop-color="#ffb46a" stop-opacity="0"/></radialGradient>'
      + '<mask id="' + id + 'm" maskUnits="userSpaceOnUse" x="0" y="-30" width="' + w + '" height="' + (H + 40) + '"><rect x="0" y="-30" width="' + w + '" height="' + (H + 40) + '" fill="url(#' + id + 'f)"/></mask></defs><g mask="url(#' + id + 'm)">';
    g += '<ellipse cx="' + (w / 2) + '" cy="' + base + '" rx="' + (w * 0.5) + '" ry="' + (H * 0.7) + '" fill="url(#' + id + 'g)"/>';
    function tree(x, h, lit) {
      var t = '', tiers = 6, spines = [];
      for (var k = 0; k < tiers; k++) {
        var f = (k + 1) / tiers, y = base - h + h * f * 0.92, half = h * 0.36 * f + 2;
        spines.push([[x, y - h * 0.1], [x - half * 0.55, y - h * 0.03], [x - half, y + h * 0.02]]);
        spines.push([[x, y - h * 0.1], [x + half * 0.55, y - h * 0.03], [x + half, y + h * 0.02]]);
      }
      spines.push([[x, base - h], [x, base - 2]]);
      t += fir(spines, { len: Math.max(3.5, h * 0.12), step: 1.5, n: 4, snow: 0.6, w: 1 }, r);
      if (lit) for (k = 0; k < Math.round(h / 7); k++) { var ff = 0.2 + r() * 0.75; t += bulb(id, x + (r() - 0.5) * h * 0.6 * ff, base - h + h * ff * 0.92, 0, r() < 0.2, r, 0.75); }
      t += sparkle(x, base - h - 2.5, 3.2, r);
      return t;
    }
    /* 两端各一小片冷杉林，越靠里越矮 */
    var left = [[16, 46, 1], [40, 32, 0], [60, 38, 1], [80, 22, 0]], right = [[w - 18, 50, 1], [w - 44, 34, 1], [w - 66, 24, 0]];
    if (w < 500) { left = left.slice(0, 2); right = right.slice(0, 2); }
    left.concat(right).forEach(function (tr) { g += tree(tr[0], tr[1], tr[2]); });
    /* 积雪地面 */
    var d = 'M0 ' + base, n = Math.round(w / 16);
    for (i = 0; i <= n; i++) { var x = i / n * w, hgt = 4 + 3 * Math.pow(Math.sin(x * 0.011 + 1.3), 2) + r() * 1.6; d += 'L' + x.toFixed(1) + ' ' + (base - hgt).toFixed(1); }
    d += 'L' + w + ' ' + (base + 2) + 'L0 ' + (base + 2) + 'Z';
    g += '<path d="' + d + '" fill="url(#' + id + 's)" stroke-linejoin="round"/>';
    /* 灯串：从左边的林子拉到右边的林子 */
    var a0 = 96, a1 = w - 82, spans = Math.max(2, Math.round((a1 - a0) / 120)), wire = '', bulbs = '';
    for (i = 0; i < spans; i++) {
      var xa = a0 + (a1 - a0) * i / spans, xb = a0 + (a1 - a0) * (i + 1) / spans, xm = (xa + xb) / 2, ya = base - 24, ym = base - 9;
      wire += 'M' + xa.toFixed(1) + ' ' + ya + 'Q' + xm.toFixed(1) + ' ' + (ym + 6) + ' ' + xb.toFixed(1) + ' ' + ya;
      for (var k = 1; k <= 3; k++) { var t = k / 4, bx = (1 - t) * (1 - t) * xa + 2 * (1 - t) * t * xm + t * t * xb, by = (1 - t) * (1 - t) * ya + 2 * (1 - t) * t * (ym + 6) + t * t * ya; bulbs += bulb(id, bx, by + 2, 0, (i * 3 + k) % 5 === 2, r, 0.9); }
      if (i > 0) bulbs += '<circle cx="' + xa.toFixed(1) + '" cy="' + ya + '" r="1.1" fill="#c9a25a"/>';
    }
    g += '<path d="' + wire + '" fill="none" stroke="#8a6a32" stroke-width=".7" opacity=".8"/>' + bulbs;
    /* 雪地上几粒闪光 */
    for (i = 0; i < Math.round(w / 140); i++) g += sparkle(+(120 + r() * (w - 240)).toFixed(1), base - 4 - r() * 3, 1.6 + r(), r);
    return g + '</g></svg>';
  }

  /* 幸运轮盘上半圈的一串灯：W = 轮盘直径 + 2*pad；圆心在 (W/2, W/2)；灯在轮盘外沿外 14px；
     指针（正上方）左右各让开一点；越靠近地平线（左右两端）越淡 */
  function wheelLights(W, pad) {
    var r = rnd(97), id = uid(), c = W / 2, R = c - pad + 14, H = c + 4, gap = 0.075;
    var n = Math.max(12, Math.round(Math.PI * R / 30)), wire = '', bulbs = '';
    var g = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><defs>' + bulbDefs(id)
      + '<linearGradient id="' + id + 'f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".62" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '<mask id="' + id + 'm" maskUnits="userSpaceOnUse" x="0" y="0" width="' + W + '" height="' + H + '"><rect width="' + W + '" height="' + H + '" fill="url(#' + id + 'f)"/></mask></defs><g mask="url(#' + id + 'm)">';
    /* 两段弧线当电线（左半、右半），微微下垂：每两颗灯之间往外鼓一点 */
    function pt(a, rr) { return [c + Math.cos(a) * rr, c + Math.sin(a) * rr]; }
    [[Math.PI, Math.PI * (1.5 - gap)], [Math.PI * (1.5 + gap), Math.PI * 2]].forEach(function (seg, si) {
      var a0 = seg[0], a1 = seg[1], k = Math.max(4, Math.round(n * (a1 - a0) / Math.PI)), p0 = pt(a0, R);
      wire += 'M' + p0[0].toFixed(1) + ' ' + p0[1].toFixed(1);
      for (var i = 1; i <= k; i++) {
        var a = a0 + (a1 - a0) * i / k, am = a0 + (a1 - a0) * (i - 0.5) / k, pm = pt(am, R + 7), p = pt(a, R);
        wire += 'Q' + pm[0].toFixed(1) + ' ' + pm[1].toFixed(1) + ' ' + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
        var b = pt(am, R + 4.2);
        bulbs += bulb(id, b[0], b[1], 0, (i + si * 2) % 4 === 1, r, 1.05);
        if (i < k) bulbs += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r=".9" fill="#c9a25a" opacity=".8"/>';
      }
    });
    g += '<path d="' + wire + '" fill="none" stroke="#8a6a32" stroke-width=".8" opacity=".75"/>' + bulbs;
    /* 弧顶两侧各一点闪光 */
    var s1 = pt(Math.PI * (1.5 - gap - 0.05), R + 16), s2 = pt(Math.PI * (1.5 + gap + 0.05), R + 16);
    g += sparkle(+s1[0].toFixed(1), +s1[1].toFixed(1), 2.6, r) + sparkle(+s2[0].toFixed(1), +s2[1].toFixed(1), 2.2, r);
    return g + '</g></svg>';
  }

  /* 导航胶囊下沿的花环：两端各挂一颗玻璃球 */
  function navGarland(w) {
    return garland(w, 11, { amp: 1.2, waves: 2, swag: 4, len: 7.5, lightGap: 26, clusters: false, hang: [{ u: 0.035, r: 5.4, col: 'red', len: 3 }, { u: 0.965, r: 5.4, col: 'gold', len: 3 }] });
  }

  function decor(api) {
    injectStyle();
    var root = doc.documentElement, pieces = [], specs = [], offs = [], layers = [], built = false, phone = g.innerWidth < 760;
    var posd = [];
    function relPos(host) { if (posd.indexOf(host) < 0 && getComputedStyle(host).position === 'static') { host.style.position = 'relative'; posd.push(host); } }
    function layerIn(host) {
      if (!host) return null;
      relPos(host);
      var l = doc.createElement('div'); l.className = P + 'layer'; l.setAttribute('aria-hidden', 'true'); host.appendChild(l); layers.push(l); return l;
    }
    function piece(layer, cls) { var e = doc.createElement('span'); e.className = P + 'p ' + P + 'q ' + (cls || ''); e.setAttribute('aria-hidden', 'true'); layer.appendChild(e); pieces.push(e); return e; }
    function add(host, html, cls) { var p = api.add(host, html, P + 'p ' + P + cls); if (p) { pieces.push(p); if (!api.calm) liftLoops(p, LOOPS); } return p; }
    /* spec：target() 找元素；box(r) 给出相对 layer 的位置和尺寸；make(w) 按宽度生成 SVG（宽度变了才重画） */
    function follow(layer, target, box, make, cls) {
      if (!layer) return;
      var sp = { layer: layer, target: target, box: box, make: make, el: piece(layer, cls), w: -1 };
      specs.push(sp); return sp;
    }
    /* 贴着元素轮廓的积雪：span(R, t) 给出要盖的那一段 [a, b]（相对元素左边）；雪的底线顺着圆角走 */
    function capOn(layer, target, span, seed, o) {
      return follow(layer, target, function (R, t) {
        var s = span(R, t); if (!s) return null;
        var rad = o && o.half ? R.w / 2 : radOf(t), W = Math.round(R.w), H = Math.round(R.h);
        return { x: R.x - CAP_PAD, y: R.y - CAP_BASE, w: W, cap: [W, H, rad, s[0], s[1]], key: [W, H, Math.round(rad), Math.round(s[0]), Math.round(s[1])].join() };
      }, function (w, b) { var c = b.cap; return snowFit(c[0], c[1], c[2], c[3], c[4], seed, o); });
    }
    function full(R) { return [0, R.w]; }
    function part(f0, f1) { return function (R) { return [R.w * f0, R.w * f1]; }; }
    function rect(el, host) { var a = el.getBoundingClientRect(), b = host.getBoundingClientRect(); return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height }; }
    var hooks = [];
    function update() {
      hooks.forEach(function (h) { h(); });
      specs.forEach(function (sp) {
        var t = sp.target(), host = sp.layer.parentNode;
        if (!t || !host) { sp.el.style.display = 'none'; return; }
        var R = rect(t, host);
        if (!R.w || !R.h) { sp.el.style.display = 'none'; return; }
        var b = sp.box(R, t); if (!b) { sp.el.style.display = 'none'; return; }
        sp.el.style.display = '';
        sp.el.style.left = b.x.toFixed(1) + 'px'; sp.el.style.top = b.y.toFixed(1) + 'px';
        var w = b.w == null ? 0 : Math.round(b.w);
        if (sp.make && (b.key != null ? b.key !== sp.k : (sp.w < 0 || Math.abs(w - sp.w) > 1))) { sp.w = w; sp.k = b.key; sp.el.innerHTML = sp.make(w, b); if (!api.calm) liftLoops(sp.el, LOOPS); }
        if (b.ww != null) { sp.el.style.width = b.ww + 'px'; sp.el.style.height = b.hh + 'px'; }
      });
    }
    var rq = 0; function schedule() { if (!rq) rq = requestAnimationFrame(function () { rq = 0; update(); }); }

    var q = function (s) { return doc.querySelector(s); };
    var main = api.main || q('main'), header = api.header || q('header.v2-top'), tabbar = q('.lg-tabbar-inner'), fab = q('.v2-sfab');
    /* 主按钮：类名带 primary / cta，或者是紫色实底的大按钮 / a primary button: primary/cta class, or a big solid violet one */
    var isPrimary = function (b) {
      var r = b.getBoundingClientRect(); if (r.width < 110 || r.height < 34 || b.disabled) return false;
      if (/(^|[\s-])(primary|cta)([\s-]|$)/.test(String(b.className))) return true;
      var cs = getComputedStyle(b), m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(cs.backgroundColor);
      if (m && (m[4] == null || +m[4] > 0.6) && +m[3] > 170 && +m[1] > 70 && +m[1] < 190 && +m[2] < 130) return true;
      return /gradient/.test(cs.backgroundImage) && /rgb\((?:9\d|1[0-4]\d), (?:[3-9]\d|1[01]\d), (?:2[0-5]\d)\)/.test(cs.backgroundImage);
    };
    var primAt = 0, primScope = null, primHit = null;
    var findPrimary = function (scope) {
      if (!scope) return null;
      var now = Date.now(); if (scope === primScope && now - primAt < 1500 && (!primHit || primHit.isConnected)) return primHit;
      primScope = scope; primAt = now; primHit = null; var bs = scope.querySelectorAll('button, a');
      for (var i = 0; i < bs.length && i < 160; i++) { if (!bs[i].closest('.' + P + 'layer') && isPrimary(bs[i])) return (primHit = bs[i]); } return null;
    };
    var mL = layerIn(main), hL = layerIn(header);

    /* —— 顶栏 —— */
    if (api.brand || (api.logo && api.logo.parentNode)) {
      var mark = api.logo, brand = api.brand || mark.parentNode;
      ornEl = add(brand, ORN, 'orn ' + P + 'first');
      if (ornEl) {
        var put = function () { ornEl.style.left = (mark.offsetLeft + mark.offsetWidth - 10) + 'px'; ornEl.style.top = (mark.offsetTop + 1) + 'px'; };
        put(); g.addEventListener('resize', put); offs.push(function () { g.removeEventListener('resize', put); });
      }
    }
    add(api.avatar, HAT, 'hat');
    add(api.bell, HOLLY, 'holly');
    var tab = null; (api.tabs || []).forEach(function (a) { if (!tab && a.classList.contains('on')) tab = a; });
    if (!tab && api.tabs && api.tabs.length) tab = api.tabs[0];
    add(tab, STAR, 'tab');
    /* 导航胶囊下沿的花环（只有桌面有这个胶囊） */
    follow(hL, function () { var n = q('.v2-navcap'); if (main && main.querySelector('.term-shell.pt')) return null;   /* 专业版终端：花环会垂到图表上 / pro terminal: it would hang over the chart */
      return n && n.getBoundingClientRect().width > 40 ? n : null; }, function (R) { return { x: R.x - 14, y: R.y + R.h - GAR_MID + 1, w: R.w + 28 }; }, navGarland);
    /* 状态胶囊上的积雪 */
    capOn(hL, function () { return q('.v2-status > button') || q('.v2-status'); }, full, 3, { kind: 'pillow', th: 5 });

    var isDash = !!(q('section.dsh-hero') || q('nav.dsh-rail'));
    if (isDash) {
    /* 账户区中间空处：三颗垂下来的玻璃球（只在桌面，那里有一大片空白） */
    if (!phone) follow(mL, function () { return q('section.dsh-acct'); }, function (R) {
      var l = q('.dsh-acct-l'), rr = q('.dsh-acct-r'); if (!l || !rr) return null;
      var a = rect(l, main), b = rect(rr, main), gap = b.x - (a.x + a.w); if (gap < 260) return null;
      return { x: a.x + a.w + gap * 0.5 - 75, y: R.y - 6 };
    }, function () { return hangingTrio(); });
    /* 账户卡（手机上是一张卡） */
    if (phone) {
      capOn(mL, function () { return q('section.dsh-acct'); }, part(0.04, 0.46), 7, { kind: 'icicle' });
    }
    /* 选中的行情卡：上沿积雪 + 暖色边光（行情条可以横向滚，跟着滚） */
    function selChip() { return q('nav.dsh-rail .dsh-chip[aria-pressed="true"]'); }
    capOn(mL, selChip, function (R) { var rail = q('nav.dsh-rail'), rb = rail && rect(rail, main); if (rb && (R.x < rb.x - 4 || R.x + R.w > rb.x + rb.w + 4)) return null; return [0, R.w]; }, 9, { kind: 'pillow', th: 5.5 });
    /* 行情主面板上沿：一条冷杉花环（桌面是整块面板，手机是图表卡） */
    follow(mL, function () { return phone ? q('.dsh-hero-chart') : q('section.dsh-hero'); }, function (R) { return { x: R.x + 34, y: R.y - GAR_MID + 1, w: R.w - 68 }; }, function (w) { return garland(w, 13, { amp: 1.8, waves: phone ? 2 : 4 }); });
    /* 各面板：上沿积雪 + 边光 */
    var caps = phone
      ? [['.dsh-hero-why', 0.1, 0.5, 15], ['.dsh-hero-sig', 0.5, 0.9, 17], ['.dsh-cal', 0.08, 0.46, 19], ['.dsh-pos', 0.52, 0.9, 25], ['.dsh-wr', 0.1, 0.45, 27], ['.dsh-perf', 0.5, 0.9, 29]]
      : [['.dsh-wr', 0.06, 0.4, 19], ['.dsh-cal', 0.55, 0.9, 25], ['.dsh-pos', 0.3, 0.62, 27], ['.dsh-perf', 0.12, 0.6, 29]];
    caps.forEach(function (c) {
      capOn(mL, function () { return q(c[0]); }, part(c[1], c[2]), c[3], c[3] % 4 === 3 ? { kind: 'icicle' } : { kind: 'drift', lights: c[3] % 4 === 1 });
    });
    var rims = phone ? ['section.dsh-acct', '.dsh-hero-chart', '.dsh-hero-why', '.dsh-hero-sig', '.dsh-cal', '.dsh-pos', '.dsh-wr', '.dsh-perf'] : ['section.dsh-hero', '.dsh-wr', '.dsh-cal', '.dsh-pos', '.dsh-perf'];
    rims.forEach(function (s) {
      follow(mL, function () { return q(s); }, function (R) { return { x: R.x + 26, y: R.y, w: R.w - 52, ww: R.w - 52, hh: 1 }; }, null, P + 'rim');
    });
    follow(mL, selChip, function (R) { var rail = q('nav.dsh-rail'), rb = rail && rect(rail, main); if (rb && (R.x < rb.x - 4 || R.x + R.w > rb.x + rb.w + 4)) return null; return { x: R.x + 18, y: R.y, w: R.w - 36, ww: R.w - 36, hh: 1 }; }, null, P + 'rim');
    /* 面板角上的冷杉枝 */
    var sprigs = phone ? [['.dsh-cal', -1, 31], ['.dsh-perf', 1, 33]] : [['.dsh-wr', 1, 31], ['.dsh-perf', -1, 33], ['.dsh-cal', -1, 35]];
    sprigs.forEach(function (c) {
      follow(mL, function () { return q(c[0]); }, function (R) { return c[1] > 0 ? { x: R.x - 20, y: R.y - 28 } : { x: R.x + R.w - 54, y: R.y - 28 }; }, function () { return cornerSprig(c[2], c[1], 1); });
    });
    /* 信号卡的主按钮：一道慢慢扫过的光（颜色不变） */
    var glD = doc.createElement('span'); glD.className = P + 'p ' + P + 'q ' + P + 'glint'; glD.setAttribute('aria-hidden', 'true'); pieces.push(glD);
    hooks.push(function () {   /* 信号卡出信号时才有主按钮 / the signal card only has a button when there is a signal */
      var b = findPrimary(q('.dsh-hero-sig'));
      if (!b) { if (glD.parentNode) glD.remove(); return; }
      if (glD.parentNode !== b) { relPos(b); b.appendChild(glD); }
    });
    var dT = setInterval(function () { if (!doc.hidden) schedule(); }, 2000); offs.push(function () { clearInterval(dT); });
    } else if (mL) {
      /* —— 其他页面：轻一点 —— 选中的页签戴一点雪、前两三块主面板上沿积雪 + 边光、标题旁一小枝冬青、
         左上的一块面板角上一枝冷杉、主按钮扫光。全用通用的找法，页面上没有就跳过；大图表的面板不碰。 */
      var mainR = function () { return main.getBoundingClientRect(); };
      /* 一点在不在空处：那里最上面的元素是页面的大容器（没有别的东西） */
      var free = function (x, y) {
        if (x < 0 || y < 0 || x > g.innerWidth || y > g.innerHeight) return null;   /* 不在屏幕里：判断不了 */
        var e = doc.elementFromPoint(x, y); if (!e) return true;
        for (var a = e, n = 0; a && a !== doc.body && n < 8; a = a.parentElement, n++) { var ps = getComputedStyle(a).position; if (ps === 'fixed' || ps === 'sticky') return null; }   /* 被顶栏、底栏、浮钮挡着：判断不了 */
        if (e === doc.body || e === root || e === main) return true;
        /* 落在按钮、链接、图、卡片（有底色或边框）上：不空 */
        if (e.closest('button, a, input, select, textarea, label, svg, img, canvas, [role="button"], [role="tab"]')) return false;
        var cs = getComputedStyle(e);
        if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0) return false;
        /* 落在这个元素自己的文字上：不空 */
        for (var c = e.firstChild; c; c = c.nextSibling) {
          if (c.nodeType !== 3 || !c.textContent.trim()) continue;
          var rg = doc.createRange(); rg.selectNodeContents(c); var tr = rg.getBoundingClientRect();
          if (x > tr.left - 6 && x < tr.right + 6 && y > tr.top - 6 && y < tr.bottom + 6) return false;
        }
        return true;
      };
      /* 一条横带里有没有字（任何层上的字都算）/ is there any text inside this strip */
      var textAt = function (x, y) {
        var els = doc.elementsFromPoint ? doc.elementsFromPoint(x, y) : [];
        for (var i = 0; i < els.length && i < 10; i++) {
          var e = els[i]; if (e.closest('.' + P + 'layer')) continue;
          for (var c = e.firstChild; c; c = c.nextSibling) {
            if (c.nodeType !== 3 || !c.nodeValue.trim()) continue;
            var rg = doc.createRange(); rg.selectNodeContents(c); var rs = rg.getClientRects();
            for (var q = 0; q < rs.length; q++) { var r = rs[q]; if (x > r.left - 3 && x < r.right + 3 && y > r.top - 2 && y < r.bottom + 2) return true; }
          }
        }
        return false;
      };
      var clearOf = function (x0, x1, y0, y1) {
        for (var i = 0; i <= 8; i++) { var x = x0 + (x1 - x0) * i / 8; if (textAt(x, y0) || textAt(x, (y0 + y1) / 2) || textAt(x, y1)) return false; }
        return true;
      };
      var vis = function (e) { if (!e) return false; var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(e).visibility !== 'hidden'; };
      var panelsCache = null;
      /* 行情图表的专业版终端：页面里什么都不挂（只留外壳上看得见的）/ pro terminal: nothing on the page itself */
      var proOn = function () { return !!main.querySelector('.term-shell.pt'); };
      var panels = function () {
        if (panelsCache) return panelsCache;
        if (proOn()) return (panelsCache = []);
        var cand = [], all = main.querySelectorAll('section, article, aside, div, ul, ol, nav, form, a, figure, header, label');
        for (var i = 0; i < all.length; i++) {
          var e = all[i]; if (e.closest('.' + P + 'layer') || e.tagName === 'LI') continue;
          var r = e.getBoundingClientRect(); if (r.width < 260 || r.height < 120) continue;
          var cs = getComputedStyle(e); if (parseFloat(cs.borderTopLeftRadius) < 14 || cs.backfaceVisibility === 'hidden' || cs.visibility === 'hidden') continue;
          /* 圆的（轮盘这类）没有平的上沿，不铺积雪、不插冷杉 */
          var rad = cs.borderTopLeftRadius; if (/%$/.test(rad) ? parseFloat(rad) >= 25 : parseFloat(rad) >= Math.min(r.width, r.height) * 0.3) continue;
          if (cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none' && cs.backdropFilter === 'none' && cs.boxShadow === 'none' && !(parseFloat(cs.borderTopWidth) > 0)) continue;
          /* 大图表的面板：图表顶到面板上沿附近就不碰 */
          var cv = e.querySelector('canvas'); if (cv) { var cr = cv.getBoundingClientRect(); if (cr.height > 200 && cr.top - r.top < 70) continue; }
          cand.push(e);
        }
        cand = cand.filter(function (e) { return !cand.some(function (o) { return o !== e && o.contains(e); }); });
        var top0 = mainR().top;
        cand = cand.filter(function (e) { return e.getBoundingClientRect().top - top0 < 1500; });
        cand.sort(function (a, b) { var A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return Math.abs(A.top - B.top) > 30 ? A.top - B.top : A.left - B.left; });
        panelsCache = cand.slice(0, phone ? 2 : 3); return panelsCache;
      };
      var nth = function (k) { return function () { return panels()[k] || null; }; };
      /* 上沿积雪：先试左段、不行试右段；上面那点不空就不放 */
      var capBox = function (k) {
        return function (R, t) {
          if (capMemo[k] !== undefined) return capMemo[k] && { x: R.x + capMemo[k].fx * R.w, y: R.y - CAP_BASE + 1, w: capMemo[k].w };
          var vr = t.getBoundingClientRect(), w = Math.max(80, Math.min(phone ? 150 : 300, R.w * 0.36));
          var opts = k % 2 ? [0.58, 0.1] : [0.08, 0.56];
          for (var i = 0; i < opts.length; i++) {
            var x0 = R.w * opts[i], cx = vr.left + x0 + w / 2, ok = free(cx, vr.top - 7), ok2 = free(vr.left + x0 + 6, vr.top - 6), ok3 = free(vr.left + x0 + w - 6, vr.top - 6);
            if (ok === null) return null;
            var hi = [0.2, 0.4, 0.6, 0.8].map(function (f) { return free(vr.left + x0 + w * f, vr.top - 12); });
            if (ok && ok2 !== false && ok3 !== false && hi.indexOf(false) < 0 && clearOf(vr.left + x0, vr.left + x0 + w, vr.top - 13, vr.top - 1)) { capMemo[k] = { fx: opts[i], w: w }; return { x: R.x + x0, y: R.y - CAP_BASE + 1, w: w }; }
          }
          return (capMemo[k] = null);
        };
      };
      var capMemo = {};
      for (var k = 0; k < 3; k++) {
        (function (k) {
          var box = capBox(k);
          capOn(mL, nth(k), function (R, t) { var b = box(R, t); return b && [b.x - R.x, b.x - R.x + b.w]; }, 61 + k * 4, k === 1 ? { kind: 'icicle' } : { kind: 'drift', lights: k === 0 });
          follow(mL, nth(k), function (R) { return R.w < 120 ? null : { x: R.x + 26, y: R.y, w: R.w - 52, ww: R.w - 52, hh: 1 }; }, null, P + 'rim');
        })(k);
      }
      /* 左上那块面板角上一枝冷杉（左右上方都空才放） */
      follow(mL, nth(0), function (R, t) {
        if (capMemo.sp !== undefined) return capMemo.sp && { x: R.x - 20, y: R.y - 28 };
        var vr = t.getBoundingClientRect(), hb0 = header && header.getBoundingClientRect();
        if (hb0 && vr.top - 28 < hb0.bottom + 12 && vr.top - 28 > hb0.top - 40) return null;   /* 太贴顶栏，会和顶栏花环挤在一起 */
        var ok = [free(vr.left - 12, vr.top - 16), free(vr.left + 30, vr.top - 20), free(vr.left + 52, vr.top - 8), free(vr.left - 12, vr.top + 6), free(vr.left - 22, vr.top - 4), free(vr.left - 22, vr.top + 10), free(vr.left - 4, vr.top - 10), free(vr.left - 4, vr.top + 10), free(vr.left + 14, vr.top - 24)];
        if (ok.indexOf(null) >= 0) return null;
        capMemo.sp = ok.indexOf(false) < 0; return capMemo.sp ? { x: R.x - 20, y: R.y - 28 } : null;
      }, function () { return cornerSprig(71, 1, 1); });
      /* 幸运轮盘：沿轮盘上半圈拉一串暖灯（指针那里断开，两端落到地平线时淡出），指针顶上一小撮雪，中间的抽奖按钮插一枝冬青 */
      var wheel = function () { var w = main.querySelector('.dsh-lz-w'); return vis(w) ? w : null; };
      follow(mL, wheel, function (R) { var pad = 30; return { x: R.x - pad, y: R.y - pad, w: R.w + pad * 2 }; }, function (W) { return wheelLights(W, 30); });
      capOn(mL, function () { var p = main.querySelector('.dsh-lz-pin'); return vis(p) ? p : null; }, full, 91, { kind: 'dome', th: 4.5, half: true });
      follow(mL, function () { var h = main.querySelector('.dsh-lz-hub'); return vis(h) ? h : null; }, function (R) { return R.w < 80 ? null : { x: R.x + R.w * 0.5 + R.w * 0.36 - 12, y: R.y + R.h * 0.5 - R.h * 0.36 - 14 }; }, function () { return '<span class="' + P + 'hol2">' + HOLLY + '</span>'; });
      /* 主页签：选中的那一格戴一点雪 */
      var actTab = function () {
        if (proOn()) return null;
        var tracks = main.querySelectorAll('.lq-track, [role="tablist"]'), best = null, bt = 1e9;
        for (var i = 0; i < tracks.length; i++) { var r = tracks[i].getBoundingClientRect(); if (r.width > 2 && r.top < bt && tracks[i].querySelectorAll('button, a, [role="tab"]').length >= 2) { bt = r.top; best = tracks[i]; } }
        return best && best.querySelector('[aria-pressed="true"],[aria-selected="true"],[aria-current],.on,.is-on,.active');
      };
      capOn(mL, actTab, function (R, t) {
        if (R.w < 40) return null;
        if (capMemo.tb !== t) {   /* 页签上面紧贴着字就不放 / skip when text sits right above the tab */
          var tr = t.getBoundingClientRect(); capMemo.tb = t;
          capMemo.tbOk = tr.top < 0 || tr.top > g.innerHeight || clearOf(tr.left + 4, tr.right - 4, tr.top - 11, tr.top - 1);
        }
        return capMemo.tbOk ? [0, R.w] : null;
      }, 81, { kind: 'pillow', th: 6 });
      /* 标题旁一小枝冬青（标题看得见、旁边空着才放） */
      var title = function () {
        if (proOn()) return null;
        var hs = main.querySelectorAll('h1, h2'); for (var i = 0; i < hs.length && i < 4; i++) { if (vis(hs[i]) && parseFloat(getComputedStyle(hs[i]).fontSize) >= 22) return hs[i]; } return null;
      };
      follow(mL, title, function (R, t) {
        if (capMemo.ti !== undefined) return capMemo.ti && { x: R.x + capMemo.ti.dx, y: R.y + capMemo.ti.dy };
        var rg = doc.createRange(); rg.selectNodeContents(t); var tr = rg.getBoundingClientRect(); if (!tr.width) return null;
        var hb = t.getBoundingClientRect(), x = tr.right + 6, y = tr.top - 4;
        var ok = [free(x + 6, y + 6), free(x + 20, y + 6), free(x + 6, y + 18), free(x + 22, y + 16)];
        if (ok.indexOf(false) >= 0) {   /* 右边有东西：改坐在标题右上角 */
          x = tr.right - 8; y = tr.top - 17;
          ok = [free(x + 4, y + 3), free(x + 20, y + 3), free(x + 22, y + 9), free(x + 12, y + 9)];
        }
        if (ok.indexOf(null) >= 0) return null;
        if (ok.indexOf(false) >= 0) { capMemo.ti = null; return null; }
        capMemo.ti = { dx: x - hb.left, dy: y - hb.top }; return { x: R.x + capMemo.ti.dx, y: R.y + capMemo.ti.dy };
      }, function () { return '<span class="' + P + 'hol2">' + HOLLY + '</span>'; });
      /* 主按钮扫光：跟着当前看得见的第一个主按钮走 */
      var glP = doc.createElement('span'); glP.className = P + 'p ' + P + 'q ' + P + 'glint'; glP.setAttribute('aria-hidden', 'true'); pieces.push(glP);
      hooks.push(function () {
        var b = proOn() ? null : findPrimary(main);
        if (!b) { if (glP.parentNode) glP.remove(); return; }
        if (glP.parentNode !== b) { relPos(b); b.appendChild(glP); }
      });
      /* 页内切换页签、内容重排：重新找一遍 */
      var hasEl = function (l) { for (var i = 0; i < l.length; i++) if (l[i].nodeType === 1 && !(l[i].classList && (l[i].classList.contains(P + 'glint') || l[i].classList.contains(P + 'p')))) return true; return false; };
      var invT = 0;
      var inval = function () {   /* 最多 0.4 秒重找一次 / re-scan at most every 0.4 s */
        if (invT) return;
        invT = setTimeout(function () { invT = 0; panelsCache = null; capMemo = {}; primAt = 0; schedule(); }, 400);
      };
      offs.push(function () { clearTimeout(invT); });
      g.addEventListener('resize', inval); offs.push(function () { g.removeEventListener('resize', inval); });
      /* 弹窗、提示条来来去去：外壳上有东西增减才重新看一眼哪里空着；没有变化就 10 秒看一次兜底。
         以前每 1.6 秒把结论全清掉重探一遍（几十次 elementsFromPoint），页面静止也一直在跑。
         Re-probe free spots only after something came or went outside the page, with a 10 s fallback. It used to
         drop every answer and re-probe each 1.6 s (dozens of elementsFromPoint calls) on a still page too. */
      var moved = false, probedAt = Date.now();
      var reT = setInterval(function () {
        if (doc.hidden) return;
        if (moved || Date.now() - probedAt > 10000) { moved = false; probedAt = Date.now(); capMemo = {}; }
        schedule();
      }, 1600); offs.push(function () { clearInterval(reT); });
      if (g.MutationObserver) {
        var bmo = new MutationObserver(function (ms) {
          for (var i = 0; i < ms.length && !moved; i++) { var m = ms[i]; if (!main.contains(m.target) && (hasEl(m.addedNodes) || hasEl(m.removedNodes))) moved = true; }
        });
        bmo.observe(doc.body, { subtree: true, childList: true });
        offs.push(function () { bmo.disconnect(); });
      }
      if (g.MutationObserver) {
        var pmo = new MutationObserver(function (ms) {
          for (var i = 0; i < ms.length; i++) {
            var m = ms[i], t = m.target; if (t.closest && t.closest('.' + P + 'layer, .' + P + 'glint')) continue;
            if (m.type === 'childList' && !hasEl(m.addedNodes) && !hasEl(m.removedNodes)) continue;   /* 跳动的价格只换文字，不算 */
            inval(); return;
          }
        });
        pmo.observe(main, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-selected', 'hidden'] });
        offs.push(function () { pmo.disconnect(); });
      }
      g.addEventListener('scroll', schedule, { passive: true });
      offs.push(function () { g.removeEventListener('scroll', schedule); });
    }

    /* —— 底部 —— */
    if (api.footer) {
      relPos(api.footer);
      var fL = layerIn(api.footer);
      follow(fL, function () { return api.footer; }, function (R, t) { var cs = getComputedStyle(t), pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0; return { x: pl, y: -FOOT_H + 6, w: R.w - pl - pr }; }, function (w) { return footBand(w, 41); });
    }
    if (tabbar) {
      var tL = layerIn(tabbar);
      capOn(tL, function () { return tabbar; }, function (R) { return R.w < 120 ? null : [R.w * 0.07, R.w * 0.93]; }, 51, { kind: 'drift', lights: true, th: 5 });
    }
    if (fab) {
      var fbL = layerIn(fab);
      capOn(fbL, function () { return fab; }, full, 53, { kind: 'dome' });
    }

    update();
    /* 位置跟着走：窗口变化、元素尺寸变化、行情条横向滚动、选中卡切换 */
    var ro = g.ResizeObserver ? new ResizeObserver(schedule) : null;
    if (ro) [main, header, tabbar, fab, api.footer].concat(specs.map(function (s) { return s.target(); })).forEach(function (e) { if (e) ro.observe(e); });
    var rail = q('nav.dsh-rail');
    var onResize = function () {
      var p2 = g.innerWidth < 760;
      if (p2 !== phone) { rebuild(); return; }
      schedule();
    };
    g.addEventListener('resize', onResize);
    if (rail) rail.addEventListener('scroll', schedule, { passive: true });
    var mo = g.MutationObserver && rail ? new MutationObserver(schedule) : null;
    if (mo) mo.observe(rail, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
    var lateT = setTimeout(schedule, 600);   /* 字体、行情数据到位后再对一次 */

    /* 入场：等开场结束（红球落到 Logo 上）再依次出现 */
    var shown = false, ro2 = null;
    function reveal() {
      if (shown) return; shown = true;
      var i = 0;
      pieces.forEach(function (p) {
        if (p.classList.contains(P + 'first')) p.style.transitionDelay = '0ms';
        else p.style.transitionDelay = (180 + (i++) * 70) + 'ms';
        p.classList.add(P + 'in');
      });
      schedule();
    }
    function check() { if (!root.classList.contains('fx-intro-on') && !root.classList.contains(P + 'hold')) { reveal(); if (ro2) ro2.disconnect(); } }
    if (g.MutationObserver) { ro2 = new MutationObserver(check); ro2.observe(root, { attributes: true, attributeFilter: ['class'] }); }
    var revT = setTimeout(check, 40);

    var dead = false, rebuildFn = null;
    function teardown() {
      clearTimeout(lateT); clearTimeout(revT); if (rq) cancelAnimationFrame(rq);
      g.removeEventListener('resize', onResize); offs.forEach(function (f) { f(); });
      if (rail) rail.removeEventListener('scroll', schedule);
      if (ro) ro.disconnect(); if (mo) mo.disconnect(); if (ro2) ro2.disconnect();
      pieces.forEach(function (p) { p.remove(); }); layers.forEach(function (l) { l.remove(); });
      posd.forEach(function (h) { h.style.position = ''; });
      ornEl = null;
    }
    function rebuild() { teardown(); rebuildFn = decor(api); }
    return function remove() {
      if (dead) return; dead = true;
      if (rebuildFn) { rebuildFn(); rebuildFn = null; } else teardown();
      if (!rebuildFn && styleEl && !doc.querySelector('.' + P + 'p')) { styleEl.remove(); styleEl = null; }
    };
  }

  g.SLFX.register('christmas', { name: '圣诞', warm: true, intro: intro, ambient: ambient, decor: decor });
})(window);


w.SLFX = prev
export default DEF
