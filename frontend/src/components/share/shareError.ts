import { ApiHttpError } from '../../api/client'

// 分享图要先传到后端，后端只收验证过邮箱的账号（403）：这种要告诉用户去验证，不是「失败了再试」。
// Uploading a share image needs a verified email (403): tell the user to verify, not to retry.
export type ShareError = 'failed' | 'verifyEmail'

export const shareErrorOf = (e: unknown): ShareError =>
  e instanceof ApiHttpError && e.status === 403 && /verify your email/i.test(e.message) ? 'verifyEmail' : 'failed'
