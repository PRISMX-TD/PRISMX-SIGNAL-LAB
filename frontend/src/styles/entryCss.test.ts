// App 打包改写过地址以后，Vite 不能再把入口样式加载第二遍（2026-12-22 底栏紫框的根因，见 entryCss.ts）
// After the App packager rewrites addresses, Vite must not load the entry stylesheet twice (see entryCss.ts)
import { describe, expect, it } from 'vitest'
import mainSrc from '../main.tsx?raw'
import { claimEntryCss } from './entryCss'

type FakeLink = { rel?: string; type?: string; attrs: Record<string, string>; getAttribute(k: string): string | null; setAttribute(k: string, v: string): void; after(l: FakeLink): void }
function page(href: string | null) {
  const links: FakeLink[] = []
  const mk = (attrs: Record<string, string> = {}): FakeLink => ({
    attrs, getAttribute: (k) => attrs[k] ?? null, setAttribute: (k, v) => { attrs[k] = v },
    after(l) { links.splice(links.indexOf(this) + 1, 0, l) },
  })
  if (href !== null) links.push(mk({ href, 'data-css': '0' }))
  links.push(mk({ href: 'assets/css-first2-b.css', 'data-css': '2' }))
  const doc = { querySelector: () => links.find((l) => l.attrs['data-css'] === '0') ?? null, createElement: () => mk() } as unknown as Document
  return { links, doc, hrefs: () => links.map((l) => l.attrs.href) }
}

describe('入口样式只加载一遍 / the entry stylesheet loads once', () => {
  it('App 的相对地址：补一个原地址的占位，紧跟在后，不会被下载 / a relative address gets an inert placeholder right after it', () => {
    for (const href of ['assets/index-a.css', '../assets/index-a.css', './assets/index-a.css']) {
      const p = page(href)
      claimEntryCss(p.doc, '/')
      expect(p.hrefs()).toEqual([href, '/assets/index-a.css', 'assets/css-first2-b.css'])
      expect([p.links[1].rel, p.links[1].type]).toEqual(['stylesheet', 'text/x-loaded'])
    }
  })
  it('网页的绝对地址、开发环境：什么都不做 / absolute addresses and dev are left alone', () => {
    for (const href of ['/assets/index-a.css', null]) {
      const p = page(href), before = p.hrefs()
      claimEntryCss(p.doc, '/')
      expect(p.hrefs()).toEqual(before)
    }
  })
  it('main.tsx 里排在所有页面代码之前 / main.tsx runs it before any page code', () => {
    const at = (s: string) => mainSrc.indexOf(s)
    expect(at("import './styles/entryCss'")).toBeGreaterThan(0)
    expect(at("import './styles/entryCss'")).toBeLessThan(at("import App"))
  })
})
