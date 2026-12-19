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

export default {
  plugins: [
    (await import('tailwindcss')).default(),
    calmMotion(),
    (await import('autoprefixer')).default(),
  ],
}
