// 全站统一页头 / the one page head used by every logged-in page.
//
// 2026-09-08 之前每一页各写一套：订单页是「等宽大写眉题 + 42px 标题 + 光谱线」，
// 成长页 26px 标题配页签，账户页只有一行 13px 灰字，绑定 / 策略 / 客服又是另外
// 三种 26px 变体。同一个产品的同一层级有六种写法，读起来像六个产品。
//
// 现在只有这一套（就是信号板先用起来的那套）：
//   标题 26px 展示字宽白字
//   副题 13px 说明灰，最长 64ch
//   可选的返回链接（详情页用）
// 样式在 styles/page-head.css。
//
// Before 2026-09-08 every page rolled its own head: the orders page had a
// mono-caps eyebrow, a 42px title and the spectral rule; growth used 26px with
// tabs; account had a single 13px grey line; bind / strategies / support were
// three more 26px variants. One product, one level of hierarchy, six voices.
// Now there is one recipe (the one the signal board adopted first): a 26px
// display-width title, a 13px subtitle capped at 64ch, and an optional back link
// for detail pages. Styled by styles/page-head.css.
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

interface Props {
  title?: ReactNode
  subtitle?: ReactNode
  // 返回：给 to 渲染路由链接，给 onClick 渲染按钮（视图切换不走路由的页面，如客服工单）。
  // Back: `to` renders a router link, `onClick` a button (pages whose views are state, not routes).
  back?: { to?: string; onClick?: () => void; label: string }
  // 语义层级：独立页面用 h1，页签内的看板用 h2（默认）。
  // Semantic level: h1 for a standalone page, h2 (default) for a board inside tabs.
  as?: 'h1' | 'h2'
}

// 也给不走 PageHead 的返回链接用（个人主页、比赛详情、登录页），全站只有这一种返回箭头。
// Also used by back links that don't go through PageHead, so the app has one back arrow.
export function BackChevron() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
  )
}

export default function PageHead({ title, subtitle, back, as = 'h2' }: Props) {
  const Tag = as
  return (
    <div className="page-head">
      {(title != null || back) && <div className="page-head-title">
        {back && (back.to ? (
          <Link to={back.to} className="page-head-back">
            <BackChevron />
            {back.label}
          </Link>
        ) : (
          <button type="button" onClick={back.onClick} className="page-head-back">
            <BackChevron />
            {back.label}
          </button>
        ))}
        {title != null && <Tag className="font-display">
          <span className="page-head-name">{title}</span>
        </Tag>}
        {subtitle && <p>{subtitle}</p>}
      </div>}
    </div>
  )
}
