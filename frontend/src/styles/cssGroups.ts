// 按页加载的全站 CSS（构建时由 scripts/css-split 切出来，为什么层叠不变见 plan.mjs）。
//
// index.html 里有一块 JSON（id=css-groups）：每组的位置和文件名、每个页面要哪些组。lazyPage 在拉页面 chunk 的
// 同时调 loadPageCss，两样都到了才渲染页面，所以不会先闪一屏没样式的。拉不到就 reject，走 lazyRetry 那一套
// 重试 / 整页重载；下一次调用会重新拉。
//
// 位置不能随便放：每个 <link> 都插在 data-css 次序比它大的第一个之前，先开哪一页层叠结果都一样；页面自己的
// chunk CSS 由 Vite 追加在最后，仍排在这些之后，和以前一样。开发环境没有这块 JSON，整份 CSS 都在，直接放行。
//
// Per-page parts of the global CSS (cut at build time by scripts/css-split; plan.mjs explains why the cascade is
// unchanged). A JSON block in index.html lists each group's position and file and each page's groups. lazyPage
// calls loadPageCss next to the chunk import and renders only when both are in, so nothing paints unstyled.
// A failure rejects and goes through lazyRetry's retry / reload ladder; the next call fetches again. Each <link>
// goes before the first one with a larger data-css, so visit order never matters; Vite still appends page chunk
// CSS after all of these, as before. In dev there is no JSON and the whole sheet is present.
interface CssGroups { dir: string; groups: Record<string, [order: number, file: string]>; pages: Record<string, string[]> }

let data: CssGroups | null | undefined
function read(): CssGroups | null {
  if (data === undefined) {
    const el = typeof document === 'undefined' ? null : document.getElementById('css-groups')
    data = el ? (JSON.parse(el.textContent || 'null') as CssGroups | null) : null
  }
  return data
}

const loading = new Map<string, Promise<void>>()

function loadGroup(name: string): Promise<void> {
  const hit = loading.get(name)
  if (hit) return hit
  const p = new Promise<void>((resolve, reject) => {
    const d = read()
    const g = d?.groups[name]
    if (!d || !g) { resolve(); return }
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    // 与 app.html 里的 <link rel="preload"> 同一种请求方式，才能接上那一份 / must match the preload's mode to reuse it
    link.crossOrigin = ''
    link.href = d.dir + g[1]
    link.setAttribute('data-css', String(g[0]))
    link.onload = () => resolve()
    link.onerror = () => {
      loading.delete(name)
      link.remove()
      // 这句话 isChunkLoadError 认得 / isChunkLoadError recognises this wording
      reject(new Error(`Unable to preload CSS for ${link.href}`))
    }
    const sheets = Array.from(document.querySelectorAll('link[data-css]'))
    const next = sheets.find((s) => Number(s.getAttribute('data-css')) > g[0])
    if (next) next.parentNode!.insertBefore(link, next)
    else {
      const last = sheets[sheets.length - 1]
      last.parentNode!.insertBefore(link, last.nextSibling)
    }
  })
  loading.set(name, p)
  return p
}

/** 确保这些组已经生效 / make sure these groups are applied */
export function loadCssGroups(names: string[]): Promise<void> {
  return Promise.all(names.map(loadGroup)).then(() => undefined)
}

/** 页面（lazyPage 的名字）要的组都生效了才 resolve / resolves once every group the page needs is applied */
export function loadPageCss(page: string): Promise<void> {
  return loadCssGroups(read()?.pages[page] ?? [])
}
