// 动效开关：把 CSS 里的 @media (prefers-reduced-motion: reduce) 改写成 html.lq-calm 前缀，
// 让「减少动效」听应用里的开关（src/lib/motionPref.ts），而不是系统设置。2.0 默认播放，跟样稿一样。
// Rewrites prefers-reduced-motion media blocks to an html.lq-calm prefix so the in-app switch decides.
const calmMotion = () => ({
  postcssPlugin: 'calm-motion',
  AtRule: {
    media(at) {
      const p = at.params
      const m = /\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)/.exec(p)
      if (!m) return
      const pre = m[1] === 'reduce' ? 'html.lq-calm' : 'html:not(.lq-calm)'
      const rest = p.replace(m[0], '').replace(/^\s*and\s+|\s+and\s*$/g, '').replace(/\s+and\s+and\s+/g, ' and ').trim()
      const scope = (sel) => {
        const s = sel.trim()
        if (/^html\b/.test(s)) return s.replace(/^html/, pre)
        if (/^:root\b/.test(s)) return s.replace(/^:root/, pre)
        return pre + ' ' + s
      }
      at.walkRules((r) => {
        if (r.parent && r.parent.type === 'atrule' && /keyframes/.test(r.parent.name)) return
        r.selectors = r.selectors.map(scope)
      })
      if (rest) at.params = rest
      else at.replaceWith(at.nodes)
    },
  },
})
calmMotion.postcss = true


// 只写了一边的间距 / 边框（padding-left: 38px、border-left-width: 1px）在镜像前换成按文字方向走的写法
// （padding-inline-start …）。不然 rtlcss 会把值搬到右边、再把左边清成初始值：底下那条「padding: 0 16px」的
// 16px 就没了，字贴边出框；边框清成 medium 会多出一条 3px 的线。从左往右时两种写法算出来一样。
// 不动的：rtl:ignore 里的、同一条规则里还有简写的（两边都有值，rtlcss 自己能翻对）、竖排文字、@keyframes。
// One-sided padding / margin / border longhands become logical before rtlcss runs. Otherwise rtlcss moves the
// value across and resets the original side to its initial value, dropping what an earlier rule set there
// ("padding: 0 16px") and turning a reset border width into a 3px line. Identical in LTR. Skipped: rtl:ignore,
// rules that also use the shorthand, vertical text, @keyframes.
const LOGICAL = /^(padding|margin|border)-(left|right)(-width|-style|-color)?$/
const logicalSides = () => ({
  postcssPlugin: 'logical-sides',
  Once(root) {
    let off = false
    const visit = (box) => {
      let skipNext = false
      const isRule = box.type === 'rule'
      const props = isRule ? box.nodes.filter((n) => n.type === 'decl').map((n) => n.prop) : []
      const vertical = props.includes('writing-mode')
      for (const n of box.nodes || []) {
        if (n.type === 'comment') {
          const c = n.text.replace(/^!/, '').trim()
          if (/^rtl:begin:ignore/.test(c)) off = true
          else if (/^rtl:end:ignore/.test(c)) off = false
          else if (/^rtl:/.test(c)) skipNext = true
          continue
        }
        const skip = off || skipNext
        skipNext = false
        if (skip) continue
        if (n.type === 'rule' || (n.type === 'atrule' && n.nodes && !/keyframes$/.test(n.name))) { visit(n); continue }
        if (n.type !== 'decl' || !isRule || vertical || /\[dir=/.test(box.selector)) continue
        const m = LOGICAL.exec(n.prop)
        if (!m || /rtl:/.test((n.raws.value && n.raws.value.raw) || '')) continue
        if (props.includes(m[1]) || (m[1] === 'border' && props.some((p) => /^border-(width|style|color)$/.test(p)))) continue
        n.prop = m[1] + '-inline-' + (m[2] === 'left' ? 'start' : 'end') + (m[3] || '')
      }
    }
    visit(root)
  },
})
logicalSides.postcss = true

// 阿拉伯语（右到左）：打包时另外生成一份 [dir="rtl"] 覆盖样式，原有样式一字不动，
// 所以中英日泰越的版面不受影响；<html dir="rtl"> 时才生效。不该翻转的地方（K 线图、
// 价格数字）在 CSS 里写 /* rtl:ignore */ 或 /* rtl:begin:ignore */ … /* rtl:end:ignore */。
// Arabic (RTL): generate [dir="rtl"] override rules at build time; original rules stay
// byte-identical, so LTR languages are untouched. Charts / prices opt out with rtl:ignore.
// rtlcss 把前缀加在整个选择器前面；以 html / :root 开头的选择器（如 html.lq-calm …）要把
// [dir="rtl"] 挂到 html 自己身上，不然永远匹配不到。
// Selectors starting with html / :root need the attribute on html itself.
const rtlRootFix = () => ({
  postcssPlugin: 'rtl-root-fix',
  Rule(r) {
    if (!r.selector.includes('[dir="rtl"]')) return
    r.selectors = r.selectors.map((s) =>
      s.replace(/^\[dir="rtl"\]\s+html\b/, 'html[dir="rtl"]').replace(/^\[dir="rtl"\]\s+:root\b/, ':root[dir="rtl"]'),
    )
  },
})
rtlRootFix.postcss = true

// 「[dir="rtl"] .x」改写成「.x:where(:dir(rtl))」：看元素自己最近的 dir，而不是整页。这样页面里某一块写上
// dir="ltr"（K 线图、专业版终端的版面，照 TradingView 阿拉伯版），那一块就整块不镜像；块里再写
// dir="rtl" 又恢复镜像。以 html / :root 开头的（上面已挂到 html 自己身上）不动。
// 包在 :where() 里，权重和原规则一样：镜像规则紧跟在原规则后面，后写的（如手机版 @media）照常能盖过它，
// 和从左往右时的层叠一模一样；不然 [dir] 多出的权重会压住后面的 @media（手机图表工具条就被它撑出了卡片）。
// Wrapped in :where() so it weighs the same as the original rule: later rules (phone @media) still win, the
// cascade matches LTR exactly; otherwise the extra [dir] weight beats later media rules.
// Rewrites "[dir=rtl] .x" to ".x:where(:dir(rtl))" so the nearest dir attribute decides, not the page: a subtree
// marked dir="ltr" (charts, the pro terminal's frame, as TradingView's Arabic UI does) stays unmirrored,
// and a dir="rtl" inside it mirrors again. Selectors already on html / :root are left alone.
const rtlNearestDir = () => ({
  postcssPlugin: 'rtl-nearest-dir',
  Rule(r) {
    if (!r.selector.includes('[dir="')) return
    r.selectors = r.selectors.map((s) => {
      const m = /^\[dir="(rtl|ltr)"\]\s+(?![>+~])/.exec(s)
      if (!m) return s
      const rest = s.slice(m[0].length)
      if (/^(html|:root)\b/.test(rest)) return s
      // :dir() 放在最后一个复合选择器上、伪元素之前 / before any trailing pseudo-element
      const pe = /(::?(?:before|after|placeholder|selection|marker|first-line|first-letter|backdrop|file-selector-button)|::[-\w]+(?:\([^)]*\))?)+$/.exec(rest)
      const at = pe ? pe.index : rest.length
      return rest.slice(0, at) + ':where(:dir(' + m[1] + '))' + rest.slice(at)
    })
  },
})
rtlNearestDir.postcss = true

export default {
  plugins: [
    (await import('tailwindcss')).default(),
    calmMotion(),
    logicalSides(),
    (await import('postcss-rtlcss')).default({ mode: 'override', rtlPrefix: '[dir="rtl"]', ltrPrefix: '[dir="ltr"]' }),
    rtlRootFix(),
    rtlNearestDir(),
    (await import('autoprefixer')).default(),
  ],
}
