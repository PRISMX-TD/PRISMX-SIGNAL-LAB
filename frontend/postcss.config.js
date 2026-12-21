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

export default {
  plugins: [
    (await import('tailwindcss')).default(),
    calmMotion(),
    (await import('postcss-rtlcss')).default({ mode: 'override', rtlPrefix: '[dir="rtl"]', ltrPrefix: '[dir="ltr"]' }),
    rtlRootFix(),
    (await import('autoprefixer')).default(),
  ],
}
