// 指标重算的闸门：K 线数值、实例、设置都和上次算的时候一样，就不必再算一遍（轮询每 3–10 秒来一次、
// 挂载时好几个 effect 各叫一次）。K 线数组是原地改的，所以按数值比对一份拷贝，不能只比引用。
// 拿不准就算：只要有一处不同（形成中那根动了一跳也算），或上次用了别的品种 / 小周期 K 线
// （它们靠「被要到」才补最新），都照常重算。
// Gate for indicator recomputes: when candle values, instances and settings all equal the last run,
// skip it (the poll asks every 3–10 s and several mount effects ask one after another). The candle
// array is mutated in place, so values are compared against a copy, never by reference alone. When in
// doubt, compute: any difference (one tick on the forming bar included) runs it, and so does a last
// run that used other-symbol / lower-timeframe bars, which only refresh when asked for.
import type { Candle } from '../../../api/types'

export class RecomputeGate {
  private n = -1
  private snap = new Float64Array(0)
  private refs: readonly unknown[] = []
  private external = false

  /** 与上次算的时候完全一样 / everything equals the last run */
  same(bars: readonly Candle[], refs: readonly unknown[]): boolean {
    if (this.external || bars.length !== this.n || refs.length !== this.refs.length) return false
    for (let i = 0; i < refs.length; i++) if (refs[i] !== this.refs[i]) return false
    const s = this.snap
    // 从最新往回比：变化几乎总在尾部 / newest first: changes are nearly always at the tail
    for (let i = this.n - 1, k = i * 6; i >= 0; i--, k -= 6) {
      const b = bars[i]
      if (b.c !== s[k + 4] || b.t !== s[k] || b.h !== s[k + 2] || b.l !== s[k + 3] || b.o !== s[k + 1] || b.v !== s[k + 5]) return false
    }
    return true
  }

  /** 记下这次算的输入；external = 用到了图外的 K 线 / remember this run's inputs; external = bars from outside the chart were used */
  done(bars: readonly Candle[], refs: readonly unknown[], external: boolean): void {
    this.refs = refs
    this.external = external
    this.n = bars.length
    if (external) return
    const need = bars.length * 6
    if (this.snap.length < need) this.snap = new Float64Array(need + 600)
    const s = this.snap
    for (let i = 0, k = 0; i < bars.length; i++, k += 6) {
      const b = bars[i]
      s[k] = b.t; s[k + 1] = b.o; s[k + 2] = b.h; s[k + 3] = b.l; s[k + 4] = b.c; s[k + 5] = b.v
    }
  }

  reset(): void { this.n = -1; this.refs = [] }
}
