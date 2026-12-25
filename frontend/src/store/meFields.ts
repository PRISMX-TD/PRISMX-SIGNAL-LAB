// refreshUser 从 GET /auth/me 带回来的那些字段，只在这里列一份：内存里的登录态和本机缓存都用它。
// 以前两处各抄一遍，漏抄一个字段就会出现「刷新后入口又没了」（2026-10-22 幸运轮盘上线当天踩过）。
// 新增一个搭这趟车的字段，只改这里。
// The fields refreshUser brings back from GET /auth/me, listed once: both the in-memory session and the
// cached copy use it. They used to be spelled out twice, and missing one made an entry disappear after a
// reload (hit on the lucky wheel's launch day, 2026-10-22). Add a new field here only.
import type { userApi } from '../api/client'
import type { User } from '../api/types'

export type UserMe = Awaited<ReturnType<typeof userApi.me>>

export function meFields(me: UserMe, prev: User) {
  return {
    // 角色也搭这趟车：后台改成客服 / 撤销客服后，刷新即生效，不必重新登录。
    // Role rides along too: promotion to / removal from support applies on refresh, no re-login.
    role: me.role ?? prev.role,
    plan: me.plan,
    planIsTrial: me.planIsTrial,
    planExpiresAt: me.planExpiresAt,
    // 游戏化可见性也搭这一趟车：见 User.gamificationVisible 的说明——
    // 它同样不在登录响应里，Layout/UserMenu 的入口靠这次刷新才补上。
    // 排行榜可见性是独立开关，同一趟车、同一先例。
    // Gamification visibility rides along too — see User.gamificationVisible;
    // it's likewise absent from the login response, and the nav entries
    // only appear once this refresh fills it in. Leaderboard visibility is
    // a separate switch, riding the same trip on the same precedent.
    gamificationVisible: me.gamificationVisible,
    leaderboardVisible: me.leaderboardVisible,
    // 比赛可见性是第三个独立内测开关，搭同一趟车——先例同上两行。
    // Competitions visibility is a third, independent beta switch riding
    // the same trip — same precedent as the two lines above.
    competitionsVisible: me.competitionsVisible,
    // 幸运轮盘入口与本期未用券数：第四个内测开关，同一趟车、同一先例。漏了这两行时
    // 开关开着入口也出不来（2026-10-22 上线当天踩过）。
    // Lucky wheel entry + unused tickets: the fourth beta switch, same trip. Leaving these
    // out kept the entry hidden with the switch on (hit on launch day, 2026-10-22).
    luckyWheelVisible: me.luckyWheelVisible,
    luckyTickets: me.luckyTickets,
    personaVisible: me.personaVisible,
    fundamentalsVisible: me.fundamentalsVisible,
    // 等级/称号同样搭这趟车：后端只在 gamificationVisible 为真时算，
    // 否则是 null——UserMenu 的角标靠这两个字段渲染，不用再单独请求。
    // Level/title ride the same trip: the backend only computes these
    // when gamificationVisible is true for this user, else null —
    // UserMenu's badge renders off these two fields with no extra request.
    gamificationLevel: me.gamificationLevel,
    gamificationTitle: me.gamificationTitle,
    // 昵称欠费标记：这一趟是强制上线前那批会话唯一的补票机会——他们缓存
    // 的 user 里根本没有这个键，不刷新就永远绕过守卫。
    // The nickname flag: this trip is the only chance for sessions that
    // predate the rollout, whose cached user has no such key and would
    // otherwise slip past the guard forever.
    needsNickname: me.needsNickname,
    // 代理入口开关，搭同一趟车（见 User.isAgent）/ agent entry flag, same trip
    isAgent: me.isAgent,
    // 邮箱验证状态：在别的设备 / 标签页点完验证链接后，这一趟把提示条撤掉。
    // Email verification: clears the banner after verifying elsewhere.
    emailVerified: me.emailVerified,
    // 待报名的推广比赛：登录响应里可能没有，这一趟补上（老后端没有这个键 → null）。
    // Pending promo competition: may be missing from the login response; filled here
    // (older backends lack the key → null).
    pendingCompetition: me.pendingCompetition ?? null,
  }
}
