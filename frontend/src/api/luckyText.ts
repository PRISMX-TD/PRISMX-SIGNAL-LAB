// 幸运轮盘的英文版（rev 63）：非中文界面把期名、奖品名、说明、领取提示换成管理员填的英文版；
// 没填就保留中文那一份。在 luckyApi 拿到数据时换好，转盘、奖品格、开奖结果、奖品单都不用各自判断。
// Lucky-wheel English copies (rev 63): outside Chinese UIs the round name, prize name, description and claim
// hint become the admin's English versions, falling back to the Chinese text. Swapped in by luckyApi on
// arrival, so the wheel, tiles, reveal and slips need no logic of their own.
import i18next from 'i18next'
import type { LuckyDraw, LuckyRoundPublic, LuckySpinResult, LuckyState } from './luckyTypes'

export const zhUi = (lang = i18next.resolvedLanguage || i18next.language || 'zh') => lang.toLowerCase().startsWith('zh')
const en = <T extends string | null | undefined>(zh: T, eng: string | null | undefined): T | string =>
  eng && eng.trim() ? eng.trim() : zh

type Texts = { name: string; nameEn?: string | null; description?: string | null; descriptionEn?: string | null
  claimHint?: string | null; claimHintEn?: string | null }
export function localizePrize<T extends Texts>(p: T, zh = zhUi()): T {
  if (zh) return p
  const out = { ...p, name: en(p.name, p.nameEn) as string }
  if ('description' in p) out.description = en(p.description, p.descriptionEn) as string | null
  if ('claimHint' in p) out.claimHint = en(p.claimHint, p.claimHintEn) as string | null
  return out
}
export const localizeRound = <T extends LuckyRoundPublic>(r: T, zh = zhUi()): T =>
  zh ? r : { ...r, name: en(r.name, r.nameEn) as string }
export const localizeDraw = <T extends LuckyDraw>(d: T, zh = zhUi()): T => zh ? d : {
  ...d, prize: localizePrize(d.prize, zh), roundName: en(d.roundName, d.roundNameEn) as string,
  ...('round' in d && (d as unknown as LuckySpinResult).round
    ? { round: localizeRound((d as unknown as LuckySpinResult).round, zh) } : {}),
}
export const localizeState = (s: LuckyState, zh = zhUi()): LuckyState => zh ? s : {
  ...s, rounds: s.rounds.map((x) => ({ ...x, round: localizeRound(x.round, zh), prizes: x.prizes.map((p) => localizePrize(p, zh)) })),
}
