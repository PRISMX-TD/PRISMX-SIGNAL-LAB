// 升级 / 续费 PRO 一律找客服（2026-12-25 起，自助付款的升级页封存，见 pages/UpgradePage）。全站入口都用
// UPGRADE_CONTACT 这一个地址：客服页看到它就弹出写好的工单（SupportPage）。
// 未登录的人从首页点进来要先注册 / 登录：markUpgradeIntent 记一笔，登录后的统一目的地
// （compIntent 的 postAuthDestination）看到它就送去客服页，到了由客服页清掉。一小时没走完就作废。
//
// Upgrading and renewing PRO goes through support (since 2026-12-25; the self-serve page is sealed, see
// pages/UpgradePage). Every entry uses this one address, and the support page answers it with a pre-filled
// ticket. Logged-out visitors on the home page sign up or in first: markUpgradeIntent leaves a note that
// postAuthDestination (compIntent) reads, and the support page clears it on arrival. It lapses after an hour.
import { readJson, removeStorage, writeJson } from './safeStorage'

export const UPGRADE_CONTACT = '/support?upgrade=1'

const KEY = 'prismx.upgradeIntent'
const TTL_MS = 60 * 60 * 1000

export function markUpgradeIntent(): void {
  writeJson(KEY, Date.now())
}

export function hasUpgradeIntent(): boolean {
  const age = Date.now() - Number(readJson<unknown>(KEY, NaN))
  return age >= 0 && age <= TTL_MS
}

export function clearUpgradeIntent(): void {
  removeStorage(KEY)
}
