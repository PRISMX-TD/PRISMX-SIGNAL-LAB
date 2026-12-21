// 基本面分析（2026-12-10，原名「经济数据面」）：每个品种给出「偏多 / 中性 / 偏空」和主要原因，能看到每个因素。
// 数据全来自免费公开来源（美联储 / 财政部、CFTC、GDELT、FXSSI）和我们自己的财经日历、报价，见后端
// services/fundamentals。正式推出前只有管理员看得到：入口按 /auth/me 的 fundamentalsVisible 露，接口
// 对其他人回 404；管理员在页面顶部可以一键公开 / 收回。只做展示和分析，不接进信号或下单。
// 2026-12-18 换成 2.0（components/inf2/Fundamentals2）：一条线上看所有品种，选一个看它的分是怎么加出来的。
// Economic-data panel: a bullish / neutral / bearish read per symbol and its reasons. Admin-only until launch
// (entry follows fundamentalsVisible, the API 404s for others); admins publish / unpublish from the banner.
// Display only, never wired into signals. Switched to the 2.0 layout on 2026-12-18.
import { Navigate } from 'react-router-dom'
import Fundamentals2 from '../components/inf2/Fundamentals2'
import { useAuth } from '../store/auth'

export default function FundamentalsPage() {
  const { user } = useAuth()
  if (user && !user.fundamentalsVisible) return <Navigate to="/dashboard" replace />
  return (
    <div className="dsh dsh-info dsh-fu">
      <Fundamentals2 isAdmin={user?.role === 'admin'} enabled={!!user?.fundamentalsVisible} />
    </div>
  )
}
