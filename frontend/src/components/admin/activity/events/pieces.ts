// 会员、交易、管理员设置几类事件共用的句子段落 / shared passages for membership, trading and settings events
import type { TFunction } from 'i18next'
import type { ActivityPerson } from '../../../../api/types'
import { bjDate, bjDateTime } from '../time'
import { str, none, lbl, UUID_RE, q, clip, obj, pairOf, num, noteSuffix, fmtPx, symDigits, pnlPiece, sentence, subj, fmtLots, arr, lowerFirst, type Piece, type P, type Ctx, type Part } from './kit'
import { whyPiece } from './reasons'

/** 到期时间的变化：「到期 2026-10-09 → 2026-11-09」或只有新值时「到期 2026-11-09」。
 *  Expiry change, or just "until X" when there is no old value. */
export function expiryPiece(t: TFunction, oldIso: unknown, newIso: unknown): Piece {
  const a = str(oldIso)
  const b = str(newIso)
  if (a && a !== b) return t('admin.log.x.expiryChange', { a: bjDate(a), b: b ? bjDate(b) : none(t) })
  return b ? t('admin.log.x.until', { d: bjDate(b) }) : null
}

export function roleLabel(t: TFunction, v: unknown): string {
  const s = str(v)
  return s ? lbl(t, `admin.log.v.role.${s}`, s) : none(t)
}

export const personName = (p: ActivityPerson | P | null | undefined): string | null =>
  p ? str((p as P).nickname) ?? str((p as P).email) ?? str((p as P).id) : null

/** 通用的值 → 文字。布尔用「开 / 关」（设置项都是开关）或「是 / 否」；JSON 不进句子。
 *  Generic value → text. Booleans as on/off (settings are toggles) or yes/no; no JSON. */
export function fmtVal(t: TFunction, v: unknown, bools: 'onoff' | 'yesno' = 'onoff'): string {
  if (v == null || v === '') return t('admin.log.v.empty')
  if (typeof v === 'boolean') return t(bools === 'onoff' ? (v ? 'admin.log.v.on' : 'admin.log.v.off') : (v ? 'admin.log.v.yes' : 'admin.log.v.no'))
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return bjDateTime(v)
    if (UUID_RE.test(v.trim())) return t('admin.log.v.anId')
    return q(t, clip(v))
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return t('admin.log.v.empty')
    const shown = v.slice(0, 5).map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : t('admin.log.v.complex')))
    const s = shown.join(t('admin.log.list'))
    return v.length > 5 ? s + t('admin.log.x.andMore', { count: v.length - 5 }) : s
  }
  return t('admin.log.v.complex')
}

/** 「标签 旧 → 新」；任一侧是对象时只说「已修改」。/ "label old → new"; objects only say "changed". */
export function changeText(t: TFunction, label: string, a: unknown, b: unknown, bools: 'onoff' | 'yesno' = 'onoff'): string {
  if (obj(a) || obj(b)) return t('admin.log.x.changed', { label })
  return t('admin.log.x.change', { label, a: fmtVal(t, a, bools), b: fmtVal(t, b, bools) })
}

/** 列太长就只列前 3 项再加「等 N 项」。/ Long lists show three items plus "and N more". */
export function capItems(t: TFunction, items: string[], max = 3): string[] {
  if (items.length <= max) return items
  return [...items.slice(0, max - 1), t('admin.log.x.moreItems', { count: items.length - (max - 1) })]
}

// ---------- 会员相关的几段（admin.user_plan / user_edit / bulk_edit 共用）----------
// ---------- Membership pieces shared by user_plan / user_edit / bulk_edit ----------
export function planPieces(t: TFunction, p: P): string[] {
  const out: string[] = []
  const plan = pairOf(p.plan)
  if (plan) out.push(t('admin.log.x.planChange', { a: str(plan[0]) ?? none(t), b: str(plan[1]) ?? none(t) }))
  const exp = pairOf(p.expires)
  if (exp) {
    const a = str(exp[0])
    const b = str(exp[1])
    out.push(t('admin.log.x.expiryChange', { a: a ? bjDate(a) : none(t), b: b ? bjDate(b) : none(t) }))
  }
  const note = pairOf(p.note)
  if (note) {
    const a = str(note[0])
    const b = str(note[1])
    if (!b) out.push(t('admin.log.x.noteCleared'))
    else if (!a) out.push(t('admin.log.x.noteSet', { b: q(t, clip(b)) }))
    else out.push(t('admin.log.x.noteChange', { a: q(t, clip(a)), b: q(t, clip(b)) }))
  }
  return out
}

// ---------- 交易相关 / trading ----------
export function closeLike(c: Ctx, k: 'close' | 'ptp'): Part[] {
  const { t, p, item } = c
  const vol = num(p.vol)
  const pos = num(p.pos_vol)
  const remain = num(p.remain)
  const gone = p.gone === true || (item.tags ?? []).includes('gone')
  const note = noteSuffix(t, p.note)
  const px = num(p.px)
  const tail: Piece[] = [
    px != null ? t('admin.log.x.filled', { px: fmtPx(px, symDigits(p.sym, px)) }) : null,
    pnlPiece(t, p.pnl, p.pnl_pending),
    whyPiece(c),
  ]
  if (gone) return sentence(t, t(`admin.log.ev.${k}.gone`) + note, subj(t, p.sym, p.side, vol))
  if (p.partial === true) {
    let head = vol != null ? t(`admin.log.ev.${k}.partial`, { v: fmtLots(vol) }) : t(`admin.log.ev.${k}.partialNoVol`)
    if (pos != null) {
      head += remain != null
        ? t('admin.log.x.ofRemain', { pos: fmtLots(pos), remain: fmtLots(remain) })
        : t('admin.log.x.ofPos', { pos: fmtLots(pos) })
    }
    return sentence(t, head + note, subj(t, p.sym, p.side, null), tail)
  }
  return sentence(t, t(`admin.log.ev.${k}.full`) + note, subj(t, p.sym, p.side, vol), tail)
}

type SlOp = 'set' | 'move' | 'remove' | 'same' | 'changed'
export function sltpLeg(t: TFunction, which: 'sl' | 'tp', op: unknown, v: number | null, prev: number | null, d: number): string {
  const f = (x: number) => fmtPx(x, d)
  const o = (str(op) ?? 'changed') as SlOp
  if (o === 'set' && v != null) return t(`admin.log.ev.sltp.set_${which}`, { v: f(v) })
  if (o === 'move' && v != null && prev != null) return t(`admin.log.ev.sltp.move_${which}`, { a: f(prev), b: f(v) })
  if (o === 'remove') return prev != null ? t(`admin.log.ev.sltp.remove_${which}`, { a: f(prev) }) : t(`admin.log.ev.sltp.removeNoPrev_${which}`)
  if (o === 'same') return t(`admin.log.ev.sltp.same_${which}`)
  return v != null ? t(`admin.log.ev.sltp.changed_${which}`, { v: f(v) }) : t(`admin.log.ev.sltp.cleared_${which}`)
}

export function autoSlHead(c: Ctx): string {
  const { t, p } = c
  const sl = num(p.sl)
  const prev = num(p.prev_sl)
  const moves = num(p.moves) ?? 1
  const mode = str(p.mode)
  if (sl == null) return t('admin.log.ev.autosl.unknown')
  const d = symDigits(p.sym, sl, prev)
  const a = prev != null ? fmtPx(prev, d) : null
  const b = fmtPx(sl, d)
  if (moves > 1) {
    const base = mode === 'trail' ? 'trailN' : 'multi'
    return a ? t(`admin.log.ev.autosl.${base}`, { n: moves, a, b }) : t(`admin.log.ev.autosl.${base}To`, { n: moves, b })
  }
  if (mode === 'be') return t('admin.log.ev.autosl.be', { v: b }) + (a ? t('admin.log.x.was', { a }) : '')
  if (mode === 'restore') return t('admin.log.ev.autosl.restore', { v: b })
  if (mode === 'trail') return a ? t('admin.log.ev.autosl.trail', { a, b }) : t('admin.log.ev.autosl.trailTo', { b })
  return a ? t('admin.log.ev.autosl.move', { a, b }) : t('admin.log.ev.autosl.set', { b })
}

// 自动仓管设置项：后端存的是 API 的 camelCase（beTriggerR），契约例子里是 snake_case
// （be_trigger_r）——去掉下划线、转小写之后是同一个键，两种都认。
// Auto-manage fields arrive as the API's camelCase (beTriggerR) while the contract
// example uses snake_case (be_trigger_r); lower-cased without underscores they match.
export const normField = (f: string) => f.replace(/_/g, '').toLowerCase()
export function autoValue(key: string, v: unknown, t: TFunction): string {
  const n = num(v)
  if (n == null) return fmtVal(t, v)
  if (key === 'ptpfraction') return `${Math.round((n <= 1 ? n * 100 : n) * 10) / 10}%`
  if (key.endsWith('r')) return `${n}R`
  return String(n)
}

// ---------- 管理员设置类 / admin settings ----------
interface SettingChange { group: string | null; key: string | null; old: unknown; new: unknown; raw?: P }
export function settingChanges(p: P, groupField = true): SettingChange[] {
  const list = arr(p.changes).map(obj).filter((x): x is P => !!x)
  const rows = list.length ? list : [p]
  return rows.map((r) => ({ group: groupField ? str(r.group) : null, key: str(r.key), old: r.old, new: r.new, raw: r }))
}

// 平台设置的分组（契约 admin.setting 的 group）。2026-09-19（cbe9377）之前，每个设置端点
// 整组只记一行 `setting:<group>`：旧值恒空、新值是整组 JSON。后端把它报成 group=null、
// key=<group>，与券商锁那组两段式的 `setting:<key>` 同形——不认出来，就会读成
// 「合作券商限制：pricing已修改」。认出来之后按组名显示，整组 JSON 拆成逐项。
// Platform-settings groups (the contract's admin.setting `group`). Before 2026-09-19
// (cbe9377) every settings endpoint logged the whole group as one `setting:<group>` row,
// old always empty and new the whole JSON. The backend reports it as group=null,
// key=<group> — the same shape as the broker lock's two-part `setting:<key>` — so unless
// it is recognised it reads as "Partner broker lock: pricing changed". Recognised, it gets
// the group's name and the JSON is split into one item per key.
export const SETTING_GROUPS: ReadonlySet<string> = new Set([
  'pricing', 'trial', 'email_gate', 'social', 'candle_history', 'strategy', 'strategy_costs', 'winrate', 'platform_strategies',
])

/**
 * admin.setting 的每一项，旧式整组行拆成逐键（旧值没记，按 null）。也认后端把它规整成
 * group=<group>、key=null 的写法，两种都是同一个意思。
 * admin.setting items with legacy whole-group rows split per key (the old value was never
 * logged, so it reads as null). Also accepts the normalised group=<group>, key=null form.
 */
export function settingItems(p: P): SettingChange[] {
  const out: SettingChange[] = []
  for (const c of settingChanges(p)) {
    const group = c.group ?? (c.key && SETTING_GROUPS.has(c.key) ? c.key : null)
    const whole = c.group == null ? group != null : c.key == null
    if (!whole) {
      out.push(c)
      continue
    }
    const after = obj(c.new)
    // 策略介绍记的是 {count, ids}：不拆，句子里统一说「调整了列表」
    // platform_strategies logs {count, ids}: not split, the sentence says "list changed"
    if (group === 'platform_strategies' || !after) {
      out.push({ group, key: null, old: c.old, new: c.new })
      continue
    }
    const before = obj(c.old)
    for (const [k, v] of Object.entries(after)) out.push({ group, key: k, old: before ? before[k] ?? null : null, new: v })
  }
  return out
}

/** 推荐比赛：只说设了 / 换了 / 取消，有比赛名才带名字，绝不出 id。
 *  The featured competition: set / switched / cleared, with names when known, never ids. */
export function featuredText(t: TFunction, c: SettingChange, label: string): string {
  const name = (side: 'old' | 'new') => {
    const n = str(c.raw?.[`${side}_name`])
    return n ? q(t, clip(n)) : null
  }
  if (c.new == null || c.new === '') return t('admin.log.x.featuredCleared')
  const b = name('new')
  if (c.old == null || c.old === '') return b ? t('admin.log.x.setTo', { label, v: b }) : t('admin.log.x.featuredSet')
  const a = name('old')
  if (a && b) return t('admin.log.x.change', { label, a, b })
  return b ? t('admin.log.x.setTo', { label, v: b }) : t('admin.log.x.featuredChanged')
}

export function invitePieces(t: TFunction, action: string | null, changes: P[]): string[] {
  const out: string[] = []
  for (const c of changes) {
    const field = str(c.field) ?? ''
    const a = c.old
    const b = c.new
    const label = lbl(t, `admin.log.v.inviteField.${field}`, field)
    if (action === 'create') {
      // 新建时 changes 列的是「开着的选项」（old 恒 null）/ on create, changes list the options switched on
      if (field === 'isActive') { if (b === false) out.push(t('admin.log.v.inviteOpt.inactive')) }
      else if (field === 'grantsTrial') { if (b === true) out.push(t('admin.log.v.inviteOpt.trial')) }
      else if (field === 'channel') { if (str(b)) out.push(t('admin.log.x.channel', { v: str(b) })) }
      else if (field === 'label') { /* 名字已经在句子里 / the name is already in the sentence */ }
      else if (b != null && b !== false && b !== '') out.push(lbl(t, `admin.log.v.inviteOpt.${field}`, label))
      continue
    }
    if (field === 'label') out.push(t('admin.log.x.renamed', { a: str(a) ? q(t, str(a)!) : none(t), b: str(b) ? q(t, str(b)!) : none(t) }))
    else if (field === 'isActive') out.push(t(b ? 'admin.log.v.inviteOpt.activated' : 'admin.log.v.inviteOpt.deactivated'))
    else if (field === 'grantsTrial' || field === 'channel') out.push(changeText(t, label, a, b))
    else out.push(t('admin.log.x.changed', { label }))
  }
  return out
}

export function compChange(t: TFunction, c: P): string | null {
  const field = str(c.field) ?? ''
  if (field === 'acknowledgeFlags') return null
  // 比赛表单的字段名是表单标签（英文首字母大写），放进句子中间时降成小写；中文不受影响
  // The competition form's field labels are title-cased in English; lower-case them mid-sentence
  const label = lowerFirst(lbl(t, `competition.admin.fields.${field}`, lbl(t, `admin.log.v.compField.${field}`, field)))
  const enumOf = (prefix: string) => (v: unknown) => (str(v) ? lbl(t, `${prefix}${str(v)}`, str(v)!) : t('admin.log.v.empty'))
  const fmt: Record<string, (v: unknown) => string> = {
    status: enumOf('competition.status.'),
    metric: enumOf('leaderboard.boards.'),
    enrollment: enumOf('competition.enrollment.'),
    track: enumOf('competition.track.'),
  }
  if (field === 'description' || field === 'prizeNote' || field === 'openAccountUrl') return t('admin.log.x.changed', { label })
  const f = fmt[field]
  if (f) return t('admin.log.x.change', { label, a: f(c.old), b: f(c.new) })
  return changeText(t, label, c.old, c.new)
}

export const PARTICIPANT_ACTIONS = ['disqualify', 'requalify', 'hide_name', 'show_name', 'update']

export const opsResult = (t: TFunction, r: string | null): string | null => {
  if (!r) return null
  if (/^failed/i.test(r)) return t('admin.log.v.opsResult.failed')
  const m = /^(\d+)\/(\d+)$/.exec(r)
  if (m) return t('admin.log.v.opsResult.ratio', { a: m[1], b: m[2] })
  const known = lbl(t, `admin.log.v.opsResult.${r}`, '')
  return known || null
}
