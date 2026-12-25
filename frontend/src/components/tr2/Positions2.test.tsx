// 持仓卡逐行复用的回归：任何一个字段、回调、忙碌标记、语言、账户变了，增量更新后的整棵树必须和「从头画一遍」逐字相同；
// 没变的那张不重画；按钮发出去的永远是最新那份数据。
// Row-reuse regression: after changing any field, callback, busy flag, language or account, the incrementally updated
// tree must equal a from-scratch render exactly; an unchanged card doesn't render again; buttons act on the newest data.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeDom, media, newRoot, type FakeNode } from './fakeDom'
import type { MT5Account, PendingOrder, Position, Quote } from '../../api/types'

const h = vi.hoisted(() => ({ close: vi.fn(), modify: vi.fn(), cancelPending: vi.fn(), logo: vi.fn() }))
vi.mock('../../api/client', async (orig) => ({
  ...(await orig<typeof import('../../api/client')>()),
  orderApi: { close: h.close, modify: h.modify, cancelPending: h.cancelPending },
  automationApi: { getSettings: () => new Promise(() => {}) },
}))
vi.mock('../charts/pro/SymbolLogo', () => ({ default: ({ symbol }: { symbol: string }) => { h.logo(symbol); return symbol } }))
vi.mock('../dash2/Grow', () => ({
  useGrow: () => ({ btn: { current: null }, open: false, toggle() {}, close() {} }),
  GrowBody: ({ children }: { children: unknown }) => children,
}))
vi.mock('../dash2/Shell', () => ({ ShellIc: () => null }))
vi.mock('../dash2/data', async (orig) => ({ ...(await orig<typeof import('../dash2/data')>()), useClosedSummary: () => ({ today: 0, month: 0, curve: [] }) }))
vi.mock('../lq/LqSlider', () => ({ default: () => null }))
vi.mock('../sig2/SigKChart', () => ({ default: () => null, K_TFS: [] }))
vi.mock('./Risk2', () => ({ nextOf: () => ({ text: '' }) }))
vi.mock('../ms2/MsPick', () => ({ MsChip: () => null, MsTagButton: () => null }))
vi.mock('../../utils/manualStrategies', () => ({ useManualStrategies: () => ({}), msTagOf: () => null }))
vi.mock('../notices/PartnerBrokerCard', () => ({ usePartnerBroker: () => ({ name: 'B' }) }))
vi.mock('react-router-dom', () => ({ Link: ({ children }: { children: unknown }) => children }))
// 文案换成「语言:键:参数」，参数和语言一变就看得出来 / text becomes lang:key:params so any change shows
vi.mock('react-i18next', async () => {
  const { useSyncExternalStore } = await import('react')
  const subs = new Set<() => void>()
  let lang = 'zh'
  const make = (l: string) => (k: string, o?: object) => `${l}:${k}:${o ? JSON.stringify(o) : ''}`
  let t = make(lang)
  return {
    useTranslation: () => ({ t: useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f) }, () => t), i18n: { language: lang } }),
    initReactI18next: { type: '3rdParty', init() {} },
    setLang: (l: string) => { lang = l; t = make(l); subs.forEach((f) => f()) },
  }
})

type Props = {
  positions: Position[]; pending: PendingOrder[]; bulkClosing: ReadonlySet<number>; account: MT5Account; equity: number
  closingAll: boolean; onToast: () => void; quotes: Record<string, Quote>
}
let React: typeof import('react')
let createRoot: typeof import('react-dom/client').createRoot
let Positions2: typeof import('./Positions2').default
let Live: typeof import('../../store/live').StaticLiveProvider
let setLang: (l: string) => void

beforeAll(async () => {
  installFakeDom()
  React = await import('react')
  ;({ createRoot } = await import('react-dom/client'))
  ;({ StaticLiveProvider: Live } = await import('../../store/live'))
  ;({ default: Positions2 } = await import('./Positions2'))
  ;({ setLang } = (await import('react-i18next')) as unknown as { setLang: (l: string) => void })
}, 60_000)

const P1: Position = {
  ticket: 11, symbol: 'XAUUSD', side: 'BUY', volume: 0.4, profit: 40, entryPrice: 2600, currentPrice: 2601,
  stopLoss: 2590, takeProfit: 2630, login: 'A', platform: true, stale: false, swap: 0,
}
const P2: Position = { ...P1, ticket: 22, symbol: 'EURUSD', entryPrice: 1.05, currentPrice: 1.06, stopLoss: 1.04, takeProfit: 1.09, profit: 5 }
const O1: PendingOrder = { ticket: 33, symbol: 'GBPUSD', type: 'BUY_LIMIT', side: 'BUY', volume: 0.1, price: 1.2, login: 'A' }
const quote = (symbol: string, bid: number, digits: number) => ({ symbol, bid, ask: bid, digits }) as unknown as Quote
const base = (): Props => ({
  positions: [P1, P2], pending: [O1], bulkClosing: new Set(), account: { login: 'A', balance: 1000, online: true } as unknown as MT5Account,
  equity: 1045, closingAll: false, onToast: () => {},
  quotes: { XAUUSD: quote('XAUUSD', 2601, 2), EURUSD: quote('EURUSD', 1.06, 5), GBPUSD: quote('GBPUSD', 1.25, 5) },
})

const live: { root: { unmount: () => void } }[] = []
function mount(first: Props) {
  const el = newRoot()
  const root = createRoot(el as unknown as Element)
  live.push({ root })
  const draw = ({ quotes, ...p }: Props) => React.act(() => root.render(
    React.createElement(Live, { signals: [], trends: {}, activeSymbols: [], quotes, children: React.createElement(Positions2, { ...p, onCloseAll: () => {}, empty: null }) }),
  ))
  draw(first)
  return { el, draw }
}
const cards = (el: FakeNode) => el.all((n) => n.nodeName === 'LI' && (n.attrs.class ?? '').includes('dsh-tp-pos'))
const btn = (card: FakeNode, text: string) => card.all((n) => n.nodeName === 'BUTTON' && n.textContent.includes(text))[0]
const act = (fn: () => unknown) => React.act(async () => { await fn() })

beforeEach(() => { media.narrow = false; Object.values(h).forEach((f) => f.mockReset()); React && setLang('zh') })
afterEach(() => { React.act(() => live.splice(0).forEach((x) => x.root.unmount())) })

// 每个字段一个新值；少写一个类型就不过 / one new value per field; omitting a field fails type-checking
const POS: { [K in keyof Required<Position>]: Position[K] } = {
  ticket: 99, symbol: 'USOIL', side: 'SELL', volume: 0.3, profit: -7.5, entryPrice: 2599, currentPrice: 2605.5,
  stopLoss: 2580, takeProfit: 2650, login: 'Z', platform: false, stale: true, swap: -3,
}
const ORD: { [K in keyof Required<PendingOrder>]: PendingOrder[K] } = {
  ticket: 98, symbol: 'USDJPY', type: 'SELL_LIMIT', side: 'SELL', volume: 0.2, price: 1.3, stopLoss: 1.1, takeProfit: 1.4, login: 'Z',
}
// 换了单号 / 账户 / 品种就是另一张卡，旧卡会留着收起动画，所以只比对新卡 / identity changes leave a folding ghost; compare the live cards
const alive = (el: FakeNode) => cards(el).filter((c) => !c.attrs.class.includes('dsh-is-out')).map((c) => c.dump().replace(' dsh-is-new', ''))

describe('持仓卡逐行复用 / position row reuse', () => {
  for (const narrow of [false, true]) {
    describe(narrow ? '窄屏 / narrow' : '宽屏 / wide', () => {
      beforeEach(() => { media.narrow = narrow })
      const same = (next: Props) => {
        const a = mount(base())
        a.draw(next)
        expect(alive(a.el)).toEqual(alive(mount(next).el))
        return a
      }
      for (const k of Object.keys(POS) as (keyof Position)[]) {
        // 第二张没被选中，走的正是复用那条路 / the second card is unselected: exactly the reuse path
        it(`Position.${k}`, () => { same({ ...base(), positions: [P1, { ...P2, [k]: POS[k] }] }) })
        it(`Position.${k} 清空 / cleared`, () => {
          if (k === 'symbol' || k === 'side' || k === 'volume' || k === 'profit') return
          same({ ...base(), positions: [P1, { ...P2, [k]: undefined }] })
        })
      }
      for (const k of Object.keys(ORD) as (keyof PendingOrder)[]) {
        it(`PendingOrder.${k}`, () => { same({ ...base(), pending: [{ ...O1, [k]: ORD[k] }] }) })
      }
      it('批量平仓中 / bulk closing', () => {
        const on = { ...base(), bulkClosing: new Set([22]) }
        const a = same(on)
        expect(cards(a.el)[1].attrs.class).toContain('dsh-is-closing')
        a.draw(base())
        expect(cards(a.el)[1].attrs.class).not.toContain('dsh-is-closing')
      })
      it('报价小数位、挂单距离 / quote digits and pending distance', () => {
        const q = base().quotes
        same({ ...base(), quotes: { ...q, EURUSD: quote('EURUSD', 1.06, 3), GBPUSD: quote('GBPUSD', 1.27, 5) } })
      })
      it('切换账户 / another account', () => {
        same({ ...base(), account: { login: 'Z', balance: 5, online: true } as unknown as MT5Account, positions: [{ ...P1, login: 'Z', profit: 1 }], pending: [] })
      })
      it('切换语言 / language', () => {
        const a = mount(base())
        React.act(() => setLang('en'))
        expect(alive(a.el)).toEqual(alive(mount(base()).el))
        expect(alive(a.el).join('')).not.toContain('zh:')
      })
    })
  }

  it('选中会跟着换，窄屏再点收起 / selection moves; a second tap folds on narrow screens', () => {
    const a = mount(base())
    React.act(() => cards(a.el)[1].childNodes[0].click())
    expect(cards(a.el).map((c) => c.attrs.class.includes('dsh-is-sel'))).toEqual([false, true, false])
    media.narrow = true
    React.act(() => { globalThis.dispatchEvent(new Event('resize')) })
    React.act(() => cards(a.el)[1].childNodes[0].click())
    expect(cards(a.el).some((c) => c.attrs.class.includes('dsh-is-sel'))).toBe(false)
  })

  it('只重画变了的那张 / only the changed card repaints', () => {
    const a = mount(base())
    React.act(() => cards(a.el)[2].childNodes[0].click()) // 选中挂单，两张持仓都不带详情 / select the pending order
    h.logo.mockClear()
    a.draw({ ...base(), positions: [P1, { ...P2, profit: 6 }], onToast: () => {} })
    const drawn = h.logo.mock.calls.map((c) => c[0])
    expect(drawn).toContain('EURUSD')
    expect(drawn).not.toContain('XAUUSD')
  })

  it('平仓、保本用最新那份数据和回调 / close and break-even use the newest data and callbacks', async () => {
    const a = mount(base())
    const toast = vi.fn()
    let done: (v: unknown) => void = () => {}
    h.close.mockReturnValue(new Promise((r) => { done = r }))
    // 只换回调，第二张卡不重画；点下去仍要用新的 / only the callback changes, so the card isn't redrawn, yet the new one is used
    a.draw({ ...base(), positions: [P1, { ...P2, volume: 0.7 }] })
    a.draw({ ...base(), positions: [P1, { ...P2, volume: 0.7 }], onToast: toast })
    await act(() => btn(cards(a.el)[1], 'tr2.close:').click())
    expect(h.close).not.toHaveBeenCalled() // 第一下只是确认 / the first tap only arms
    await act(() => btn(cards(a.el)[1], 'tr2.qk.armClose').click())
    expect(h.close).toHaveBeenCalledTimes(1)
    expect(h.close.mock.calls[0][0]).toMatchObject({ ticket: 22, symbol: 'EURUSD', side: 'BUY', mt5Login: 'A', volume: undefined })
    // 请求没回来：这张写平仓中，所有卡的按钮都禁用 / in flight: this card shows closing and every card's buttons are disabled
    expect(cards(a.el)[1].attrs.class).toContain('dsh-is-closing')
    for (const c of cards(a.el)) expect(c.all((n) => n.attrs.class === 'dsh-tp-qk')[0].childNodes[0].attrs.disabled).toBe('')
    await act(() => done({ id: 'o', status: 'REJECTED', message: null }))
    expect(toast).toHaveBeenCalledTimes(1)
    for (const c of cards(a.el)) expect(c.all((n) => n.attrs.class === 'dsh-tp-qk')[0].childNodes[0].attrs.disabled).toBeUndefined()

    h.modify.mockResolvedValue({ id: 'o', status: 'FILLED' })
    a.draw({ ...base(), positions: [P1, { ...P2, entryPrice: 1.055, takeProfit: 1.1 }], onToast: toast })
    await act(() => btn(cards(a.el)[1], 'tr2.qk.be:').click())
    await act(() => btn(cards(a.el)[1], 'tr2.qk.armBe').click())
    expect(h.modify.mock.calls[0][0]).toMatchObject({ ticket: 22, stopLoss: 1.055, takeProfit: 1.1 })
  })
})
