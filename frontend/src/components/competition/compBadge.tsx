// 榜单名字旁边那枚小徽章 / the small badge next to a name on a board
import BadgeIcon from '../badges/BadgeIcon'

export function badgeOf(id: string | null | undefined, tier?: number | null) {
  return id ? <BadgeIcon id={id} tier={tier ?? 0} earned size={18} /> : null
}
