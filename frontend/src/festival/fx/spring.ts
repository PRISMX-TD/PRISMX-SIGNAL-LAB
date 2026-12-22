// @ts-nocheck
// 节日特效：spring。从样稿 02 仪表盘样稿/assets/fx/fx-spring.js 移植，样稿用 SLFX.register 注册，这里接住它、作为默认导出。
// Festival effect: spring, ported from the design sample; the sample registers through SLFX.register, caught here.
import type { FxDef } from './core'
import { pacer } from './pace'
import { veil, warmUp } from './warm'

const w = window as any
const prev = w.SLFX
let DEF: FxDef = {}
w.SLFX = { register: (_k: string, d: FxDef) => { DEF = d } };

/* 春节（丁未羊年 · 2027）—— 节日特效。
   开场：夜空里一盏盏红绸宫灯由内亮起（烛光摇曳、透绸的光、金色灯头、流苏摆动），带景深缓缓上升；
         金色烟花在灯后绽开；一支看不见的笔用光写出「福」，随后凝成金箔；「新春快乐」；一盏小灯飞向 Logo。
   常驻：页边远处几盏灯极慢地升起，淡淡的金尘。
   挂饰：Logo 下一盏小绸灯、铃铛下一个中国结、头像角上一枚金「福」斗方、页脚顶上一串小灯笼、手机底栏当前页一盏小灯。
   全部程序生成（WebGL2 着色器 / Canvas / 内联 SVG），无外部资源。 */
(function (g) {
  'use strict';
  if (!g.SLFX) return;
  var doc = g.document;

  /* ───────────────────────── 公共小工具 ───────────────────────── */
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function sat(x) { return clamp(x, 0, 1); }
  function mix(a, b, t) { return a + (b - a) * t; }
  function sstep(a, b, x) { var t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }
  function eOut3(t) { t = sat(t); return 1 - Math.pow(1 - t, 3); }
  function eInOut3(t) { t = sat(t); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function eInOutS(t) { t = sat(t); return 0.5 - 0.5 * Math.cos(Math.PI * t); }
  function rng(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  var KAI = 'KaiTi, "Kaiti SC", STKaiti, "BiauKai", "Kaiti TC", "AR PL UKai CN", "Noto Serif SC", serif';
  var SERIF = '"Songti SC", "Noto Serif SC", "Source Han Serif SC", STSong, SimSun, serif';
  var LATIN = 'Georgia, "Times New Roman", "Noto Serif", serif';

  /* ───────────────────────── 样式（挂饰） ───────────────────────── */
  var CSS = [
    '.fxspring-p{display:block;opacity:1;translate:0 0;transition:opacity .7s ease var(--fxd,0ms),translate 1s cubic-bezier(.25,1.35,.45,1) var(--fxd,0ms)}',
    /* 开场期间和刚开启时藏着；开场里飞的那盏灯落到 Logo 上以后，按顺序依次出场 */
    'html.fx-intro-on .fxspring-p,html.fxspring-hold .fxspring-p,html.fxspring-pre .fxspring-p{opacity:.001;translate:0 -8px;transition:none}', /* 不用 0：先在底下画好 / not 0, so it is already painted when revealed */
    'html.fx-intro-on .fxspring-p *,html.fxspring-hold .fxspring-p *{animation-play-state:paused!important}',
    '.fxspring-p svg{transform-origin:50% 0}',
    '.fxspring-sway>svg{animation:fxspring-sway 5.4s cubic-bezier(.45,0,.55,1) infinite;animation-delay:var(--fxs,0s)}',
    '@keyframes fxspring-sway{0%,100%{transform:rotate(-3deg)}50%{transform:rotate(3deg)}}',
    '.fxspring-tas{transform-box:fill-box;transform-origin:50% 0;animation:fxspring-tas 3.3s cubic-bezier(.45,0,.55,1) infinite;animation-delay:var(--fxs,0s)}',
    '@keyframes fxspring-tas{0%,100%{transform:rotate(4deg)}50%{transform:rotate(-4deg)}}',
    '.fxspring-flk{animation:fxspring-flk 2.7s ease-in-out infinite;animation-delay:var(--fxs,0s)}',
    '@keyframes fxspring-flk{0%,100%{opacity:.82}22%{opacity:1}41%{opacity:.74}63%{opacity:.96}80%{opacity:.86}}',
    '.fxspring-tw{transform-box:fill-box;transform-origin:50% 50%;animation:fxspring-tw 4.2s ease-in-out infinite;animation-delay:var(--fxs,0s)}',
    '@keyframes fxspring-tw{0%,100%{opacity:.25;transform:scale(.55) rotate(0deg)}45%{opacity:1;transform:scale(1) rotate(45deg)}70%{opacity:.5;transform:scale(.7) rotate(60deg)}}',
    '.fxspring-glint{animation:fxspring-glint 7s ease-in-out infinite;animation-delay:var(--fxs,0s)}',
    '@keyframes fxspring-glint{0%,62%{transform:translateX(-16px)}80%,100%{transform:translateX(18px)}}',
    /* 面板顶边的一线暖金 */
    '.fxspring-rim{height:1px;background:linear-gradient(90deg,rgba(230,170,90,0),rgba(230,170,90,.42) 22%,rgba(255,222,160,.78) 50%,rgba(230,170,90,.42) 78%,rgba(230,170,90,0))}',
    '.fxspring-rim:after{content:"";position:absolute;left:18%;right:18%;top:0;height:14px;background:radial-gradient(50% 100% at 50% 0,rgba(255,150,70,.10),rgba(255,150,70,0))}',
    /* 页脚：回纹金带 + 一串小灯 */
    '.fxspring-foot{left:0;right:0;top:-15px;height:36px}',
    '.fxspring-band{position:absolute;left:0;right:0;top:0;height:11px;-webkit-mask-image:linear-gradient(90deg,transparent,#000 9%,#000 91%,transparent);mask-image:linear-gradient(90deg,transparent,#000 9%,#000 91%,transparent)}',
    '.fxspring-band svg{display:block;width:100%;height:11px}',
    '.fxspring-foot .fxspring-fl{position:absolute;top:10px;margin-left:-6px;width:12px}',
    '.fxspring-foot .fxspring-cl{position:absolute;top:-3px;width:30px;height:17px}',
    'html.lq-calm .fxspring-p,html.lq-calm .fxspring-p *{animation:none!important;transition:none!important}'
  ].join('\n');
  function removeStyle() { var s = doc.getElementById('fxspring-style'); if (s) s.remove(); }
  function injectStyle() {
    if (doc.getElementById('fxspring-style')) return;
    var s = doc.createElement('style'); s.id = 'fxspring-style'; s.textContent = CSS; doc.head.appendChild(s);
  }

  /* ───────────────────────── 挂饰 SVG ───────────────────────── */
  var uid = 0;
  var GOLD_STOPS = '<stop offset="0" stop-color="#6e4a17"/><stop offset=".28" stop-color="#ffe7a8"/><stop offset=".5" stop-color="#d9a648"/><stop offset=".8" stop-color="#8a5f20"/><stop offset="1" stop-color="#4a300e"/>';
  /* 一盏绸灯。w = 宽（px），cord = 上方吊绳长，rich = 大灯：更多竹骨、金「福」、金顶、成束的流苏 */
  function lanternSVG(w, cord, glow, rich) {
    var id = 'fxspl' + (++uid), cx = w / 2, rx = w * 0.43, ry = rx * 0.86, capH = Math.max(1.6, w * 0.1), capW = rx * 1.0;
    var top = cord, cy = top + capH * 0.7 + ry, bot = cy + ry, br = Math.max(0.75, w * 0.05);
    var by = bot + capH * 0.6 + br, tl = Math.max(5.6, w * (rich ? 0.78 : 0.6)), t0 = by + br * 0.8;
    var h = t0 + tl + 0.6, f = function (n) { return n.toFixed(2); };
    var s = '<svg viewBox="0 0 ' + w + ' ' + f(h) + '" xmlns="http://www.w3.org/2000/svg"><defs>'
      + '<radialGradient id="' + id + 'b" cx="46%" cy="55%" r="62%" fx="45%" fy="55%"><stop offset="0" stop-color="#ffe7aa"/><stop offset=".2" stop-color="#ffa04a"/>'
      + '<stop offset=".48" stop-color="#e5361f"/><stop offset=".8" stop-color="#9c0d16"/><stop offset="1" stop-color="#4a040a"/></radialGradient>'
      + '<linearGradient id="' + id + 'g" x1="0" x2="1">' + GOLD_STOPS + '</linearGradient>'
      + '<radialGradient id="' + id + 'h"><stop offset="0" stop-color="#ff8a3c" stop-opacity=".5"/><stop offset=".45" stop-color="#ff5a24" stop-opacity=".14"/><stop offset="1" stop-color="#ff5a24" stop-opacity="0"/></radialGradient>'
      + '<linearGradient id="' + id + 't" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#e8383c"/><stop offset=".7" stop-color="#a5121c"/><stop offset="1" stop-color="#6a0810" stop-opacity=".7"/></linearGradient>'
      + '<linearGradient id="' + id + 'f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff1c4"/><stop offset=".55" stop-color="#f0c060"/><stop offset="1" stop-color="#b07a22"/></linearGradient>'
      + '</defs>';
    if (glow) s += '<circle class="fxspring-flk" cx="' + cx + '" cy="' + f(cy) + '" r="' + f(rx * 2.2) + '" fill="url(#' + id + 'h)"/>';
    s += '<path d="M' + cx + ' 0V' + f(top + 0.4) + '" stroke="#e2bd72" stroke-width="' + (rich ? 0.8 : 0.55) + '" stroke-linecap="round" opacity=".9"/>';
    /* 流苏（单独一组，自己慢慢摆） */
    var tw0 = w * 0.07, tw1 = w * (rich ? 0.2 : 0.17);
    s += '<g class="fxspring-tas"><circle cx="' + cx + '" cy="' + f(by) + '" r="' + f(br) + '" fill="url(#' + id + 'f)"/>'
      + '<path d="M' + f(cx - tw0) + ' ' + f(t0) + 'h' + f(tw0 * 2) + 'l' + f(tw1 - tw0) + ' ' + f(tl) + 'h' + f(-tw1 * 2) + 'z" fill="url(#' + id + 't)"/>';
    var nS = rich ? 7 : 3;
    for (var i = 0; i < nS; i++) {
      var u = nS === 1 ? 0 : i / (nS - 1) - 0.5, x0 = cx + u * tw0 * 1.6, x1 = cx + u * tw1 * 1.7;
      s += '<path d="M' + f(x0) + ' ' + f(t0 + 0.4) + 'L' + f(x1) + ' ' + f(t0 + tl - (i % 2) * tl * 0.06) + '" stroke="#ff9a88" stroke-opacity=".3" stroke-width="' + (rich ? 0.3 : 0.25) + '"/>';
    }
    s += '<rect x="' + f(cx - tw0 * 1.15) + '" y="' + f(t0 + tl * 0.08) + '" width="' + f(tw0 * 2.3) + '" height="' + f(Math.max(0.6, tl * 0.07)) + '" fill="url(#' + id + 'g)"/></g>';
    /* 绸身 */
    s += '<ellipse cx="' + cx + '" cy="' + f(cy) + '" rx="' + f(rx) + '" ry="' + f(ry) + '" fill="url(#' + id + 'b)"/>'
      + '<g fill="none" stroke="#5a0610" stroke-opacity=".4" stroke-width="' + (rich ? 0.45 : 0.32) + '">';
    (rich ? [0.28, 0.56, 0.82] : [0.42, 0.78]).forEach(function (k) { s += '<ellipse cx="' + cx + '" cy="' + f(cy) + '" rx="' + f(rx * k) + '" ry="' + f(ry) + '"/>'; });
    s += '<path d="M' + cx + ' ' + f(cy - ry) + 'V' + f(cy + ry) + '"/></g>';
    if (rich) s += '<text x="' + cx + '" y="' + f(cy + rx * 0.36) + '" text-anchor="middle" font-size="' + f(rx * 1.02) + '" font-family=\'' + KAI.replace(/"/g, '') + '\' fill="url(#' + id + 'f)" opacity=".92">福</text>';
    s += '<ellipse cx="' + f(cx - rx * 0.44) + '" cy="' + f(cy - ry * 0.4) + '" rx="' + f(rx * 0.2) + '" ry="' + f(ry * 0.3) + '" fill="#fff3d6" opacity=".2"/>';
    /* 金色灯头、灯底（带一道金线） */
    [top, bot - capH * 0.35].forEach(function (y) {
      s += '<rect x="' + f(cx - capW / 2) + '" y="' + f(y) + '" width="' + f(capW) + '" height="' + f(capH) + '" rx="' + f(capH * 0.28) + '" fill="url(#' + id + 'g)"/>';
      if (rich) s += '<path d="M' + f(cx - capW / 2 + 0.4) + ' ' + f(y + capH * 0.55) + 'h' + f(capW - 0.8) + '" stroke="#4a300e" stroke-opacity=".5" stroke-width=".35"/>';
    });
    if (rich) s += '<circle cx="' + cx + '" cy="' + f(top - 0.3) + '" r="' + f(w * 0.045) + '" fill="url(#' + id + 'f)"/>';
    s += '</svg>';
    return { html: s, h: h, w: w };
  }
  /* 中国结（盘长结）：菱形编结 + 三耳 + 金珠 + 流苏 */
  function knotSVG() {
    var id = 'fxspk' + (++uid);
    return '<svg viewBox="0 0 16 34" xmlns="http://www.w3.org/2000/svg"><defs>'
      + '<linearGradient id="' + id + 'r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff7058"/><stop offset=".45" stop-color="#d81e2a"/><stop offset="1" stop-color="#6e0610"/></linearGradient>'
      + '<linearGradient id="' + id + 't" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#e2343a"/><stop offset="1" stop-color="#6a0810" stop-opacity=".75"/></linearGradient>'
      + '<radialGradient id="' + id + 'b" cx="35%" cy="35%" r="70%"><stop offset="0" stop-color="#fff0c0"/><stop offset=".5" stop-color="#e0b04f"/><stop offset="1" stop-color="#7a5418"/></radialGradient>'
      + '<linearGradient id="' + id + 'g" x1="0" x2="1">' + GOLD_STOPS + '</linearGradient></defs>'
      + '<path d="M8 0v4.2" stroke="#d8262f" stroke-width="1.1" stroke-linecap="round"/>'
      + '<g transform="translate(8 12.4) rotate(45)">'
      + '<rect x="-4.6" y="-4.6" width="9.2" height="9.2" rx="1.1" fill="none" stroke="url(#' + id + 'r)" stroke-width="1.4"/>'
      + '<path d="M-1.55-4.6V4.6M1.55-4.6V4.6M-4.6-1.55H4.6M-4.6 1.55H4.6" stroke="url(#' + id + 'r)" stroke-width="1"/>'
      + '<path d="M-1.55-4.6V4.6M-4.6 1.55H4.6" stroke="#ffb8a2" stroke-opacity=".35" stroke-width=".3"/>'
      + '<circle cx="-5.8" cy="-5.8" r="1.6" fill="none" stroke="url(#' + id + 'r)" stroke-width=".9"/>'
      + '<circle cx="5.8" cy="-5.8" r="1.35" fill="none" stroke="url(#' + id + 'r)" stroke-width=".85"/>'
      + '<circle cx="-5.8" cy="5.8" r="1.35" fill="none" stroke="url(#' + id + 'r)" stroke-width=".85"/>'
      + '</g>'
      + '<g class="fxspring-tas"><circle cx="8" cy="21" r="1.35" fill="url(#' + id + 'b)"/>'
      + '<path d="M7 22.2h2l1.6 11h-5.2z" fill="url(#' + id + 't)"/>'
      + '<path d="M8 22.4v10.4M6.9 23l-.8 9.6M9.1 23l.8 9.6" stroke="#ff9a88" stroke-opacity=".3" stroke-width=".28"/>'
      + '<rect x="6.6" y="23.1" width="2.8" height=".8" fill="url(#' + id + 'g)"/></g>'
      + '</svg>';
  }
  /* 金福斗方：深红绸底、金边、金字，偶尔一道高光扫过 */
  function sealSVG() {
    var id = 'fxsps' + (++uid);
    return '<svg viewBox="0 0 17 17" xmlns="http://www.w3.org/2000/svg"><defs>'
      + '<linearGradient id="' + id + 'r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d0222c"/><stop offset=".6" stop-color="#8e0d17"/><stop offset="1" stop-color="#55050c"/></linearGradient>'
      + '<linearGradient id="' + id + 'g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0bd"/><stop offset=".35" stop-color="#f0c66a"/><stop offset=".7" stop-color="#b98428"/><stop offset="1" stop-color="#e9c77a"/></linearGradient>'
      + '<clipPath id="' + id + 'c"><path d="M8.5 1.2 15.8 8.5 8.5 15.8 1.2 8.5z"/></clipPath>'
      + '<linearGradient id="' + id + 'w" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff6dc" stop-opacity=".55"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>'
      + '</defs>'
      + '<path d="M8.5.6 16.4 8.5 8.5 16.4.6 8.5z" fill="#000" opacity=".35"/>'
      + '<path d="M8.5 1.2 15.8 8.5 8.5 15.8 1.2 8.5z" fill="url(#' + id + 'r)" stroke="url(#' + id + 'g)" stroke-width=".8"/>'
      + '<path d="M8.5 2.7 14.3 8.5 8.5 14.3 2.7 8.5z" fill="none" stroke="#f0c66a" stroke-opacity=".45" stroke-width=".3"/>'
      + '<text x="8.5" y="11.55" text-anchor="middle" font-size="8.6" font-family=\'' + KAI.replace(/"/g, '') + '\' fill="url(#' + id + 'g)">福</text>'
      + '<g clip-path="url(#' + id + 'c)"><rect class="fxspring-glint" x="0" y="-2" width="5" height="22" fill="url(#' + id + 'w)" transform="rotate(25 8.5 8.5)"/></g>'
      + '</svg>';
  }
  /* 祥云：一朵小小的卷云，金线勾勒 */
  function cloudPath() {
    return 'M2.2 13.2c-1.6 0-2-2.4-.4-3 .2-2.2 2.6-3.2 4.2-2 .8-3.4 5.6-4 7-.8 2-1.4 5 .2 4.8 2.8 2.2-.2 3.4 2.4 1.8 3.4'
      + 'M6 10.6c.2-1.4 1.8-2 2.8-1.1.9.8.4 2.3-.8 2.3-.9 0-1.2-1-.6-1.4M13 9.4c1-.9 2.6-.4 2.7 1'
      + 'M1.6 13.4H24';
  }
  function cloudSVG() {
    var id = 'fxspc' + (++uid);
    return '<svg viewBox="-1 2 27 13" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="' + id + '" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#ffe9b0"/><stop offset=".5" stop-color="#d6a24a"/><stop offset="1" stop-color="#8a5f20"/></linearGradient></defs>'
      + '<path d="' + cloudPath() + '" fill="none" stroke="url(#' + id + ')" stroke-width=".9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  /* 金边包角：沿圆角走的一段金线，两端渐隐，角上一朵祥云。画的是左上角，其它角靠 CSS 翻转 */
  function cornerSVG(r, L) {
    var id = 'fxspk' + (++uid), S = r + L, a = 0.6, f = function (n) { return n.toFixed(2); };
    return '<svg viewBox="0 0 ' + f(S) + ' ' + f(S) + '" xmlns="http://www.w3.org/2000/svg"><defs>'
      + '<radialGradient id="' + id + '" cx="0" cy="0" r="' + f(S) + '" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ffe6a6"/><stop offset="' + f(r / S) + '" stop-color="#e8b65e"/><stop offset="1" stop-color="#b8843a" stop-opacity="0"/></radialGradient>'
      + '<radialGradient id="' + id + 'w" cx="' + f(r * 0.3) + '" cy="' + f(r * 0.3) + '" r="' + f(r * 0.9) + '" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ffb060" stop-opacity=".18"/><stop offset="1" stop-color="#ffb060" stop-opacity="0"/></radialGradient></defs>'
      + '<circle cx="' + f(r * 0.3) + '" cy="' + f(r * 0.3) + '" r="' + f(r * 0.9) + '" fill="url(#' + id + 'w)"/>'
      + '<path d="M' + a + ' ' + f(S) + 'V' + f(r) + 'A' + f(r - a) + ' ' + f(r - a) + ' 0 0 1 ' + f(r) + ' ' + a + 'H' + f(S) + '" fill="none" stroke="url(#' + id + ')" stroke-width="1.2"/>'
      + '<path d="M3.6 ' + f(S * 0.7) + 'V' + f(r) + 'A' + f(r - 3.6) + ' ' + f(r - 3.6) + ' 0 0 1 ' + f(r) + ' 3.6H' + f(S * 0.7) + '" fill="none" stroke="url(#' + id + ')" stroke-opacity=".45" stroke-width=".5"/>'
      + '<g transform="translate(' + f(r * 0.29 - 9) + ' ' + f(r * 0.29 - 10) + ') scale(.75)"><path d="' + cloudPath() + '" fill="#0b0b0d" fill-opacity=".55" stroke="url(#' + id + ')" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></g>'
      + '</svg>';
  }
  /* 四角星芒（金） */
  function starSVG() {
    var id = 'fxspt' + (++uid);
    return '<svg viewBox="0 0 12 12" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="' + id + '"><stop offset="0" stop-color="#fffbe8"/><stop offset=".5" stop-color="#ffd98a"/><stop offset="1" stop-color="#e0a040" stop-opacity="0"/></radialGradient></defs>'
      + '<g class="fxspring-tw"><circle cx="6" cy="6" r="3.2" fill="url(#' + id + ')" opacity=".55"/><path d="M6 0 6.7 5.3 12 6 6.7 6.7 6 12 5.3 6.7 0 6 5.3 5.3z" fill="url(#' + id + ')"/></g></svg>';
  }
  /* 吊灯笼的红绳（编了金丝），两端金结 */
  function ropeSVG(W, H, p0, c, p1) {
    var id = 'fxspr' + (++uid), d = 'M' + p0[0].toFixed(1) + ' ' + p0[1].toFixed(1) + 'Q' + c[0].toFixed(1) + ' ' + c[1].toFixed(1) + ' ' + p1[0].toFixed(1) + ' ' + p1[1].toFixed(1);
    return '<svg viewBox="0 0 ' + W.toFixed(1) + ' ' + H.toFixed(1) + '" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="' + id + '" cx="35%" cy="35%" r="70%"><stop offset="0" stop-color="#fff0c0"/><stop offset=".5" stop-color="#e0b04f"/><stop offset="1" stop-color="#7a5418"/></radialGradient></defs>'
      + '<path d="' + d + '" fill="none" stroke="#7a0a12" stroke-width="2.2" stroke-linecap="round"/>'
      + '<path d="' + d + '" fill="none" stroke="#d42630" stroke-width="1.5" stroke-linecap="round"/>'
      + '<path d="' + d + '" fill="none" stroke="#f3cf7e" stroke-width=".8" stroke-dasharray="1 2.4" stroke-opacity=".85"/>'
      + '<circle cx="' + p0[0].toFixed(1) + '" cy="' + p0[1].toFixed(1) + '" r="1.8" fill="url(#' + id + ')"/><circle cx="' + p1[0].toFixed(1) + '" cy="' + p1[1].toFixed(1) + '" r="1.8" fill="url(#' + id + ')"/>'
      + '</svg>';
  }
  /* 页脚回纹金带 */
  function bandSVG() {
    var id = 'fxspb' + (++uid);
    return '<svg xmlns="http://www.w3.org/2000/svg"><defs>'
      + '<pattern id="' + id + 'p" width="12" height="11" patternUnits="userSpaceOnUse"><path d="M.5 9V2.5h8v5h-5V5h2.5" fill="none" stroke="#e2b45e" stroke-opacity=".75" stroke-width=".7"/></pattern>'
      + '<linearGradient id="' + id + 'r" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#8e0d17" stop-opacity=".55"/><stop offset="1" stop-color="#3a0408" stop-opacity=".35"/></linearGradient></defs>'
      + '<rect width="100%" height="11" fill="url(#' + id + 'r)"/><rect y="0" width="100%" height="11" fill="url(#' + id + 'p)"/>'
      + '<rect y="0" width="100%" height=".8" fill="#f0cd84" fill-opacity=".85"/><rect y="10.2" width="100%" height=".8" fill="#b8843a" fill-opacity=".8"/></svg>';
  }

  /* ───────────────────────── 挂饰：布置 ───────────────────────── */
  function decor(api) {
    injectStyle();
    var root = doc.documentElement, pieces = [], placers = [], wasPhone = null, wasPro = false, alive = true;
    function phone() { return g.innerWidth < 760; }
    var hostPos = [];   /* api.add 会把 static 的宿主改成 relative：记下原来的内联值，收起时还原 */
    function put(host, html, cls, css) {
      if (host && !hostPos.some(function (h) { return h[0] === host; })) hostPos.push([host, host.style.position]);
      var p = api.add(host, html, 'fxspring-p ' + (cls || ''));
      if (!p) return null;
      p.style.setProperty('--fxd', Math.min(pieces.length * 45, 1400) + 'ms');
      p.style.setProperty('--fxs', (-(pieces.length * 0.77) % 5.4).toFixed(2) + 's');
      if (css) p.style.cssText += ';' + css;
      pieces.push(p); return p;
    }
    /* el 相对 host 的位置（host 的内边框为原点；不受滚动影响） */
    function rel(el, host) {
      var a = el.getBoundingClientRect(), b = host.getBoundingClientRect();
      return { x: a.left - b.left - host.clientLeft, y: a.top - b.top - host.clientTop, w: a.width, h: a.height, r: a.right - b.left - host.clientLeft, b: a.bottom - b.top - host.clientTop };
    }
    function box(p, x, y, w, h) { if (!p) return; p.style.left = x.toFixed(1) + 'px'; p.style.top = y.toFixed(1) + 'px'; if (w != null) p.style.width = w.toFixed(1) + 'px'; if (h != null) p.style.height = h.toFixed(1) + 'px'; }
    function radius(el) { return parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0; }
    function vis(el) { if (!el) return false; var b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; }
    function q(s) { return doc.querySelector(s); }
    function qa(s) { return Array.prototype.slice.call(doc.querySelectorAll(s)); }

    /* 一盏挂着的灯 */
    function hangLantern(host, w, cord, rich, cls) {
      var L = lanternSVG(w, cord, true, rich), p = put(host, L.html, 'fxspring-sway ' + (cls || ''), 'width:' + w + 'px;height:' + L.h.toFixed(1) + 'px');
      if (p) p.fxH = L.h;
      return p;
    }
    /* 一段红绳上挂几盏灯：p0、p1 是绳两端（相对 host），sag 下垂量 */
    function swag(host, list) {
      var rope = put(host, '', 'fxspring-rope'), ls = list.map(function (d) { return hangLantern(host, d.w, d.cord, d.rich); });
      return function (p0, p1, sag) {
        if (!rope) return;
        var show = !!p0; rope.style.display = show ? '' : 'none'; ls.forEach(function (l) { if (l) l.style.display = show ? '' : 'none'; });
        if (!show) return;
        var x0 = Math.min(p0[0], p1[0]) - 3, y0 = Math.min(p0[1], p1[1]) - 3, W = Math.abs(p1[0] - p0[0]) + 6, Hh = sag * 2 + Math.abs(p1[1] - p0[1]) + 8;
        var c = [(p0[0] + p1[0]) / 2, Math.max(p0[1], p1[1]) + sag * 2];
        rope.innerHTML = ropeSVG(W, Hh, [p0[0] - x0, p0[1] - y0], [c[0] - x0, c[1] - y0], [p1[0] - x0, p1[1] - y0]);
        box(rope, x0, y0, W, Hh);
        list.forEach(function (d, i) {
          var u = d.u, iu = 1 - u, x = iu * iu * p0[0] + 2 * u * iu * c[0] + u * u * p1[0], y = iu * iu * p0[1] + 2 * u * iu * c[1] + u * u * p1[1];
          box(ls[i], x - d.w / 2, y - 0.5);
        });
      };
    }
    /* 金边包角 */
    function corners(host, which, L) {
      var r = Math.max(8, radius(host)), S = r + L, out = [];
      which.forEach(function (k) {
        var sx = k[1] === 'r' ? -1 : 1, sy = k[0] === 'b' ? -1 : 1;
        var p = put(host, cornerSVG(r, L), 'fxspring-corner', 'width:' + S.toFixed(1) + 'px;height:' + S.toFixed(1) + 'px;' + (sx < 0 ? 'right' : 'left') + ':-' + host.clientLeft + 'px;' + (sy < 0 ? 'bottom' : 'top') + ':-' + host.clientTop + 'px');
        if (p) { p.querySelector('svg').style.transform = 'scale(' + sx + ',' + sy + ')'; p.querySelector('svg').style.transformOrigin = '50% 50%'; out.push(p); }
      });
      return out;
    }
    function rim(host) {
      var r = Math.max(10, radius(host));
      return put(host, '', 'fxspring-rim', 'left:' + (r * 0.8).toFixed(0) + 'px;right:' + (r * 0.8).toFixed(0) + 'px;top:' + (-host.clientTop) + 'px');
    }

    /* ── 12. 其它页面（非仪表盘）：轻轻点缀 ──
       标题后一朵祥云；顶部分段页签的当前项一颗星芒；头两三块面板金角或一线金光；主按钮一线金光。
       图表面板（大画布贴着面板上沿）只给顶边金线，不碰图表区。页内切页签时重新找目标。 */
    var pageP = [], pagePl = [], pageT = null, ptimer = 0, hostOk = typeof WeakMap === 'function' ? new WeakMap() : null;
    function isDash() { return !!(q('main .dsh-grid') || q('main .dsh-acct')); }
    /* 专业版终端：只留外壳上看得见的几件，主区里什么都不挂 / pro terminal: shell pieces only */
    function isPro() { return !!q('main .term-shell.pt'); }
    function inDemo(e) { return !!(e.closest && e.closest('.fx-piece, .sr-only, [role="dialog"]')); }
    function shown(e) { if (!e) return false; var b = e.getBoundingClientRect(); return b.width > 2 && b.height > 2 && getComputedStyle(e).visibility !== 'hidden'; }
    function pageY(e) { return e.getBoundingClientRect().top + (g.scrollY || 0); }
    function heavy(c) {
      var cb = c.getBoundingClientRect();
      return Array.prototype.some.call(c.querySelectorAll('canvas'), function (v) { var b = v.getBoundingClientRect(); return b.height > 200 && b.top - cb.top < 72; });
    }
    /* 宿主若是 static，挂饰会把它改成 relative：先确认里面没有依赖外层定位的绝对定位元素 */
    function canHost(c) {
      if (getComputedStyle(c).position !== 'static') return true;
      if (hostOk && hostOk.has(c)) return hostOk.get(c);
      var all = c.getElementsByTagName('*'), ok = all.length < 1500;
      for (var i = 0; ok && i < all.length; i++) {
        var s = getComputedStyle(all[i]).position;
        if (s === 'absolute' && all[i].offsetParent && !c.contains(all[i].offsetParent) && all[i].offsetWidth > 2 && all[i].offsetHeight > 2) ok = false;
      }
      if (hostOk) hostOk.set(c, ok);
      return ok;
    }
    function hasBg(cs) { return (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) || cs.backgroundImage !== 'none'; }
    /* 主区里最外层的「面板」：圆角 14–40、有底色、够大；不进列表项、按钮、演示条 */
    function findCards(main, n) {
      var out = [], lvl = [main];
      for (var d = 0; d < 7 && lvl.length && out.length < 12; d++) {
        var next = [];
        lvl.forEach(function (e) {
          for (var k = 0; k < e.children.length; k++) {
            var c = e.children[k];
            if (c.classList.contains('fx-piece') || inDemo(c)) continue;
            var b = c.getBoundingClientRect();
            if (b.width < 200 || b.height < 40) continue;
            var cs = getComputedStyle(c), r = parseFloat(cs.borderTopLeftRadius) || 0;
            if (b.height >= 90 && r >= 14 && r <= 40 && hasBg(cs) && cs.visibility !== 'hidden' && !/^(LI|BUTTON|TR|TD)$/.test(c.tagName) && !/absolute|fixed/.test(cs.position)) out.push(c);
            else next.push(c);
          }
        });
        lvl = next;
      }
      out.sort(function (a, b) { var ya = Math.round(pageY(a) / 24), yb = Math.round(pageY(b) / 24); return ya - yb || a.getBoundingClientRect().left - b.getBoundingClientRect().left; });
      return out.filter(canHost).slice(0, n);
    }
    function pageTargets() {
      var main = q('main'), ph = phone(), t = { cards: [], title: null, seg: null, segOn: null, btn: null };
      if (!main || isPro()) return t;
      t.cards = findCards(main, ph ? 2 : 3);
      var heavies = t.cards.filter(heavy);
      var inHeavy = function (e) { return heavies.some(function (c) { return c.contains(e); }); };
      var h1 = qa('main h1').filter(function (e) { return shown(e) && !inDemo(e) && canHost(e); })[0];
      /* 没有可见 h1 时，用首屏里字号够大的 h2（如竞技场的等级称号） */
      if (!h1) h1 = qa('main h2').filter(function (e) { return shown(e) && !inDemo(e) && !e.closest('.tile, article, aside') && pageY(e) < 420 && parseFloat(getComputedStyle(e).fontSize) >= 22 && canHost(e); })[0];
      t.title = h1 || null;
      var seg = qa('main .dsh-sgm, main .sgm').filter(function (e) { return shown(e) && !inDemo(e) && !inHeavy(e) && pageY(e) < 520; })[0];
      if (seg) { t.seg = seg; t.segOn = seg.querySelector('[aria-pressed="true"],[aria-selected="true"],button.on'); }
      t.btn = qa('main .dsh-btn.dsh-primary, main .btn-primary').filter(function (e) { return shown(e) && !inDemo(e) && !inHeavy(e); })[0] || null;
      t.heavy = heavies;
      return t;
    }
    function sameT(a, b) {
      if (!a || !b || a.cards.length !== b.cards.length) return false;
      for (var i = 0; i < a.cards.length; i++) if (a.cards[i] !== b.cards[i]) return false;
      return a.title === b.title && a.seg === b.seg && a.segOn === b.segOn && a.btn === b.btn;
    }
    function pput(host, html, cls, css) { var p = put(host, html, cls, css); if (p) pageP.push(p); return p; }
    function clearPage() {
      pageP.forEach(function (p) { p.remove(); var k = pieces.indexOf(p); if (k >= 0) pieces.splice(k, 1); });
      pageP = []; pagePl = [];
    }
    function buildPage(t) {
      var ph = phone(); pageT = t;
      /* 标题：最后一行字后面一朵祥云 */
      if (t.title) {
        var h1 = t.title, cw = Math.round(Math.max(22, Math.min(36, parseFloat(getComputedStyle(h1).fontSize) * 0.95))), cl = pput(h1, cloudSVG(), 'fxspring-cloud', 'width:' + cw + 'px;height:' + (cw / 2) + 'px');
        pagePl.push(function () {
          /* 只量真正看得见的字：最后一行最右边 */
          var last = null, tw = doc.createTreeWalker(h1, 4), n, rg = doc.createRange();
          while ((n = tw.nextNode())) {
            if (!n.nodeValue.trim() || (n.parentNode.closest && n.parentNode.closest('.fx-piece'))) continue;
            rg.selectNodeContents(n);
            Array.prototype.forEach.call(rg.getClientRects(), function (r) { if (r.width > 2 && r.height > 6 && (!last || r.bottom > last.bottom + 4 || (Math.abs(r.bottom - last.bottom) <= 4 && r.right > last.right))) last = r; });
          }
          if (!last || !cl) return;
          var hb = h1.getBoundingClientRect(), x = last.right - hb.left - h1.clientLeft + 10;
          cl.style.display = last.right + 10 + cw < g.innerWidth - 8 ? '' : 'none';
          box(cl, x, last.top - hb.top - h1.clientTop + last.height * 0.5 - cw * 0.3);
        });
      }
      /* 分段页签：当前项左上一颗星芒（挂在页签条上，跟着当前项走） */
      if (t.seg && t.segOn) {
        var seg = t.seg, on = t.segOn, st = pput(seg, starSVG(), '', 'width:15px;height:15px');
        /* 星芒中心正好落在胶囊左肩的弧线上 */
        pagePl.push(function () { var m = rel(on, seg), r0 = Math.min(radius(on), m.h / 2, m.w / 2), cx = Math.min(12, m.w * 0.18), d = Math.max(0, r0 - cx), ey = r0 - Math.sqrt(Math.max(0, r0 * r0 - d * d)); box(st, m.x + cx - 7.5, m.y + ey - 7.5); });
      }
      /* 面板：第一块上两角金边；第二块左上金角 + 顶边金线；第三块只有顶边金线。图表面板只给顶边金线 */
      var L = ph ? 22 : 30;
      t.cards.forEach(function (c, i) {
        var hv = t.heavy.indexOf(c) >= 0;
        if (hv) { var rm = rim(c); if (rm) pageP.push(rm); return; }
        if (i === 0) { corners(c, ph ? ['tl'] : ['tl', 'tr'], L).forEach(function (p) { pageP.push(p); }); return; }
        var r2 = rim(c); if (r2) pageP.push(r2);
        if (i === 1) corners(c, ['tl'], L).forEach(function (p) { pageP.push(p); });
      });
      /* 主按钮：顶边一线金光 + 右上一颗星芒（按钮本色不动） */
      if (t.btn) {
        pput(t.btn, '', 'fxspring-rim', 'left:22%;right:22%;top:0');
        pput(t.btn, starSVG(), '', 'width:13px;height:13px;right:10px;top:-6px');
      }
      pagePl.forEach(function (f) { try { f(); } catch (e) {} });
    }
    function refreshPage() {
      ptimer = 0; if (!alive) return;
      if (isPro() !== wasPro) { clear(); build(); return; }   /* 经典版 / 专业版终端切换：整套重新布置 */
      if (isDash()) return;
      var t = pageTargets(), lost = pageP.some(function (p) { return !p.isConnected; });
      if (lost || !sameT(t, pageT)) { clearPage(); buildPage(t); }
      else pagePl.forEach(function (f) { try { f(); } catch (e) {} });
    }
    function watchPage() {
      var main = q('main'); if (!main || !g.MutationObserver) return;
      var mo = new MutationObserver(function (recs) {
        if (ptimer) return;
        for (var i = 0; i < recs.length; i++) {
          var r = recs[i], tg = r.target;
          if (tg.closest && tg.closest('.fx-piece')) continue;
          if (r.type === 'childList') {
            var real = false, ns = Array.prototype.concat.call([], Array.prototype.slice.call(r.addedNodes), Array.prototype.slice.call(r.removedNodes));
            for (var j = 0; j < ns.length; j++) if (ns[j].nodeType === 1 && !(ns[j].classList && ns[j].classList.contains('fx-piece'))) { real = true; break; }
            if (!real) continue;
          }
          ptimer = g.setTimeout(refreshPage, 320); return;
        }
      });
      mo.observe(main, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-selected', 'hidden', 'class'] });
      observers.push(mo);
    }

    function build() {
      var ph = phone(); wasPhone = ph; wasPro = isPro();
      var header = api.header, brand = api.brand || (api.logo && api.logo.parentNode);
      /* 1. Logo 下的小灯（开场的灯就飞到这里） */
      /* 专业版终端从屏幕顶上就开始：Logo 灯和顶栏灯串会垂到终端工具栏上，只留头像上的金福 */
      if (api.logo && brand && !wasPro) {
        var lp = hangLantern(brand, 14, 3.5, false, 'fxspring-logo');
        placers.push(function () { var m = rel(api.logo, brand); box(lp, m.r - 10, m.b - 2); });
      }
      /* 2. 顶栏：Logo 与导航胶囊之间一段红绳挂三盏灯；导航右侧再挂一盏（手机：Logo 和右侧按钮之间挂两盏） */
      /* 顶栏本身是 sticky、可点穿的；灯挂在跟 Logo 一起滚走的那一行（.v2-brand-row）上 */
      var navCap = q('.v2-navcap'), topRight = q('.v2-top-r');
      header = q('.v2-brand-row') || header;
      if (header && brand && topRight && !wasPro) {
        if (!ph && vis(navCap)) {
          var sw1 = swag(header, [{ u: 0.22, w: 15, cord: 4 }, { u: 0.5, w: 20, cord: 6, rich: true }, { u: 0.78, w: 15, cord: 4 }]);
          var sw2 = swag(header, [{ u: 0.5, w: 16, cord: 5, rich: true }]);
          placers.push(function () {
            var b = rel(brand, header), n = rel(navCap, header), t = rel(topRight, header), tl = t.x;
            var gap1 = n.x - b.r;
            sw1(gap1 > 150 ? [b.r + 26, 3] : null, [n.x - 18, 3], 7);
            sw2(tl - n.r > 56 ? [n.r + 12, 3] : null, [tl - 12, 3], 6);
          });
        } else if (ph) {
          var sw3 = swag(header, [{ u: 0.3, w: 13, cord: 3 }, { u: 0.7, w: 15, cord: 5, rich: true }]);
          placers.push(function () {
            var b = rel(brand, header), t = rel(topRight, header);
            sw3(t.x - b.r > 50 ? [b.r + 10, 2] : null, [t.x - 8, 2], 5);
          });
        }
      }
      /* 3. 铃铛下的中国结、头像角上的金福 */
      if (api.bell && !isPro()) put(api.bell, knotSVG(), 'fxspring-sway', 'width:16px;height:34px;left:50%;margin-left:-8px;top:calc(100% - 6px)');
      if (api.avatar) put(api.avatar, sealSVG(), 'fxspring-seal', 'width:19px;height:19px;right:-4px;bottom:-4px');
      /* 4. 通知条两端的祥云（桌面，页边够宽时） */
      var hint = q('main .dsh-hints');
      if (hint && !ph && hint.parentNode && hint.getBoundingClientRect().height > 8) {
        var hp = hint.parentNode, c1 = put(hp, cloudSVG(), 'fxspring-cloud', 'width:30px;height:15px'), c2 = put(hp, cloudSVG(), 'fxspring-cloud', 'width:30px;height:15px');
        if (c2) c2.querySelector('svg').style.transform = 'scaleX(-1)';
        placers.push(function () {
          var m = rel(hint, hp), left = hint.getBoundingClientRect().left, ok = left >= 36;
          [c1, c2].forEach(function (c) { if (c) c.style.display = ok ? '' : 'none'; });
          box(c1, m.x - 33, m.y + m.h / 2 - 7.5); box(c2, m.r + 3, m.y + m.h / 2 - 7.5);
        });
      }
      /* 5. 账户区中间的留白：从通知条下沿垂下三盏大宫灯（桌面，留白够宽时） */
      var acct = q('main .dsh-acct'), al = q('main .dsh-acct-l'), ar = q('main .dsh-acct-r');
      if (acct && al && ar && !ph) {
        var big = [{ w: 30, cord: 18, dx: -62 }, { w: 40, cord: 40, dx: 0 }, { w: 28, cord: 26, dx: 60 }];
        var bl = big.map(function (d) { return hangLantern(acct, d.w, d.cord, true); });
        placers.push(function () {
          var a = rel(al, acct), r = rel(ar, acct), gap = r.x - a.r, cx = a.r + gap * 0.5, ok = gap >= 260;
          bl.forEach(function (p, i) { if (!p) return; p.style.display = ok ? '' : 'none'; box(p, cx + big[i].dx - big[i].w / 2, -acct.clientTop - 2); });
        });
      } else if (acct && ph) {
        corners(acct, ['tl', 'tr'], 26);
      }
      /* 6. 品种条：选中的那块包一个金角 + 一颗星芒 */
      var rail = q('main .dsh-rail');
      if (rail) {
        var chipCorner = null, chipStar = null, onChip = null;
        var placeChip = function () {
          var on = rail.querySelector('.dsh-chip[aria-pressed="true"]') || rail.querySelector('.dsh-chip');
          if (!on || on === onChip) return;
          onChip = on;
          [chipCorner, chipStar].forEach(function (p) { if (p) { p.remove(); var k = pieces.indexOf(p); if (k >= 0) pieces.splice(k, 1); } });
          chipCorner = corners(on, ['tl'], 30)[0] || null;
          chipStar = put(on, starSVG(), '', 'width:12px;height:12px;left:3px;top:3px');
        };
        placers.push(placeChip);
        var mo = new MutationObserver(placeChip); mo.observe(rail, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
        observers.push(mo);
      }
      /* 7. 大卡片：上两角金边包角；桌面在左上角外侧的页边挂一个中国结 */
      var hero = q('main .dsh-hero');
      if (hero && !ph && radius(hero) > 4) {
        corners(hero, ['tl', 'tr'], 46);
        var hk = put(hero, knotSVG(), 'fxspring-sway', 'width:16px;height:34px');
        placers.push(function () { var ok = hero.getBoundingClientRect().left >= 34; if (hk) { hk.style.display = ok ? '' : 'none'; box(hk, -hero.clientLeft - 26, 20); } });
      }
      var sig = q('main .dsh-hero-sig');
      if (sig && ph) corners(sig, ['tl', 'tr'], 30);
      /* 8. 下单按钮：顶边一线金光 + 右上角一颗星芒（按钮本色不动） */
      var btn = q('main .dsh-hero-sig .dsh-primary');
      if (btn) {
        put(btn, '', 'fxspring-rim', 'left:22%;right:22%;top:0');
        put(btn, starSVG(), '', 'width:14px;height:14px;right:10px;top:-6px');
      }
      /* 9. 下半页四块面板：顶边一线暖金；面板之间的缝里挂小灯 */
      var tiles = qa('main .dsh-grid > .dsh-tile');
      tiles.forEach(function (t) { rim(t); });
      if (!ph) {
        tiles.forEach(function (t) { corners(t, ['tl'], 30); });
      }
      var grid = q('main .dsh-grid');
      if (grid && !ph && tiles.length > 1) {
        var gl = [hangLantern(grid, 14, 12, false), hangLantern(grid, 14, 12, false)];
        placers.push(function () {
          var rows = [], k = 0;
          for (var i = 0; i + 1 < tiles.length; i++) {
            var a = rel(tiles[i], grid), b = rel(tiles[i + 1], grid);
            if (Math.abs(a.y - b.y) < 2 && b.x - a.r >= 12 && b.x - a.r <= 40) rows.push([(a.r + b.x) / 2, a.y]);
          }
          gl.forEach(function (p, j) { if (!p) return; var r = rows[j]; p.style.display = r ? '' : 'none'; if (r) box(p, r[0] - 7, r[1] - 16); });
        });
      }
      /* 10. 手机底栏：顶边一线金光、两颗星芒、当前页图标旁一盏小灯；搜索圆钮角上一枚金福 */
      var tabbar = q('.lg-tabbar-inner');
      if (tabbar && vis(tabbar)) {
        var tbs = [put(tabbar, '', 'fxspring-rim', 'left:18%;right:18%;top:0'), put(tabbar, starSVG(), '', 'width:11px;height:11px;left:22%;top:-5px'), put(tabbar, starSVG(), '', 'width:9px;height:9px;left:71%;top:-4px')];
        /* 底栏滚动收起成小圆钮时，这几件先藏起来 */
        var placeBar = function () { var wide = tabbar.getBoundingClientRect().width > 150; tbs.forEach(function (p) { if (p) p.style.visibility = wide ? '' : 'hidden'; }); };
        placers.push(placeBar); tabbar.addEventListener('transitionend', placeBar); unbind.push(function () { tabbar.removeEventListener('transitionend', placeBar); });
        var tab = null;
        for (var k2 = 0; k2 < api.tabs.length; k2++) if (api.tabs[k2].classList.contains('on') || api.tabs[k2].getAttribute('aria-current')) { tab = api.tabs[k2]; break; }
        tab = tab || api.tabs[0];
        if (tab) {
          var tl2 = hangLantern(tab, 11, 4, false);
          var placeTab = function () { var ic = tab.querySelector('svg'), m = ic ? rel(ic, tab) : null; if (m && m.w) box(tl2, m.r - 3, m.y - 6); };
          placers.push(placeTab);
          /* 底栏滚动时会收起（图标位置在动画里变），动画结束后再对一次 */
          tabbar.addEventListener('transitionend', placeTab); unbind.push(function () { tabbar.removeEventListener('transitionend', placeTab); });
        }
        var fab = q('.v2-sfab');
        if (fab && vis(fab)) put(fab, sealSVG(), 'fxspring-seal', 'width:18px;height:18px;right:-2px;top:-3px');
      }
      /* 11. 页脚：回纹金带，两端祥云，下面一串灯 */
      if (api.footer) {
        var fw = api.footer.getBoundingClientRect().width || g.innerWidth, n = fw < 520 ? 4 : fw < 900 ? 7 : 11;
        var html = '<i class="fxspring-band">' + bandSVG() + '</i>';
        for (var i = 0; i < n; i++) {
          var x = ((i + 0.5) / n) * 80 + 10, cord = [2, 5, 3, 6, 2.5, 4.5][i % 6], rich = i === (n >> 1);
          var l = lanternSVG(rich ? 15 : 11, cord, true, rich);
          html += '<span class="fxspring-fl fxspring-sway" style="left:' + x.toFixed(2) + '%;width:' + l.w + 'px;margin-left:-' + (l.w / 2) + 'px;height:' + l.h.toFixed(1) + 'px;--fxs:-' + (i * 0.83).toFixed(2) + 's">' + l.html + '</span>';
        }
        html += '<span class="fxspring-cl" style="left:calc(9% - 34px)">' + cloudSVG() + '</span><span class="fxspring-cl" style="left:calc(91% + 4px)"><span style="display:block;transform:scaleX(-1)">' + cloudSVG() + '</span></span>';
        put(api.footer, html, 'fxspring-foot', '');
      }
      if (!isDash()) { buildPage(pageTargets()); watchPage(); }
      layout();
      /* 出场：开场里会一直藏着（fxspring-hold），没开场就两帧后依次出现 */
      root.classList.add('fxspring-pre');
      g.requestAnimationFrame(function () { g.requestAnimationFrame(function () { root.classList.remove('fxspring-pre'); }); });
    }
    function layout() { placers.concat(pagePl).forEach(function (f) { try { f(); } catch (e) {} }); }
    function clear() {
      observers.forEach(function (o) { o.disconnect(); }); observers = [];
      unbind.forEach(function (f) { f(); }); unbind = [];
      pieces.forEach(function (p) { p.remove(); }); pieces = []; placers = [];
      if (ptimer) g.clearTimeout(ptimer); ptimer = 0; pageP = []; pagePl = []; pageT = null;
    }
    var observers = [], unbind = [], raf = 0;
    function onResize() {
      if (!alive || raf) return;
      raf = g.requestAnimationFrame(function () {
        raf = 0; if (!alive) return;
        if (phone() !== wasPhone) { clear(); build(); }   /* 跨过手机/桌面断点：整套重新布置 */
        else layout();
      });
    }
    build();
    var ro = g.ResizeObserver ? new g.ResizeObserver(onResize) : null;
    if (ro) [doc.body, q('main'), q('header.v2-top'), q('main .dsh-acct'), q('.lg-tabbar-inner')].concat(api.tabs).forEach(function (e) { if (e) ro.observe(e); });
    g.addEventListener('resize', onResize);
    /* 字体加载完以后位置会微调 */
    if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(function () { if (alive) layout(); });
    return function () {
      alive = false; if (raf) g.cancelAnimationFrame(raf);
      if (ro) ro.disconnect(); g.removeEventListener('resize', onResize);
      clear(); root.classList.remove('fxspring-pre');
      hostPos.forEach(function (h) { h[0].style.position = h[1]; }); hostPos = [];
      removeStyle();
    };
  }

  /* ───────────────────────── 2D 灯笼（常驻场景和兜底开场用） ───────────────────────── */
  function drawLantern2D(c, x, y, R, light, halo) {
    var ry = R * 0.86;
    if (halo) {
      var hg = c.createRadialGradient(x, y + R * 0.1, 0, x, y + R * 0.1, R * 3.2);
      hg.addColorStop(0, 'rgba(255,120,50,' + (0.42 * light) + ')'); hg.addColorStop(0.35, 'rgba(255,80,30,' + (0.12 * light) + ')'); hg.addColorStop(1, 'rgba(255,60,20,0)');
      c.fillStyle = hg; c.fillRect(x - R * 3.2, y - R * 3.1, R * 6.4, R * 6.4);
    }
    /* 流苏 */
    var tg = c.createLinearGradient(0, y + ry, 0, y + ry + R * 1.0);
    tg.addColorStop(0, 'rgba(210,40,40,0.95)'); tg.addColorStop(1, 'rgba(110,8,16,0)');
    c.fillStyle = tg; c.beginPath(); c.moveTo(x - R * 0.06, y + ry + R * 0.12); c.lineTo(x + R * 0.06, y + ry + R * 0.12); c.lineTo(x + R * 0.17, y + ry + R * 0.95); c.lineTo(x - R * 0.17, y + ry + R * 0.95); c.fill();
    /* 绸身 */
    var bg = c.createRadialGradient(x - R * 0.05, y + R * 0.12, 0, x, y + R * 0.05, R * 1.08);
    bg.addColorStop(0, 'rgb(255,226,160)'); bg.addColorStop(0.22, 'rgb(255,150,70)'); bg.addColorStop(0.5, 'rgb(225,50,28)'); bg.addColorStop(0.8, 'rgb(150,12,22)'); bg.addColorStop(1, 'rgb(70,4,10)');
    c.fillStyle = bg; c.beginPath(); c.ellipse(x, y, R, ry, 0, 0, Math.PI * 2); c.fill();
    c.strokeStyle = 'rgba(70,4,12,0.35)'; c.lineWidth = Math.max(0.5, R * 0.035);
    [0.38, 0.72].forEach(function (k) { c.beginPath(); c.ellipse(x, y, R * k, ry, 0, 0, Math.PI * 2); c.stroke(); });
    c.beginPath(); c.moveTo(x, y - ry); c.lineTo(x, y + ry); c.stroke();
    var sh = c.createRadialGradient(x - R * 0.42, y - ry * 0.4, 0, x - R * 0.42, y - ry * 0.4, R * 0.4);
    sh.addColorStop(0, 'rgba(255,240,210,0.22)'); sh.addColorStop(1, 'rgba(255,240,210,0)');
    c.fillStyle = sh; c.fillRect(x - R, y - ry, R, ry);
    /* 金色灯头、灯底 */
    var gg = c.createLinearGradient(x - R * 0.46, 0, x + R * 0.46, 0);
    gg.addColorStop(0, '#5e3e12'); gg.addColorStop(0.3, '#ffe4a0'); gg.addColorStop(0.55, '#d4a046'); gg.addColorStop(1, '#3e2808');
    c.fillStyle = gg;
    c.fillRect(x - R * 0.46, y - ry - R * 0.1, R * 0.92, R * 0.18);
    c.fillRect(x - R * 0.46, y + ry - R * 0.08, R * 0.92, R * 0.18);
  }

  /* ───────────────────────── 常驻场景 ───────────────────────── */
  function ambient(ctx) {
    var cv = ctx.canvas, c = cv.getContext('2d'), W = ctx.w, H = ctx.h, D = ctx.dpr;
    /* 静态的暖色底雾放到 canvas 的 CSS 背景里，零开销 */
    cv.style.background = 'radial-gradient(60% 38% at 0% 100%, rgba(120,14,18,.16), rgba(120,14,18,0) 70%),'
      + 'radial-gradient(55% 34% at 100% 100%, rgba(120,14,18,.13), rgba(120,14,18,0) 70%),'
      + 'radial-gradient(40% 30% at 50% 110%, rgba(170,90,30,.07), rgba(170,90,30,0) 70%)';
    /* 预渲染一盏灯（清晰 + 远处柔焦两种） */
    var SR = 40, sp = doc.createElement('canvas'), spb = doc.createElement('canvas');
    sp.width = sp.height = spb.width = spb.height = SR * 7;
    drawLantern2D(sp.getContext('2d'), SR * 3.5, SR * 3.2, SR, 1, false);
    var bc = spb.getContext('2d');
    if ('filter' in bc) { bc.filter = 'blur(' + (SR * 0.09).toFixed(1) + 'px)'; bc.drawImage(sp, 0, 0); bc.filter = 'none'; } else bc.drawImage(sp, 0, 0);
    var glow = doc.createElement('canvas'); glow.width = glow.height = 128;
    var gc = glow.getContext('2d'), gr = gc.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,140,60,0.9)'); gr.addColorStop(0.25, 'rgba(255,90,35,0.32)'); gr.addColorStop(0.6, 'rgba(220,50,20,0.07)'); gr.addColorStop(1, 'rgba(200,40,20,0)');
    gc.fillStyle = gr; gc.fillRect(0, 0, 128, 128);
    var dot = doc.createElement('canvas'); dot.width = dot.height = 32;
    var dc = dot.getContext('2d'), dg = dc.createRadialGradient(16, 16, 0, 16, 16, 16);
    dg.addColorStop(0, 'rgba(255,236,190,1)'); dg.addColorStop(0.25, 'rgba(255,200,120,0.55)'); dg.addColorStop(1, 'rgba(255,180,90,0)');
    dc.fillStyle = dg; dc.fillRect(0, 0, 32, 32);

    var R = rng(20270206), lan = [], motes = [];
    function build() {
      lan = []; motes = [];
      var phone = W < 760, nL = phone ? 5 : 9, nM = phone ? 20 : 42;
      for (var i = 0; i < nL; i++) {
        var side = i % 2 ? 1 : 0, far = R();
        /* 主要放在页边；第五、六盏放在中间很远很小，透过玻璃看到一点光 */
        var x = (i === 4 || i === 5) && !phone ? mix(0.3, 0.7, R()) : side ? mix(0.88, 0.985, R()) : mix(0.015, 0.12, R());
        var mid = (i === 4 || i === 5) && !phone;
        lan.push({ x: x * W, y: R() * H * 1.1, r: mid ? mix(4, 6, far) : mix(phone ? 6 : 8, phone ? 11 : 17, far), a: mid ? 0.4 : mix(0.5, 0.78, far),
          v: mix(3.2, 7.5, far) * (mid ? 0.6 : 1), ph: R() * 6.28, sw: mix(0.08, 0.14, R()), amp: mix(4, 10, R()), blur: mid || far < 0.45, s: R() });
      }
      for (var j = 0; j < nM; j++) motes.push({ x: R() * W, y: R() * H, r: mix(0.5, 1.5, R()), v: mix(2, 7, R()), ph: R() * 6.28, a: mix(0.12, 0.42, R()), dr: mix(-3, 3, R()) });
    }
    build();
    var t = 0, last = 0, acc = 0, raf = 0, stopped = false;
    function frame(dt) {
      t += dt;
      c.setTransform(D, 0, 0, D, 0, 0);
      c.clearRect(0, 0, W, H);
      for (var i = 0; i < lan.length; i++) {
        var L = lan[i];
        L.y -= L.v * dt; if (L.y < -L.r * 4) { L.y = H + L.r * 4 + R() * 60; }
        var x = L.x + Math.sin(t * L.sw + L.ph) * L.amp, y = L.y;
        var fl = 0.86 + 0.07 * Math.sin(t * 2.3 + L.ph) + 0.05 * Math.sin(t * 5.1 + L.ph * 2) + 0.03 * Math.sin(t * 9.7 + L.s * 9);
        /* 出入屏幕时淡入淡出 */
        var edge = sstep(-L.r * 3, H * 0.12, y) * (1 - sstep(H * 0.86, H + L.r * 3, y));
        var al = L.a * edge;
        if (al < 0.004) continue;
        c.globalCompositeOperation = 'lighter';
        c.globalAlpha = al * 0.55 * fl;
        var gs = L.r * 7.5; c.drawImage(glow, x - gs / 2, y - gs / 2 + L.r * 0.1, gs, gs);
        c.globalCompositeOperation = 'source-over';
        c.globalAlpha = al * (0.82 + 0.18 * fl);
        var k = L.r / SR, s = SR * 7 * k;
        var rot = Math.sin(t * L.sw * 1.7 + L.ph) * 0.05;
        c.save(); c.translate(x, y - L.r * 0.86); c.rotate(rot); c.translate(-x, -(y - L.r * 0.86));
        c.drawImage(L.blur ? spb : sp, x - SR * 3.5 * k, y - SR * 3.2 * k, s, s);
        c.restore();
      }
      c.globalCompositeOperation = 'lighter';
      for (var j = 0; j < motes.length; j++) {
        var m = motes[j];
        m.y -= m.v * dt; m.x += (m.dr + Math.sin(t * 0.3 + m.ph) * 2) * dt;
        if (m.y < -4) { m.y = H + 4; m.x = R() * W; }
        if (m.x < -4) m.x = W + 4; else if (m.x > W + 4) m.x = -4;
        var tw = 0.55 + 0.45 * Math.sin(t * (0.8 + m.r) + m.ph);
        c.globalAlpha = m.a * tw * (0.35 + 0.65 * sstep(H * 0.05, H * 0.9, m.y));
        var ds = m.r * 5; c.drawImage(dot, m.x - ds / 2, m.y - ds / 2, ds, ds);
      }
      c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
    }
    function loop(now) {
      if (stopped) return;
      pace.next();
      if ((g.LQ && g.LQ.busy && g.LQ.busy())) { last = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
      acc += dt;
      if (acc < 1 / 31) return;          /* 30 fps 就够了 */
      frame(acc); acc = 0;
    }
    ctx.resize(function (m) { W = m.w; H = m.h; D = m.dpr; build(); frame(0); });
    var pace = pacer(loop);
    if (ctx.calm) { frame(0); }
    else {
      frame(0);
      pace.next();
    }
    function vis() { last = 0; }
    doc.addEventListener('visibilitychange', vis);
    return function () { stopped = true; pace.stop(); doc.removeEventListener('visibilitychange', vis); cv.style.background = ''; };
  }

  /* ───────────────────────── 开场（WebGL2） ───────────────────────── */
  /* 「福」的笔顺与笔画中线（以 0–1 的字框计，楷体），用来生成「笔走到哪里、哪里亮起」的时间场 */
  var FU = [
    { p: [[.28, .165], [.335, .20], [.385, .245]], w: 1.2 },
    { p: [[.11, .40], [.25, .375], [.385, .345], [.33, .44], [.25, .55], [.165, .665]], w: 1.05 },
    { p: [[.30, .50], [.30, .67], [.30, .84]], w: 1 },
    { p: [[.36, .51], [.40, .545], [.428, .59]], w: 1.1 },
    { p: [[.515, .215], [.64, .197], [.765, .18]], w: 1 },
    { p: [[.52, .295], [.53, .36], [.54, .425]], w: 1 },
    { p: [[.53, .30], [.65, .29], [.755, .28], [.745, .345], [.735, .41]], w: 1 },
    { p: [[.55, .405], [.65, .398], [.735, .392]], w: 0.95 },
    { p: [[.478, .495], [.49, .64], [.50, .79]], w: 1 },
    { p: [[.48, .495], [.64, .485], [.79, .478], [.787, .65], [.78, .825]], w: 1 },
    { p: [[.52, .62], [.63, .61], [.745, .60]], w: 0.95 },
    { p: [[.635, .505], [.635, .62], [.635, .735]], w: 0.95 },
    { p: [[.505, .735], [.63, .727], [.76, .72]], w: 1 }
  ];
  function strokeLen(p) { var s = 0; for (var i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return s; }
  function strokeAt(p, a) {
    var total = strokeLen(p), want = a * total;
    for (var i = 1; i < p.length; i++) {
      var l = Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
      if (want <= l || i === p.length - 1) { var u = l ? clamp(want / l, 0, 1) : 0; return [mix(p[i - 1][0], p[i][0], u), mix(p[i - 1][1], p[i][1], u)]; }
      want -= l;
    }
    return p[p.length - 1];
  }
  /* 笔速：起笔顿一下、中段快、收笔慢 */
  function brushEase(t) { return eInOutS(t) * 0.82 + t * 0.18; }
  var FU_T = (function () {
    var gap = 0.045, lens = FU.map(function (s) { return strokeLen(s.p) + 0.05; }), tot = lens.reduce(function (a, b) { return a + b; }, 0) + gap * (FU.length - 1);
    var t = 0, out = [];
    for (var i = 0; i < FU.length; i++) { var d = lens[i] / tot; out.push([t, t + d]); t += d + gap / tot; }
    return out;
  })();

  var VS_FULL = '#version 300 es\nconst vec2 P[3]=vec2[3](vec2(-1,-1),vec2(3,-1),vec2(-1,3));out vec2 vUv;void main(){vec2 p=P[gl_VertexID];vUv=p*.5+.5;gl_Position=vec4(p,0,1);}';
  var NOISE = 'float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}'
    + 'float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x),f.y);}';

  /* 天空：极深的夜色、向下渐暖；雾随灯光被照亮（体积光的近似）；稀疏的星 */
  var FS_BG = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform vec2 uRes;uniform float uT,uSky;uniform vec4 uL[14];uniform int uN;\n' + NOISE
    + 'float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<4;i++){s+=a*vn(p);p=p*2.03+vec2(1.7,9.2);a*=.5;}return s;}'
    + 'void main(){vec2 px=vec2(vUv.x,1.-vUv.y)*uRes;float y=1.-vUv.y;'
    + 'vec3 c=mix(vec3(.004,.004,.012),vec3(.010,.006,.014),smoothstep(0.,.55,y));c=mix(c,vec3(.026,.007,.009),smoothstep(.55,1.2,y));'
    + 'vec2 q=px/uRes.y;float h1=fbm(q*vec2(1.5,2.4)+vec2(uT*.02,uT*.05));float h2=fbm(q*3.6+vec2(-uT*.03,uT*.08)+h1*1.3);'
    + 'float haze=smoothstep(.3,.95,h1*.75+h2*.45);'
    + 'c+=vec3(.016,.005,.006)*haze*smoothstep(.35,1.,y);'
    /* 星 */
    + 'vec2 cell=floor(px/34.);vec2 r=vec2(h21(cell),h21(cell+7.1));vec2 sp=(cell+.15+r*.7)*34.;float d=length(px-sp);'
    + 'float on=step(.88,h21(cell+3.3));float tw=.55+.45*sin(uT*(1.3+2.*r.x)+r.y*30.);'
    + 'c+=vec3(.85,.82,1.)*on*tw*exp(-d*d*1.1)*(1.-smoothstep(.15,.7,y))*(.25+.5*r.y);'
    /* 灯照亮的雾 */
    + 'vec3 L=vec3(0);for(int i=0;i<14;i++){if(i>=uN)break;vec4 l=uL[i];vec2 dd=(px-l.xy)/l.z;float r2=dot(dd,dd);'
    + 'L+=l.w*(exp(-r2*.22)*(.35+1.1*haze)+.10/(1.+r2*.5));}'
    + 'c+=L*vec3(1.,.30,.08)*.075;'
    + 'o=vec4(c*uSky,uSky);}';

  /* 宫灯：每盏一个四边形，片元里画出椭球绸身（由内透光，边缘因为绸更「厚」而更暗更艳）、竹骨、金色灯头灯底、金珠、流苏；
     模糊量 = 景深。输出预乘 alpha：绸身遮挡、光晕叠加。 */
  var VS_LAN = '#version 300 es\nlayout(location=0) in vec2 aC;layout(location=1) in vec4 aA;layout(location=2) in vec4 aB;layout(location=3) in vec4 aD;'
    + 'uniform vec2 uRes;out vec2 vL;flat out vec4 vB;flat out vec4 vD;'
    + 'void main(){vec2 l=mix(vec2(-1.9,-1.85),vec2(1.9,2.15),aC*.5+.5);vL=l;vB=aB;vD=aD;'
    + 'float c=cos(aA.w),s=sin(aA.w);vec2 r=l-vec2(0.,-1.05);r=vec2(c*r.x-s*r.y,s*r.x+c*r.y)+vec2(0.,-1.05);'
    + 'vec2 p=aA.xy+r*aA.z;gl_Position=vec4(p.x/uRes.x*2.-1.,1.-p.y/uRes.y*2.,0,1);}';
  var FS_LAN = '#version 300 es\nprecision highp float;in vec2 vL;flat in vec4 vB;flat in vec4 vD;out vec4 o;uniform float uT;\n' + NOISE
    + 'float sdBox(vec2 p,vec2 b,float r){vec2 q=abs(p)-b+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}'
    + 'vec4 over(vec4 t,vec4 b){return t+b*(1.-t.a);}'
    + 'vec3 ramp(float x){vec3 c=mix(vec3(.16,.004,.010),vec3(.88,.05,.03),smoothstep(0.,.55,x));c=mix(c,vec3(1.55,.36,.08),smoothstep(.62,1.3,x));c=mix(c,vec3(2.9,1.45,.52),smoothstep(1.25,2.2,x));return c;}'
    + 'void main(){vec2 p=vL;float L=vB.x,blur=vB.y,A=vB.z,sw=vB.w;float seed=vD.x,spin=vD.y,fl=vD.z;'
    + 'float aa=fwidth(p.x)*.8+blur;const float RY=.86;'
    + 'vec4 acc=vec4(0);'
    /* 流苏：金珠、金箍、丝线 */
    + 'float ty=max(p.y-.9,0.);float sx=p.x-sw*ty*ty*1.6;'
    + 'float t=(p.y-1.17)/.72;float hw=.05+.11*clamp(t,0.,1.);float endv=1.-.10*vn(vec2(sx*55.,seed*9.));'
    + 'float tasA=smoothstep(aa,-aa,abs(sx)-hw)*smoothstep(-.02,.02,t)*smoothstep(endv+aa*2.,endv-.04-aa,t);'
    + 'float thr=.55+.45*sin(sx/max(hw,.01)*15.7+seed*3.);'
    + 'vec3 tasC=vec3(.62,.035,.045)*(.55+.45*thr*(1.-blur*4.))*(1.-.55*t)+vec3(.9,.25,.08)*L*fl*.35*(1.-t);'
    + 'acc=over(vec4(tasC,1.)*tasA,acc);'
    + 'float bandA=smoothstep(aa,-aa,sdBox(vec2(p.x-sw*.07,p.y-1.12),vec2(.065,.04),.015));'
    + 'vec3 gold=vec3(1.,.72,.34);'
    + 'acc=over(vec4(gold*(.35+.65*L)*(.6+.5*smoothstep(.06,-.04,p.x-sw*.07)),1.)*bandA,acc);'
    + 'vec2 bp=p-vec2(sw*.02,1.01);float beadA=smoothstep(aa,-aa,length(bp)-.07);'
    + 'vec3 bn=normalize(vec3(bp/.07,sqrt(max(1.-dot(bp,bp)/.0049,0.))));'
    + 'acc=over(vec4(gold*(.25+.6*max(dot(bn,normalize(vec3(-.5,-.6,.6))),0.))*(.4+.6*L)+vec3(1.4,1.1,.7)*pow(max(dot(bn,normalize(vec3(-.4,-.6,.7))),0.),18.)*.8,1.)*beadA,acc);'
    /* 绸身 */
    + 'vec2 e2=vec2(p.x,p.y/RY);float e=length(e2);float bodyA=smoothstep(aa,-aa,(e-1.)*.9);'
    + 'float nz=sqrt(max(1.-e*e,0.));vec3 n=normalize(vec3(p.x,p.y/RY*.92,nz+1e-3));'
    + 'vec2 q=p-vec2(0.,.12);float core=exp(-dot(q,q)*mix(10.,2.6,L));'
    + 'float inner=L*fl*(.42+1.18*core);float tr=exp(-.40*(1./max(nz,.17)-1.));float I=inner*tr;'
    + 'vec3 col=ramp(I)*smoothstep(-.02,.28,I);'
    + 'col+=vec3(.10,.004,.008)*(.3+.7*nz);'
    /* 竹骨：最近的经线在这一高度的屏幕位置 */
    + 'float sy=sqrt(max(1.-(p.y/RY)*(p.y/RY),1e-4));float N=10./3.14159;'
    + 'float lon=asin(clamp(p.x/sy,-1.,1.));float k=floor((lon+spin)*N)+.5;float lr=k/N-spin;'
    + 'float rib=0.;for(int j=-1;j<=1;j++){float l2=lr+float(j)/N;if(abs(l2)<1.5707){float xr=sy*sin(l2);rib=max(rib,1.-smoothstep(.010,.022+aa*1.3,abs(p.x-xr)));}}'
    + 'col*=1.-.5*rib*smoothstep(0.,.25,I);col+=vec3(.12,.02,.01)*rib*(1.-smoothstep(0.,.2,I));'
    /* 腰线：上下两道细的横向缝线 */
    + 'float seam=1.-smoothstep(.006,.016+aa,abs(abs(p.y)-.58));col*=1.-.32*seam*smoothstep(0.,.25,I);'
    + 'col*=.93+.07*vn(p*vec2(46.,12.)+seed*13.);'
    + 'vec3 h=normalize(normalize(vec3(-.55,-.75,.55))+vec3(0,0,1));col+=vec3(1.,.78,.55)*pow(max(dot(n,h),0.),26.)*.30;'
    + 'col+=vec3(1.,.55,.2)*pow(1.-nz,3.5)*.26*(.25+L);'
    + 'acc=over(vec4(col,1.)*bodyA*.985,acc);'
    /* 金色灯头/灯底：圆柱形金属，带两道凹槽和一条高光；被灯照亮的那一侧更暖 */
    + 'for(int j=0;j<2;j++){float sg=j==0?-1.:1.;vec2 cp=vec2(p.x,(p.y-sg*.835)*sg);'
    + 'float dCap=sdBox(cp,vec2(.47,.085),.03);float capA=smoothstep(aa,-aa,dCap);'
    + 'float u=p.x/.47;float cyl=sqrt(max(1.-u*u,0.));'
    + 'float gr=1.-.45*(1.-smoothstep(.006,.014+aa,abs(cp.y-.02)))-.35*(1.-smoothstep(.006,.014+aa,abs(cp.y+.045)));'
    + 'vec3 cc=gold*(.10+.85*pow(cyl,1.6))*gr*(.30+.70*L);'
    + 'cc+=vec3(1.6,1.25,.85)*pow(max(1.-abs(u+.34)/.16,0.),2.)*(.45+.55*L)*gr;'
    + 'cc+=vec3(1.,.42,.12)*L*fl*smoothstep(.07,-.09,cp.y)*.55;'
    + 'acc=over(vec4(cc,1.)*capA,acc);}'
    /* 顶上的小金环 */
    + 'float ring=abs(length(p-vec2(0.,-1.0))-.055)-.016;acc=over(vec4(gold*(.5+.5*L),1.)*smoothstep(aa,-aa,ring),acc);'
    /* 光晕 */
    + 'float ed=length(vec2(p.x,(p.y-.08)/.92));'
    + 'float win=smoothstep(1.9,1.25,abs(p.x))*smoothstep(2.15,1.45,p.y)*smoothstep(-1.85,-1.2,p.y);'
    + 'acc.rgb+=vec3(1.,.34,.09)*L*fl*(.28*exp(-max(ed-.92,0.)*3.2)+.06*exp(-max(ed-.9,0.)*1.6))*win*(1.-acc.a*.55);'
    + 'o=acc*A;}';

  /* 烟花：每个粒子一根拖尾，位置按阻力 + 重力的解析解算出来，CPU 不用模拟 */
  var VS_FW = '#version 300 es\nlayout(location=0) in vec2 aC;layout(location=1) in vec4 aP;layout(location=2) in vec4 aQ;layout(location=3) in vec4 aK;'
    + 'uniform vec2 uRes;uniform float uT;out vec2 vU;out float vLen;out float vW;out float vB;out vec3 vCol;'
    + 'vec2 pos(float t){float k=aK.x;float e=(1.-exp(-k*t))/k;return aP.xy+aP.zw*e+vec2(0.,aK.y/k*(t-e));}'
    + 'void main(){float t=uT-aQ.x;float life=aQ.w;float kind=aQ.y;vec2 hd,tl;float b=0.;vec3 col=vec3(1.,.8,.5);float w=aK.w;'
    + 'gl_Position=vec4(3.,3.,0.,1.);vU=vec2(0);vLen=0.;vW=1.;vB=0.;vCol=col;'
    + 'if(t<0.||t>life)return;'
    + 'if(kind<1.5){hd=pos(t);tl=pos(max(t-aK.z,0.));float x=t/life;'
    + 'b=(exp(-t*7.)*2.2+pow(1.-x,1.5)*1.25)*(.5+.95*fract(aQ.z*7.31))*(kind>.5?.8:1.);'
    + 'float tw=fract(sin(aQ.z*91.7+floor(uT*22.)*13.1)*4375.5);b*=mix(1.,step(.42,tw)*1.7,smoothstep(.4,.7,x)*(kind>.5?.45:1.));'
    + 'col=mix(vec3(1.,.93,.78),vec3(1.,.64,.24),smoothstep(0.,.3,x));col=mix(col,vec3(.85,.27,.06),smoothstep(.55,1.,x));'
    + '}else if(kind<2.5){float u=t/life;hd=mix(aP.xy,aP.zw,1.-pow(1.-u,2.2));tl=mix(aP.xy,aP.zw,1.-pow(1.-max(u-.16,0.),2.2));'
    + 'hd.x+=sin(t*31.+aQ.z)*.5;b=(.75+.25*sin(t*70.+aQ.z))*(1.-u*.3)*smoothstep(0.,.08,u);col=vec3(1.,.74,.38);'
    + '}else{hd=aP.xy;tl=aP.xy;b=exp(-t*9.)*.75;col=vec3(1.,.72,.42);}'
    + 'vec2 d=hd-tl;float len=length(d);vec2 dir=len>.001?d/len:vec2(1.,0.);vec2 nr=vec2(-dir.y,dir.x);'
    + 'vec2 p=mix(tl-dir*w,hd+dir*w,aC.x)+nr*aC.y*w;'
    + 'vU=vec2(aC.x*(len+2.*w)-w,aC.y*w);vLen=len;vW=w;vB=b*aK.z*0.+b;vCol=col;'
    + 'gl_Position=vec4(p.x/uRes.x*2.-1.,1.-p.y/uRes.y*2.,0,1);}';
  var FS_FW = '#version 300 es\nprecision highp float;in vec2 vU;in float vLen;in float vW;in float vB;in vec3 vCol;out vec4 o;'
    + 'void main(){float al=clamp(vU.x,0.,vLen);float d=length(vec2(vU.x-al,vU.y));float s=vW*.42;float core=exp(-d*d/(2.*s*s))*smoothstep(vW,vW*.55,d);'
    + 'float f=vLen>.001?mix(.03,1.,pow(al/vLen,1.8)):1.;float hd=vLen>.001?exp(-pow(vLen-al,2.)/(vW*vW*1.5)):0.;o=vec4(vCol*vB*core*(f+hd*.9),0.);}';

  /* 点精灵：0 火星、1 焦外光斑、2 星芒、3 金尘 */
  var VS_PT = '#version 300 es\nlayout(location=0) in vec4 aP;layout(location=1) in float aK;uniform vec2 uRes;uniform float uDpr,uMax;out float vK;out float vB;'
    + 'void main(){vK=aK;vB=aP.w;gl_PointSize=min(aP.z*uDpr,uMax);gl_Position=vec4(aP.x/uRes.x*2.-1.,1.-aP.y/uRes.y*2.,0,1);}';
  var FS_PT = '#version 300 es\nprecision highp float;in float vK;in float vB;out vec4 o;'
    + 'void main(){vec2 c=gl_PointCoord*2.-1.;float r=length(c);vec3 col;float k=floor(vK);float hue=fract(vK);'
    + 'if(k<.5){col=vec3(1.,.74,.38)*exp(-r*r*6.)+vec3(1.,.95,.85)*exp(-r*r*30.)*.8;}'
    + 'else if(k<1.5){float disc=smoothstep(1.,.88,r);float rim=smoothstep(.62,.93,r)*disc;col=mix(vec3(1.,.28,.10),vec3(1.,.70,.34),hue)*(disc*.7+rim*.3);}'
    + 'else if(k<2.5){float a=exp(-abs(c.x)*16.)*exp(-abs(c.y)*2.2)+exp(-abs(c.y)*16.)*exp(-abs(c.x)*2.2);col=vec3(1.,.86,.6)*(a*.9+exp(-r*r*28.)*1.6+exp(-r*r*4.)*.25);}'
    + 'else{col=vec3(1.,.8,.48)*exp(-r*r*5.);}'
    + 'o=vec4(col*vB,0.);}';

  /* 「福」：R 清晰字形、G 模糊字形（用来求金箔的凹凸法线）、B 笔到达的时间；以及祝词 */
  var VS_Q = '#version 300 es\nlayout(location=0) in vec2 aC;uniform vec4 uRect;uniform vec2 uRes;out vec2 vUv;'
    + 'void main(){vUv=aC*.5+.5;vec2 p=uRect.xy+vUv*uRect.zw;gl_Position=vec4(p.x/uRes.x*2.-1.,1.-p.y/uRes.y*2.,0,1);}';
  var FS_GLYPH = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uTx;uniform float uP,uGold,uSweep,uA,uT,uWD,uPulse;\n' + NOISE
    + 'void main(){vec4 tx=texture(uTex,vUv);float a=tx.r,gb=tx.g,tr=tx.b;'
    + 'float rev=clamp((uP-tr)/.012,0.,1.);float age=max(uP-tr,0.)*uWD;'
    /* 光写的「墨」：刚写过的地方最亮，随后沉成暖金 */
    + 'vec3 ink=vec3(1.,.60,.24)*1.05+vec3(2.6,1.85,1.15)*exp(-age*2.4);'
    /* 金箔：模糊字形的梯度当作凸起，叠一点箔纸的皱 */
    + 'vec2 e=uTx*2.;float gx=texture(uTex,vUv+vec2(e.x,0)).g-texture(uTex,vUv-vec2(e.x,0)).g;float gy=texture(uTex,vUv+vec2(0,e.y)).g-texture(uTex,vUv-vec2(0,e.y)).g;'
    + 'vec2 cr=vec2(vn(vUv*150.),vn(vUv*150.+17.))-.5;vec2 cr2=vec2(vn(vUv*48.+3.),vn(vUv*48.+9.))-.5;'
    + 'vec3 n=normalize(vec3(-vec2(gx,gy)*5.5+cr*.30+cr2*.22,1.));'
    + 'float up=dot(n,normalize(vec3(-.45,-.8,.55)));'
    + 'vec3 env=mix(vec3(.30,.15,.05),vec3(1.5,1.22,.82),smoothstep(.25,.95,up));env+=vec3(.55,.08,.03)*smoothstep(.2,.9,n.x)*.6;'
    + 'float fl=vn(vUv*210.);float band=(vUv.x*.8+vUv.y*.5)-uSweep;float spec=exp(-band*band/.0035)*(1.3+.9*smoothstep(.3,.9,up));'
    + 'vec3 goldc=vec3(1.,.79,.44)*env*(.82+.3*fl)+vec3(1.,.9,.72)*spec*(.55+.6*fl);'
    + 'goldc*=.62+.38*smoothstep(.08,.55,gb);'
    + 'vec3 col=mix(ink,goldc,uGold)*a*rev;'
    + 'float rv=clamp((uP-tr+.03)/.04,0.,1.);vec3 halo=vec3(1.,.48,.14)*gb*rv*(.30*(1.-uGold)+.06);'
    + 'float pr=length(vUv-.5);halo+=vec3(1.,.55,.2)*uPulse*(exp(-pr*5.5)*.55+exp(-pr*14.)*.5)*smoothstep(.5,.25,pr);'
    + 'o=vec4((col+halo)*uA,a*rev*uGold*.9*uA);}';
  var FS_TEXT = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform float uP,uA,uSweep;'
    + 'void main(){float a=texture(uTex,vUv).a;float rev=smoothstep(uP,uP-.18,vUv.x*.85+.075);'
    + 'vec3 c=mix(vec3(1.25,1.02,.70),vec3(.95,.62,.28),smoothstep(.15,.95,vUv.y));'
    + 'float b=vUv.x*.9+vUv.y*.25-uSweep;c+=vec3(1.,.9,.7)*exp(-b*b/.004)*.9;'
    + 'o=vec4(c*a*rev*uA,a*rev*uA*.85);}';

  /* 后期：亮部提取 → 两级模糊（泛光）→ 合成：天空 + 场景 + 泛光，ACES 色调映射、暗角、胶片颗粒 */
  var FS_BRIGHT = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uTx;'
    + 'vec3 bp(vec3 c){float l=max(c.r,max(c.g,c.b));float k=max(l-.55,0.);k=k*k/(k+.35);return c*k/max(l,1e-4);}'
    + 'void main(){vec3 s=bp(texture(uTex,vUv+uTx*vec2(-1,-1)).rgb)+bp(texture(uTex,vUv+uTx*vec2(1,-1)).rgb)+bp(texture(uTex,vUv+uTx*vec2(-1,1)).rgb)+bp(texture(uTex,vUv+uTx*vec2(1,1)).rgb);o=vec4(s*.0625,1.);}';
  var FS_BLUR = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uDir;'
    + 'void main(){vec3 c=texture(uTex,vUv).rgb*.2270;c+=(texture(uTex,vUv+uDir*1.3846).rgb+texture(uTex,vUv-uDir*1.3846).rgb)*.3162;'
    + 'c+=(texture(uTex,vUv+uDir*3.2308).rgb+texture(uTex,vUv-uDir*3.2308).rgb)*.0703;o=vec4(c,1.);}';
  var FS_DOWN = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uTex;uniform vec2 uTx;'
    + 'void main(){o=vec4((texture(uTex,vUv+uTx*vec2(-1,-1)).rgb+texture(uTex,vUv+uTx*vec2(1,-1)).rgb+texture(uTex,vUv+uTx*vec2(-1,1)).rgb+texture(uTex,vUv+uTx*vec2(1,1)).rgb)*.25,1.);}';
  var FS_COMP = '#version 300 es\nprecision highp float;in vec2 vUv;out vec4 o;uniform sampler2D uScene,uBg,uB1,uB2;uniform float uT,uAsp,uFade;'
    + 'float h(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}'
    + 'vec3 aces(vec3 x){return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);}'
    + 'void main(){vec4 s=texture(uScene,vUv);vec4 b=texture(uBg,vUv);'
    + 'vec3 c=s.rgb+b.rgb*(1.-s.a);float a=s.a+b.a*(1.-s.a);'
    + 'c+=texture(uB1,vUv).rgb*2.2+texture(uB2,vUv).rgb*3.4;'
    + 'vec2 v=(vUv-.5)*vec2(uAsp,1.);c*=mix(1.,smoothstep(1.15,.25,length(v)),.45);'
    + 'c=aces(c*1.08);c=pow(c,vec3(.98,1.,1.04));'
    + 'c+=(h(gl_FragCoord.xy+fract(uT*7.3)*91.)-.5)*.022*a;'
    + 'o=vec4(max(c,0.)*uFade,clamp(a,0.,1.)*uFade);}';

  function intro(ctx) {
    var cv = ctx.canvas, W = ctx.w, H = ctx.h, D = ctx.dpr;
    var gl = null;
    try { gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
    if (!gl) return intro2D(ctx);
    var phone = W < 760, RND = rng(1688);
    doc.documentElement.classList.add('fxspring-hold');
    var BW = cv.width, BH = cv.height;
    var dead = false, raf = 0, last = 0, T = 0, stopAt = 0, doneCalled = false;

    /* 着色器 */
    /* Windows 上编译着色器要好几百毫秒：用 KHR_parallel_shader_compile 在后台编，编好之前时间轴不走（页面这时正好在变暗） */
    var PAR = gl.getExtension('KHR_parallel_shader_compile'), shaders = {}, progs = [], ready = false;
    function sh(type, src) {
      if (shaders[src]) return shaders[src];
      var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); shaders[src] = s; return s;
    }
    function prog(vs, fs) {
      var p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
      var cache = {}; p.u = function (n) { if (!(n in cache)) cache[n] = gl.getUniformLocation(p, n); return cache[n]; };
      progs.push(p);
      return p;
    }
    function checkReady() {
      if (PAR) for (var i = 0; i < progs.length; i++) if (!gl.getProgramParameter(progs[i], PAR.COMPLETION_STATUS_KHR)) return false;
      progs.forEach(function (p) { if (!gl.getProgramParameter(p, gl.LINK_STATUS)) console.warn('[fx-spring]', gl.getProgramInfoLog(p)); });
      return true;
    }
    var P_BG = prog(VS_FULL, FS_BG), P_LAN = prog(VS_LAN, FS_LAN), P_FW = prog(VS_FW, FS_FW), P_PT = prog(VS_PT, FS_PT),
      P_GL = prog(VS_Q, FS_GLYPH), P_TX = prog(VS_Q, FS_TEXT), P_BR = prog(VS_FULL, FS_BRIGHT), P_BL = prog(VS_FULL, FS_BLUR),
      P_DN = prog(VS_FULL, FS_DOWN), P_CO = prog(VS_FULL, FS_COMP);

    /* 渲染目标 */
    var hdr = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    function target(w, h, ldr) {
      w = Math.max(1, w | 0); h = Math.max(1, h | 0);
      var f16 = hdr && !ldr, tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, f16 ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, f16 ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (f16 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) { hdr = false; gl.deleteFramebuffer(fb); gl.deleteTexture(tex); return target(w, h, ldr); }
      return { fb: fb, tex: tex, w: w, h: h };
    }
    var RT_S = target(BW, BH), RT_BG = target(BW / 2, BH / 2), RT_Q = target(BW / 4, BH / 4, 1), RT_Q2 = target(BW / 4, BH / 4, 1), RT_E = target(BW / 8, BH / 8, 1), RT_E2 = target(BW / 8, BH / 8, 1);

    /* 几何 */
    var vaoQuad = gl.createVertexArray(), bufQuad = gl.createBuffer();
    var QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    gl.bindVertexArray(vaoQuad); gl.bindBuffer(gl.ARRAY_BUFFER, bufQuad); gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    var vaoFull = gl.createVertexArray();

    /* ── 构图 ── */
    var S = phone ? Math.min(W * 0.64, H * 0.34) : Math.min(W * 0.32, H * 0.45);
    var GX = W / 2, GY = H * (phone ? 0.38 : 0.40);
    var pushK = 0.05;

    /* 宫灯：x, y（0–1）、深度 z（0 近 → 1 远）、半径 R（px，按 1440×900 的感觉）、点亮时刻 */
    var LAN_D = [
      [0.17, 0.30, 0.86, 15, 0.55], [0.84, 0.22, 0.88, 13, 0.78], [0.66, 0.12, 0.92, 11, 0.98], [0.33, 0.09, 0.94, 10, 1.10],
      [0.93, 0.56, 0.86, 13, 1.22], [0.05, 0.64, 0.9, 11, 1.32], [0.45, 0.86, 0.9, 10, 1.42],
      [0.24, 0.53, 0.5, 40, 0.34], [0.775, 0.42, 0.5, 46, 0.62], [0.115, 0.19, 0.55, 28, 0.86], [0.885, 0.80, 0.52, 33, 1.02],
      [0.055, 0.98, 0.08, 118, 0.22], [0.975, 0.10, 0.12, 100, 0.48]
    ];
    var LAN_P = [
      [0.16, 0.14, 0.88, 10, 0.55], [0.86, 0.10, 0.9, 9, 0.78], [0.62, 0.05, 0.93, 8, 0.98], [0.90, 0.64, 0.88, 9, 1.22], [0.10, 0.70, 0.9, 8, 1.32],
      [0.22, 0.66, 0.5, 30, 0.34], [0.80, 0.25, 0.52, 26, 0.62], [0.76, 0.86, 0.5, 34, 1.02],
      [0.02, 0.99, 0.08, 78, 0.22], [1.02, 0.02, 0.12, 66, 0.48]
    ];
    var sc = phone ? 1 : Math.min(W / 1440, H / 900) * 1.0 + 0.0;
    sc = phone ? 1 : clamp(Math.min(W / 1440, H / 900), 0.75, 1.5);
    var lans = (phone ? LAN_P : LAN_D).map(function (d, i) {
      var r = RND();
      return { x0: d[0] * W, y0: d[1] * H, z: d[2], R: d[3] * (phone ? 1 : sc) * (d[2] > 0.4 && d[2] < 0.6 ? 1.15 : 1), ig: d[4], seed: r, spin0: r * 6.28, spinV: (r > 0.5 ? 1 : -1) * mix(0.12, 0.3, RND()),
        rise: d[2] < 0.3 ? 34 : d[2] < 0.7 ? 15 : 5.5, dx: mix(4, 12, RND()), dph: RND() * 6.28,
        a: 0, av: 0, s: 0, sv: 0, x: 0, y: 0, Rn: 0, L: 0, A: 0, fl: 1, blur: 0 };
    });
    lans.sort(function (a, b) { return b.z - a.z; });
    /* 飞向 Logo 的那盏：左边在焦平面上的中景灯 */
    var flyer = null;
    lans.forEach(function (l) { if (l.z > 0.4 && l.z < 0.6 && (!flyer || l.x0 < flyer.x0)) flyer = l; });
    var FLY0 = 3.82, FLY1 = 4.56, END = 4.86;
    var fly = null;

    /* 烟花 */
    var BURSTS = phone
      ? [[1.12, 0.30, 0.16, 0, 0.17], [1.55, 0.72, 0.12, 1, 0.20], [2.05, 0.50, 0.07, 0, 0.13], [2.6, 0.20, 0.56, 1, 0.13], [3.0, 0.82, 0.55, 0, 0.12]]
      : [[1.12, 0.29, 0.22, 0, 0.21], [1.55, 0.74, 0.16, 1, 0.25], [2.05, 0.52, 0.075, 0, 0.16], [2.55, 0.15, 0.42, 1, 0.17], [2.92, 0.87, 0.36, 0, 0.15], [3.35, 0.40, 0.12, 2, 0.12]];
    var FW = [];
    BURSTS.forEach(function (b, bi) {
      var t0 = b[0], cx = b[1] * W, cy = b[2] * H, kind = b[3], rad = b[4] * H;
      var n = (phone ? 80 : 150) * (kind === 2 ? 0.7 : 1) | 0;
      var k = kind === 1 ? 1.25 : 2.3, grav = kind === 1 ? 0.24 * H : 0.11 * H, life = kind === 1 ? 2.3 : kind === 2 ? 1.5 : 1.65, trail = kind === 1 ? 0.24 : 0.11;
      for (var i = 0; i < n; i++) {
        var u = RND() * 2 - 1, ph = RND() * 6.2832, sr = Math.sqrt(1 - u * u);
        var dx = sr * Math.cos(ph), dy = sr * Math.sin(ph) * 0.96 - 0.04;
        var sp = rad * k * mix(0.86, 1.04, RND());
        FW.push(cx, cy, dx * sp, dy * sp, t0 + RND() * 0.03, kind === 2 ? 0 : kind, RND() * 100, life * mix(0.8, 1.08, RND()), k, grav, trail * mix(0.7, 1.15, RND()), kind === 1 ? 0.95 : kind === 2 ? 1.0 : 1.25);
      }
      /* 升空的那一道 */
      var launch = 0.6;
      FW.push(cx + mix(-0.04, 0.04, RND()) * W, H * 1.04, cx, cy, t0 - launch, 2, RND() * 100, launch, 1, 0, 0.08, 1.15);
      /* 绽开瞬间的一团闪光 */
      FW.push(cx, cy, 0, 0, t0, 3, 0, 0.6, 1, 0, 0, rad * 0.55);
    });
    var FWN = FW.length / 12;
    var vaoFW = gl.createVertexArray(), bufFW = gl.createBuffer();
    gl.bindVertexArray(vaoFW);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufQuad);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufFW); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(FW), gl.STATIC_DRAW);
    for (var ai = 0; ai < 3; ai++) { gl.enableVertexAttribArray(1 + ai); gl.vertexAttribPointer(1 + ai, 4, gl.FLOAT, false, 48, ai * 16); gl.vertexAttribDivisor(1 + ai, 1); }
    /* 烟花四边形的 x 是 0→1（尾→头） */
    var bufQuad01 = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bufQuad01); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    /* 宫灯实例缓冲 */
    var LN = lans.length + 1, lanData = new Float32Array(LN * 12), lanData2 = new Float32Array(LN * 12);
    function lanVao(buf) {
      var v = gl.createVertexArray(); gl.bindVertexArray(v);
      gl.bindBuffer(gl.ARRAY_BUFFER, bufQuad); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, LN * 48, gl.DYNAMIC_DRAW);
      for (var a = 0; a < 3; a++) { gl.enableVertexAttribArray(1 + a); gl.vertexAttribPointer(1 + a, 4, gl.FLOAT, false, 48, a * 16); gl.vertexAttribDivisor(1 + a, 1); }
      return v;
    }
    var bufL = gl.createBuffer(), bufL2 = gl.createBuffer(), vaoL = lanVao(bufL), vaoL2 = lanVao(bufL2);

    /* 点精灵缓冲（后景光斑 + 前景火星） */
    var PMAX = 900, ptData = new Float32Array(PMAX * 5), ptN = 0;
    var vaoP = gl.createVertexArray(), bufP = gl.createBuffer();
    gl.bindVertexArray(vaoP); gl.bindBuffer(gl.ARRAY_BUFFER, bufP); gl.bufferData(gl.ARRAY_BUFFER, ptData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 16);
    gl.bindVertexArray(null);
    var ptRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE), PT_MAX = ptRange ? ptRange[1] : 64;

    /* 远处焦外光斑（城里的灯）与近处飘过的金尘 */
    var bokeh = [], motes = [], sparks = [];
    for (var bi2 = 0; bi2 < (phone ? 9 : 16); bi2++) bokeh.push({ x: RND() * W, y: mix(0.45, 1.05, RND()) * H, s: mix(10, phone ? 28 : 40, Math.pow(RND(), 1.6)), b: mix(0.035, 0.09, RND()), hue: RND(), v: mix(3, 9, RND()), ph: RND() * 6.28 });
    for (var mi = 0; mi < (phone ? 18 : 34); mi++) motes.push({ x: RND() * W, y: RND() * H, s: mix(2, 5, RND()), b: mix(0.25, 0.7, RND()), v: mix(6, 20, RND()), ph: RND() * 6.28, big: RND() < 0.18 });

    function spark(x, y, vx, vy, life, size, b, kind, grav) { if (sparks.length < 520) sparks.push({ x: x, y: y, vx: vx, vy: vy, t: 0, life: life, s: size, b: b, k: kind || 0, g: grav == null ? 40 : grav }); }

    /* ── 字形纹理 ── */
    var GS = Math.min(1024, Math.round(S * D)) | 0;
    function canvas2(w, h) { var c = doc.createElement('canvas'); c.width = w; c.height = h; return c; }
    var cA = canvas2(GS, GS), xA = cA.getContext('2d', { willReadFrequently: true });
    xA.fillStyle = '#fff'; xA.font = Math.round(GS * 0.88) + 'px ' + KAI; xA.textAlign = 'center'; xA.textBaseline = 'middle';
    xA.fillText('福', GS / 2, GS / 2);
    var cB = canvas2(GS, GS), xB = cB.getContext('2d', { willReadFrequently: true });
    if ('filter' in xB) { xB.filter = 'blur(' + Math.max(1.5, GS * 0.011).toFixed(1) + 'px)'; xB.drawImage(cA, 0, 0); xB.filter = 'none'; }
    else { for (var bb = 0; bb < 9; bb++) { xB.globalAlpha = 0.2; xB.drawImage(cA, (bb % 3 - 1) * 2, ((bb / 3 | 0) - 1) * 2); } }
    var cT = canvas2(GS, GS), xT = cT.getContext('2d', { willReadFrequently: true });
    xT.fillStyle = '#fff'; xT.fillRect(0, 0, GS, GS); xT.globalCompositeOperation = 'darken';
    FU.forEach(function (st, si) {
      var t0 = FU_T[si][0], t1 = FU_T[si][1], steps = 220, rad = GS * 0.062 * st.w;
      for (var i = 0; i <= steps; i++) {
        var tau = i / steps, pt = strokeAt(st.p, brushEase(tau));
        var v = Math.round(255 * mix(t0, t1, tau) * 0.97);
        xT.fillStyle = 'rgb(' + v + ',' + v + ',' + v + ')';
        xT.beginPath(); xT.arc(pt[0] * GS, pt[1] * GS, rad * (0.92 + 0.12 * Math.sin(tau * 3.14)), 0, 6.2832); xT.fill();
      }
    });
    var dA = xA.getImageData(0, 0, GS, GS).data, dB = xB.getImageData(0, 0, GS, GS).data, dT = xT.getImageData(0, 0, GS, GS).data;
    var pix = new Uint8Array(GS * GS * 4);
    for (var pi = 0; pi < GS * GS; pi++) { pix[pi * 4] = dA[pi * 4 + 3]; pix[pi * 4 + 1] = dB[pi * 4 + 3]; pix[pi * 4 + 2] = dT[pi * 4]; pix[pi * 4 + 3] = 255; }
    function texFrom(data, w, h, isCanvas) {
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      if (isCanvas) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }
    var TEX_G = texFrom(pix, GS, GS, false);

    /* 祝词：一行「新春快乐」+ 一行小字，两侧细金线 */
    var fs1 = Math.round(clamp(S * 0.105, 22, 46)), fs2 = Math.round(clamp(S * 0.034, 11, 14));
    var TW = Math.round(Math.min(W * 0.9, S * 1.5)), TH = Math.round(fs1 * 1.7 + fs2 * 2.6);
    function textCanvas(drawFn) {
      var c = canvas2(Math.round(TW * D), Math.round(TH * D)), x = c.getContext('2d');
      x.scale(D, D); x.fillStyle = '#fff'; x.strokeStyle = '#fff'; x.textBaseline = 'alphabetic'; drawFn(x); return c;
    }
    function spaced(x, str, cx, y, sp) {
      var ws = str.split('').map(function (ch) { return x.measureText(ch).width; });
      var tot = ws.reduce(function (a, b) { return a + b; }, 0) + sp * (str.length - 1), px = cx - tot / 2;
      for (var i = 0; i < str.length; i++) { x.fillText(str[i], px, y); px += ws[i] + sp; }
      return tot;
    }
    var line1Y = fs1 * 1.05, line2Y = fs1 * 1.05 + fs2 * 2.2;
    /* 祝词来自 ctx.text（已按语言翻好）。中日文逐字加字距；其它语言正常排、字体换成西文衬线；放不下就缩字号。
       The greeting comes from ctx.text. CJK gets per-character tracking; other scripts are set normally in a Latin
       serif. Shrinks to fit so long Thai / Vietnamese / English lines never overflow at 375 px. */
    var TXT = ctx.text || {}, T1 = String(TXT.title || '').trim(), T2 = String(TXT.sub || '').trim();
    function cjk(str) { return /^[\s\u00b7\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef0-9·.]*$/.test(str); }
    function fitLine(x, str, size, weight, track, maxW) {
      var isC = cjk(str), fam = isC ? SERIF : LATIN, fs = size;
      for (var k = 0; k < 24; k++) {
        x.font = weight + ' ' + fs + 'px ' + fam;
        var wd = isC ? str.split('').reduce(function (a, ch) { return a + x.measureText(ch).width; }, 0) + fs * track * (str.length - 1) : x.measureText(str).width;
        if (wd <= maxW || fs <= 9) return { fs: fs, isC: isC, w: wd };
        fs = Math.max(9, Math.floor(fs * Math.min(0.95, maxW / wd)));
      }
      return { fs: fs, isC: isC, w: maxW };
    }
    function drawLine(x, str, y, m, track) {
      if (m.isC) return spaced(x, str, TW / 2, y, m.fs * track);
      x.textAlign = 'center'; x.fillText(str, TW / 2, y); x.textAlign = 'left'; return m.w;
    }
    var cG1 = textCanvas(function (x) { var m = fitLine(x, T1, fs1, 500, 0.42, TW * 0.96); drawLine(x, T1, line1Y, m, 0.42); });
    var cG2 = textCanvas(function (x) {
      x.globalAlpha = 0.62;
      var m2 = fitLine(x, T2, fs2, 400, 0.55, TW * 0.96 - fs2 * 9.2);
      var tw = T2 ? drawLine(x, T2, line2Y, m2, 0.55) : 0;
      var y = line2Y - fs2 * 0.36, gap = fs2 * 1.2, len = fs2 * 3.4;
      if (T2) [[-1], [1]].forEach(function (s) {
        var x0 = TW / 2 + s[0] * (tw / 2 + gap), x1 = x0 + s[0] * len, gr = x.createLinearGradient(x0, 0, x1, 0);
        gr.addColorStop(0, 'rgba(255,255,255,.9)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
        x.fillStyle = gr; x.fillRect(Math.min(x0, x1), y, len, Math.max(0.6, 1 / D));
      });
    });
    var TEX_T1 = texFrom(cG1, 0, 0, true), TEX_T2 = texFrom(cG2, 0, 0, true);
    var TX_X = GX - TW / 2, TX_Y = GY + S * 0.5 + (phone ? 4 : 6);

    /* 「福」写字时笔尖的位置 */
    function brushTip(p) {
      for (var i = 0; i < FU.length; i++) {
        var a = FU_T[i];
        if (p >= a[0] && p <= a[1]) { var tau = (p - a[0]) / (a[1] - a[0]), q = strokeAt(FU[i].p, brushEase(tau)); return { x: GX + (q[0] - 0.5) * S, y: GY + (q[1] - 0.5) * S, w: FU[i].w }; }
      }
      return null;
    }

    /* 时间线 */
    var WR0 = 1.32, WRD = 1.62;               /* 写字 */
    function skyA(t) { return 0.95 * eOut3(t / 0.7) - (t > 3.8 ? 0.6 * eInOutS((t - 3.8) / 0.85) : 0); }

    /* ── 每帧：更新 ── */
    var lastTip = null, flashDone = false, frameNo = 0, Ls = new Float32Array(56);
    function update(dt) {
      var t = T;
      var push = 1 + pushK * eInOutS(t / 5);
      for (var i = 0; i < lans.length; i++) {
        var l = lans[i];
        /* 风 → 灯身的摆（弹簧）→ 流苏的摆（滞后的第二个弹簧） */
        var wind = 0.035 * Math.sin(t * 0.9 + l.seed * 9) + 0.02 * Math.sin(t * 2.3 + l.seed * 4);
        var acc = -9 * l.a - 2.2 * l.av + wind * 9; l.av += acc * dt; l.a += l.av * dt;
        var sacc = -14 * l.s - 3.0 * l.sv - l.av * 7 + wind * 4; l.sv += sacc * dt; l.s += l.sv * dt;
        var x = l.x0 + Math.sin(t * 0.32 + l.dph) * l.dx, y = l.y0 - l.rise * t;
        var par = 1 + (push - 1) * (1.6 - l.z);
        x = W / 2 + (x - W / 2) * par; y = H / 2 + (y - H / 2) * par;
        var R = l.R * par;
        var tl = t - l.ig, L = tl > 0 ? eOut3(tl / 0.6) : 0;
        if (tl > 0 && tl < 0.6) L *= 1 + 0.4 * Math.exp(-tl * 7) * Math.sin(tl * 46);
        var fl = 0.9 + 0.045 * Math.sin(t * 11.3 + l.seed * 40) + 0.035 * Math.sin(t * 23.7 + l.seed * 17) + 0.025 * Math.sin(t * 5.3 + l.seed * 3);
        var A = sstep(l.ig - 0.75, l.ig - 0.05, t);
        var blurPx = l.z < 0.3 ? 15 * (phone ? 0.7 : 1) : l.z > 0.8 ? 2.0 : 0;
        l.x = x; l.y = y; l.Rn = R; l.L = L; l.fl = fl; l.A = A; l.blur = blurPx / Math.max(R, 1); l.rot = l.a; l.sw = l.s * 0.9 + l.a * 0.4;
      }
      /* 飞向 Logo */
      if (flyer && t >= FLY0) {
        if (!fly) {
          if (ctx.reveal) ctx.reveal();
          var an = ctx.anchors(), tgt = null, el = doc.querySelector('.fxspring-logo');
          if (el && el.offsetParent) { var b = el.offsetParent.getBoundingClientRect(); if (el.offsetWidth) tgt = { x: b.left + el.offsetLeft + el.offsetWidth / 2, y: b.top + el.offsetTop + 3.5 + 1.5 + 0.43 * 14 * 0.88, r: 14 * 0.43 }; }
          if (!tgt && an.logo) tgt = { x: an.logo.x + an.logo.w * 0.4, y: an.logo.y + an.logo.h * 0.5 + 12, r: 5 };
          if (!tgt) tgt = { x: W * 0.06, y: 40, r: 5 };
          var p0 = { x: flyer.x, y: flyer.y };
          fly = { p0: p0, p1: { x: p0.x + (tgt.x - p0.x) * 0.1, y: p0.y - H * 0.22 }, p2: { x: tgt.x + W * 0.12, y: tgt.y + H * 0.10 }, p3: tgt, R0: flyer.Rn, L0: flyer.L };
        }
        var u = eInOut3((t - FLY0) / (FLY1 - FLY0)), iu = 1 - u;
        var fx = iu * iu * iu * fly.p0.x + 3 * iu * iu * u * fly.p1.x + 3 * iu * u * u * fly.p2.x + u * u * u * fly.p3.x;
        var fy = iu * iu * iu * fly.p0.y + 3 * iu * iu * u * fly.p1.y + 3 * iu * u * u * fly.p2.y + u * u * u * fly.p3.y;
        var vx = fx - flyer.x;
        flyer.x = fx; flyer.y = fy; flyer.Rn = fly.R0 * Math.pow(fly.p3.r / fly.R0, eInOutS(u));
        flyer.rot = clamp(-vx * 0.02, -0.35, 0.35) + flyer.a; flyer.L = fly.L0 * (1 + 0.25 * Math.sin(u * 3.14)); flyer.blur = 0;
        flyer.A = t > FLY1 ? 1 - sstep(FLY1 + 0.05, FLY1 + 0.26, t) : 1;
        if (t < FLY1) for (var k = 0; k < (phone ? 3 : 6); k++) spark(fx + (RND() - 0.5) * flyer.Rn, fy + (RND() - 0.2) * flyer.Rn, (RND() - 0.5) * 30, (RND() - 0.5) * 30 + 10, mix(0.5, 1.1, RND()), mix(1.2, 2.6, RND()), mix(0.8, 1.6, RND()), 0, 30);
        if (t >= FLY1 && !flashDone) {
          flashDone = true; doc.documentElement.classList.remove('fxspring-hold');
          spark(fly.p3.x, fly.p3.y, 0, 0, 0.55, 64, 1.5, 2, 0);
          for (var k2 = 0; k2 < 18; k2++) { var an2 = RND() * 6.28, sp = mix(30, 90, RND()); spark(fly.p3.x, fly.p3.y, Math.cos(an2) * sp, Math.sin(an2) * sp, mix(0.4, 0.8, RND()), mix(1.2, 2.2, RND()), 1.4, 0, 20); }
        }
      }
      /* 笔尖：亮点 + 洒下的金屑 */
      var wp = (t - WR0) / WRD, tip = wp >= 0 && wp <= 1 ? brushTip(wp) : null;
      if (tip) {
        var n = phone ? 3 : 6;
        for (var j = 0; j < n; j++) {
          var ox = lastTip ? mix(lastTip.x, tip.x, j / n) : tip.x, oy = lastTip ? mix(lastTip.y, tip.y, j / n) : tip.y;
          spark(ox + (RND() - 0.5) * S * 0.03, oy + (RND() - 0.5) * S * 0.03, (RND() - 0.5) * 50, (RND() - 0.75) * 40, mix(0.4, 1.2, RND()), mix(1.0, 2.6, RND()), mix(0.9, 1.8, RND()), 0, 70);
        }
      }
      lastTip = tip;
      /* 火星的物理：阻力、重力、一点点上升的热气流 */
      for (var s2 = sparks.length - 1; s2 >= 0; s2--) {
        var p = sparks[s2]; p.t += dt;
        if (p.t > p.life) { sparks.splice(s2, 1); continue; }
        var dr = Math.exp(-2.4 * dt); p.vx *= dr; p.vy = p.vy * dr + p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      }
      for (var m = 0; m < motes.length; m++) { var mo = motes[m]; mo.y -= mo.v * dt; mo.x += Math.sin(t * 0.7 + mo.ph) * 6 * dt; if (mo.y < -10) { mo.y = H + 10; mo.x = RND() * W; } }
      for (var bk = 0; bk < bokeh.length; bk++) { var bo = bokeh[bk]; bo.y -= bo.v * dt; }
      return tip;
    }

    /* ── 每帧：绘制 ── */
    function putPt(x, y, s, b, k) { if (ptN >= PMAX) return; var o = ptN * 5; ptData[o] = x; ptData[o + 1] = y; ptData[o + 2] = s; ptData[o + 3] = b; ptData[o + 4] = k; ptN++; }
    function drawPts(from, to) {
      if (to <= from) return;
      gl.useProgram(P_PT); gl.uniform2f(P_PT.u('uRes'), W, H); gl.uniform1f(P_PT.u('uDpr'), D); gl.uniform1f(P_PT.u('uMax'), PT_MAX);
      gl.bindVertexArray(vaoP); gl.drawArrays(gl.POINTS, from, to - from);
    }
    function lanInst(arr, i, l) {
      var o = i * 12;
      arr[o] = l.x; arr[o + 1] = l.y; arr[o + 2] = l.Rn; arr[o + 3] = l.rot || 0;
      arr[o + 4] = l.L; arr[o + 5] = l.blur; arr[o + 6] = l.A; arr[o + 7] = l.sw || 0;
      arr[o + 8] = l.seed; arr[o + 9] = l.spin0 + l.spinV * T; arr[o + 10] = l.fl; arr[o + 11] = 0;
    }
    function render(tip) {
      var t = T, sA = Math.max(0, skyA(t));
      /* 天空（半分辨率） */
      gl.disable(gl.BLEND);
      /* 天空变化很慢：隔一帧画一次 */
      if ((frameNo++ & 1) === 0 || t < 1 || t > 3.9) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT_BG.fb); gl.viewport(0, 0, RT_BG.w, RT_BG.h);
      gl.useProgram(P_BG); gl.uniform2f(P_BG.u('uRes'), W, H); gl.uniform1f(P_BG.u('uT'), t); gl.uniform1f(P_BG.u('uSky'), sA);
      var nL = 0;
      for (var i = 0; i < lans.length && nL < 14; i++) { var l = lans[i]; if (l.L * l.A < 0.01) continue; Ls[nL * 4] = l.x; Ls[nL * 4 + 1] = l.y; Ls[nL * 4 + 2] = l.Rn * 2.6; Ls[nL * 4 + 3] = l.L * l.A * l.fl * (l.z > 0.8 ? 0.55 : 1); nL++; }
      gl.uniform4fv(P_BG.u('uL'), Ls); gl.uniform1i(P_BG.u('uN'), nL);
      gl.bindVertexArray(vaoFull); gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      /* 场景（全分辨率，预乘 alpha） */
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT_S.fb); gl.viewport(0, 0, RT_S.w, RT_S.h);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      /* 烟花（最远） */
      gl.useProgram(P_FW); gl.uniform2f(P_FW.u('uRes'), W, H); gl.uniform1f(P_FW.u('uT'), t);
      gl.bindVertexArray(vaoFW); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, FWN);
      /* 点：后景光斑 */
      ptN = 0;
      var bf = sstep(0.1, 1.2, t);
      for (var b = 0; b < bokeh.length; b++) { var bo = bokeh[b]; putPt(bo.x + Math.sin(t * 0.4 + bo.ph) * 6, bo.y, bo.s, bo.b * bf * (0.85 + 0.15 * Math.sin(t * 1.3 + bo.ph)), 1 + Math.min(bo.hue, 0.99)); }
      var backN = ptN;
      /* 前景：金尘、火星、星芒 */
      var mf = sstep(0.3, 1.5, t);
      for (var m = 0; m < motes.length; m++) { var mo = motes[m]; if (mo.big) putPt(mo.x, mo.y, mo.s * 7, 0.07 * mf, 1.85); else putPt(mo.x, mo.y, mo.s, mo.b * mf * (0.6 + 0.4 * Math.sin(t * 2 + mo.ph)), 3); }
      for (var s = 0; s < sparks.length; s++) { var p = sparks[s], f = 1 - p.t / p.life; putPt(p.x, p.y, p.k === 2 ? p.s * (0.6 + 0.6 * Math.sin(Math.min(1, p.t / p.life) * 3.14)) : p.s * (0.6 + 0.4 * f), p.b * (p.k === 2 ? Math.sin(Math.min(1, p.t / p.life) * 3.14) : f * f), p.k); }
      if (tip) { putPt(tip.x, tip.y, S * 0.11, 1.1, 0); putPt(tip.x, tip.y, S * 0.04, 2.0, 0); }
      gl.bindBuffer(gl.ARRAY_BUFFER, bufP); gl.bufferSubData(gl.ARRAY_BUFFER, 0, ptData.subarray(0, ptN * 5));
      drawPts(0, backN);
      /* 宫灯：远 → 中（不含近景和飞的那盏） */
      var midN = 0, frN = 0;
      for (i = 0; i < lans.length; i++) { l = lans[i]; if (l === flyer && fly) continue; if (l.A <= 0.002) continue; if (l.z < 0.3) lanInst(lanData2, frN++, l); else lanInst(lanData, midN++, l); }
      if (fly && flyer.A > 0.002) lanInst(lanData2, frN++, flyer);
      if (midN) { gl.bindBuffer(gl.ARRAY_BUFFER, bufL); gl.bufferSubData(gl.ARRAY_BUFFER, 0, lanData.subarray(0, midN * 12)); }
      if (frN) { gl.bindBuffer(gl.ARRAY_BUFFER, bufL2); gl.bufferSubData(gl.ARRAY_BUFFER, 0, lanData2.subarray(0, frN * 12)); }
      gl.useProgram(P_LAN); gl.uniform2f(P_LAN.u('uRes'), W, H); gl.uniform1f(P_LAN.u('uT'), t);
      gl.bindVertexArray(vaoL);
      if (midN) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, midN);
      /* 福 + 祝词 */
      var wp = (t - WR0) / WRD, gold = sstep(WR0 + WRD - 0.05, WR0 + WRD + 0.55, t), gA = 1 - sstep(4.0, 4.75, t);
      if (wp > 0 && gA > 0) {
        gl.useProgram(P_GL); gl.bindVertexArray(vaoQuad);
        gl.uniform2f(P_GL.u('uRes'), W, H); gl.uniform4f(P_GL.u('uRect'), GX - S / 2, GY - S / 2, S, S);
        gl.uniform2f(P_GL.u('uTx'), 1 / GS, 1 / GS); gl.uniform1f(P_GL.u('uP'), wp * 0.97 + Math.max(0, wp - 1) * 2); gl.uniform1f(P_GL.u('uGold'), gold);
        gl.uniform1f(P_GL.u('uSweep'), mix(-0.4, 1.7, sat((t - (WR0 + WRD + 0.2)) / 0.95))); gl.uniform1f(P_GL.u('uA'), gA); gl.uniform1f(P_GL.u('uT'), t); gl.uniform1f(P_GL.u('uWD'), WRD);
        var pt = t - (WR0 + WRD + 0.1); gl.uniform1f(P_GL.u('uPulse'), pt > 0 ? (1 - Math.exp(-pt * 14)) * Math.exp(-pt * 2.6) : 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, TEX_G); gl.uniform1i(P_GL.u('uTex'), 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      var g1 = (t - 2.78) / 0.85, g2 = (t - 3.18) / 0.8;
      if (g1 > 0 && gA > 0) {
        gl.useProgram(P_TX); gl.bindVertexArray(vaoQuad); gl.uniform2f(P_TX.u('uRes'), W, H);
        var rise = (1 - eOut3(g1)) * 8;
        gl.uniform4f(P_TX.u('uRect'), TX_X, TX_Y + rise, TW, TH);
        gl.uniform1f(P_TX.u('uP'), eOut3(g1) * 1.25); gl.uniform1f(P_TX.u('uA'), gA); gl.uniform1f(P_TX.u('uSweep'), mix(-0.3, 1.5, sat((t - 3.3) / 0.9)));
        gl.bindTexture(gl.TEXTURE_2D, TEX_T1); gl.uniform1i(P_TX.u('uTex'), 0); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        if (g2 > 0) {
          gl.uniform4f(P_TX.u('uRect'), TX_X, TX_Y + (1 - eOut3(g2)) * 6, TW, TH);
          gl.uniform1f(P_TX.u('uP'), eOut3(g2) * 1.25); gl.uniform1f(P_TX.u('uSweep'), -1);
          gl.bindTexture(gl.TEXTURE_2D, TEX_T2); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      }
      /* 近景灯（焦外）和飞的那盏在最前面 */
      if (frN) { gl.useProgram(P_LAN); gl.bindVertexArray(vaoL2); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, frN); }
      drawPts(backN, ptN);
      /* 泛光 */
      gl.disable(gl.BLEND); gl.bindVertexArray(vaoFull);
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT_Q.fb); gl.viewport(0, 0, RT_Q.w, RT_Q.h);
      gl.useProgram(P_BR); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT_S.tex); gl.uniform1i(P_BR.u('uTex'), 0); gl.uniform2f(P_BR.u('uTx'), 1 / RT_S.w, 1 / RT_S.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.useProgram(P_BL); gl.uniform1i(P_BL.u('uTex'), 0);
      blur(RT_Q, RT_Q2, 1);
      gl.bindFramebuffer(gl.FRAMEBUFFER, RT_E.fb); gl.viewport(0, 0, RT_E.w, RT_E.h);
      gl.useProgram(P_DN); gl.bindTexture(gl.TEXTURE_2D, RT_Q.tex); gl.uniform1i(P_DN.u('uTex'), 0); gl.uniform2f(P_DN.u('uTx'), 0.5 / RT_Q.w, 0.5 / RT_Q.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.useProgram(P_BL); blur(RT_E, RT_E2, 1.6);
      /* 合成到屏幕 */
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, BW, BH);
      gl.useProgram(P_CO);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT_S.tex); gl.uniform1i(P_CO.u('uScene'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, RT_BG.tex); gl.uniform1i(P_CO.u('uBg'), 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, RT_Q.tex); gl.uniform1i(P_CO.u('uB1'), 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, RT_E.tex); gl.uniform1i(P_CO.u('uB2'), 3);
      gl.uniform1f(P_CO.u('uT'), t); gl.uniform1f(P_CO.u('uAsp'), W / H); gl.uniform1f(P_CO.u('uFade'), 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }
    function blur(a, b, r) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fb); gl.viewport(0, 0, b.w, b.h);
      gl.bindTexture(gl.TEXTURE_2D, a.tex); gl.uniform2f(P_BL.u('uDir'), r / a.w, 0); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fb); gl.viewport(0, 0, a.w, a.h);
      gl.bindTexture(gl.TEXTURE_2D, b.tex); gl.uniform2f(P_BL.u('uDir'), 0, r / b.h); gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /* 预热：画布先藏着，反复画 3.4 秒那一帧（灯全点亮、福字和祝词都在），稳了把时间拨回 0 开演（见 warm.ts）
       Warm-up: with the canvas hidden, paint the 3.4 s frame (lanterns lit, glyph and greeting on), then rewind and start */
    var warmed = false, unveil = veil(cv);
    var warm = warmUp(gl, function () {
      update(0); lans.forEach(function (l) { l.A = 1; l.L = 1; });
      T = 3.4; frameNo = 0; render(null); T = 0;
    });
    function loop(now) {
      if (dead) return;
      raf = g.requestAnimationFrame(loop);
      if (!warmed) {
        if (stopAt) { cleanup(); return; }
        if (!ready && !(ready = checkReady())) return;
        if (!warm(now)) return;
        warmed = true; last = now; frameNo = 0; render(update(0)); unveil(); if (ctx.ready) ctx.ready(); return;
      }
      var dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60; last = now;
      T += dt;
      var tip = update(dt);
      render(tip);
      if (!doneCalled && T >= END) { doneCalled = true; ctx.done(); }
      if (stopAt && now - stopAt > 950) cleanup();
    }
    function vis() { last = 0; }
    doc.addEventListener('visibilitychange', vis);
    raf = g.requestAnimationFrame(loop);

    function cleanup() {
      if (dead) return; dead = true; g.cancelAnimationFrame(raf);
      doc.removeEventListener('visibilitychange', vis);
      try {
        [RT_S, RT_BG, RT_Q, RT_Q2, RT_E, RT_E2].forEach(function (r) { gl.deleteFramebuffer(r.fb); gl.deleteTexture(r.tex); });
        [TEX_G, TEX_T1, TEX_T2].forEach(function (x) { gl.deleteTexture(x); });
        [bufQuad, bufQuad01, bufFW, bufL, bufL2, bufP].forEach(function (x) { gl.deleteBuffer(x); });
        var lc = gl.getExtension('WEBGL_lose_context'); if (lc) lc.loseContext();
      } catch (e) {}
    }
    /* 框架调用 stop 后会花 0.8 秒淡出画布：这段时间继续播，画面不冻住，然后释放 GL */
    return function () { doc.documentElement.classList.remove('fxspring-hold'); if (!stopAt) stopAt = g.performance.now(); doc.removeEventListener('visibilitychange', vis); setTimeout(cleanup, 1000); };
  }

  /* 没有 WebGL2 时的简化开场：几盏灯 + 祝词，2.8 秒 */
  function intro2D(ctx) {
    var cv = ctx.canvas, c = cv.getContext('2d'), W = ctx.w, H = ctx.h, D = ctx.dpr, t0 = 0, raf = 0, dead = false;
    var R = rng(7), L = [];
    for (var i = 0; i < 7; i++) L.push({ x: mix(0.08, 0.92, R()) * W, y: mix(0.2, 1, R()) * H, r: mix(12, 40, R()), ig: i * 0.16 });
    function f(now) {
      if (dead) return; raf = g.requestAnimationFrame(f); if (!t0) t0 = now; var t = (now - t0) / 1000;
      c.setTransform(D, 0, 0, D, 0, 0); c.clearRect(0, 0, W, H);
      c.fillStyle = 'rgba(4,3,8,' + (0.9 * eOut3(t / 0.6)) + ')'; c.fillRect(0, 0, W, H);
      L.forEach(function (l) { var a = sat((t - l.ig) / 0.5); if (a <= 0) return; c.globalAlpha = a; drawLantern2D(c, l.x, l.y - t * 14, l.r, 1, true); c.globalAlpha = 1; });
      var a2 = sat((t - 0.8) / 0.6);
      c.globalAlpha = a2; c.fillStyle = '#f3d38a'; c.textAlign = 'center'; var gt = String((ctx.text && ctx.text.title) || ''), gfs = Math.round(Math.min(W, H) * 0.06);
      c.font = '500 ' + gfs + 'px ' + SERIF; while (gfs > 10 && c.measureText(gt).width > W * 0.9) { gfs -= 1; c.font = '500 ' + gfs + 'px ' + SERIF; }
      c.fillText(gt, W / 2, H * 0.48); c.globalAlpha = 1;
      if (t > 2.8) { dead = true; ctx.done(); }
    }
    if (ctx.ready) ctx.ready(); /* 平面版没有着色器，不用预热 / no shaders to warm up */
    raf = g.requestAnimationFrame(f);
    return function () { dead = true; g.cancelAnimationFrame(raf); };
  }

  g.SLFX.register('spring', { name: '春节', warm: true, intro: intro, ambient: ambient, decor: decor });
})(window);


w.SLFX = prev
export default DEF
