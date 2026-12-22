// SigKChart 的类型和周期表：不碰图表库，外壳引用它不会把图表库带进来。
// Types and timeframe table of SigKChart: free of the chart library, so importing them never pulls it in.
export type KTf = 'M1' | 'M5' | 'M15' | 'H1' | 'H4'
export const K_TFS: KTf[] = ['M5', 'M15', 'H1', 'H4']
export const INTERVAL: Record<KTf, { iv: string; sec: number }> = { M1: { iv: '1', sec: 60 }, M5: { iv: '5', sec: 300 }, M15: { iv: '15', sec: 900 }, H1: { iv: '60', sec: 3600 }, H4: { iv: '240', sec: 14400 } }

// endMs：已结束的信号画到结束那一刻，进行中的为 null（画到右边）/ ended signals stop their zones at endMs
// 止损 / 止盈 / 开仓时刻可以缺：持仓常常没设止盈，也不带开仓时刻（区间就从图的左边画起）。
// SL / TP / open time may be missing: positions often lack a TP and carry no open time (zones then start at the left edge).
export interface KLevels { entry: number; sl: number | null; tp: number | null; bornMs: number | null; endMs: number | null; side: 'BUY' | 'SELL' }

/** 一笔已平仓的单 / one closed trade (prices may be missing on old records) */
export interface KTrade { side: 'BUY' | 'SELL'; openMs: number; closeMs: number; open: number; close: number | null; sl: number | null; tp: number | null; exitsMs?: number[]; win: boolean }

/** 按持仓时长和多久以前挑周期（样稿同一套）/ pick the interval from hold time and age (as the sample) */
export function tradeTf(x: Pick<KTrade, 'openMs' | 'closeMs'>): KTf {
  const min = (x.closeMs - x.openMs) / 60000, ago = (Date.now() - x.closeMs) / 86400000
  return min < 45 && ago < 3.5 ? 'M1' : min < 170 && ago < 18 ? 'M5' : min < 900 && ago < 55 ? 'M15' : 'H1'
}
