// 平台策略详情页（/app/strategy/:id），从信号页「策略介绍」点进来。2.0 版式见 components/sig2/StrategyGuide2.tsx。
// 数据仍是只读的 GET /signals/platform-strategies（只返回已发布条目），整份拉回来按 id 取；
// 刻意不展示胜率、盈亏金额等业绩数字，风险回报比是策略参数。
// 样稿里详情就开在「策略介绍」页签下面，所以上面照样是信号页的页签（点「策略介绍」回列表）。
//
// Platform strategy detail page (/app/strategy/:id), reached from the signals page's strategy guide
// tab. The 2.0 layout lives in components/sig2/StrategyGuide2.tsx; the data is still the read-only
// published list, picked by id, with no performance figures. As in the sample, the signals page's
// tab bar stays on top (the strategies tab leads back to the list).
import { useNavigate, useParams } from 'react-router-dom'
import { StrategyDetail2 } from '../components/sig2/StrategyGuide2'
import { SigMHead, SigTabBar } from '../components/sig2/SigTabs'

export default function StrategyGuidePage() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  return (
    <div className="dsh dsh-sg dsh-sg-strats">
      <SigMHead />
      <SigTabBar active="strategies" onPick={(k) => navigate(k === 'signals' ? '/app' : `/app?tab=${k}`)} />
      <div role="tabpanel" id="signals-panel" aria-labelledby="signals-tab-strategies">
        <StrategyDetail2 id={id ?? ''} />
      </div>
    </div>
  )
}
