// 首页提示：轮盘可玩且还有未用券时出现，点了进 /lucky。v2 起 luckyTickets 是本人能看到的各期未用券合计。
// Dashboard nudge when tickets are waiting; links to /lucky. Since v2 luckyTickets sums every visible open round.
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { useAuth } from '../../store/auth'

export default function LuckyTicketsCard() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const n = user?.luckyTickets ?? 0
  if (!user?.luckyWheelVisible || n <= 0) return null
  return (
    // 2.0：仪表盘提示位里的一颗胶囊（v2-r-bits.css 的 .v2b-hint）/ 2.0: a pill in the dashboard hint stack
    <Link to="/lucky" className="v2b-hint">
      <span className="v2b-hint-tx">{t('lucky.cardTitle', { n })}</span>
      <span className="v2b-hint-cta">{t('lucky.cardCta')} →</span>
    </Link>
  )
}
