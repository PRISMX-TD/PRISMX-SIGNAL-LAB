// 测试用的最小 DOM（没装 jsdom）：够 react-dom 挂载、更新、卸载一棵树。必须先于 react-dom 引入。
// A minimal DOM for tests (jsdom isn't installed): just enough for react-dom to mount, update and unmount a tree.
// Must be installed before react-dom is imported.
/* eslint-disable @typescript-eslint/no-explicit-any */
class Node_ extends EventTarget {
  childNodes: Node_[] = []
  parentNode: Node_ | null = null
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  attrs: Record<string, string> = {}
  text = ''
  value = ''
  offsetHeight = 100
  offsetWidth = 100
  clientWidth = 600
  style: any = { setProperty(k: string, v: string) { this[k] = v }, removeProperty(k: string) { delete this[k] } }
  classList = { contains: () => false, add: () => {}, remove: () => {} }
  constructor(public nodeType: number, public nodeName: string) { super() }
  get tagName() { return this.nodeName }
  get ownerDocument() { return doc }
  get firstChild() { return this.childNodes[0] ?? null }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }
  get nextSibling(): Node_ | null { const c = this.parentNode?.childNodes; return c ? c[c.indexOf(this) + 1] ?? null : null }
  get nodeValue() { return this.text }
  set nodeValue(v: string) { this.text = v }
  get textContent(): string { return this.nodeType === 3 ? this.text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) {
    if (this.nodeType === 3) { this.text = v; return }
    this.childNodes = []
    if (v !== '') this.appendChild(Object.assign(new Node_(3, '#text'), { text: String(v) }))
  }
  removeChild(c: Node_) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c }
  insertBefore(c: Node_, ref: Node_ | null) {
    c.parentNode?.removeChild(c)
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, c)
    c.parentNode = this
    return c
  }
  appendChild(c: Node_) { return this.insertBefore(c, null) }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  removeAttribute(k: string) { delete this.attrs[k] }
  /** 一棵子树的全部内容（标签、属性、样式、文字），用来逐字比较 / everything in a subtree, for exact comparison */
  dump(): string {
    if (this.nodeType === 3) return this.text
    const at = Object.keys(this.attrs).filter((k) => k !== 'id' && k !== 'mask').sort().map((k) => ` ${k}="${this.attrs[k]}"`).join('')
    const st = Object.keys(this.style).filter((k) => typeof this.style[k] !== 'function' && this.style[k] !== '').sort().map((k) => `${k}:${this.style[k]}`).join(';')
    return `<${this.nodeName}${at} style="${st}" v=${this.value}>${this.childNodes.map((c) => c.dump()).join('')}</>`
  }
  all(test: (n: Node_) => boolean): Node_[] { return [...(test(this) ? [this] : []), ...this.childNodes.flatMap((c) => c.all(test))] }
  /** 直接调 React 挂在节点上的 onClick / call the React onClick on this node */
  click() { const k = Object.keys(this).find((x) => x.startsWith('__reactProps$')); (this as any)[k!].onClick?.({}) }
}
export type FakeNode = Node_

const doc: any = Object.assign(new Node_(9, '#document'), {
  createElement: (n: string) => new Node_(1, n.toUpperCase()),
  createElementNS: (ns: string, n: string) => Object.assign(new Node_(1, n), { namespaceURI: ns }),
  createTextNode: (s: string) => Object.assign(new Node_(3, '#text'), { text: s }),
})
doc.documentElement = doc.createElement('html')
doc.body = doc.createElement('body')
doc.defaultView = globalThis
doc.activeElement = null
export const media = { narrow: false }

export function installFakeDom() {
  const g = globalThis as any
  const ev = new EventTarget()
  Object.assign(g, {
    window: g, document: doc, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true,
    addEventListener: ev.addEventListener.bind(ev), removeEventListener: ev.removeEventListener.bind(ev), dispatchEvent: ev.dispatchEvent.bind(ev),
    matchMedia: () => ({ get matches() { return media.narrow }, addEventListener() {}, removeEventListener() {} }),
  })
  const mem = new Map<string, string>()
  g.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) }, removeItem: (k: string) => { mem.delete(k) } }
  g.sessionStorage = g.localStorage
  g.location ??= { href: 'https://test.local/', origin: 'https://test.local', pathname: '/', search: '', hash: '', hostname: 'test.local', protocol: 'https:' }
}
export const newRoot = (): FakeNode => doc.createElement('div')
