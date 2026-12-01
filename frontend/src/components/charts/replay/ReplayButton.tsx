// 顶栏「回放」按钮，单独一个文件：页面静态引它，回放控制条 ReplayBar 则按需加载。
// The top-bar Replay button, in its own file: the page imports it statically while ReplayBar
// itself is lazy-loaded.
import { useTranslation } from 'react-i18next'
import type { ReplayApi } from '../useChartData'
import { Ico, RI } from './icons'
import './replay.css'

// 顶栏上的「回放」按钮：没在回放 → 进入选起点；正在选 → 取消；正在回放 → 退出。
// The top-bar Replay button: idle → pick a start; picking → cancel; replaying → exit.
export default function ReplayButton({ replay, className = '', showLabel = false, disabled = false }: {
  replay: ReplayApi
  className?: string
  showLabel?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const on = replay.active || replay.selecting
  const label = String(t(replay.active ? 'charts.replay.exitTip' : 'charts.replay.start'))
  return (
    <button type="button" className={`${className} ${on ? 'on' : ''}`} aria-pressed={on} title={label} aria-label={label} disabled={disabled}
      onClick={() => {
        if (replay.active) replay.exit()
        else if (replay.selecting) replay.cancelSelect()
        else replay.beginSelect()
      }}>
      <Ico>{RI.replay}</Ico>
      {showLabel && <span>{t('charts.replay.start')}</span>}
    </button>
  )
}
