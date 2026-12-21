// 把样稿的液态玻璃接到产品上：按类名登记，元素一出现就接管（React 后来渲染出来的也算）。
// 一处登记，全站生效；页面里不用各自调用。顺序有意义：先登记的先认领。
// Wires the sample's liquid glass onto product classes. Registered once; anything React renders later is
// picked up by the engine's DOM watcher. Order matters: the first matching registration claims an element.
import LQ from './liquid.js'

// 透镜的手感参数，照样稿每个 LQ.lens(...) 调用抄过来 / lens options copied from each LQ.lens(...) call in the samples
type LensOpts = Record<string, unknown>
const SEG: LensOpts = { items: 'button', growX: 6, growY: 6, barGrow: 4 }          // 样稿 .sgm（v4 seg、竞技场、信号、交易、轮盘）
const SEG_SM: LensOpts = { items: 'button', growX: 4, growY: 4, barGrow: 2 }       // 样稿 .sgm.sm（下单方式、仓位、持仓页签、品种范围）
const CALM_SM: LensOpts = { items: 'button', growX: 4, growY: 4, barGrow: 1, react: false }   // 自定义策略编辑器：整条不跟着鼓

let wired = false
export function wireLiquid(): void {
  if (wired || typeof document === 'undefined') return
  wired = true
  // 用 CSS 动画长出来 / 收回的玻璃弹窗（dsh-lqm-grow / shrink 一族），动的这一下也让节日常驻动画先停（见 liquid.js hold）。
  // CSS-animated glass popups (the dsh-lqm-grow / shrink family) also hold the festival ambient scene while they move.
  document.addEventListener('animationstart', (e) => {
    if (/^dsh-lqm-(grow|shrink)/.test(e.animationName)) LQ.hold(e.animationName === 'dsh-lqm-grow' ? 480 : 260)
  }, true)
  const live = { 'data-lq-live': '' }
  const flatLive = { 'data-lq-live': '', 'data-lq-refract': '0' }
  // 弹窗、面板：厚一点的磨砂，字读得清 / dialogs and panels: thicker frost so the text reads
  LQ.auto('.v2-pp-pop.gl, .nb-panel.gl, .dsh-a2-dlg.gl, .dsh-ara-dlg.gl, .dsh-trd-dlg.gl, .dsh-au-pop.gl, .dsh-pbm.gl, .dsh-lgl-p.gl, .dsh-au-c.gl, .dsh-fm-c.gl, .dsh-pop, .dsh-lq-panel', 'panel')
  // 小提示：样稿 LQ.auto('.tip', 'tip') / tooltips (sample .tip)
  LQ.auto('.dsh-gs-tip.gl', 'tip')
  // 长条：导航胶囊、底栏、浮条 / bars: nav capsule, tab bar, floating strips
  LQ.auto('.v2-navcap.gl, .lg-tabbar-inner.gl, .dsh-hm-nav.gl, .dsh-gs-dock.gl, .dsh-fm-bar.gl, .dsh-hal-bar.gl, .dsh-ch-strip.gl, .dsh-ch-tbar.gl, .dsh-lq-bar', 'bar')
  // 能按的玻璃圆钮、胶囊 / pressable glass buttons and pills
  LQ.auto('button.gl, a.gl, .dsh-lq-btn', 'pill', live)
  LQ.auto('.gl, .dsh-lq-pill', 'pill')
  // 主要动作：一颗上了紫色的玻璃，按下有弹性（样稿 .tk-go / .cf-ok / .sd-go / .au-go / .btn.primary）
  // the main action: violet glass with spring (sample .tk-go / .cf-ok / .sd-go / .au-go / .btn.primary)
  LQ.auto('.dsh-btn.dsh-primary:not(:disabled), .dsh-lq-go:not(:disabled), .dsh-gs-go', 'pill', { 'data-lq-live': '', 'data-lq-tone': 'violet', 'data-lq-refract': '0' })
  // 图表页手机买卖条里的两颗钮（样稿 LQ.auto('.tb-b', 'pill', 不折射)）/ the phone trade bar's two buttons (sample .tb-b)
  LQ.auto('.dsh-ch-tbar button', 'pill', flatLive)
  // 下单弹窗滑动确认的钮：紫色玻璃，按住才变透镜（样稿 .lq-cf-knob）/ the swipe-confirm knob: violet glass, lens while held
  LQ.auto('.dsh-ot-slide .slide-knob-face', 'knob', { 'data-lq-tone': 'violet' })

  // 透镜选中块：先登记专门的（参数照样稿），最后是通用的 / sliding lens thumbs: specific ones first, generic last
  LQ.autoLens('.v2-nav', (el) => ({ items: 'a, .v2-more-anchor > button', bar: el.closest('.v2-navcap') || el, growX: 8, growY: 7, barGrow: 6 }))
  // 手机底栏收成一颗圆钮时（html.v2-tb-min，见 Layout）透镜不接手势，点一下是展开（样稿 tabLens enabled: !min）
  // while the phone tab bar is collapsed to one round button the lens ignores gestures; a tap expands it
  LQ.autoLens('.lg-tabbar-inner', { items: 'a, button', growX: 6, growY: 7, barGrow: 6, enabled: () => !document.documentElement.classList.contains('v2-tb-min') })
  // 公开首页：顶栏链接、全部功能页签（样稿 #nav / #altabs，dwell 1400）/ public home: header links and the all-features tabs
  LQ.autoLens('.dsh-hm-nav > nav', (el) => ({ items: 'a', bar: el.closest('.dsh-hm-nav') || el, dwell: 1400 }))
  LQ.autoLens('.dsh-hal-bar', { items: 'button', dwell: 1400 })
  // 条款与常见问题的文档页签、下载页的系统切换（样稿 #tb / #os，默认参数）/ legal doc tabs, download OS switch (default options)
  LQ.autoLens('.dsh-lgl-tb', { items: 'a' })
  LQ.autoLens('.dsh-dl-os', { items: 'button' })
  // 账户页（样稿 acct.js 5/5/3）、登录注册（auth.js 6/6/3）/ account (5/5/3), auth (6/6/3)
  LQ.autoLens('.dsh-ac-seg', { items: 'button', growX: 5, growY: 5, barGrow: 3 })
  LQ.autoLens('.dsh-au-sg', { items: 'button', growX: 6, growY: 6, barGrow: 3 })
  // 财经日历选一天（cal.js：整条不跟着鼓）/ calendar day picker (the bar does not react)
  LQ.autoLens('.dsh-fc-days', { items: 'button', growX: 5, growY: 5, barGrow: 2, react: false })
  // 排行榜的天数（arena-lb-v.js 4/4/2）/ leaderboard days
  // 交易人格图鉴的页签（persona.js 4/5/3）/ persona book tabs
  LQ.autoLens('.dsh-pb2-head .dsh-sgm, .pr-seg, .dsh-ps-sty', { items: 'button', growX: 4, growY: 5, barGrow: 3 })
  // 自定义策略编辑器：四步、各段选择（strat-edit.js）/ strategy editor steps and segments
  LQ.autoLens('.dsh-cs-steps, .dsh-cs-body .dsh-sgm', CALM_SM)
  // 图表页工具条的周期（charts.js #tfs：整块工具条跟着鼓）/ the chart strip's intervals (#tfs; the strip reacts)
  LQ.autoLens('.dsh-ch-strip .term-tf', (el) => ({ items: 'button', bar: el.closest('.dsh-ch-strip') || el, growX: 4, growY: 4, barGrow: 3 }))
  // 小号分段（#tkmode / #tksz / #dktabs / #wlcat / .ss-scope）/ small segments
  LQ.autoLens('.dsh-sgm.dsh-sm', SEG_SM)
  LQ.autoLens('.dsh-sgm, .dsh-seg, .dsh-lq-seg', SEG)

  // 有弹性但不是玻璃的按钮：只给样稿里标了 data-lq-live 的那几颗（照样稿，普通按钮和 .t-btn 按下不回弹）/ springy non-glass buttons: only the ones the sample marks live (plain buttons don't spring)
  LQ.mark('.dsh-lq-live', live)
}
