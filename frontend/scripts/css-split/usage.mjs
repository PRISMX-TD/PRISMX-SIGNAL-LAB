// 哪些模块可能写出哪些类名：扫源码（TypeScript 语法树），给 plan.mjs 判断一条 CSS 规则会不会在某个页面上命中。
// 只求「不漏」：说不准的一律当成会写出来，代价只是首屏 CSS 大一点，不会少样式。
//   · 每个字符串字面量按空白、按类名字符各切一遍，全部算；对象的键也算（{ active: on } 这种写法）；
//   · 拼出来的类名（`is-${x}`、'dsh-os-' + k）按前缀算：以它开头的类名全算；`${x}-foo` 按后缀算；
//   · 前缀太宽、又能确定取值的，在 KNOWN_VALUES 里写明取值。没写明的宽前缀照样按前缀算（安全，只是变大）。
//
// Which modules may produce which class names, from the TypeScript AST; plan.mjs uses it to decide whether a CSS
// rule can match on a page. It only has to never miss: anything unclear counts as produced, which costs bytes
// in the first-load CSS, never a missing style. Literals count whole and split; object keys count; concatenated
// names count by prefix or suffix. KNOWN_VALUES pins over-broad prefixes whose values are known; an unlisted
// broad prefix still counts as a prefix.
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// 文件 → 前缀 → 取值。改这些文件里的拼法时一起改（verifyKnownValues 会核对取值仍出现在列出的来源文件里）。
// File → prefix → values. verifyKnownValues checks every value still appears in the listed source file.
const GRADES = ['good', 'mid', 'bad', 'none']
export const KNOWN_VALUES = {
  'src/components/dash2/FocusChart.tsx': { 'dsh-': { values: ['last', 'en', 'tp', 'sl'], from: 'src/components/dash2/FocusChart.tsx' } },
  'src/components/dash2/FocusHero.tsx': { 'dsh-': { values: ['good', 'mid', 'bad'], from: 'src/components/dash2/data.ts' } },
  'src/components/dash2/WinrateTile.tsx': { 'dsh-': { values: GRADES, from: 'src/components/dash2/WinrateTile.tsx' } },
  'src/components/sig2/Analysis2.tsx': { 'dsh-': { values: ['good', 'mid', 'bad'], from: 'src/components/sig2/Analysis2.tsx' } },
  'src/components/sig2/SignalsLive.tsx': { 'dsh-': { values: GRADES, from: 'src/components/sig2/SignalsLive.tsx' } },
  'src/components/msc2/GuestBoard.tsx': { 'dsh-': { values: ['good', 'mid', 'bad'], from: 'src/components/dash2/data.ts' } },
  'src/components/competition/CompetitionMarquee.tsx': { 'is-': { values: ['running', 'regOpen', 'upcoming'], from: 'src/components/competition/CompetitionMarquee.tsx' } },
  'src/components/competition/CompetitionNavBadge.tsx': { 'is-': { values: ['live', 'join'], from: 'src/components/competition/CompetitionNavBadge.tsx' } },
  'src/components/charts/OrderTicket.tsx': { 'is-': { values: ['ok', 'error', 'info'], from: 'src/components/charts/OrderTicket.tsx' } },
}
// 外壳类名太短，日文文案（'pt' = 点）、着色器变量里都有同样的词；这几个只认代码里按空白切出来的整个词。
// A shell class so short it also turns up in translations and shader code: only a whole word of a string
// literal in code counts for these.
const WHOLE_WORD = new Set(['pt'])

// 页面里再按需加载的一块（目前只有专业版终端）：算页面要哪些组时剪掉 via → file 这条边，这一块自己算成一个「页面」，
// 需要的是整页加上它（loadPageCss('ChartsPro')）。/ A part loaded on demand inside a page: the edge via → file is cut
// when working out the page's own groups, and the part counts as a "page" needing everything the full page needs.
export const LAZY_PARTS = {
  ChartsPro: { page: 'ChartsPage', via: 'src/components/charts/pro/proLoader.ts', file: 'src/components/charts/pro/proKit.tsx' },
}
// 只是拿类名去查、去比，不会写出类名 / these only look names up, they never produce one
const LOOKUPS = new Set(['closest', 'matches', 'querySelector', 'querySelectorAll'])

const CLASS_CHARS = /[A-Za-z0-9_-]+/g

export function createUsage(root) {
  const mods = new Map()
  const rel = (f) => path.relative(root, f).replace(/\\/g, '/')
  const isFile = (p) => existsSync(p) && statSync(p).isFile()
  function resolveImport(from, spec) {
    if (!spec.startsWith('.')) return null
    const base = path.resolve(path.dirname(from), spec.split('?')[0])
    for (const ext of ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx']) if (isFile(base + ext)) return base + ext
    throw new Error(`css-split: ${rel(from)} 引用的 ${spec} 找不到 / cannot resolve`)
  }

  function load(file) {
    const hit = mods.get(file)
    if (hit) return hit
    const m = { imports: [], tokens: new Set(), prefixes: new Set(), suffixes: new Set(), words: new Set() }
    mods.set(file, m)
    const src = readFileSync(file, 'utf8')
    if (/\.css$/.test(file)) {
      // 页面自己的样式可能用到全站样式里的 @keyframes / page CSS may use a global @keyframes
      for (const d of src.match(/animation(?:-name)?\s*:[^;}]*/g) || []) for (const w of d.match(CLASS_CHARS) || []) m.tokens.add(w)
      return m
    }
    if (!/\.(tsx?|mjs|js)$/.test(file)) {
      if (/\.(json|svg|html)$/.test(file)) for (const w of src.match(CLASS_CHARS) || []) m.tokens.add(w)
      return m
    }
    const known = KNOWN_VALUES[rel(file)] || {}
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    // const K = 'fxhalloween' 这种写死、之后不改的前缀：K + '-hold' 按拼好的算 / a literal const used as a prefix is folded in
    const consts = new Map(), declared = new Map(), written = new Set()
    const collect = (n) => {
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isIdentifier(n.name)) {
        declared.set(n.name.text, (declared.get(n.name.text) || 0) + 1)
        if (ts.isVariableDeclaration(n) && n.initializer && ts.isStringLiteralLike(n.initializer)) consts.set(n.name.text, n.initializer.text)
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(n.left)) written.add(n.left.text)
      ts.forEachChild(n, collect)
    }
    collect(sf)
    const constOf = (e) => (e && ts.isIdentifier(e) && declared.get(e.text) === 1 && !written.has(e.text) ? consts.get(e.text) : undefined)
    // 一段文字；openL / openR = 左 / 右边紧挨着拼接 / text, glued to an expression on its left / right
    const text = (s, openL, openR) => {
      s.split(/\s+/).forEach((w) => { if (WHOLE_WORD.has(w)) m.words.add(w) })
      const cut = (parts) => parts.forEach(({ w, start, end }) => {
        const l = openL && start === 0, r = openR && end === s.length
        if (l && r) return // 两头都是拼接，如 `${a}-${b}`：由两边的片段负责 / covered by the outer pieces
        if (r) {
          m.tokens.add(w) // `nb-ann${on ? ' unread' : ''}`：拼上去的可能是空的 / the glued part may be empty
          if (known[w]) known[w].values.forEach((v) => m.tokens.add(w + v))
          else m.prefixes.add(w)
        } else if (l) { m.suffixes.add(w); m.tokens.add(w) } else m.tokens.add(w)
      })
      const scan = (re) => { const out = []; let x; while ((x = re.exec(s))) out.push({ w: x[0], start: x.index, end: x.index + x[0].length }); return out }
      cut(scan(/[^\s]+/g))
      cut(scan(/[A-Za-z0-9_-]+/g))
    }
    const plusSides = (n) => {
      // 'a-' + x、cond ? 'a-' : 'b-' 套在加号里也算 / also through parentheses, ?: and logical operators
      let c = n, p = n.parent
      while (p && (ts.isParenthesizedExpression(p) || ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)))) { c = p; p = p.parent }
      if (!p || !ts.isBinaryExpression(p) || p.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null
      return { l: p.right === c || (ts.isBinaryExpression(p.left) && p.left !== c), r: p.left === c || ts.isBinaryExpression(p.parent) }
    }
    const visit = (n) => {
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
        const typeOnly = ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly
        if (n.moduleSpecifier && !typeOnly) { const r = resolveImport(file, n.moduleSpecifier.text); if (r) m.imports.push(r) }
        return
      }
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const a = n.arguments[0]
        if (!a || !ts.isStringLiteralLike(a)) throw new Error(`css-split: ${rel(file)} 有算出来的 import()，没法分析 / computed import()`)
        const r = resolveImport(file, a.text); if (r) m.imports.push(r)
        return
      }
      if (ts.isPropertyAccessExpression(n) && ts.isMetaProperty(n.expression) && n.name.text === 'glob') throw new Error(`css-split: ${rel(file)} 用了 import.meta.glob，要先教会 usage.mjs / not supported`)
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.arguments.length && ts.isStringLiteralLike(n.arguments[0])
        && (LOOKUPS.has(n.expression.name.text) || (n.expression.name.text === 'contains' && /\.classList$/.test(n.expression.expression.getText())))) {
        visit(n.expression); n.arguments.slice(1).forEach(visit)
        return
      }
      if (ts.isStringLiteralLike(n)) {
        text(n.text, false, false)
        const s = plusSides(n)
        // … + K + '-hold'：紧挨着左边的那一项 / the term immediately to the left
        const b = n.parent
        const head = s?.l && ts.isBinaryExpression(b) && b.right === n && b.operatorToken.kind === ts.SyntaxKind.PlusToken
          ? constOf(ts.isBinaryExpression(b.left) && b.left.operatorToken.kind === ts.SyntaxKind.PlusToken ? b.left.right : b.left) : undefined
        if (head !== undefined) text(head + n.text, false, s.r)
        else if (s) text(n.text, s.l, s.r)
      } else if (ts.isTemplateExpression(n)) {
        const s = plusSides(n)
        text(n.head.text, !!s?.l, true)
        n.templateSpans.forEach((sp) => { visit(sp.expression); text(sp.literal.text, true, !ts.isTemplateTail(sp.literal) || !!s?.r) })
        return
      } else if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isIdentifier(n.name)) m.tokens.add(n.name.text)
      ts.forEachChild(n, visit)
    }
    visit(sf)
    return m
  }

  /** 从 starts 出发（静态 + 动态 import）能到的模块。cut 只剪 from 这一个文件指过去的边：页面模块若还被别处引用，照样算进来
   *  Modules reachable through any import. cut only drops the edges leaving the file `from`, so a page module
   *  imported from anywhere else still counts. */
  function reach(starts, { from = '', cut = new Set() } = {}) {
    const seen = new Set(), todo = [...starts]
    while (todo.length) {
      const f = todo.pop()
      if (seen.has(f)) continue
      seen.add(f)
      todo.push(...load(f).imports.filter((t) => f !== from || !cut.has(t)))
    }
    return seen
  }

  /** 一组模块能写出来的类名：返回 (token) => boolean / whether a set of modules may produce a class name */
  function producer(files, extraTokens = []) {
    const tokens = new Set(extraTokens), prefixes = new Set(), suffixes = new Set(), memo = new Map()
    for (const f of files) { const m = load(f); m.tokens.forEach((t) => tokens.add(t)); m.prefixes.forEach((t) => prefixes.add(t)); m.suffixes.forEach((t) => suffixes.add(t)) }
    // 以连字符 / 下划线收尾的是正经的前缀；其余（'t' + n、`fd${k}`）只会接短的数字或字母，放宽到 3 个字符。
    // 两个字符以下、不带连字符的多半是 SVG 路径 / 时间格式之类，只认后面跟数字的。
    // Prefixes ending in - or _ match anything after them; others ('t' + n) match up to three more characters,
    // and one-character ones only digits.
    const pre = [...prefixes].map((p) => ({ p, open: /[-_:/[]$/.test(p) })).filter((x) => /[A-Za-z]/.test(x.p))
    const suf = [...suffixes].filter((s) => s.length >= 3 && /^[-_]?[A-Za-z]/.test(s) && /^[-_]/.test(s))
    return (t) => {
      let r = memo.get(t)
      if (r === undefined) {
        r = WHOLE_WORD.has(t) ? [...files].some((f) => load(f).words.has(t)) : tokens.has(t)
          || pre.some(({ p, open }) => t.length > p.length && t.startsWith(p) && (open || (p.length > 1 ? t.length - p.length <= 3 : /^\d+$/.test(t.slice(p.length)))))
          || suf.some((s) => t.length > s.length && t.endsWith(s))
        memo.set(t, r)
      }
      return r
    }
  }
  return { load, reach, producer, resolveImport, rel, files: () => [...mods.keys()] }
}

/** KNOWN_VALUES 里的取值必须还在来源文件里 / every pinned value must still appear in its source file */
export function verifyKnownValues(root) {
  const bad = []
  for (const [file, byPrefix] of Object.entries(KNOWN_VALUES)) for (const [prefix, { values, from }] of Object.entries(byPrefix)) {
    if (!readFileSync(path.join(root, file), 'utf8').includes(prefix + '${')) bad.push(`${file}: ${prefix}\${…} 不在了 / gone`)
    const src = readFileSync(path.join(root, from), 'utf8')
    for (const v of values) if (!src.includes(`'${v}'`)) bad.push(`${from}: 没有 '${v}' / missing`)
  }
  return bad
}

/** App.tsx 里的 lazyPage 清单：名字 → 源文件 / the lazyPage list in App.tsx */
export function lazyPages(root, usage) {
  const app = path.join(root, 'src/App.tsx')
  const src = readFileSync(app, 'utf8')
  const out = new Map()
  for (const m of src.matchAll(/lazyPage\(\s*\(\) => import\('([^']+)'\),\s*'(\w+)'/g)) out.set(m[2], usage.resolveImport(app, m[1]))
  if (out.size !== (src.match(/= lazyPage\(/g) || []).length) throw new Error('css-split: App.tsx 的 lazyPage 写法变了 / lazyPage call shape changed')
  return out
}

/** 首屏模块与每个按需页面各自能写出哪些类名 / what the first load and each on-demand page may produce */
export function appUsage(root, firstPages) {
  const usage = createUsage(root)
  const pages = lazyPages(root, usage)
  for (const p of firstPages) if (!pages.has(p)) throw new Error(`css-split: App.tsx 里没有首屏页面 ${p} / unknown first page`)
  const later = [...pages].filter(([n]) => !firstPages.includes(n))
  const base = usage.reach([path.join(root, 'src/main.tsx')], { from: path.join(root, 'src/App.tsx'), cut: new Set(later.map(([, f]) => f)) })
  const html = readFileSync(path.join(root, 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '').match(CLASS_CHARS)
  const want = (starts, opts) => usage.producer(new Set([...base, ...usage.reach(starts, opts)]), html)
  const out = Object.fromEntries(later.map(([n, f]) => [n, want([f])]))
  for (const [name, { page, via, file }] of Object.entries(LAZY_PARTS)) {
    const from = path.join(root, via), to = path.join(root, file)
    if (!usage.load(from).imports.includes(to) || !pages.has(page)) throw new Error(`css-split: LAZY_PARTS.${name} 过期 / out of date`)
    out[name] = out[page]
    out[page] = want([pages.get(page)], { from, cut: new Set([to]) })
  }
  return { first: usage.producer(base, html), pages: out }
}
