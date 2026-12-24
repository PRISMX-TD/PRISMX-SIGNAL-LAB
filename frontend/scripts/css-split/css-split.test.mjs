// 全站 CSS 切分：源码分析不能漏类名，切出来的层叠必须和整份一样；加载器的插入次序与失败重试。
// Global CSS split: the source scan must not miss class names, the split cascade must equal the whole sheet's,
// and the loader keeps order and retries.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FRONTEND_ROOT } from '../check-csp-hashes.mjs'
import { FIRST_PAGES, planSplit, requiredNames } from './plan.mjs'
import { LAZY_PARTS, appUsage, createUsage, lazyPages, verifyKnownValues } from './usage.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'css-split-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const produce = (code, ext = 'tsx') => {
  mkdirSync(dir, { recursive: true })
  const f = path.join(dir, `m${Math.random().toString(36).slice(2)}.${ext}`)
  writeFileSync(f, code)
  return createUsage(dir).producer([f])
}

describe('源码里能写出哪些类名 / class names the source may produce', () => {
  it('字面量、对象键、拼接 / literals, object keys, concatenation', () => {
    const has = produce("const K = 'fx'; export const a = <p className={`nb-ann${r ? '' : ' unread'} is-${k} ${z}-end`} x={{ active: on }} y={K + '-hold'} z={'pre-' + (c ? 'a' : 'b')} />")
    for (const t of ['nb-ann', 'unread', 'is-anything', 'foo-end', 'active', 'fx-hold', 'pre-a']) expect(has(t), t).toBe(true)
    for (const t of ['other', 'is', 'zz-hold']) expect(has(t), t).toBe(false)
  })
  it('只查不写的调用不算 / lookups are not producers', () => {
    const has = produce("el.classList.contains('is-x'); el.closest('.q'); el.classList.add('is-y')", 'ts')
    expect([has('is-x'), has('q'), has('is-y')]).toEqual([false, false, true])
  })
  it("'pt' 只认代码里的整个词 / 'pt' counts only as a whole word", () => {
    expect(produce("const pt = 1; f({ pt }); g('vec2 pt=cam;'); q('.term-shell.pt')", 'ts')('pt')).toBe(false)
    expect(produce("export const c = `pt ${a}`", 'ts')('pt')).toBe(true)
  })
  it('算出来的 import() 直接报错 / a computed import() is refused', () => {
    expect(() => produce('import(x)', 'ts')).toThrow(/import\(\)/)
  })
})

describe('切分 / the split', () => {
  const css = `.base{color:red}
/*! css-split a */
.a{color:blue}.shared{color:blue}.base.a{top:0}
/*! css-split b */
.shared{color:green}.b{animation:spin 1s}.never{top:1px}@media (max-width:9px){.b{left:0}.shared{left:0}}@keyframes spin{to{top:0}}
/*! css-split core */
.tail{color:red}`
  const set = (...t) => (x) => t.includes(x)
  const plan = planSplit(css, set('base', 'shared', 'tail'), { A: set('base', 'shared', 'tail', 'a'), B: set('base', 'shared', 'tail', 'b') }, { smallShare: 0 })
  const sheet = (n) => plan.sheets.find((s) => s.name === n).css
  it('页面各要哪些组 / which groups each page needs', () => expect(plan.pages).toEqual({ A: ['a'], B: ['b'] }))
  it('首屏用得到的规则留在首屏，其余只在组里 / first-load rules stay, the rest live in groups', () => {
    expect(plan.sheets[0].css).toMatch(/\.shared\{color:green\}/)
    expect(plan.sheets[0].css).not.toMatch(/\.b\{|\.a\{|spin/)
    expect(sheet('b')).toMatch(/@keyframes spin/)
  })
  it('后面组的首屏规则在前一组末尾再来一遍，次序不变 / later first-load rules are repeated after an earlier group', () => {
    const a = sheet('a')
    expect(a.lastIndexOf('.shared{color:green}')).toBeGreaterThan(a.indexOf('.shared{color:blue}'))
  })
  it(':not() 里的类名不是必需的 / names inside :not() are not required', () => {
    expect(requiredNames('.a:not(.b) .c, .d:is(.e)')).toEqual([['a', 'c'], ['d', 'e']])
  })
  it('固定字节线的组不随组变小而改主意 / a group with a byte line does not depend on its own size', () => {
    const small = `.base{color:red}
/*! css-split old */
.p{color:blue}.other{color:blue}`
    const run = (opts) => planSplit(small, set('base'), { P: set('base', 'p'), Q: set('base', 'other') }, opts).pages
    // 按比例：P 占了半个组，照常下组文件 / by share, P needs half the group and loads it
    expect(run({ smallBytes: {} })).toEqual({ P: ['old'], Q: ['old'] })
    // 固定线：两页都只用到几十字节，随首屏走 / under the byte line both slivers go first-load
    expect(run({ smallBytes: { old: 1000 } })).toEqual({ P: [], Q: [] })
  })
})

describe('真实清单 / the real app', () => {
  it('KNOWN_VALUES 没过期 / is current', () => expect(verifyKnownValues(FRONTEND_ROOT)).toEqual([]))
  it('首屏页面都在 App.tsx 里 / first pages exist', () => {
    const pages = lazyPages(FRONTEND_ROOT, createUsage(FRONTEND_ROOT))
    for (const p of FIRST_PAGES) expect(pages.has(p), p).toBe(true)
  })
  it('经典图表不带专业版外壳 / the classic charts page does not include the pro shell', () => {
    const { first, pages } = appUsage(FRONTEND_ROOT, FIRST_PAGES)
    expect([first('pt'), pages.ChartsPage('pt'), pages[Object.keys(LAZY_PARTS)[0]]('pt')]).toEqual([false, false, true])
    expect([pages.ChartsPage('is-pro'), pages.ChartsPro('is-pro')]).toEqual([false, true])
  }, 60_000)
  it('经典版要用的部件没有静态引入 proKit / nothing imports proKit statically', () => {
    const src = readFileSync(path.join(FRONTEND_ROOT, 'src/pages/ChartsPage.tsx'), 'utf8')
    expect(src).not.toMatch(/from '[^']*(proKit|ProTopBar|ProWidgets|tech\/ProTech)'/)
  })
})

describe('加载器 / the loader', () => {
  let links, loader
  const mk = (order) => ({ attrs: { 'data-css': String(order) }, getAttribute(k) { return this.attrs[k] ?? null }, setAttribute(k, v) { this.attrs[k] = v }, get nextSibling() { return links[links.indexOf(this) + 1] ?? null }, remove() { links.splice(links.indexOf(this), 1) }, parentNode: { insertBefore: (l, at) => { links.splice(at ? links.indexOf(at) : links.length, 0, l) } } })
  beforeEach(async () => {
    links = [mk(0), mk(3)]
    vi.resetModules()
    vi.stubGlobal('document', {
      getElementById: () => ({ textContent: JSON.stringify({ dir: '/assets/', groups: { a: [1, 'a.css'], b: [2, 'b.css'], z: [4, 'z.css'] }, pages: { P: ['b', 'z'] } }) }),
      createElement: () => mk(''),
      querySelectorAll: () => links,
    })
    loader = await import('../../src/styles/cssGroups.ts')
    return () => vi.unstubAllGlobals()
  })
  const orders = () => links.map((l) => l.attrs['data-css'])
  it('先后只看 order，与加载次序无关 / order never depends on load order', () => {
    void loader.loadPageCss('P'); void loader.loadCssGroups(['a'])
    expect(orders()).toEqual(['0', '1', '2', '3', '4'])
  })
  it('都到了才 resolve；拉不到就 reject，下次重拉 / resolves when all applied; a failure rejects and refetches', async () => {
    let done = false
    const p = loader.loadPageCss('P').then(() => { done = true })
    links[1].onload(); await Promise.resolve(); await Promise.resolve()
    expect(done).toBe(false)
    links.at(-1).onload(); await p
    const bad = loader.loadCssGroups(['a']); links[1].onerror()
    await expect(bad).rejects.toThrow(/Unable to preload CSS/)
    expect(orders()).toEqual(['0', '2', '3', '4'])
    const again = loader.loadCssGroups(['a']); links[1].onload(); await again
    expect(orders()).toEqual(['0', '1', '2', '3', '4'])
  })
  it('没有这一页就直接放行 / unknown pages resolve at once', async () => { await loader.loadPageCss('Nope'); expect(orders()).toEqual(['0', '3']) })
})

// entryCss.ts 靠 Vite「按 href 原文找 link」来认领入口样式；升级 Vite 后写法变了，这里先红
// entryCss.ts relies on Vite finding links by their literal href; an upgrade that changes that fails here first
it('Vite 仍按 href 原文判断样式是否已加载 / Vite still looks up loaded sheets by literal href', () => {
  const dir = path.join(FRONTEND_ROOT, 'node_modules', 'vite', 'dist', 'node', 'chunks')
  const src = readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => readFileSync(path.join(dir, f), 'utf8'))
  expect(src.some((t) => t.includes('document.querySelector(`link[href="${dep}"]${cssSelector}`)') && t.includes('[rel="stylesheet"]'))).toBe(true)
})
