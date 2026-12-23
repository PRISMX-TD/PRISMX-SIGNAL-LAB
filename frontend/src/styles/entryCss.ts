// App 里不让入口样式再加载一遍。Vite 拉页面 chunk 前按 href 的原文找 link[href="/assets/index-….css"]，找不到就在 <head>
// 末尾再加一份；App 打包把 HTML 里的地址改成了相对的 assets/index-….css，原文对不上。全站 CSS 拆开以后，末尾这份旧样式
// 会盖过后面几份新样式：底栏选中的钮多一圈紫框、字被切掉（2026-12-22）。这里在它后面补一个写着原地址的占位：type 不是
// CSS，浏览器不会去下载。网页上地址本来就对得上，什么都不做。必须排在会 import() 的模块前面（main.tsx）。
//
// Keeps the App from loading the entry stylesheet twice. Before a page chunk Vite looks up link[href="/assets/index-….css"]
// by its literal text and, if missing, appends another copy at the end of <head>; the App packager rewrites the HTML to a
// relative assets/index-….css, so the lookup missed. With the global CSS split, that late copy of the old styles beat the
// newer sheets: a violet box around the active bottom tab, clipped labels (2026-12-22). This adds a placeholder with the
// original address right after it; its type is not CSS, so browsers never fetch it. On the web the address already matches
// and nothing happens. Must run before any module that calls import() (main.tsx).
export function claimEntryCss(doc: Document = document, base: string = import.meta.env.BASE_URL): void {
  const link = doc.querySelector('link[data-css="0"]')
  const file = /assets\/[^/?#]+\.css$/.exec(link?.getAttribute('href') ?? '')?.[0]
  if (!link || !file || link.getAttribute('href') === base + file) return
  const mark = doc.createElement('link')
  mark.rel = 'stylesheet'
  mark.type = 'text/x-loaded'
  mark.setAttribute('href', base + file)
  link.after(mark)
}

if (typeof document !== 'undefined') claimEntryCss()
