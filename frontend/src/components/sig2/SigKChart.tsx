// 2.0 小 K 线图的外壳：图表库（约 60 KB）和真正的图（SigKChartImpl）按需加载，不再跟着信号页、
// 交易页首屏一起下。加载期间占着同样大小的框，不会跳版。
// 不用 lazyRetry：它失败会整页重载，图只是附带的，不能打断正在进行的下单、平仓；这里只在框里写「没加载出来」。
//
// Shell of the 2.0 small candle chart: the chart library (~60 KB) and the chart itself (SigKChartImpl)
// load on demand instead of with the signals / trade page. The same box is held meanwhile, so nothing shifts.
// Not lazyRetry: it reloads the page on failure, and a side chart must never interrupt an order or a close;
// a failure only shows a note inside the box.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { onIdle, shouldSkipPrefetch } from '../../utils/idle'
import type { SigKChartProps } from './SigKChartImpl'

export { K_TFS, tradeTf } from './sigK'
export type { KLevels, KTf, KTrade } from './sigK'

type Impl = typeof import('./SigKChartImpl').default
const RETRY_MS = [500, 1500, 4000]
let ready: Impl | null = null
let loading: Promise<Impl> | null = null

async function fetchImpl(): Promise<Impl> {
  for (let i = 0; ; i++) {
    try {
      return (await import('./SigKChartImpl')).default
    } catch (err) {
      if (i >= RETRY_MS.length) throw err
      await new Promise((r) => setTimeout(r, RETRY_MS[i]))
    }
  }
}

function load(): Promise<Impl> {
  if (!loading) {
    loading = fetchImpl()
    // 失败后清掉，下次打开图再试 / clear on failure so the next open tries again
    loading.then((c) => { ready = c }, () => { loading = null })
  }
  return loading
}

// 页面代码到手后趁空闲先拉好，点开图时多半已经在了；省流量 / 2G 不预取。
// Warm it on idle once the page code is in, so opening a chart rarely waits; skipped on Save-Data / 2G.
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !shouldSkipPrefetch()) onIdle(() => { load().catch(() => {}) }, 3000)

export default function SigKChart(props: SigKChartProps) {
  const { t } = useTranslation()
  const [Chart, setChart] = useState<Impl | null>(() => ready)
  const [failed, setFailed] = useState(false)
  const { symbol, tf, className } = props
  useEffect(() => {
    if (Chart) return
    let alive = true
    setFailed(false)
    load().then((c) => { if (alive) setChart(() => c) }, () => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [Chart, symbol, tf])
  if (Chart) return <Chart {...props} />
  return (
    <div className={className ? `dsh-sd-chart dsh-kl ${className}` : 'dsh-sd-chart dsh-kl'} role="img"
      aria-label={t('sig2.chartAria', { sym: symbol, tf })}>
      <span className="dsh-kl-wait" role={failed ? 'status' : undefined}>{failed ? t('sig2.kl.fail') : t('common.loading')}</span>
    </div>
  )
}
