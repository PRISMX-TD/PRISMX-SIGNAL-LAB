// 排练弹窗用的样板：和真的下单弹窗同样的几类东西（币种图标、倒计时圈、选中块、价格格子、步进钮、滑动确认条），字也用当前语言的。
// 显卡把这些画过一遍，第一次真的打开时就不用现准备。没有事件、没有数据；外壳带 aria-hidden 和 inert，读屏和键盘都碰不到。
// 下单弹窗以后改了类名，这里最多是排练得不够像，不会出错。只由 warmPops 用到时才加载（它会先等按需语言包）。
// The sample a popup rehearses with: the same kinds of things as the real order popup (symbol icon, countdown ring, selected pill,
// price boxes, stepper, slide-to-confirm), in the current language, so the first real opening has nothing left to prepare. No events
// and no data; its wrapper is aria-hidden and inert. If the order popup's class names change, the rehearsal is merely less faithful.
// Loaded on demand by warmPops only, which waits for the on-demand locale first.
import i18n from '../../i18n'
import '../../styles/v2-order.css'

const ENT: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }
const t = (k: string) => String(i18n.t(k)).replace(/[&<>]/g, (c) => ENT[c])
const pill = (w: number) => `<i class="lq-thumb lq" style="top:3px;height:38px;width:${w}px;transform:translate3d(3px,0,0)"><i class="lq-b"></i><i class="lq-s"></i></i>`
// 按住时浮起来的那颗透镜；真的按住时整条也会微微放大、偏一点，边缘的画法不一样，所以样板里也照做（见下面第一条选中块的 style）
// The lens that lifts under a finger. A real press also scales and nudges the whole bar a little, which changes how its edges are drawn,
// so the first bar below does the same. Two sizes: the signals popup's pill and the smaller one in the chart's ticket
const lens = (h: number, w: number, x: number) => `<i class="lq-thumb is-up" data-rehearse="lens" style="top:3px;height:${h}px;width:${w}px;transform:translate3d(${x}px,0,0) scale(1.06,1.14)"></i>`
const box = (cls: string, k: string) => `<label class="dsh-os-fld ${cls}"><span>${t(k)}</span><input class="num" value="2408.05"><small class="num">${t('os2.wrongSide')}</small></label>`

export const warmSample = (): string => `<div class="dsh dsh-gpop-host dsh-os-host"><div class="dsh-os"><div class="dsh-os-form">
<header class="dsh-os-head"><span class="dsh-os-glyph"><svg width="42" height="42" viewBox="0 0 20 20"><circle cx="10" cy="10" r="10" fill="#d4a017"/><path d="M5 13h10l-2-5H7z" fill="#fff"/></svg></span>
<div class="dsh-os-ttl"><h2><span class="dsh-is-down">${t('common.sell')}</span> XAUUSD</h2><p>MA5/MA20 RSI=53.5</p></div>
<div class="dsh-os-head-r"><span class="dsh-os-left"><span class="dsh-os-cd" style="--p:.8"><svg viewBox="0 0 20 20"><circle class="dsh-os-cd-t" cx="10" cy="10" r="8"/><circle class="dsh-os-cd-p" cx="10" cy="10" r="8"/></svg><span class="num">09:24</span></span></span>
<button type="button" class="dsh-os-x"><svg viewBox="0 0 24 24"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></button></div></header>
<div class="dsh-os-seg lq-track is-lift" style="scale:1.0179;translate:1.37px 0">${pill(149)}${lens(38, 160.43, 90.61)}<button type="button">${t('order.forwardSignal')}<small>${t('common.sell')}</small></button><button type="button">${t('order.reverseSignal')}<small>${t('common.buy')}</small></button></div>
<div class="dsh-os-acct-w"><button type="button" class="dsh-os-acct"><i class="dsh-os-lamp"></i><span class="dsh-os-at"><b class="num">0123456789</b><small>MT5</small></span><svg class="dsh-os-chev" viewBox="0 0 24 24"><path d="m6.5 9.5 5.5 5.5 5.5-5.5"/></svg></button></div>
<div class="dsh-os-lv"><div class="dsh-os-px"><span>${t('order.refPrice')}</span><b class="num dsh-is-down">4072.19</b></div>${box('dsh-os-sl is-bad', 'signals.colSl')}${box('dsh-os-tp', 'signals.colTp')}</div>
<div class="dsh-os-row"><div class="dsh-os-seg is-sm lq-track">${pill(63)}${lens(28, 47.27, 60.61)}<button type="button">${t('os2.byLots')}</button><button type="button">${t('os2.byRisk')}</button></div><div class="dsh-os-step"><button type="button">−</button><input class="num" value="0.03"><button type="button">+</button></div></div>
<div class="dsh-os-chips"><button type="button" class="num">0.01</button><button type="button" class="num">0.10</button></div>
<dl class="dsh-os-sum"><div><dt>${t('os2.hitSl')}</dt><dd class="num dsh-is-down">−$496.80</dd></div><div><dt>${t('os2.hitTp')}</dt><dd class="num dsh-is-up">+$518.60</dd></div><div><dt>${t('os2.rr')}</dt><dd class="num">1 : 1.02</dd></div><div><dt>${t('os2.margin')}</dt><dd class="num">≈ $122</dd></div></dl>
<div class="dsh-os-act"><div class="dsh-ot-slide dsh-os-confirm"><div class="slide-track dragging"><div class="slide-track-fill"></div><div class="slide-track-label">${t('order.slideToConfirm')}</div><button type="button" class="slide-knob"><span class="slide-knob-face" data-rehearse="knob" data-lq-tone="violet"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M5 12h14M12 5l7 7-7 7"/></svg></span></button></div></div></div>
</div></div></div>`
