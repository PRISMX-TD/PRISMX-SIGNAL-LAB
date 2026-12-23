// 语言包「核心 + 按需」拆分的守门测试。
//
// 拆分方式见 i18n/index.ts 的文件头：zh.json / en.json 是核心包（打进入口、预渲染也用），
// zh.more.json / en.more.json 是按需包（App.tsx 的 lazyPage 在页面 chunk 旁一起拉）。
// 拆错的后果是「界面上冒出一行裸 key」——而且只在某个登录后页面、某种语言下才出现，
// 人眼很难在评审里发现。这里按**代码里实际的引用关系**核对：
//   ① 入口 / Layout / 公开页（落地、登录、法务、FAQ）/ 预渲染入口的模块闭包里出现过的键，
//      必须在核心包里（否则这些地方渲染时按需包可能还没到）；
//   ② 页面里 t('字面量') 调用的键，必须能在 核心 ∪ 按需 里找到（不存在的键会原样显示）；
//   ③ 核心与按需不重叠；中英两侧的划分一致。
// 「引用」的口径偏保守：模块里出现的任何字符串字面量，等于某个键（含复数后缀）、或是键的
// 前缀（以 . 结尾的拼接 / 模板串头、或某个非叶子路径）都算用到。宁可把键留在核心包。
//
// Guard for the locale core + on-demand split (see the header of i18n/index.ts).
// A wrong split shows up as a raw key on some signed-in page in one language only, which is
// hard to spot in review, so placement is checked against real references in the code:
//   1. keys mentioned anywhere in the module closure of the entry / Layout / public pages /
//      prerender entry must be in the core bundle;
//   2. literal t('...') calls must resolve in core ∪ more;
//   3. core and more don't overlap, and zh / en split identically.
// "Mentioned" is deliberately conservative: any string literal equal to a key (plural
// suffixes ignored) or that is a key prefix (trailing-dot concatenation / template head, or
// a non-leaf path) counts. Better to keep a key in core than to lose it.
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import zhCore from './zh.json'
import zhMore from './zh.more.json'
import enCore from './en.json'
import enMore from './en.more.json'
import jaCore from './ja.json'
import jaMore from './ja.more.json'
import thCore from './th.json'
import thMore from './th.more.json'
import viCore from './vi.json'
import viMore from './vi.more.json'
import arCore from './ar.json'
import arMore from './ar.more.json'
// 员工包：只有管理后台 / 客服台会拉（App.tsx 的 lazyPage { staff: true }）。
// Staff bundles: fetched only by the admin console / support desk ({ staff: true } in lazyPage).
import zhStaff from './staff/zh.json'
import enStaff from './staff/en.json'
import jaStaff from './staff/ja.json'
import thStaff from './staff/th.json'
import viStaff from './staff/vi.json'
import arStaff from './staff/ar.json'
import type { OrderAction, OrderStatus } from '../api/types'

function flat(o: object, p = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(o)) {
    const kk = p ? `${p}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, kk, out)
    else out[kk] = v
  }
  return out
}

const strip = (k: string) => k.replace(/_(zero|one|two|few|many|other)$/, '')

const zc = flat(zhCore)
const zm = flat(zhMore)
const ec = flat(enCore)
const em = flat(enMore)
const zs = flat(zhStaff)
const es = flat(enStaff)
const coreKeys = new Set([...Object.keys(zc), ...Object.keys(ec)])
const moreKeys = new Set([...Object.keys(zm), ...Object.keys(em)])
const staffKeys = new Set([...Object.keys(zs), ...Object.keys(es)])
const allKeys = new Set([...coreKeys, ...moreKeys, ...staffKeys])
const allBase = new Set([...allKeys].map(strip))

// ---- 源码：模块图 + 字符串字面量 / module graph + string literals ----
const sources = import.meta.glob(['/src/**/*.ts', '/src/**/*.tsx', '!/src/**/*.test.ts', '!/src/**/*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const parts = from.split('/').slice(0, -1)
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  const base = parts.join('/')
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (c in sources) return c
  }
  return null
}

const edges = new Map<string, Set<string>>()
const literals = new Map<string, Set<string>>()
const tCalls = new Map<string, string[]>()
for (const [file, text] of Object.entries(sources)) {
  const deps = new Set<string>()
  const lits = new Set<string>()
  const calls: string[] = []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const r = resolveImport(file, n.moduleSpecifier.text)
      if (r) deps.add(r)
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const r = resolveImport(file, n.moduleSpecifier.text)
      if (r) deps.add(r)
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      const r = resolveImport(file, n.arguments[0].text)
      if (r) deps.add(r)
    }
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      lits.add(n.text)
    }
    if (ts.isCallExpression(n) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      const callee = n.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      // t('key') / i18n.t('key')；第二个参数带 defaultValue 的不算「必须存在」
      // Only t('key') / i18n.t('key'); a call with a defaultValue opts out of the existence check.
      if (name === 't' && n.arguments.length < 2) calls.push(n.arguments[0].text)
      else if (name === 't' && n.arguments[1] && !/defaultValue/.test(n.arguments[1].getText())) calls.push(n.arguments[0].text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  edges.set(file, deps)
  literals.set(file, lits)
  tCalls.set(file, calls)
}

// App.tsx 里 lazyPage(() => import('./pages/X'), 'X', { core: true }) 的页面算核心根；
// 没写 core 的页面是「按需」页面：不从 App.tsx 顺着走进它们的闭包。
// Pages flagged { core: true } in App.tsx are core roots; unflagged pages are on-demand and
// their closure is not entered from App.tsx.
const APP = '/src/App.tsx'
const appText = sources[APP]
const lazyPageRe = /lazyPage\(\s*\(\)\s*=>\s*import\('([^']+)'\)\s*,\s*'[^']+'\s*(,\s*\{\s*(core|staff):\s*true\s*\})?\s*\)/g
const corePageFiles: string[] = []
const onDemandPageFiles = new Set<string>()
const staffPageFiles = new Set<string>()
for (const m of appText.matchAll(lazyPageRe)) {
  const r = resolveImport(APP, m[1])
  if (!r) continue
  if (m[3] === 'core') corePageFiles.push(r)
  else {
    onDemandPageFiles.add(r)
    if (m[3] === 'staff') staffPageFiles.add(r)
  }
}

// 不是页面、但也是用到时才加载的：左边是文件，右边是唯一加载它的地方，那里自己先等按需语言包（下面有一条测试盯着）。
// Not pages, but loaded on demand all the same: file -> its only importer, which waits for the on-demand locale itself (checked below).
const onDemandFiles = new Map([['/src/components/pops/warmSample.ts', '/src/components/pops/warmPops.ts']])

function closure(roots: string[]): Set<string> {
  const seen = new Set<string>()
  const stack = [...roots]
  while (stack.length) {
    const f = stack.pop()!
    if (seen.has(f)) continue
    seen.add(f)
    for (const n of edges.get(f) ?? []) {
      if (f === APP && onDemandPageFiles.has(n)) continue
      if (onDemandFiles.get(n) === f) continue
      stack.push(n)
    }
  }
  return seen
}

const coreFiles = closure(['/src/main.tsx', APP, '/src/seo/entry-server.tsx', ...corePageFiles])

function mentioned(files: Iterable<string>): Set<string> {
  const lits = new Set<string>()
  for (const f of files) for (const l of literals.get(f) ?? []) lits.add(l)
  const nonLeaf = new Set<string>()
  for (const k of allKeys) {
    const parts = k.split('.')
    for (let i = 1; i < parts.length; i++) nonLeaf.add(parts.slice(0, i).join('.'))
  }
  const prefixes: string[] = []
  for (const l of lits) {
    if (l.endsWith('.') && l.length > 2) prefixes.push(l)
    else if (l.includes('.') && nonLeaf.has(l)) prefixes.push(`${l}.`)
  }
  const out = new Set<string>()
  for (const k of allKeys) {
    if (lits.has(strip(k))) out.add(k)
    else if (prefixes.some((p) => k.startsWith(p))) out.add(k)
  }
  return out
}

describe('locale core + on-demand split', () => {
  it('finds the page roots in App.tsx', () => {
    // 防止正则失效后下面的校验空转 / guards against the regex silently matching nothing
    expect(corePageFiles.length).toBeGreaterThanOrEqual(6)
    expect(onDemandPageFiles.size).toBeGreaterThanOrEqual(15)
    expect(coreFiles.size).toBeGreaterThan(50)
    expect(coreFiles.has('/src/components/Layout.tsx')).toBe(true)
    expect(coreFiles.has('/src/pages/HomePage.tsx')).toBe(true)
    expect(coreFiles.has('/src/pages/AdminPage.tsx')).toBe(false)
  })

  it('core and on-demand halves do not overlap', () => {
    expect(Object.keys(zm).filter((k) => k in zc)).toEqual([])
    expect(Object.keys(em).filter((k) => k in ec)).toEqual([])
    expect(Object.keys(zs).filter((k) => k in zc || k in zm)).toEqual([])
    expect(Object.keys(es).filter((k) => k in ec || k in em)).toEqual([])
  })

  it('staff bundle is admin console / support desk only', () => {
    expect([...staffPageFiles].sort()).toEqual(['/src/components/support/SupportDeskPage.tsx', '/src/pages/AdminPage.tsx'])
    expect([...staffKeys].filter((k) => !k.startsWith('admin.') && !k.startsWith('supportDesk.'))).toEqual([])
  })

  it('zh and en split the same way', () => {
    // 每份只建一次集合（在 filter 回调里重建会变成平方级，键多了要跑近 10 秒）
    // Build each set once; rebuilding it inside the filter callback is quadratic (~10 s with today's key count)
    const base = (o: Record<string, unknown>) => new Set(Object.keys(o).map(strip))
    const [zcB, ecB, zmB, emB, zsB, esB] = [base(zc), base(ec), base(zm), base(em), base(zs), base(es)]
    expect([...zsB].filter((k) => !esB.has(k))).toEqual([])
    expect([...esB].filter((k) => !zsB.has(k))).toEqual([])
    expect([...zcB].filter((k) => !ecB.has(k))).toEqual([])
    expect([...ecB].filter((k) => !zcB.has(k))).toEqual([])
    expect([...zmB].filter((k) => !emB.has(k))).toEqual([])
    expect([...emB].filter((k) => !zmB.has(k))).toEqual([])
  })

  it('files loaded on demand outside App.tsx have one importer, which waits for the on-demand locale', () => {
    for (const [file, by] of onDemandFiles) {
      const name = file.split('/').pop()!.replace(/\.tsx?$/, '')
      expect([...edges].filter(([f, deps]) => deps.has(file) && !/\.test\.tsx?$/.test(f)).map(([f]) => f)).toEqual([by])
      expect(sources[by]).toContain(`Promise.all([import('./${name}'), ensureMoreLocale()])`)
      expect(sources[by]).not.toMatch(new RegExp(`^import .*'\\./${name}'`, 'm'))
    }
  })

  it('every key the entry / Layout / public pages can mention is in the core bundle', () => {
    const missing = [...mentioned(coreFiles)].filter((k) => !coreKeys.has(k))
    // 报错信息里是要挪进 zh.json + en.json（核心）的键
    // The keys listed here must move into zh.json + en.json (core).
    expect(missing).toEqual([])
  })

  it('every literal t() call in a page resolves in core or on-demand', () => {
    const bad: string[] = []
    for (const [file, calls] of tCalls) {
      for (const k of calls) {
        // 带前缀 / 模板拼接的不在这里查 / prefixes and concatenations are not checked here
        if (!k.includes('.')) continue
        if (!allBase.has(k) && !allKeys.has(k)) bad.push(`${file} -> ${k}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('keys every on-demand page mentions exist in both languages', () => {
    // 每个按需页面自己的闭包里引用到的键，中英两侧都要有（核心或按需，两者随页面一起到）
    // Keys mentioned by each on-demand page's closure must exist in zh and en (core or more).
    const zhBase = new Set([...Object.keys(zc), ...Object.keys(zm)].map(strip))
    const enBase = new Set([...Object.keys(ec), ...Object.keys(em)].map(strip))
    // 员工页额外能用员工包 / staff pages may also use the staff bundle
    const zhStaffBase = new Set(Object.keys(zs).map(strip))
    const enStaffBase = new Set(Object.keys(es).map(strip))
    const bad: string[] = []
    for (const page of onDemandPageFiles) {
      for (const k of mentioned(closure([page]))) {
        const b = strip(k)
        const staff = staffPageFiles.has(page)
        const inZh = zhBase.has(b) || (staff && zhStaffBase.has(b))
        const inEn = enBase.has(b) || (staff && enStaffBase.has(b))
        if (!inZh || !inEn) bad.push(`${page} -> ${k}`)
      }
    }
    expect(bad).toEqual([])
  })
})

// ja / th / vi 只覆盖界面：公开页的法务长文（legal.*，公开页只有中英两套 URL）与管理后台
// （admin.*，只给运营用）刻意不翻，缺的键按 fallbackLng 落到英文（见 i18n/index.ts）。
// 其余每个英文键都要有译文，且落在与英文相同的那一半里——以后加新键时这里会提醒补上三种译文。
// ja / th / vi cover the app UI only: legal.* (public pages exist only as zh / en URLs) and
// admin.* (operator-only) are deliberately left to the English fallback. Every other English
// key must be translated, in the same half as English — this flags new keys that still need
// the three translations.
const EXTRA: [string, object, object, object][] = [
  ['ja', jaCore, jaMore, jaStaff],
  ['th', thCore, thMore, thStaff],
  ['vi', viCore, viMore, viStaff],
  ['ar', arCore, arMore, arStaff],
]
const untranslated = (k: string) => k.startsWith('legal.') || k.startsWith('admin.')

// 阿拉伯语的复数有六种形式（zero / one / two / few / many / other），英文只有 one / other：
// 多出来的四种只要英文有同名的 _other 键就算对，占位符也拿 _other 来比（可以少，不能多——
// 「两天」这种双数习惯不写数字）。
// Arabic has six plural forms, English two: the extra four count as present when English has the
// _other key, and their placeholders are checked against _other (a subset: the dual often drops the number).
const PLURAL_EXTRA = /_(zero|two|few|many)$/
const inEn = (k: string, en: Record<string, unknown>) => k in en || (PLURAL_EXTRA.test(k) && k.replace(PLURAL_EXTRA, '_other') in en)
describe.each(EXTRA)('%s locale', (_lang, core, more, staff) => {
  const c = flat(core)
  const m = flat(more)
  const st = flat(staff)
  it('has no keys English lacks, in the same half as English', () => {
    expect(Object.keys(c).filter((k) => !inEn(k, ec))).toEqual([])
    expect(Object.keys(m).filter((k) => !inEn(k, em))).toEqual([])
    expect(Object.keys(st).filter((k) => !inEn(k, es))).toEqual([])
  })
  it('translates every English key outside legal / admin', () => {
    expect(Object.keys(ec).filter((k) => !untranslated(k) && !(k in c))).toEqual([])
    expect(Object.keys(em).filter((k) => !untranslated(k) && !(k in m))).toEqual([])
    expect(Object.keys(es).filter((k) => !untranslated(k) && !(k in st))).toEqual([])
  })
  it('keeps every {{placeholder}}', () => {
    const ph = (v: unknown) => (String(v).match(/{{[^}]+}}/g) ?? []).sort().join('|')
    const enOf = (k: string) => ec[k] ?? em[k] ?? es[k]
    const bad = [...Object.entries(c), ...Object.entries(m), ...Object.entries(st)]
      .filter(([k, v]) => {
        if (PLURAL_EXTRA.test(k) || (/_one$/.test(k) && PLURAL_EXTRA.test(k.replace(/_one$/, '_two')) && (k.replace(/_one$/, '_two') in { ...c, ...m, ...st }))) {
          const want = ph(enOf(k.replace(/_(zero|one|two|few|many)$/, '_other'))).split('|')
          return !ph(v).split('|').filter(Boolean).every((p) => want.includes(p))
        }
        return ph(v) !== ph(enOf(k))
      })
      .map(([k]) => k)
    expect(bad).toEqual([])
  })
})

// OrdersPage 用模板串拼 orders.status.* / orders.action.*，静态扫描查不到缺键。
// Record<联合类型, true> 保证类型里加了新值时这里编译不过，逼着补译文。
// OrdersPage builds orders.status.* / orders.action.* from template strings, which the
// static scan can't check. Record<Union, true> fails to compile when a value is added.
describe('order status / action labels', () => {
  const statuses: Record<OrderStatus, true> = { PENDING: true, PLACED: true, FILLED: true, REJECTED: true, FAILED: true, CANCELLED: true }
  const actions: Record<OrderAction, true> = { ORDER: true, CLOSE: true, MODIFY: true, PENDING: true, MODIFY_PENDING: true, CANCEL_PENDING: true }
  const want = [...Object.keys(statuses).map((s) => `orders.status.${s}`), ...Object.keys(actions).map((a) => `orders.action.${a}`)]
  for (const [lang, core, more, staff] of [['zh', zhCore, zhMore, zhStaff], ['en', enCore, enMore, enStaff], ['ja', jaCore, jaMore, jaStaff], ['th', thCore, thMore, thStaff], ['vi', viCore, viMore, viStaff], ['ar', arCore, arMore, arStaff]] as const) {
    it(`${lang} has every key`, () => {
      const keys = { ...flat(core), ...flat(more), ...flat(staff) }
      expect(want.filter((k) => !keys[k])).toEqual([])
    })
  }
})
