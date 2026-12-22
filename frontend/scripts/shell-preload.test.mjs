// app.html 预载：路径表与 App.tsx 一致；真脚本在假页面里跑，核对每个地址、语言各拿到什么。
// app.html preload: the route table matches App.tsx, and the real script runs against a fake page.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { FRONTEND_ROOT } from './check-csp-hashes.mjs'
import { SHELL_PRELOAD_SCRIPT } from './inline-scripts.mjs'
import { LANG_SOURCES, OUTSIDE_SOURCES, PUBLIC_COMP_SOURCE, ROUTE_SOURCES, buildShellPreloadData, manifestKey } from './shell-preload.mjs'
import { APP_LANGS } from '../src/i18n/index.ts'

const app = readFileSync(join(FRONTEND_ROOT, 'src/App.tsx'), 'utf8')
const nameOf = (src) => src.split('/').filter(Boolean).slice(-2).join('_').replace(/\W/g, '_')
// 每个源文件给一个 js，页面再给一个 css，全部共用 shared.js / one js each, plus a css for pages and a shared chunk
const filesOf = (sources) => [...new Set(sources.flatMap((s) => [`assets/${nameOf(s)}.js`, ...(s.endsWith('.tsx') ? [`assets/${nameOf(s)}.css`, 'assets/shared.js'] : [])]))]
const data = buildShellPreloadData(filesOf)

function run(pathname, store = {}) {
  const links = []
  vm.runInNewContext(SHELL_PRELOAD_SCRIPT, {
    JSON,
    localStorage: { getItem: (k) => store[k] ?? null },
    location: { pathname },
    document: {
      getElementById: () => ({ textContent: JSON.stringify(data) }),
      createElement: () => ({}),
      head: { appendChild: (l) => void links.push(l) },
    },
  })
  return links
}
const hrefs = (...a) => run(...a).map((l) => l.href)
const has = (list, src) => list.includes(`/assets/${nameOf(src)}.js`)
const AUTH = { prismx_token: 't' }

describe('shell preload', () => {
  it('路径和页面文件都与 App.tsx 对得上 / every path and page matches App.tsx', () => {
    for (const [path, src] of Object.entries({ ...ROUTE_SOURCES, ...OUTSIDE_SOURCES, '/c': PUBLIC_COMP_SOURCE })) {
      const page = /pages\/(\w+)\.tsx$/.exec(src)[1]
      expect(existsSync(join(FRONTEND_ROOT, src)), src).toBe(true)
      const line = app.split('\n').find((l) => l.includes(`<Route path="${path}" `))
      expect(line, path).toContain(`<${page} `)
    }
  })

  it('语言表覆盖全部界面语言 / every UI language is listed', () => {
    expect(Object.keys(LANG_SOURCES).sort()).toEqual(APP_LANGS.map((l) => l.code).sort())
  })

  it('打开图表页只拿图表页，不拿仪表盘 / charts gets charts, not the dashboard', () => {
    const got = hrefs('/charts/', AUTH)
    expect(has(got, 'src/pages/ChartsPage.tsx')).toBe(true)
    expect(has(got, 'src/components/Layout.tsx')).toBe(true)
    expect(has(got, 'src/pages/DashboardPage.tsx')).toBe(false)
    expect(has(got, 'src/i18n/zh.more.json')).toBe(true)
    expect(new Set(got).size).toBe(got.length)
  })

  it('首页（App 冷启动、离线壳）和 / 按仪表盘预载 / the root preloads the dashboard', () => {
    for (const p of ['/', '/index.html', '/app.html', '/dashboard']) expect(has(hrefs(p, AUTH), 'src/pages/DashboardPage.tsx'), p).toBe(true)
    expect(has(hrefs('/c/abc', AUTH), 'src/pages/CompetitionsPage.tsx')).toBe(true)
  })

  it('按语言选包 / picks the locale bundles', () => {
    const ja = hrefs('/app', { ...AUTH, prismx_lang: 'ja' })
    for (const s of ['src/i18n/ja.json', 'src/i18n/en.json', 'src/i18n/ja.more.json', 'virtual:locale-gap/ja/more']) expect(has(ja, s), s).toBe(true)
    expect(has(ja, 'src/i18n/zh.more.json')).toBe(false)
    expect(has(ja, 'src/i18n/en.more.json')).toBe(false)
    // 没存过或存坏了按中文 / unset or bad value means Chinese
    expect(has(hrefs('/app', { ...AUTH, prismx_lang: 'xx' }), 'src/i18n/zh.more.json')).toBe(true)
  })

  it('未登录：登录页只拿登录页，其余不下 / signed out: the login page only', () => {
    const got = hrefs('/login', { prismx_lang: 'en' })
    expect(has(got, 'src/pages/LoginPage.tsx')).toBe(true)
    expect(has(got, 'src/i18n/en.json')).toBe(true)
    expect(has(got, 'src/i18n/en.more.json')).toBe(false)
    expect(has(got, 'src/components/Layout.tsx')).toBe(false)
    expect(hrefs('/dashboard')).toEqual([])
    expect(has(hrefs('/c/abc'), PUBLIC_COMP_SOURCE)).toBe(true)
  })

  it('manifest 里没有源路径键的页面按名字找，有歧义就不猜 / falls back to the entry name, never guesses', () => {
    const m = { 'src/pages/A.tsx': {}, '_B-x.js': { name: 'B', isDynamicEntry: true }, '_B-y.js': { name: 'B' }, '_C-1.js': { name: 'C', isDynamicEntry: true }, '_C-2.js': { name: 'C', isDynamicEntry: true } }
    expect(manifestKey(m, 'src/pages/A.tsx')).toBe('src/pages/A.tsx')
    expect(manifestKey(m, 'src/pages/B.tsx')).toBe('_B-x.js')
    expect(manifestKey(m, 'src/pages/C.tsx')).toBeUndefined()
    expect(manifestKey(m, 'src/i18n/en.json')).toBeUndefined()
  })

  it('CSS 用 preload、JS 用 modulepreload / css as preload, js as modulepreload', () => {
    for (const l of run('/orders', AUTH)) {
      expect(l.rel).toBe(l.href.endsWith('.css') ? 'preload' : 'modulepreload')
      expect(l.as).toBe(l.href.endsWith('.css') ? 'style' : undefined)
      expect(l.crossOrigin).toBe('')
    }
  })

  it('只有 core 写完整路径，service worker 不会去下全部页面 / only core has full paths for sw.js', () => {
    const found = [...new Set(JSON.stringify(data).match(/\/assets\/[^"'\s)]+/g))]
    expect(found.sort()).toEqual([...data.core].sort())
    expect(found.some((f) => f.includes('ChartsPage'))).toBe(false)
  })
})
