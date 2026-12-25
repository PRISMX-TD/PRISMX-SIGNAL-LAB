// 区号换算（登录页、补录手机号页用）。
//
// 接口分两个字段（POST 传 phoneCountry + phone）：前端不拼 E.164，
// 因为去掉国内号码前导 0 必须知道区号在哪断开，让知道这件事的一方做（见
// backend/app/services/phone.py 里那段说明）。
//
// Dial-code lookup (login and complete-profile pages). The API takes two fields:
// the frontend never assembles E.164 itself, since stripping a national trunk
// zero requires knowing where the dial code ends (see backend/app/services/phone.py).
import { DIAL_CODES } from '../../data/dialCodes'

export function dialCodeOf(iso: string): string {
  return DIAL_CODES.find((d) => d.iso === iso)?.code ?? ''
}
