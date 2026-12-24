// 群发和自动邮件 / broadcast and automated email
import type { UserPlan } from './user'

// ---- 管理后台群发邮件 / admin email broadcast ----
// marketing：推广，带退订、已退订的人收不到；notice：服务通知，不看退订。
// marketing honours opt-outs and carries an unsubscribe link; notice ignores opt-outs.
export type EmailKind = 'marketing' | 'notice'

export interface EmailContentInput {
  kind: EmailKind
  subjectZh: string
  bodyZh: string
  subjectEn: string
  bodyEn: string
}

export type EmailAudiencePlan = 'all' | 'FREE' | 'PRO' | 'TRIAL' | 'PAID'

export interface EmailAudienceInput {
  mode: 'filter' | 'list'
  plan: EmailAudiencePlan
  activeWithinDays: number | null
  inactiveForDays: number | null
  userIds: string[]
  emails: string[]
}

export interface EmailAudienceSummary {
  count: number
  excludedDisabled: number
  excludedOptedOut: number
  unmatchedEmails: number
  sample: string[]
}

export interface EmailPreview {
  subject: string
  html: string
  text: string
}

export type EmailCampaignStatus = 'sending' | 'paused' | 'done' | 'cancelled'

export interface EmailCampaign {
  id: string
  kind: EmailKind
  subject: string
  status: EmailCampaignStatus
  lastError: string | null
  createdAt: string | null
  finishedAt: string | null
  createdByEmail: string | null
  // 发起时的筛选条件快照；list 模式只有 listSize / filter snapshot at creation
  audience: {
    mode: 'filter' | 'list'
    plan?: EmailAudiencePlan
    activeWithinDays?: number | null
    inactiveForDays?: number | null
    listSize?: number
  } | null
  total: number
  pending: number
  sent: number
  failed: number
  skipped: number
}

// 「指定用户」选人列表的一行；disabled / optedOut 决定能不能勾
// One row of the "specific users" picker; disabled / optedOut decide selectability
export interface EmailPickerUser {
  id: string
  email: string
  nickname: string | null
  phone: string | null
  plan: UserPlan
  planIsTrial: boolean
  planExpiresAt: string | null
  createdAt: string | null
  lastActiveAt: string | null
  mt5AccountCount: number
  inviteCode: string | null
  disabled: boolean
  optedOut: boolean
}

export interface EmailPickerQuery {
  q: string
  plan: EmailAudiencePlan
  activeWithinDays: number | null
  inactiveForDays: number | null
  sort: 'created' | 'active'
  // '' = 不限；'none' = 无代理；其余 = 代理的用户 id / '' any, 'none' no agent, else an agent's user id
  agent?: string
  // 是否已分配客服跟进（只有「分配跟进」用）：'' 不限 / 'yes' 有进行中的跟进 / 'no' 没有
  // Follow-up assignment (assign tab only): '' any / 'yes' has an active follow-up / 'no' none
  assigned?: EmailPickerAssigned
}

export type EmailPickerAssigned = '' | 'yes' | 'no'

export interface EmailStatus {
  configured: boolean
  fromAddress: string
  dailyCap: number
  sentToday: number
}

// ---- 自动邮件（rev 44）/ automated email ----
// 情景的含义与延迟怎么算见后端 services/email_automation.TRIGGERS。
// What each trigger means and how its delay counts: backend services/email_automation.TRIGGERS.
export type EmailAutomationTrigger =
  | 'signup'
  | 'unverified'
  | 'no_mt5'
  | 'mt5_first_bind'
  | 'trial_started'
  | 'trial_expiring'
  | 'trial_expired'
  | 'plan_expiring'
  | 'plan_expired'
  | 'first_payment'
  | 'inactive'

export interface EmailAutomationCondition {
  trigger: EmailAutomationTrigger
  delayMinutes: number
  planFilter: EmailAudiencePlan
  maxTimes: number | null
  kind: EmailKind
}

export interface EmailAutomationInput {
  name: string
  condition: EmailAutomationCondition
  content: EmailContentInput
  priority: number
}

export interface EmailAutomation {
  id: string
  name: string
  trigger: EmailAutomationTrigger
  delayMinutes: number
  planFilter: EmailAudiencePlan
  maxTimes: number | null
  priority: number
  kind: EmailKind
  subjectZh: string
  bodyZh: string
  subjectEn: string
  bodyEn: string
  enabled: boolean
  activatedAt: string | null
  createdAt: string | null
  updatedAt: string | null
  createdByEmail: string | null
  sent7d: number
  failed7d: number
  skipped7d: number
  pending: number
  sentTotal: number
}

export interface EmailAutomationList {
  rules: EmailAutomation[]
  // 整体暂停（额度用完 / 发信商拒绝配置），到 until 自动恢复 / whole-automation pause, lifts at `until`
  pause: { reason: string; until: string } | null
}

export interface EmailAutomationEstimate {
  count: number
  days: number
  sample: string[]
  capped: boolean
}

export type EmailAutomationSendStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped'

export interface EmailAutomationSend {
  id: string
  userId: string
  email: string | null
  nickname: string | null
  status: EmailAutomationSendStatus
  error: string | null
  createdAt: string | null
  dueAt: string | null
  sentAt: string | null
}
