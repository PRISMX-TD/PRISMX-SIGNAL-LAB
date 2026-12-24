// 把编译好的全站 CSS 切成「首屏」和「按页加载」两类，层叠结果和不切一模一样。
//
// 清单（src/styles/index.css）里的 /*! css-split 名字 */ 把整份 CSS 切成首尾相接的段。名字是 core 的段永远在
// 首屏；其余每段是一个「组」。对组里的每条规则：外壳 + 首屏页面（FIRST_PAGES）有可能命中的，留在首屏；
// 其余只在组里。页面需要哪些组，由同一份分析算出来（usage.mjs）；一个页面只零星用到某组一点点
// （不到整组的 SMALL_SHARE）时，把那几条提到首屏，免得为它下整组。
//
// 页面里样式表的先后（loader 按 order 插，见 src/styles/cssGroups.ts）：
//   首屏₀  组…  首屏₁  组…  首屏₂ …
// 一个区（zone）= 两个 core 段之间连续的几组。为什么层叠不会变（verifyPlan 每次构建都逐条核对）：
//   1. 组文件是那一段的**全文**，连同已放进首屏的那些规则；它们的首屏副本排在本区所有组之前。
//      同一条规则出现两次时后面那次说了算，所以组一加载，段内先后与原来完全一样。
//   2. 同一个区里靠后的组，其首屏规则在本组文件末尾再抄一遍（tail），保证它们仍然排在本组之后。
//   3. 于是不管已加载哪些组、以什么次序加载，每条规则「最后一次出现」的先后都等于原来的先后。
//   4. 没加载的组只缺那些不可能命中当前页面的规则。
//
// Splits the compiled global CSS into first-load and per-page parts without changing the cascade.
// The css-split markers in index.css cut it into consecutive segments: "core" segments are always first-load,
// every other segment is a group. Within a group, rules that could match on the shell or a first-load page stay
// first-load; the rest live only in the group. Which groups a page needs comes from the same analysis; when a
// page needs only a sliver of a group (under SMALL_SHARE of it) those rules are promoted to first-load instead.
// Sheets are kept in the order core0 groups core1 groups core2 … whatever the load order. A group file holds
// its segment's full text (including rules also in first-load, whose copies sit before the zone) plus a copy of
// the first-load rules of later groups in the same zone, so the last occurrence of every rule keeps the original
// order for any set of loaded groups. verifyPlan checks exactly that on every build. Unloaded groups only lack
// rules that cannot match the current page.
import postcss from 'postcss'
import selectorParser from 'postcss-selector-parser'

export const SMALL_SHARE = 0.08
// 按固定字节算零头线的组。'old' 是 1.0 留下的旧样式，只会越删越少；线若还按整组比例算，删掉死规则后
// 线跟着变小，原来沾一点边、规则随首屏走的页面会越线，改为下整份组文件。固定在 2026-12 清理前的数值
// （整组 116158 字节 × 8%）。
// Groups with a fixed byte line. 'old' holds 1.0 leftovers and only shrinks: with a share-based line, removing
// dead rules lowers the line and pushes pages that need a sliver into fetching the whole file. Kept at the value
// from before the 2026-12 cleanup (116158 bytes of group × 8%).
export const SMALL_BYTES = { old: 9293 }
// 首屏页面：未登录首页 / 登录 / 预渲染的公开页，和登录后的第一页。/ pages whose styles stay in the first load
export const FIRST_PAGES = ['Layout', 'HomePage', 'GuestPreview', 'LoginPage', 'ResetPasswordPage', 'VerifyEmailPage', 'DashboardPage', 'LegalPage', 'FaqPage']

const MARK = /^!?\s*css-split ([\w-]+)$/

/** 每个选择器分支必须同时具备的类名 / id（:not() 和有多个候选的 :is() 里的不算）
 *  Classes / ids each selector branch requires (those inside :not() or a multi-way :is() don't count). */
export function requiredNames(selector) {
  const out = []
  selectorParser((root) => root.each((branch) => {
    const names = new Set()
    branch.walk((n) => {
      if (n.type !== 'class' && n.type !== 'id') return
      for (let p = n.parent; p && p !== branch; p = p.parent) {
        if (p.type === 'pseudo' && !(/^:(is|where)$/.test(p.value) && p.nodes.length === 1)) return
      }
      names.add(n.value)
    })
    out.push([...names])
  })).processSync(selector)
  return out
}

const minSize = (s) => Buffer.byteLength(s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' '))

/** 拆成一条条最小单位，记住外面套的 @media / @supports / flatten into units, remembering wrapping at-rules */
function flatten(root) {
  const units = [], segments = [{ name: 'core', from: 0 }]
  const walk = (box, wrap) => box.each((n) => {
    if (n.type === 'comment') {
      const m = MARK.exec(n.text.trim())
      if (m) { if (wrap.length) throw new Error('css-split: 标记写在了 @media 里 / marker inside an at-rule'); segments.push({ name: m[1], from: units.length }) }
      return
    }
    if (n.type === 'atrule' && n.nodes && /^(media|supports)$/i.test(n.name)) { walk(n, [...wrap, `@${n.name} ${n.params}`]); return }
    if (n.type === 'atrule' && /^(layer|import|charset|namespace)$/i.test(n.name)) throw new Error(`css-split: 不认识的 @${n.name} / unsupported at-rule`)
    const text = n.toString()
    units.push({ i: units.length, node: n, wrap, text, size: minSize(text), kind: n.type === 'rule' ? 'rule' : /keyframes$/i.test(n.name) ? 'keyframes' : 'other' })
  })
  walk(root, [])
  segments.forEach((s, k) => { s.to = k + 1 < segments.length ? segments[k + 1].from : units.length })
  return { units, segments }
}

function print(units) {
  let out = '', open = []
  for (const u of units) {
    let same = 0
    while (same < open.length && same < u.wrap.length && open[same] === u.wrap[same]) same++
    out += '}'.repeat(open.length - same)
    for (const w of u.wrap.slice(same)) out += w + '{'
    open = u.wrap
    out += u.text + (u.node.type === 'atrule' && !u.node.nodes ? ';' : '') + '\n'
  }
  return out + '}'.repeat(open.length)
}

/**
 * css：编译好的整份 CSS；first(token)：首屏模块会不会写出这个类名；pages：{ 页面名: (token) => boolean }
 * 返回 sheets（按层叠先后，kind 为 core / group，css 为文本）与 pages（页面 → 组名）。
 * css: the compiled sheet; first(token): may the first-load modules produce this name; pages: page → same test.
 */
export function planSplit(css, first, pages, { smallShare = SMALL_SHARE, smallBytes = SMALL_BYTES } = {}) {
  const { units, segments } = flatten(postcss.parse(css))
  const names = Object.keys(pages)
  const some = (u, has) => u.need.some((branch) => branch.every(has))
  for (const u of units) {
    if (u.kind !== 'rule') continue
    u.need = requiredNames(u.node.selector)
    u.core = some(u, first)
    u.pages = u.core ? [] : names.filter((p) => some(u, pages[p]))
    // 类名各自都有人写、但没有哪个页面写得齐（比如一个页面留在 <html> 上的类配另一个页面的元素）：放首屏
    // Every name is produced somewhere but no single page produces them all: keep it first-load
    if (!u.core && !u.pages.length && some(u, (t) => first(t) || names.some((p) => pages[p](t)))) u.core = true
    u.unused = !u.core && !u.pages.length
  }
  // @keyframes 跟着用它的规则和脚本走；重名的留在首屏 / keyframes follow their users; duplicated names stay first-load
  const frames = new Map()
  for (const u of units) if (u.kind === 'keyframes') { const k = u.node.params.trim(); frames.set(k, [...(frames.get(k) || []), u]) }
  const users = new Map([...frames.keys()].map((k) => [k, { core: false, pages: new Set() }]))
  for (const u of units) if (u.kind === 'rule') u.node.walkDecls((d) => {
    if (!/^(-webkit-)?animation(-name)?$/i.test(d.prop) && !d.prop.startsWith('--')) return
    for (const w of d.value.match(/[A-Za-z_-][\w-]*/g) || []) { const x = users.get(w); if (x) { if (u.core) x.core = true; u.pages.forEach((p) => x.pages.add(p)) } }
  })
  for (const [k, list] of frames) {
    const x = users.get(k)
    for (const p of names) if (pages[p](k)) x.pages.add(p)
    for (const u of list) { u.core = x.core || first(k) || new Set(list.map((l) => l.node.name)).size !== list.length; u.pages = u.core ? [] : [...x.pages]; u.unused = !u.core && !u.pages.length }
  }
  for (const u of units) if (u.kind === 'other') { u.core = true; u.pages = [] }

  const groups = segments.filter((s) => s.name !== 'core')
  if (new Set(groups.map((g) => g.name)).size !== groups.length) throw new Error('css-split: 组名重复 / duplicate group name')
  for (const s of segments) if (s.name === 'core') for (let i = s.from; i < s.to; i++) { units[i].core = true; units[i].pages = [] }

  // 零星用到的提到首屏 / promote slivers
  for (const g of groups) {
    const own = units.slice(g.from, g.to)
    const limit = smallBytes[g.name] ?? own.reduce((a, u) => a + (u.core ? 0 : u.size), 0) * smallShare
    for (const p of names) {
      const mine = own.filter((u) => u.pages.includes(p))
      if (mine.reduce((a, u) => a + u.size, 0) < limit) mine.forEach((u) => { u.core = true; u.pages = [] })
    }
  }
  const pageGroups = Object.fromEntries(names.map((p) => [p, groups.filter((g) => units.slice(g.from, g.to).some((u) => u.pages.includes(p))).map((g) => g.name)]))

  // 排出样式表 / lay the sheets out
  const sheets = []
  let core = { kind: 'core', units: [] }
  for (let k = 0; k < segments.length;) {
    const s = segments[k]
    if (s.name === 'core') { core.units.push(...units.slice(s.from, s.to)); k++; continue }
    let end = k
    while (end < segments.length && segments[end].name !== 'core') end++
    const zone = segments.slice(k, end)
    core.units.push(...units.slice(zone[0].from, zone[zone.length - 1].to).filter((u) => u.core))
    sheets.push(core)
    zone.forEach((g, z) => {
      const own = units.slice(g.from, g.to)
      const tail = zone.slice(z + 1).flatMap((l) => units.slice(l.from, l.to).filter((u) => u.core))
      sheets.push({ kind: 'group', name: g.name, units: [...own, ...tail] })
    })
    core = { kind: 'core', units: [] }
    k = end
  }
  if (core.units.length) sheets.push(core)
  const plan = { units, sheets, pages: pageGroups }
  verifyPlan(plan, first, pages)
  sheets.forEach((s, i) => { s.order = i; s.css = print(s.units) })
  return plan
}

/** 层叠核对：任意一对规则，在任意一种「加载了哪些组」下，最后一次出现的先后都要与原来一致；页面缺的规则都不可能命中。
 *  For every loaded set that matters, last occurrences must keep the original order, and a page may only lack
 *  rules that cannot match on it. The order of two rules depends only on which groups contain either of them, and
 *  a group's file never puts a rule after a later group's own rules, so checking each pair of groups (plus none)
 *  covers every set. */
export function verifyPlan({ units, sheets, pages: pageGroups }, first, pages) {
  const groups = sheets.filter((s) => s.kind === 'group')
  const sets = [[]]
  groups.forEach((a, i) => { sets.push([a]); groups.slice(i + 1).forEach((b) => sets.push([a, b])) })
  sets.push(groups)
  for (const p of Object.keys(pageGroups)) sets.push(groups.filter((g) => pageGroups[p].includes(g.name)))
  for (const set of sets) {
    const last = new Map()
    let n = 0
    for (const s of sheets) if (s.kind === 'core' || set.includes(s)) for (const u of s.units) last.set(u.i, n++)
    let prev = -1
    for (const u of units) {
      const at = last.get(u.i)
      if (at === undefined) continue
      if (at < prev) throw new Error(`css-split: 层叠次序变了 / cascade order changed: ${u.node.selector || u.node.params} (${set.map((s) => s.name)})`)
      prev = at
    }
    for (const u of units) if (u.core && !last.has(u.i)) throw new Error('css-split: 首屏规则丢了 / first-load rule missing')
  }
  for (const [p, gs] of Object.entries(pageGroups)) {
    const have = new Set(sheets.filter((s) => s.kind === 'core' || gs.includes(s.name)).flatMap((s) => s.units.map((u) => u.i)))
    for (const u of units) {
      if (have.has(u.i)) continue
      if (u.kind === 'keyframes' ? pages[p](u.node.params.trim()) || first(u.node.params.trim()) : u.need.some((b) => b.every((t) => pages[p](t)))) throw new Error(`css-split: ${p} 缺规则 / lacks ${u.node.selector || u.node.params}`)
    }
  }
}
