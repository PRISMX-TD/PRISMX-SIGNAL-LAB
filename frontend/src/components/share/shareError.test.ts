import { expect, test } from 'vitest'
import { ApiHttpError } from '../../api/client'
import { shareErrorOf } from './shareError'

test('没验证邮箱的 403 提示去验证，其他失败照旧', () => {
  expect(shareErrorOf(new ApiHttpError('请先验证邮箱 / Please verify your email first', 403))).toBe('verifyEmail')
  expect(shareErrorOf(new ApiHttpError('账号已停用 / Account disabled', 403))).toBe('failed')
  expect(shareErrorOf(new ApiHttpError('后台未配置图片存储', 503))).toBe('failed')
  expect(shareErrorOf(new TypeError('Failed to fetch'))).toBe('failed')
})
