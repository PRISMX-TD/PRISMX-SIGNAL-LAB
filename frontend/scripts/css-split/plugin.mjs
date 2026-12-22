// 构建时把全站 CSS 切成首屏和按页加载两部分（怎么切、为什么层叠不变，见 plan.mjs）。开发服务器不切。
//   · 第一份首屏 CSS 仍走 Vite 原来的路（index-*.css）；其余首屏份和各组由这里产出，带内容哈希；
//   · index.html（以及由它生成的预渲染页、app.html）里按层叠先后写好首屏 <link>，再放一块 JSON：
//     每组的文件名、位置和每个页面要哪些组。src/styles/cssGroups.ts 照它加载。
//
// Build-only: splits the global CSS into first-load and per-page parts (how, and why the cascade is unchanged:
// plan.mjs). The first sheet still goes through Vite; the other first-load sheets and the groups are emitted
// here with content hashes. index.html (hence the prerendered pages and app.html) gets the first-load <link>s
// in cascade order plus a JSON block with each group's file and position and each page's groups, read by
// src/styles/cssGroups.ts.
import path from 'node:path'
import { transform as esbuild } from 'esbuild'
import { FIRST_PAGES, planSplit } from './plan.mjs'
import { appUsage, verifyKnownValues } from './usage.mjs'

export const CSS_GROUPS_ID = 'css-groups'

export default function cssSplitPlugin() {
  let config, emitted = null
  return {
    name: 'css-split',
    apply: (_, env) => env.command === 'build' && !env.isSsrBuild,
    configResolved(c) { config = c },
    buildStart() { emitted = null },
    async transform(code, id) {
      const root = path.resolve(config.root)
      if (path.resolve(id.split('?')[0]) !== path.join(root, 'src', 'styles', 'index.css')) return null
      const stale = verifyKnownValues(root)
      if (stale.length) throw new Error('css-split: usage.mjs 的 KNOWN_VALUES 过期 / out of date\n' + stale.join('\n'))
      const { first, pages } = appUsage(root, FIRST_PAGES)
      const plan = planSplit(code, first, pages)
      emitted = { pages: plan.pages, sheets: [] }
      for (const s of plan.sheets.slice(1)) {
        if (/__VITE_/.test(s.css)) throw new Error('css-split: 切出去的 CSS 引用了构建资源，放到第一段里 / split CSS references a bundled asset; keep it in the first segment')
        // 和 Vite 压缩入口 CSS 用同一套参数 / same options Vite minifies the entry CSS with
        const { code: css } = await esbuild(s.css, { loader: 'css', minify: config.build.cssMinify !== false && !!config.build.minify, target: config.build.cssTarget || undefined, charset: 'utf8', legalComments: 'none' })
        const name = `css-${s.kind === 'core' ? 'first' + s.order : s.name}.css`
        this.emitFile({ type: 'asset', name, source: css })
        emitted.sheets.push({ order: s.order, kind: s.kind, name: s.name, asset: name })
      }
      return { code: plan.sheets[0].css, map: null }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!emitted) throw new Error('css-split: 没有经过 src/styles/index.css / index.css was not processed')
        const files = Object.values(ctx.bundle || {})
        const fileOf = (asset) => {
          const hit = files.find((f) => f.type === 'asset' && (f.name === asset || (f.names || []).includes(asset)))
          if (!hit) throw new Error(`css-split: 产物里没有 ${asset} / asset missing`)
          return hit.fileName
        }
        const dir = 'assets/'
        const links = [], groups = {}
        for (const s of emitted.sheets) {
          const file = fileOf(s.asset)
          if (!file.startsWith(dir)) throw new Error(`css-split: ${file} 不在 assets/ 下`)
          if (s.kind === 'core') links.push(`<link rel="stylesheet" crossorigin href="${config.base}${file}" data-css="${s.order}">`)
          // 文件名不带 assets/：sw.js 会把页面里写全的 /assets/… 都存成离线壳，组不该算进去
          // No assets/ prefix here: sw.js keeps every full /assets/… path in the page as part of the offline shell
          else groups[s.name] = [s.order, file.slice(dir.length)]
        }
        const main = /<link rel="stylesheet" crossorigin (href="[^"]*\/index-[^"]+\.css")>/
        if ((html.match(new RegExp(main, 'g')) || []).length !== 1) throw new Error('css-split: index.html 里找不到唯一的入口 CSS / entry stylesheet link not found')
        const data = JSON.stringify({ dir: config.base + dir, groups, pages: emitted.pages }).replace(/</g, '\\u003c')
        return html.replace(main, (_, href) => [`<link rel="stylesheet" crossorigin ${href} data-css="0">`, ...links, `<script type="application/json" id="${CSS_GROUPS_ID}">${data}</script>`].join('\n    '))
      },
    },
  }
}

/** 从构建好的 index.html 里读回清单；页面名 → 文件（assets/…）/ read the block back: page → files */
export function pageCssFiles(html) {
  const m = new RegExp(`<script type="application/json" id="${CSS_GROUPS_ID}">([^<]*)</script>`).exec(html)
  if (!m) return null
  const d = JSON.parse(m[1])
  return (page) => (d.pages[page] || []).map((g) => 'assets/' + d.groups[g][1])
}
