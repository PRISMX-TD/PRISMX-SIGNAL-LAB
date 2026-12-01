// 顶栏「对比」按钮，单独一个文件：页面静态引它，CompareDialog 本体则按需加载。
// The top-bar Compare button, in its own file: the page imports it statically while the
// CompareDialog itself is lazy-loaded.
import { useTranslation } from 'react-i18next'
import { Ico, RI } from '../replay/icons'
import './compare.css'

// 顶栏上的「对比」按钮（页面自己管弹窗开关）/ the top-bar Compare button (the page owns the dialog state)
export default function CompareButton({ count, onClick, className = '', showLabel = false }: { count: number; onClick: () => void; className?: string; showLabel?: boolean }) {
  const { t } = useTranslation()
  const label = String(t('charts.compare.button'))
  return (
    <button type="button" className={`${className} ${count > 0 ? 'on' : ''}`} title={label} aria-label={count > 0 ? `${label} (${count})` : label} onClick={onClick}>
      <Ico>{RI.compare}</Ico>
      {showLabel && <span>{label}</span>}
      {count > 0 && <em className="cmp-count">{count}</em>}
    </button>
  )
}
