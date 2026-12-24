// 详情抽屉「修改前 / 修改后」表 / the drawer's before / after table
import type { TFunction } from 'i18next'
import { lbl, capFirst, num, str } from './kit'
import { SETTING_GROUPS, normField, autoValue, roleLabel } from './pieces'
import { kindName } from './renderers'

// ---------- 详情抽屉「修改前 / 修改后」表 / the drawer's before / after table ----------
const USER_FIELDS = ['role', 'plan', 'plan_expires_at', 'plan_note', 'invite_code', 'agent_parent', 'agent_user', 'agent_plan_right', 'agent_report_right']
// 审计字段名不带前缀时（列表行的 params.changes 里只有键名），按 kind 找标签表。
// Bare field names (params.changes carry only the key) find their label table by kind.
const BARE_TABLE: Partial<Record<string, string>> = {
  'admin.setting': 'setKey',
  'admin.gamification': 'gamKey',
  'admin.invite_link': 'inviteField',
  'admin.ticket': 'ticketField',
}
const PLAN_VALUE_FIELDS = ['plan:trial_claim', 'plan:invite_trial', 'plan:payment', 'plan:refund', 'plan:auto_expire']

/**
 * 「项目」列：审计行的字段名（role、setting:pricing:pro_monthly_price、invite:ab12cd34、
 * ticket:<id>:status、自动仓管的 beTriggerR…）翻成与句子同一套的标签；sub 是 JSON 拆开后的键
 * （invite 的 isActive、停用的 reason…）。认不出的原样显示（绝不丢），原名在单元格的 title 里。
 * The "field" column: audit field names (role, setting:pricing:pro_monthly_price,
 * invite:ab12cd34, ticket:<id>:status, auto-manage's beTriggerR…) mapped to the same labels
 * the sentences use; `sub` is the key a JSON value was split on. Unknown names show
 * verbatim (never dropped); the raw name sits in the cell's title.
 */
export function changeFieldLabel(kind: string, field: string, sub: string | null, t: TFunction): string {
  const misc = (k: string) => lbl(t, `admin.log.v.field.${k}`, k)
  const inTable = (table: string, k: string) => lbl(t, `admin.log.v.${table}.${k}`, misc(k))
  const withSub = (base: string) => (sub == null ? base : `${base} · ${misc(sub)}`)
  const setting = (key: string) =>
    // 旧式整组行：拆开后的每一项就是该组的一个设置 / legacy whole-group row: each split key is one setting
    SETTING_GROUPS.has(key) ? (sub != null ? inTable('setKey', sub) : inTable('setGroup', key)) : withSub(inTable('setKey', key))
  const out = ((): string | null => {
    if (kind === 'auto.settings') return withSub(lbl(t, `admin.log.v.autoField.${normField(field)}`, field))
    if (USER_FIELDS.includes(field)) return withSub(lbl(t, `admin.log.v.userField.${field}`, field))
    const parts = field.split(':')
    const head = parts[0]
    if (parts.length === 1) {
      const table = BARE_TABLE[kind]
      if (kind === 'admin.setting') return setting(field)
      if (kind === 'admin.competition') return withSub(lbl(t, `competition.admin.fields.${field}`, inTable('compField', field)))
      return table ? withSub(inTable(table, field)) : null
    }
    if (head === 'setting') return parts.length === 2 ? setting(parts[1]) : withSub(inTable('setKey', parts.slice(2).join(':')))
    if (head === 'gamification') return withSub(inTable('gamKey', parts.slice(1).join(':')))
    if (head === 'invite' && parts.length === 2) return sub != null ? inTable('inviteField', sub) : kindName('admin.invite_link', t)
    if ((head === 'invite' && parts[2] === 'agent') || (head === 'link_owner' && parts.length === 2)) return misc('agent')
    if (head === 'agent' && parts.length === 3) return parts[2] === 'extend_days' ? misc('extend_days') : lbl(t, `admin.log.v.userField.${parts[2]}`, parts[2])
    if (head === 'ticket' && parts.length === 3) return inTable('ticketField', parts[2])
    if (head === 'competition' && parts[1] === 'participant' && parts.length === 4) return misc(parts[3])
    if (head === 'competition' && parts.length === 3 && parts[1] !== 'settle' && parts[2] !== 'create' && parts[2] !== 'delete') {
      return withSub(lbl(t, `competition.admin.fields.${parts[2]}`, inTable('compField', parts[2])))
    }
    if (PLAN_VALUE_FIELDS.includes(field)) return lbl(t, 'admin.log.v.userField.plan', field)
    if (['plan', 'account', 'ops', 'announcement', 'email', 'email_auto', 'lucky', 'competition'].includes(head)) return sub != null ? misc(sub) : kindName(kind, t)
    return null
  })()
  // 认不出：原样显示 / unrecognised: shown verbatim
  if (out == null) return sub == null ? field : `${field} · ${sub}`
  // 英文标签是句中小写，表格里首字母大写；表里查不到、退回原名的（带 : _ 或驼峰）不动
  // English labels are mid-sentence lower case, capitalised for the table; names that fell
  // back to the raw key (with : or _, or camelCase) stay as they are
  return /[:_]|[a-z][A-Z]/.test(out) ? out : capFirst(out)
}

/**
 * 表格里能翻成人话的值（角色、自动仓管的 R 与百分比、工单状态 / 优先级）；翻不了的回 null，
 * 由抽屉按通用规则显示。
 * Values the table can put in words (roles, auto-manage R multiples and percentages, ticket
 * status / priority); anything else returns null and the drawer's generic rule applies.
 */
export function changeValueText(kind: string, field: string, v: unknown, t: TFunction): string | null {
  if (v == null || v === '') return null
  if (kind === 'auto.settings') {
    if (typeof v === 'boolean') return t(v ? 'admin.log.v.on' : 'admin.log.v.off')
    return num(v) != null ? autoValue(normField(field), v, t) : null
  }
  const s = str(v)
  if (!s) return null
  if (field === 'role') return roleLabel(t, s)
  const m = /^ticket:[^:]+:(status|priority)$/.exec(field) ?? (kind === 'admin.ticket' && (field === 'status' || field === 'priority') ? [field, field] : null)
  if (m) return lbl(t, `tickets.${m[1]}.${s}`, s)
  return null
}
