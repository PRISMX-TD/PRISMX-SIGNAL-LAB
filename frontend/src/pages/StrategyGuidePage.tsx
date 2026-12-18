// 平台策略详情页（/app/strategy/:id），从信号页「策略介绍」点进来。2.0 版式见 components/sig2/StrategyGuide2.tsx。
// 数据仍是只读的 GET /signals/platform-strategies（只返回已发布条目），整份拉回来按 id 取；
// 刻意不展示胜率、盈亏金额等业绩数字，风险回报比是策略参数。
//
// Platform strategy detail page (/app/strategy/:id), reached from the signals page's strategy guide
// tab. The 2.0 layout lives in components/sig2/StrategyGuide2.tsx; the data is still the read-only
// published list, picked by id, with no performance figures.
import { useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { StrategyDetail2 } from '../components/sig2/StrategyGuide2'

export default function StrategyGuidePage() {
  const { t } = useTranslation()
  const { id } = useParams<{ id: string }>()
  return (
    <div className="dsh dsh-sg dsh-sg-strats">
      <h1 className="sr-only">{t('nav.signals')}</h1>
      <StrategyDetail2 id={id ?? ''} />
    </div>
  )
}
