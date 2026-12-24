// 每个 kind 一个渲染函数 / one renderer per kind
import type { TFunction } from 'i18next'
import { bjDayKey, bjHm, bjDateTime, bjDate } from '../time'
import { str, num, sentence, q, none, lbl, balancePiece, symDigits, srcSuffix, noteSuffix, subj, fmtPx, capFirst, pnlPiece, arr, obj, listed, pairOf, clip, ACTIVITY_KINDS, type ActivityKind, type Ctx, type Part, type P } from './kit'
import { expiryPiece, closeLike, sltpLeg, autoSlHead, personName, normField, autoValue, planPieces, roleLabel, fmtVal, settingItems, changeText, capItems, settingChanges, featuredText, invitePieces, compChange, PARTICIPANT_ACTIONS, opsResult } from './pieces'
import { whyPiece } from './reasons'

// ---------- 每个 kind 一个渲染函数 / one renderer per kind ----------
export const R: Record<ActivityKind, (c: Ctx) => Part[]> = {
  // ---- 账户 / account ----
  'user.register': ({ t, p }) => {
    const link = str(p.invite_label) ?? str(p.invite_code)
    const plan = str(p.trial_plan)
    const days = num(p.trial_days)
    return sentence(t, t(p.method === 'google' ? 'admin.log.ev.register.google' : 'admin.log.ev.register.email'), null, [
      link && t('admin.log.x.viaLink', { v: q(t, link) }),
      plan && (days != null ? t('admin.log.x.gotTrial', { plan, days }) : t('admin.log.x.gotTrialNoDays', { plan })),
    ])
  },
  'user.login': ({ t, p }) =>
    sentence(t, t(p.method === 'google' ? 'admin.log.ev.login.google' : 'admin.log.ev.login.password'), null, [
      p.new_source === true && t('admin.log.x.newSource'),
    ]),
  'user.email_verified': ({ t, p }) => [t(p.method === 'reset' ? 'admin.log.ev.emailVerified.reset' : p.method === 'code' ? 'admin.log.ev.emailVerified.code' : 'admin.log.ev.emailVerified.link')],
  'user.password_reset_requested': ({ t }) => [t('admin.log.ev.pwResetRequested')],
  'user.password_reset': ({ t }) => [t('admin.log.ev.pwReset')],
  'user.password_changed': ({ t, p }) => [t(p.first_set === true ? 'admin.log.ev.pwChanged.first' : 'admin.log.ev.pwChanged.change')],
  'user.nickname': ({ t, p }) => {
    const a = str(p.old)
    const b = str(p.new)
    if (!b) return [t('admin.log.ev.nickname.cleared')]
    if (!a) return [t('admin.log.ev.nickname.set', { b: q(t, b) })]
    return [t('admin.log.ev.nickname.change', { a: q(t, a), b: q(t, b) })]
  },
  'user.phone_set': ({ t }) => [t('admin.log.ev.phoneSet')],
  'plan.trial_claim': ({ t, p }) => {
    const plan = str(p.plan) ?? 'PRO'
    const days = num(p.days)
    const head = days != null ? t('admin.log.ev.trialClaim', { plan, days }) : t('admin.log.ev.trialClaimNoDays', { plan })
    return sentence(t, head, null, [expiryPiece(t, null, p.expires_at)])
  },
  'plan.invite_trial': ({ t, p }) => {
    const plan = str(p.plan) ?? 'PRO'
    const days = num(p.days)
    const link = str(p.invite_label) ?? str(p.invite_code)
    const head = days != null ? t('admin.log.ev.inviteTrial', { plan, days }) : t('admin.log.ev.inviteTrialNoDays', { plan })
    return sentence(t, head, null, [link && t('admin.log.x.viaLink', { v: q(t, link) })])
  },
  'plan.payment': ({ t, p }) => {
    const a = str(p.old_plan)
    const b = str(p.new_plan)
    const head = a && b && a === b
      ? t('admin.log.ev.payment.renew', { plan: b })
      : t('admin.log.ev.payment.change', { a: a ?? none(t), b: b ?? none(t) })
    return sentence(t, head, null, [expiryPiece(t, p.old_expires, p.expires_at)])
  },
  'plan.refund': ({ t, p }) => {
    const a = str(p.old_plan)
    const b = str(p.new_plan)
    const head = a && b && a === b ? t('admin.log.ev.refund.time') : t('admin.log.ev.refund.change', { a: a ?? none(t), b: b ?? none(t) })
    return sentence(t, head, null, [expiryPiece(t, p.old_expires, p.new_expires)])
  },
  'plan.payment_issue': ({ t, p }) => {
    const field = str(p.field) ?? ''
    return [lbl(t, `admin.log.ev.payIssue.${field}`, t('admin.log.ev.payIssue.other'))]
  },
  'plan.auto_expire': ({ t, p }) => [t('admin.log.ev.autoExpire', { a: str(p.old_plan) ?? none(t), b: str(p.new_plan) ?? 'FREE' })],

  // ---- MT5 绑定 / MT5 binding ----
  'mt5.bind': ({ t, p }) => {
    const bits = [str(p.ch) && lbl(t, `admin.log.v.ch.${str(p.ch)}`, ''), p.demo === true ? t('admin.log.v.demo') : p.demo === false ? t('admin.log.v.live') : '']
      .filter(Boolean)
      .join(' · ')
    const head = t(p.revived === true ? 'admin.log.ev.bind.revived' : 'admin.log.ev.bind.new') + (bits ? t('admin.log.x.paren', { v: bits }) : '')
    return sentence(t, head, null, [balancePiece(t, p.bal)])
  },
  'mt5.reverify': ({ t }) => [t('admin.log.ev.reverify')],
  'mt5.unbind': ({ t, p }) => {
    const ch = str(p.ch) ? lbl(t, `admin.log.v.ch.${str(p.ch)}`, '') : ''
    return sentence(t, t('admin.log.ev.unbind') + (ch ? t('admin.log.x.paren', { v: ch }) : ''), null, [balancePiece(t, p.bal)])
  },
  'mt5.revoked': ({ t, p }) => [t(p.reason === 'password_changed' ? 'admin.log.ev.revoked.password' : p.reason === 'account_not_found' ? 'admin.log.ev.revoked.missing' : 'admin.log.ev.revoked.other')],
  'user.api_token_reset': ({ t }) => [t('admin.log.ev.tokenReset')],

  // ---- 交易 / trading ----
  'trade.open': (c) => {
    const { t, p, item } = c
    const px = num(p.px)
    const sl = num(p.sl)
    const tp = num(p.tp)
    const d = symDigits(p.sym, px, sl, tp)
    const unprotected = p.note === 'sltp_failed' || (item.tags ?? []).includes('unprotected')
    return sentence(t, t('admin.log.ev.open') + srcSuffix(t, p.src) + noteSuffix(t, p.note), subj(t, p.sym, p.side, p.vol), [
      px != null && t('admin.log.x.filled', { px: fmtPx(px, d) }),
      sl != null && t('admin.log.x.sl', { v: fmtPx(sl, d) }),
      tp != null && t('admin.log.x.tp', { v: fmtPx(tp, d) }),
      unprotected && t('admin.log.x.sltpFailed'),
      whyPiece(c),
    ])
  },
  'pending.place': (c) => {
    const { t, p } = c
    const price = num(p.price)
    const sl = num(p.sl)
    const tp = num(p.tp)
    const d = symDigits(p.sym, price, sl, tp)
    const ptype = str(p.ptype) ? lbl(t, `admin.log.v.ptype.${str(p.ptype)}`, '') : ''
    const head = (ptype ? t('admin.log.ev.pending.placeTyped', { ptype }) : t('admin.log.ev.pending.place')) + srcSuffix(t, p.src) + noteSuffix(t, p.note)
    return sentence(t, head, subj(t, p.sym, ptype ? null : p.side, p.vol), [
      price != null && t('admin.log.x.trigger', { v: fmtPx(price, d) }),
      sl != null && t('admin.log.x.sl', { v: fmtPx(sl, d) }),
      tp != null && t('admin.log.x.tp', { v: fmtPx(tp, d) }),
      whyPiece(c),
    ])
  },
  'pending.modify': (c) => {
    const { t, p } = c
    const price = num(p.price)
    const sl = num(p.sl)
    const tp = num(p.tp)
    const d = symDigits(p.sym, price, sl, tp)
    // 只说动了的那几项（契约 pending.modify）：keep = 没传、保留券商现值，不提（不能说成「不设止损」）；
    // remove = 传了 0、清除；set = 新值。没有 op 又没有值的（不认识的形状）也不提，不瞎猜。
    // Only what changed (contract pending.modify): keep = not sent, the broker keeps its value —
    // omitted (never "no stop loss"); remove = sent as 0; set = the new value. An unknown shape
    // with neither an op nor a value is omitted rather than guessed.
    const leg = (which: 'sl' | 'tp', v: number | null, op: unknown) => {
      if (op === 'keep') return false
      if (op === 'remove') return t(`admin.log.ev.sltp.removeNoPrev_${which}`)
      return v != null && t(`admin.log.ev.sltp.changed_${which}`, { v: fmtPx(v, d) })
    }
    return sentence(t, t('admin.log.ev.pending.modify') + noteSuffix(t, p.note), subj(t, p.sym, null, null), [
      price != null && t('admin.log.x.triggerTo', { v: fmtPx(price, d) }),
      leg('sl', sl, p.sl_op),
      leg('tp', tp, p.tp_op),
      whyPiece(c),
    ])
  },
  'pending.cancel': (c) => {
    const { t, p } = c
    const price = num(p.price)
    const ptype = str(p.ptype) ? lbl(t, `admin.log.v.ptype.${str(p.ptype)}`, '') : ''
    const head = (ptype ? t('admin.log.ev.pending.cancelTyped', { ptype }) : t('admin.log.ev.pending.cancel')) + noteSuffix(t, p.note)
    return sentence(t, head, subj(t, p.sym, ptype ? null : p.side, p.vol), [
      price != null && t('admin.log.x.trigger', { v: fmtPx(price, symDigits(p.sym, price)) }),
      whyPiece(c),
    ])
  },
  'trade.close': (c) => closeLike(c, 'close'),
  'auto.partial_tp': (c) => closeLike(c, 'ptp'),
  'sltp.modify': (c) => {
    const { t, p } = c
    const sl = num(p.sl)
    const tp = num(p.tp)
    const psl = num(p.prev_sl)
    const ptp = num(p.prev_tp)
    const d = symDigits(p.sym, sl, tp, psl, ptp)
    const slSame = p.sl_op === 'same'
    const tpSame = p.tp_op === 'same'
    let head: string
    if (slSame && tpSame) head = t('admin.log.ev.sltp.none')
    else {
      // 变了的那一侧在前：「移动止盈 …，止损不变」比「止损不变，移动止盈 …」好读
      // The side that changed comes first; it reads better than leading with "unchanged"
      const legs = [
        { same: slSame, text: sltpLeg(t, 'sl', p.sl_op, sl, psl, d) },
        { same: tpSame, text: sltpLeg(t, 'tp', p.tp_op, tp, ptp, d) },
      ].sort((a, b) => Number(a.same) - Number(b.same))
      head = capFirst(legs.map((l) => l.text).join(t('admin.log.comma')))
    }
    return sentence(t, head + noteSuffix(t, p.note), subj(t, p.sym, p.side, p.pos_vol), [whyPiece(c)])
  },
  'auto.sl': (c) => sentence(c.t, autoSlHead(c) + noteSuffix(c.t, c.p.note), subj(c.t, c.p.sym, c.p.side, null), [whyPiece(c)]),
  'trade.other': (c) => sentence(c.t, c.t('admin.log.ev.otherTrade') + noteSuffix(c.t, c.p.note), subj(c.t, c.p.sym, null, c.p.vol), [whyPiece(c)]),
  'trade.close_all': ({ t, p }) => {
    const count = num(p.count)
    const head = count != null ? t('admin.log.ev.closeAll', { count }) : t('admin.log.ev.closeAllNoCount')
    const outcome = (['filled', 'failed', 'unknown', 'pending', 'cancelled', 'skipped'] as const)
      .map((k) => {
        const n = num(p[k])
        return n != null && n > 0 ? t(`admin.log.ev.closeAllPart.${k}`, { count: n }) : null
      })
    return sentence(t, head, null, [
      ...outcome,
      pnlPiece(t, p.pnl, null, 'admin.log.x.totalPnl'),
      p.pnl_pending === true && t('admin.log.x.somePnlPending'),
    ])
  },
  'trade.corrected': ({ t, p, item }) => {
    const at = str(p.at)
    const time = at ? (bjDayKey(at) === bjDayKey(item.ts) ? bjHm(at) : bjDateTime(at)) : '—'
    // 桥接超时作废的指令（note=timeout）在列表上是「已撤回 · 超时已自动取消」，不是「结果未知」
    // A bridge instruction voided on timeout (note=timeout) was shown as auto-cancelled, not unknown
    const was = q(
      t,
      p.was === 'CANCELLED'
        ? t('admin.log.status.cancelled')
        : p.note === 'timeout'
          ? t('admin.log.ev.correctedWasTimeout')
          : t('admin.log.status.unknown'),
    )
    const action = str(p.action) ? lbl(t, `orders.action.${str(p.action)}`, t('admin.log.v.actionFallback')) : t('admin.log.v.actionFallback')
    const px = num(p.px)
    return sentence(t, t('admin.log.ev.corrected', { time, action, was }), subj(t, p.sym, p.side, p.vol), [
      px != null && t('admin.log.x.filled', { px: fmtPx(px, symDigits(p.sym, px)) }),
    ])
  },
  'deal.close': ({ t, p }) => {
    const reason = str(p.reason) ?? 'OTHER'
    const k = num(p.leg_k)
    const n = num(p.leg_n)
    const head = lbl(t, `admin.log.v.reason.${reason}`, t('admin.log.v.reason.OTHER')) + (k != null && n != null && n > 1 ? t('admin.log.x.leg', { k, n }) : '')
    const px = num(p.px)
    const holders = arr(p.holders).map((h) => personName(obj(h))).filter((x): x is string => !!x)
    return sentence(t, head, subj(t, p.sym, p.side, p.vol), [
      px != null && t('admin.log.x.filled', { px: fmtPx(px, symDigits(p.sym, px)) }),
      pnlPiece(t, p.pnl, null),
      holders.length > 1 && t('admin.log.x.holders', { names: holders.join(t('admin.log.list')) }),
    ])
  },
  'deal.stopout_group': ({ t, p }) =>
    sentence(t, t('admin.log.ev.stopoutGroup', { count: num(p.count) ?? 0 }), null, [pnlPiece(t, p.pnl, null, 'admin.log.x.totalPnl')]),
  'auto.settings': ({ t, p }) => {
    const items = arr(p.changes)
      .map(obj)
      .filter((x): x is P => !!x)
      .map((c) => {
        const field = str(c.field) ?? ''
        const key = normField(field)
        const label = lbl(t, `admin.log.v.autoField.${key}`, field)
        if (typeof c.new === 'boolean') return t(c.new ? 'admin.log.x.turnedOn' : 'admin.log.x.turnedOff', { label })
        return t('admin.log.x.change', { label, a: autoValue(key, c.old, t), b: autoValue(key, c.new, t) })
      })
    return [items.length ? listed(t, 'admin.log.ev.autoSettings.head', items) : t('admin.log.ev.autoSettings.none')]
  },

  // ---- 管理员 / admin ----
  'admin.user_plan': ({ t, p }) => {
    const items = planPieces(t, p)
    return [items.length ? listed(t, 'admin.log.ev.userPlan.head', items) : t('admin.log.ev.userPlan.none')]
  },
  'admin.user_role': ({ t, p }) => [t('admin.log.ev.userRole', { a: roleLabel(t, p.old), b: roleLabel(t, p.new) })],
  'admin.user_attribution': ({ t, p }) => {
    const a = str(p.old_label) ?? str(p.old)
    const b = str(p.new_label) ?? str(p.new)
    if (!b) return [a ? t('admin.log.ev.attribution.clear', { a: q(t, a) }) : t('admin.log.ev.attribution.clearNoPrev')]
    if (!a) return [t('admin.log.ev.attribution.set', { b: q(t, b) })]
    return [t('admin.log.ev.attribution.change', { a: q(t, a), b: q(t, b) })]
  },
  'admin.user_edit': ({ t, p }) => {
    const items: string[] = []
    const role = pairOf(p.role)
    if (role) items.push(t('admin.log.x.roleChange', { a: roleLabel(t, role[0]), b: roleLabel(t, role[1]) }))
    items.push(...planPieces(t, p))
    const inv = pairOf(p.invite)
    if (inv) {
      const labels = pairOf(p.invite_label)
      const side = (i: 0 | 1) => {
        const v = str(labels?.[i]) ?? str(inv[i])
        return v ? q(t, v) : t('admin.log.v.noInvite')
      }
      items.push(t('admin.log.x.inviteChange', { a: side(0), b: side(1) }))
    }
    // 代理上级（rev 50）：空 = 不是代理，'-' = 一级，其余是上级邮箱。
    // Agent upline (rev 50): blank = not an agent, '-' = top level, else the parent's email.
    const up = pairOf(p.agent_parent)
    if (up) {
      const side = (i: 0 | 1) => {
        const v = str(up[i])
        if (!v) return t('admin.log.v.notAgent')
        return v === '-' ? t('admin.log.v.noAgentParent') : q(t, v)
      }
      items.push(t('admin.log.x.agentParentChange', { a: side(0), b: side(1) }))
    }
    // 归属代理（rev 50）：空 = 平台客户。/ Owning agent (rev 50): blank = platform customer.
    const owner = pairOf(p.agent_user)
    if (owner) {
      const side = (i: 0 | 1) => (str(owner[i]) ? q(t, str(owner[i]) as string) : t('admin.log.v.platformCustomer'))
      items.push(t('admin.log.x.agentUserChange', { a: side(0), b: side(1) }))
    }
    // 代理改会员权限（rev 51）：on / off。/ An agent's plan right (rev 51): on / off.
    const right = pairOf(p.agent_plan_right)
    if (right) {
      const side = (i: 0 | 1) => (str(right[i]) === 'on' ? t('admin.log.v.rightOn') : t('admin.log.v.rightOff'))
      items.push(t('admin.log.x.agentPlanRightChange', { a: side(0), b: side(1) }))
    }
    // 推荐官看客户交易报告（rev 53）：on / off。/ An agent's report right (rev 53): on / off.
    const reportRight = pairOf(p.agent_report_right)
    if (reportRight) {
      const side = (i: 0 | 1) => (str(reportRight[i]) === 'on' ? t('admin.log.v.rightOn') : t('admin.log.v.rightOff'))
      items.push(t('admin.log.x.agentReportRightChange', { a: side(0), b: side(1) }))
    }
    return [items.length ? listed(t, 'admin.log.ev.userEdit.head', items) : t('admin.log.ev.userEdit.none')]
  },
  'admin.user_disable': ({ t, p }) => {
    const r = str(p.reason)
    if (p.was_disabled === true) return [r ? t('admin.log.ev.disable.reason', { r: q(t, clip(r, 60)) }) : t('admin.log.ev.disable.reasonNone')]
    return [r ? t('admin.log.ev.disable.new', { r: q(t, clip(r, 60)) }) : t('admin.log.ev.disable.newNoReason')]
  },
  'admin.user_enable': ({ t, p }) => {
    const r = str(p.prev_reason)
    return [t('admin.log.ev.enable') + (r ? t('admin.log.x.prevReason', { r: q(t, clip(r, 60)) }) : '')]
  },
  'admin.verify_email': ({ t }) => [t('admin.log.ev.verifyEmail')],
  'admin.bulk_edit': ({ t, p, item }) => {
    const count = num(p.users_count) ?? item.users_count ?? item.children?.length ?? 0
    const children = item.children ?? []
    const inviteLabel = (code: string) => {
      for (const ch of children) {
        const cp = ch.params
        if (str(cp.new) === code && str(cp.new_label)) return str(cp.new_label)!
        const inv = pairOf(cp.invite)
        const labels = pairOf(cp.invite_label)
        if (inv && str(inv[1]) === code && labels && str(labels[1])) return str(labels[1])!
      }
      return code
    }
    const items = arr(p.changes)
      .map(obj)
      .filter((x): x is P => !!x)
      .map((c) => {
        const field = str(c.field) ?? ''
        const label = lbl(t, `admin.log.v.userField.${field}`, field)
        const v = c.new
        let val: string
        if (field === 'invite_code') val = str(v) ? q(t, inviteLabel(str(v)!)) : t('admin.log.v.noInvite')
        else if (field === 'agent_user') val = str(v) ? q(t, str(v)!) : t('admin.log.v.platformCustomer')
        else if (field === 'role') val = roleLabel(t, v)
        else if (field === 'plan_expires_at') val = str(v) ? bjDate(str(v)) : t('admin.log.v.noExpiry')
        else if (field === 'plan_note') val = str(v) ? q(t, clip(str(v)!)) : t('admin.log.v.empty')
        else val = str(v) ?? fmtVal(t, v)
        return t('admin.log.x.setTo', { label, v: val })
      })
    return [items.length ? listed(t, 'admin.log.ev.bulkEdit.head', items, { count }) : t('admin.log.ev.bulkEdit.none', { count })]
  },
  'admin.setting': ({ t, p }) => {
    const changes = settingItems(p)
    const groups = [...new Set(changes.map((c) => c.group ?? ''))]
    // 策略介绍只记了 id 清单（一串 uuid），说「调整了列表」就够 / platform_strategies logs only id lists
    if (groups.length === 1 && groups[0] === 'platform_strategies') return [t('admin.log.ev.setting.platformStrategies')]
    const groupLabel = (g: string) => (g ? lbl(t, `admin.log.v.setGroup.${g}`, g) : t('admin.log.v.setGroup.broker'))
    const items = changes.map((c) => {
      // 整组一起存、又拆不开（值不是对象）：只能说「整组保存」/ a whole-group save that can't be split
      if (c.key == null) return t('admin.log.x.wholeGroup')
      const keyLabel = lbl(t, `admin.log.v.setKey.${c.key}`, c.key)
      const label = groups.length > 1 ? `${groupLabel(c.group ?? '')} · ${keyLabel}` : keyLabel
      // 旧值没记（旧式整组行）或原来就没有：只说改成了什么，不说「空 → X」
      // No old value (legacy whole-group rows, or never set): say what it became, not "empty → X"
      if (c.old == null && c.new != null && !obj(c.new)) return t('admin.log.x.setTo', { label, v: fmtVal(t, c.new) })
      return changeText(t, label, c.old, c.new)
    })
    const head = groups.length === 1 ? 'admin.log.ev.setting.head' : 'admin.log.ev.setting.headMulti'
    return [listed(t, head, capItems(t, items), { group: groupLabel(groups[0] ?? '') })]
  },
  'admin.gamification': ({ t, p }) => {
    const items = settingChanges(p, false).map((c) => {
      const k = c.key ?? '?'
      const label = lbl(t, `admin.log.v.gamKey.${k}`, k)
      if (k === 'featured_competition_id') return featuredText(t, c, label)
      return changeText(t, label, c.old, c.new)
    })
    return [listed(t, 'admin.log.ev.gamification.head', capItems(t, items))]
  },
  'admin.invite_link': ({ t, p }) => {
    const name = q(t, str(p.label) ?? str(p.code) ?? '?')
    const action = str(p.action)
    const changes = arr(p.changes).map(obj).filter((x): x is P => !!x)
    if (action === 'create') {
      const opts = invitePieces(t, action, changes)
      return [t('admin.log.ev.invite.create', { name }) + (opts.length ? t('admin.log.x.paren', { v: opts.join(t('admin.log.list')) }) : '')]
    }
    if (action === 'delete') {
      const mode = str(p.mode)
      return [t('admin.log.ev.invite.delete', { name }) + (mode === 'hard' || mode === 'soft' ? t(`admin.log.v.inviteDel.${mode}`) : '')]
    }
    if (action === 'update') {
      const items = invitePieces(t, action, changes)
      return [items.length ? listed(t, 'admin.log.ev.invite.update', items, { name }) : t('admin.log.ev.invite.updateNone', { name })]
    }
    return [t('admin.log.ev.invite.other', { name })]
  },
  'admin.agent_assign': ({ t, p }) => {
    const name = q(t, str(p.label) ?? str(p.code) ?? '?')
    const agent = personName(obj(p.agent))
    const old = personName(obj(p.old_agent))
    if (agent && old) return [t('admin.log.ev.agentAssign.change', { name, a: old, b: agent })]
    if (agent) return [t('admin.log.ev.agentAssign.assign', { name, b: agent })]
    if (old) return [t('admin.log.ev.agentAssign.unassign', { name, a: old })]
    return [t('admin.log.ev.agentAssign.other', { name })]
  },
  'agent.plan': ({ t, p }) => {
    const plan = str(p.plan)
    const days = num(p.days)
    const link = str(p.label) ?? str(p.code)
    let head: string
    if (days != null && days > 0) head = t('admin.log.ev.agentPlan.extend', { days, plan: plan ?? 'PRO' })
    else if (plan === 'FREE') head = t('admin.log.ev.agentPlan.downgrade')
    else head = t('admin.log.ev.agentPlan.change', { a: str(p.old_plan) ?? none(t), b: plan ?? none(t) })
    return sentence(t, head, null, [expiryPiece(t, p.old_expires, p.new_expires), link && t('admin.log.x.agentLink', { v: q(t, link) })])
  },
  'admin.competition': ({ t, p }) => {
    const name = str(p.name) ? q(t, str(p.name)!) : t('admin.log.v.deletedComp')
    const action = str(p.action)
    const changes = arr(p.changes).map(obj).filter((x): x is P => !!x)
    if (action === 'create') return [t('admin.log.ev.competition.create', { name })]
    if (action === 'delete') return [t('admin.log.ev.competition.delete', { name })]
    if (action === 'settle') {
      const ack = changes.some((c) => c.field === 'acknowledgeFlags' && c.new != null && c.new !== '')
      return [t('admin.log.ev.competition.settle', { name }) + (ack ? t('admin.log.x.ackFlags') : '')]
    }
    const items = changes.map((c) => compChange(t, c)).filter((x): x is string => !!x)
    return [items.length ? listed(t, 'admin.log.ev.competition.update', capItems(t, items, 4), { name }) : t('admin.log.ev.competition.updateNone', { name })]
  },
  'admin.competition_participant': ({ t, p }) => {
    const name = str(p.name) ? q(t, str(p.name)!) : t('admin.log.v.deletedComp')
    const raw = str(p.action)
    const action = raw && PARTICIPANT_ACTIONS.includes(raw) ? raw : 'update'
    const r = str(p.reason)
    return sentence(t, t(`admin.log.ev.participant.${action}`, { name }), null, [
      action === 'disqualify' && r && t('admin.log.x.reason', { r: q(t, clip(r, 60)) }),
    ])
  },
  'admin.announcement': ({ t, p }) => {
    const title = str(p.title) ? q(t, clip(str(p.title)!)) : t('admin.log.v.untitled')
    const action = str(p.action)
    if (action === 'create') return [t(p.published === true ? 'admin.log.ev.announcement.publish' : 'admin.log.ev.announcement.draft', { title })]
    if (action === 'delete') return [t('admin.log.ev.announcement.delete', { title })]
    if (p.was_published === false && p.published === true) return [t('admin.log.ev.announcement.publish', { title })]
    if (p.was_published === true && p.published === false) return [t('admin.log.ev.announcement.unpublish', { title })]
    return [t('admin.log.ev.announcement.update', { title })]
  },
  'admin.email': ({ t, p }) => {
    const subject = str(p.subject) ? q(t, clip(str(p.subject)!)) : t('admin.log.v.untitled')
    const action = str(p.action)
    const kind = str(p.mail_kind)
    const kindText = kind === 'marketing' || kind === 'notice' ? t('admin.log.x.paren', { v: t(`admin.log.v.mailKind.${kind}`) }) : ''
    if (action === 'cancel') return [t('admin.log.ev.email.cancel', { subject })]
    if (action === 'resume') return [t('admin.log.ev.email.resume', { subject })]
    const count = num(p.count)
    return [(count != null ? t('admin.log.ev.email.sendTo', { subject, count }) : t('admin.log.ev.email.send', { subject })) + kindText]
  },
  'admin.email_auto': ({ t, p }) => {
    const name = str(p.name) ? q(t, clip(str(p.name)!)) : t('admin.log.v.untitled')
    const action = str(p.action)
    const known = ['create', 'update', 'enable', 'disable', 'delete', 'resume']
    if (action === 'resume') return [t('admin.log.ev.emailAuto.resume')]
    return [t(`admin.log.ev.emailAuto.${action && known.includes(action) ? action : 'update'}`, { name })]
  },
  'admin.lucky': ({ t, p }) => {
    // 后端 routers/lucky_wheel._audit 写入的全部动作；认不出的退回通用名，不丢。
    // v2（rev 46）多期：期相关动作带 name、其余带 roundName，有就在句首标出是哪一期；v1 的旧行没有就照旧。
    // Every action routers/lucky_wheel._audit writes; an unknown one falls back to the generic name.
    // v2 (rev 46) runs several rounds: round actions carry `name`, the rest `roundName`; when present the
    // sentence is prefixed with the round, and v1 rows without it read as before.
    const action = typeof p.action === 'string' ? p.action : ''
    const known = ['prizes', 'visible', 'round_create', 'round_update', 'round_end', 'round_delete', 'issue', 'revoke', 'deliver', 'cancel']
    if (!known.includes(action)) return [t('admin.log.kindName.admin.lucky')]
    const roundName = str(p.roundName) ?? (action.startsWith('round_') || action === 'visible' ? str(p.name) : null)
    const withRound = (text: string) => (roundName ? t('admin.log.lucky.withRound', { round: q(t, clip(roundName)), text }) : text)
    // 保存奖项：新版审计带 changes / archived 两个数组，句子里说清动了几格；旧行没有就退回原句。
    // 到点自动结束（后台循环）带 auto=true，用系统口吻的句子。
    // Prize save: newer audit rows carry changes / archived arrays, so the sentence says how many slots
    // moved; older rows fall back to the plain one. The sweeper's end carries auto=true.
    if (action === 'prizes' && Array.isArray(p.changes) && Array.isArray(p.archived)) {
      return [withRound(t('admin.log.lucky.prizes_detail', { changed: p.changes.length, archived: p.archived.length }))]
    }
    if (action === 'round_end' && p.auto === true) return [withRound(t('admin.log.lucky.round_auto_end', { voided: num(p.voided) ?? 0 }))]
    return [withRound(t(`admin.log.lucky.${action}`, {
      reason: str(p.reason) ? clip(str(p.reason)!) : t('admin.log.v.untitled'),
      users: num(p.users) ?? 0, tickets: num(p.tickets) ?? 0, revoked: num(p.revoked) ?? 0, voided: num(p.voided) ?? 0,
      draws: num(p.draws) ?? 0, batches: num(p.batches) ?? 0, prizes: num(p.prizes) ?? 0,
      visible: p.visible ? t('admin.log.lucky.on') : t('admin.log.lucky.off'),
    }))]
  },
  'admin.ops': ({ t, p }) => {
    const action = str(p.action)
    const target = str(p.target)
    let head: string
    if (action === 'restart-loop') head = t('admin.log.ev.ops.restartLoop', { name: q(t, target ? lbl(t, `admin.health.loopName.${target}`, target) : '?') })
    else if (action === 'refresh-competitions') head = t('admin.log.ev.ops.refreshCompetitions')
    else if (action === 'reconnect-gateway') head = t('admin.log.ev.ops.reconnectGateway')
    else head = t('admin.log.ev.ops.other')
    const result = opsResult(t, str(p.result))
    return sentence(t, head, null, [result && t('admin.log.x.result', { r: result })])
  },
  'admin.ticket': ({ t, p }) => {
    const subject = str(p.subject) ? q(t, clip(str(p.subject)!)) : t('admin.log.v.untitled')
    const changes = arr(p.changes).map(obj).filter((x): x is P => !!x)
    const rows = changes.length ? changes : str(p.field) ? [{ field: p.field, old: p.old, new: p.new } as P] : []
    // 删除工单：工单已经没了查不到标题，标题记在这一行的新值里 / deleted ticket: the title lives in the row's new value
    const del = rows.find((c) => str(c.field) === 'delete')
    if (del) {
      const title = str(del.new) ?? str(p.subject)
      return [t('admin.log.ev.ticket.deleted', { subject: title ? q(t, clip(title)) : t('admin.log.v.untitled') })]
    }
    const items = rows.map((c) => {
      const field = str(c.field) ?? ''
      if (field === 'reply') return t('admin.log.x.replied', { text: q(t, clip(str(c.new) ?? '', 40)) })
      const prefix = field === 'status' ? 'tickets.status.' : field === 'priority' ? 'tickets.priority.' : field === 'category' ? 'tickets.category.' : null
      const val = (v: unknown) => (str(v) ? (prefix ? lbl(t, `${prefix}${str(v)}`, str(v)!) : str(v)!) : null)
      const label = lbl(t, `admin.log.v.ticketField.${field}`, field)
      const a = val(c.old)
      const b = val(c.new) ?? t('admin.log.v.empty')
      return a ? t('admin.log.x.change', { label, a, b }) : t('admin.log.x.setTo', { label, v: b })
    })
    return [items.length ? listed(t, 'admin.log.ev.ticket.head', items, { subject }) : t('admin.log.ev.ticket.none', { subject })]
  },
  'admin.other': ({ t, p }) => {
    const changes = arr(p.changes).map(obj).filter((x): x is P => !!x)
    const rows = changes.length ? changes : [{ field: p.field, old: p.old, new: p.new } as P]
    // 兜底：字段名原样显示，绝不丢 / fallback: the raw field name is shown, never dropped
    const items = rows.map((c) => changeText(t, str(c.field) ?? '?', c.old, c.new, 'yesno'))
    return [listed(t, 'admin.log.ev.other.head', capItems(t, items))]
  },
  // ---- 客服台（rev 41，设计 2026-10-17 §8）/ support desk ----
  'support.view_customer': ({ t }) => [t('admin.log.ev.support.view')],
  'support.reveal_phone': ({ t }) => [t('admin.log.ev.support.reveal')],
  'support.search': ({ t, p }) => {
    const hits = num(p.hits)
    return [hits != null ? t('admin.log.ev.support.searchHits', { n: hits }) : t('admin.log.ev.support.search')]
  },
  'support.action': ({ t, p }) => [supportActionText(t, p)],
  'support.follow_up': ({ t, p }) => [followUpText(t, p)],
}

// 客服台 data.action 的人话；认不出的 action 退回该 kind 的通用说法（绝不拼出英文原值）。
// Plain words for the support desk's data.action; an unknown action falls back to the kind's
// generic name (the raw English value never reaches the sentence).
const SUPPORT_ACTIONS = new Set([
  'resend_verification', 'unbind', 'reset_trial', 'comp_days', 'comp_days_requested', 'do_not_contact', 'message',
  'conversion_manual_requested', 'approve', 'reject', 'conversion_review', 'conversion_manual',
])
const FOLLOW_UP_ACTIONS = new Set(['assign', 'revoke', 'reassign', 'extend', 'update', 'note', 'request', 'message', 'expired'])
const REQUEST_KINDS = new Set(['comp_days', 'follow_up', 'conversion_manual'])
const FU_GOALS = new Set(['open_mt5', 'open_signallab', 'renew', 'activate_trial', 'revisit', 'other'])
const FU_STATUSES = new Set(['pending', 'contacted', 'interested', 'converted', 'no_interest', 'unreachable', 'revoked', 'expired'])
const FU_CHANNELS = new Set(['phone', 'email', 'in_app', 'other'])

function supportActionText(t: TFunction, p: P): string {
  const action = str(p.action)
  const reason = str(p.reason)
  const why = reason && action !== 'revoke' ? t('admin.log.ev.support.reason', { v: q(t, clip(reason)) }) : ''
  if (!action || !SUPPORT_ACTIONS.has(action)) return t('admin.log.kindName.support.action')
  const kind = str(p.kind)
  const kindLabel = kind && REQUEST_KINDS.has(kind) ? t(`admin.log.ev.support.reqKind.${kind}`) : t('admin.log.ev.support.reqKind.other')
  const days = num(p.days)
  switch (action) {
    case 'comp_days':
    case 'comp_days_requested':
      return t(`admin.log.ev.support.act.${action}`, { n: days ?? '?' }) + why
    case 'approve':
    case 'reject':
      return t(`admin.log.ev.support.act.${action}`, { kind: kindLabel })
    case 'conversion_review':
      return t(p.approve === true ? 'admin.log.ev.support.act.conversionApproved' : 'admin.log.ev.support.act.conversionRejected')
    default:
      return t(`admin.log.ev.support.act.${action}`) + why
  }
}

function followUpText(t: TFunction, p: P): string {
  const action = str(p.action)
  if (!action || !FOLLOW_UP_ACTIONS.has(action)) return t('admin.log.kindName.support.follow_up')
  const goal = str(p.goal)
  const goalText = goal && FU_GOALS.has(goal) ? t(`supportDesk.goal.${goal}`) : null
  if (action === 'assign' || action === 'request') {
    return goalText ? t(`admin.log.ev.support.fu.${action}Goal`, { goal: goalText }) : t(`admin.log.ev.support.fu.${action}`)
  }
  if (action === 'revoke' && str(p.reason) === 'staff_removed') return t('admin.log.ev.support.fu.revokeStaff')
  if (action === 'extend') {
    const to = str(p.to)
    return to ? t('admin.log.ev.support.fu.extendTo', { v: bjDate(to) }) : t('admin.log.ev.support.fu.extend')
  }
  if (action === 'note') {
    const ch = str(p.channel)
    return ch && FU_CHANNELS.has(ch) ? t('admin.log.ev.support.fu.noteVia', { ch: t(`supportDesk.channel.${ch}`) }) : t('admin.log.ev.support.fu.note')
  }
  if (action === 'update') {
    const items: string[] = []
    const st = str(p.status)
    const from = str(p.from)
    if (st && FU_STATUSES.has(st)) {
      const b = t(`supportDesk.status.${st}`)
      items.push(from && FU_STATUSES.has(from) ? t('admin.log.ev.support.fu.statusChange', { a: t(`supportDesk.status.${from}`), b }) : t('admin.log.ev.support.fu.statusSet', { b }))
    }
    if ('next' in p) {
      const next = str(p.next)
      items.push(next ? t('admin.log.ev.support.fu.nextSet', { v: bjDateTime(next) }) : t('admin.log.ev.support.fu.nextCleared'))
    }
    return items.length ? listed(t, 'admin.log.ev.support.fu.updateHead', items) : t('admin.log.ev.support.fu.update')
  }
  return t(`admin.log.ev.support.fu.${action}`)
}

export function isKind(k: string): k is ActivityKind {
  return (ACTIVITY_KINDS as readonly string[]).includes(k)
}

/** 这个 kind 的通用说法（「交易指令：平仓」这类），渲染失败时与详情的「类型」行用。
 *  The kind's generic name, used when rendering fails and for the drawer's "type" line. */
export function kindName(kind: string, t: TFunction): string {
  return isKind(kind) ? t(`admin.log.kindName.${kind}`) : t('admin.log.ev.unknown')
}
