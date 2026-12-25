// 休市提示：节假日报价停住时不能说「周末只有加密货币可交易」，要说还能平仓。
// Closed-market text: a stalled price gets its own wording (closes still work), not the weekend one.
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { useMarketClosedText, type MarketState } from './useMarketStatus'

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k }),
}))

const Probe = ({ s }: { s: MarketState }) => <>{useMarketClosedText(s)}</>
const text = (source: 'gateway' | 'stale', closed = true, reopenText = '') => renderToStaticMarkup(
  <Probe s={{ closed, reopenText, status: { symbol: 'BTCUSD', open: !closed, source, nextOpenAt: null } }} />,
)

describe('useMarketClosedText', () => {
  it('picks the wording by reason', () => {
    expect(text('stale')).toBe('order.quotesStalled')
    expect(text('gateway')).toBe('order.marketClosed')
    expect(text('gateway', true, '12-28 07:00')).toBe('order.marketClosedUntil')
    expect(text('stale', false)).toBe('')
  })
})
