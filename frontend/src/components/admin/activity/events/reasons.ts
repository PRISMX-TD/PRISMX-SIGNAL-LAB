// 失败原因翻成大白话 / failure reasons in plain words
import type { TFunction } from 'i18next'
import type { ActivityItem } from '../../../../api/types'
import { lowerFirst, obj, str, type Ctx, type Piece } from './kit'

// ---------- 失败原因 / failure reasons ----------
// 指令失败（被拒）或结果未知时，句子末尾跟一句「原因：保证金不足」。券商 / 网关 / 桥接的原话
// （MT_RET_REQUEST_NO_MONEY: 交易被拒绝(检查品种名…)、下单被拒绝 / Order rejected (#10027)…）
// 只在详情抽屉里给，句子里只放翻好的短语：不出返回码、编号，中文句子里不出英文。
// 先认返回码名（网关的 MT_RET_*、终端的 TRADE_RETCODE_*，去掉前缀后同一张表），再认原话里的
// 固定说法（网关 / 桥接 / 后端自己写的那些），再认「(#10027)」这种数字返回码；都认不出，中文
// 取原话的中文那半截短，英文取英文那半，都没有就按状态说「券商拒绝」/「结果未知，请核对持仓」。
// 超时作废 / 超时结果未知 / 发出前撤回 / 仓位已不在，句子里已经有固定说法，不再重复原因。
// A failed (rejected) or outcome-unknown instruction ends with "reason: not enough margin".
// The raw broker / gateway / bridge message stays in the drawer; the sentence gets only a
// translated phrase — no return codes or numbers, and no English in a zh sentence. Order:
// the return-code name (the gateway's MT_RET_*, the terminal's TRADE_RETCODE_*, one table
// once the prefix is stripped), then fixed wordings the gateway / bridge / backend write,
// then a numeric retcode like "(#10027)". Otherwise zh takes the message's Chinese half
// (trimmed), en its English half, and failing both the status decides: "rejected by the
// broker" / "outcome unknown, check positions". Timeouts, user withdrawals and gone
// positions already have a fixed wording in the sentence, so they get no reason.
type Why =
  | 'noMoney' | 'closeExists' | 'noPrice' | 'noQuotes' | 'positionMissing' | 'accountMissing' | 'pendingMissing'
  | 'unconfirmed' | 'gwNoPending' | 'gwUnsupported' | 'gwDown' | 'gatewayTimeout' | 'gwNoReply' | 'staleUnknown'
  | 'invalidFill' | 'positionClosed' | 'invalidStops' | 'invalidVolume' | 'closeVolume' | 'invalidPrice'
  | 'invalidExpiry' | 'invalidRequest' | 'marketClosed' | 'tradeDisabled' | 'priceChanged' | 'limitOrders'
  | 'limitPositions' | 'limitVolume' | 'rejected' | 'brokerError' | 'cancelled' | 'timeout' | 'frozen' | 'locked'
  | 'onlyReal' | 'noConnection' | 'tooMany' | 'noChanges' | 'orderChanged' | 'atServer' | 'atClient'
  | 'longOnly' | 'shortOnly' | 'closeOnly' | 'fifo' | 'hedge' | 'permissions' | 'unknown'

// 返回码名（去掉 MT_RET_ / MT_RET_REQUEST_ / TRADE_RETCODE_ 前缀）→ 原因。两套名字不一样的
// （TOO_MANY / TOO_MANY_REQUESTS、AT_DISABLED_CLIENT / CLIENT_DISABLES_AT…）都列上。
// ERR_NOTFOUND 不在表里：它的意思要看后面那句话（找不到仓位 / 挂单 / 取价失败 / 账号不存在）。
// Return-code name (prefix stripped) → reason; where the two naming schemes differ both are
// listed. ERR_NOTFOUND is deliberately absent: its meaning depends on the text after it.
const CODE_WHY: Record<string, Why> = {
  NO_MONEY: 'noMoney',
  CLOSE_ORDER_EXIST: 'closeExists',
  PLACED_UNCONFIRMED: 'unconfirmed',
  INVALID_FILL: 'invalidFill',
  POSITION_CLOSED: 'positionClosed',
  INVALID_STOPS: 'invalidStops',
  INVALID_VOLUME: 'invalidVolume',
  INVALID_CLOSE_VOLUME: 'closeVolume',
  INVALID_PRICE: 'invalidPrice',
  INVALID_EXP: 'invalidExpiry',
  INVALID_EXPIRATION: 'invalidExpiry',
  INVALID: 'invalidRequest',
  INVALID_ORDER: 'invalidRequest',
  ERR_PARAMS: 'invalidRequest',
  MARKET_CLOSED: 'marketClosed',
  TRADE_DISABLED: 'tradeDisabled',
  PRICE_CHANGED: 'priceChanged',
  REQUOTE: 'priceChanged',
  PRICE_OFF: 'noQuotes',
  LIMIT_ORDERS: 'limitOrders',
  LIMIT_POSITIONS: 'limitPositions',
  LIMIT_VOLUME: 'limitVolume',
  REJECT: 'rejected',
  REJECT_CANCEL: 'rejected',
  ERROR: 'brokerError',
  CANCEL: 'cancelled',
  TIMEOUT: 'timeout',
  ERR_TIMEOUT: 'timeout',
  FROZEN: 'frozen',
  LOCKED: 'locked',
  ONLY_REAL: 'onlyReal',
  CONNECTION: 'noConnection',
  ERR_CONNECTION: 'noConnection',
  ERR_NETWORK: 'noConnection',
  TOO_MANY: 'tooMany',
  TOO_MANY_REQUESTS: 'tooMany',
  ERR_FREQUENT: 'tooMany',
  NO_CHANGES: 'noChanges',
  ORDER_CHANGED: 'orderChanged',
  AT_DISABLED_SERVER: 'atServer',
  SERVER_DISABLES_AT: 'atServer',
  AT_DISABLED_CLIENT: 'atClient',
  CLIENT_DISABLES_AT: 'atClient',
  LONG_ONLY: 'longOnly',
  SHORT_ONLY: 'shortOnly',
  CLOSE_ONLY: 'closeOnly',
  PROHIBITED_BY_FIFO: 'fifo',
  FIFO_CLOSE: 'fifo',
  HEDGE_PROHIBITED: 'hedge',
  ERR_PERMISSIONS: 'permissions',
  GATEWAY_TIMEOUT: 'gatewayTimeout',
}

// MT5 终端的数字返回码（桥接写成「下单被拒绝 / Order rejected (#10027)」）→ 返回码名。
// The terminal's numeric retcodes (the bridge writes "… Order rejected (#10027)") → names.
const RETCODE_NAME: Record<number, string> = {
  10004: 'REQUOTE', 10006: 'REJECT', 10007: 'CANCEL', 10011: 'ERROR', 10012: 'TIMEOUT', 10013: 'INVALID',
  10014: 'INVALID_VOLUME', 10015: 'INVALID_PRICE', 10016: 'INVALID_STOPS', 10017: 'TRADE_DISABLED',
  10018: 'MARKET_CLOSED', 10019: 'NO_MONEY', 10020: 'PRICE_CHANGED', 10021: 'PRICE_OFF', 10022: 'INVALID_EXPIRATION',
  10023: 'ORDER_CHANGED', 10024: 'TOO_MANY_REQUESTS', 10025: 'NO_CHANGES', 10026: 'SERVER_DISABLES_AT',
  10027: 'CLIENT_DISABLES_AT', 10028: 'LOCKED', 10029: 'FROZEN', 10030: 'INVALID_FILL', 10031: 'CONNECTION',
  10032: 'ONLY_REAL', 10033: 'LIMIT_ORDERS', 10034: 'LIMIT_VOLUME', 10035: 'INVALID_ORDER', 10036: 'POSITION_CLOSED',
  10038: 'INVALID_CLOSE_VOLUME', 10039: 'CLOSE_ORDER_EXIST', 10040: 'LIMIT_POSITIONS', 10041: 'REJECT_CANCEL',
  10042: 'LONG_ONLY', 10043: 'SHORT_ONLY', 10044: 'CLOSE_ONLY', 10045: 'FIFO_CLOSE', 10046: 'HEDGE_PROHIBITED',
}

// 原话里的固定说法 → 原因（网关 Mt5Link / HttpServer、桥接 mt5_worker._reject_reason、后端
// gateway_execute / order_payload 写的那些）。按顺序匹配，先具体后笼统。
// Fixed wordings → reason (the gateway, the bridge's _reject_reason, the backend's own
// messages), matched in order, specific before generic.
const TEXT_WHY: [RegExp, Why][] = [
  [/未知接口[:：]?\s*\/trade\/pending/i, 'gwNoPending'],
  [/未知接口|网关暂不支持|does not support this operation/i, 'gwUnsupported'],
  [/暂时连不上|could not reach the trading gateway/i, 'gwDown'],
  [/网关两次未在时限内回话|timed out twice/i, 'gatewayTimeout'],
  [/gateway\s*响应超时|gateway timed out/i, 'gwNoReply'],
  [/长时间没有收到执行结果/, 'staleUnknown'],
  [/账号不存在或无法读取/, 'accountMissing'],
  [/找不到仓位|position not found/i, 'positionMissing'],
  [/找不到挂单/, 'pendingMissing'],
  [/取价失败/, 'noPrice'],
  [/保证金不足|资金不足|insufficient funds|not enough money/i, 'noMoney'],
  [/价格已变动|price changed|requote/i, 'priceChanged'],
  [/止损止盈无效|invalid stops/i, 'invalidStops'],
  [/手数无效|invalid volume/i, 'invalidVolume'],
  [/价格无效|价格不被接受|invalid price/i, 'invalidPrice'],
  [/休市|market closed/i, 'marketClosed'],
  [/禁止交易|trading disabled/i, 'tradeDisabled'],
  [/无可用报价|no quotes/i, 'noQuotes'],
  [/请求过于频繁|too many requests/i, 'tooMany'],
  [/成交模式不支持|unsupported fill/i, 'invalidFill'],
  [/与交易服务器断连|no connection/i, 'noConnection'],
  [/超出持仓\/挂单量限制|volume limit/i, 'limitVolume'],
  [/请求参数无效|invalid request/i, 'invalidRequest'],
  [/交易已被取消|order cancelled/i, 'cancelled'],
  [/position already closed/i, 'positionClosed'],
]
// 笼统的「被拒绝」放在数字返回码之后：「下单被拒绝 / Order rejected (#10027)」要先按 10027 说清楚。
// Generic "rejected" wordings come after the numeric retcode, so "(#10027)" is told first.
const REJECT_RE = /下单被拒绝|交易被拒绝|请求被拒绝|order rejected|request rejected/i

const CJK_RE = /[一-鿿]/
const CODE_RE = /\b(?:MT_RET_(?:REQUEST_)?|TRADE_RETCODE_)([A-Z_]+)\b|\b(GATEWAY_TIMEOUT)\b/
const RETCODE_RE = /#\s*(10\d{3})\b/

function whyOf(msg: string): Why | null {
  const m = CODE_RE.exec(msg)
  const code = m ? (m[1] ?? m[2]) : null
  if (code && CODE_WHY[code]) return CODE_WHY[code]
  for (const [re, why] of TEXT_WHY) if (re.test(msg)) return why
  const n = RETCODE_RE.exec(msg)
  const name = n ? RETCODE_NAME[Number(n[1])] : undefined
  if (name && CODE_WHY[name]) return CODE_WHY[name]
  return REJECT_RE.test(msg) ? 'rejected' : null
}

const REASON_MAX = 24
const clipReason = (s: string, n = REASON_MAX) => (s.length > n ? `${s.slice(0, n)}…` : s)
const trimPunct = (s: string) => s.replace(/^[\s,，.。;；:：、/]+|[\s,，.。;；:：、/]+$/g, '')

/** 认不出的原话里的中文：去掉「CODE: 」前缀、「 / English」那半、编号和英文词，半角标点换全角。
 *  The Chinese part of an unrecognised message, code prefix / English half / numbers / words removed. */
function zhPart(msg: string): string | null {
  let s = msg.split(' / ').find((x) => CJK_RE.test(x)) ?? ''
  s = s
    .replace(/^[\s:：]*(?:[A-Z][A-Z0-9_]*\s*[:：])?\s*/, '')
    .replace(/\(\s*#?\d+\s*\)|#\s*\d+|\d{4,}/g, '')
    .replace(/\([^()一-鿿]*\)/g, '')
    .replace(/[A-Za-z_][\w./-]*/g, '')
    .replace(/,/g, '，').replace(/;/g, '；').replace(/:/g, '：').replace(/\?/g, '？').replace(/!/g, '！')
    .replace(/\(/g, '（').replace(/\)/g, '）')
    .replace(/（[\s，；：]*）/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([，。；：？！、（）])\s*/g, '$1')
    .replace(/([一-鿿])\s+(?=[一-鿿])/g, '$1')
  s = trimPunct(s)
  return CJK_RE.test(s) ? clipReason(s) : null
}

/** 认不出的原话里的英文：「中文 / English」取后半，纯英文去掉返回码和编号。
 *  The English part of an unrecognised message, without return codes or numbers. */
function enPart(msg: string): string | null {
  const halves = msg.split(' / ')
  let s = halves.length > 1 ? halves.slice(1).find((x) => !CJK_RE.test(x)) ?? '' : CJK_RE.test(msg) ? '' : msg
  s = s
    .replace(/^[\s:]*(?:[A-Z][A-Z0-9_]*\s*:)?\s*/, '')
    .replace(/\(\s*#?\d+\s*\)|#\s*\d+|\d{4,}/g, '')
    .replace(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[A-Z]{2,}\b/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
  s = trimPunct(s)
  return /[a-z]{3,}/i.test(s) ? lowerFirst(clipReason(s, 48)) : null
}

/**
 * 失败 / 结果未知的那句原因（已翻好、可以直接进句子）；不需要说原因的回 null。
 * The reason phrase for a failed / outcome-unknown instruction, ready for the sentence,
 * or null when none should be given.
 */
export function failReason(item: Pick<ActivityItem, 'status' | 'params'>, t: TFunction): string | null {
  if (item.status !== 'fail' && item.status !== 'unknown') return null
  const p = obj(item.params) ?? {}
  const note = str(p.note)
  if (note === 'timeout' || note === 'timeout_unknown' || note === 'user_cancelled' || note === 'gone' || p.gone === true) return null
  const msg = str(p.msg)
  if (!msg) return null
  const why = whyOf(msg)
  if (why) return t(`admin.log.why.${why}`)
  const generic = t(item.status === 'fail' ? 'admin.log.why.rejected' : 'admin.log.why.unknown')
  // 当前界面是中文（这句通用说法本身是中文）就取原话的中文，否则取英文
  // A Chinese UI (the generic phrase itself is Chinese) takes the Chinese part, otherwise the English
  return (CJK_RE.test(generic) ? zhPart(msg) : enPart(msg)) ?? generic
}

export function whyPiece(c: Ctx): Piece {
  const r = failReason(c.item, c.t)
  return r ? c.t('admin.log.x.reason', { r }) : null
}
