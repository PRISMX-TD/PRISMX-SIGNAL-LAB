import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { sitePath } from './sitePath'

beforeEach(() => { vi.stubGlobal('self', { location: { origin: 'https://www.example.com' } }) })
afterEach(() => { vi.unstubAllGlobals() })

test('站内路径原样放行，带参数和锚点也一样', () => {
  for (const p of ['/support', '/support?ticket=12#last', '/app']) expect(sitePath(p, '/x')).toBe(p)
})

test('会跳到别的网站的写法、非路径、空值一律换成默认页', () => {
  for (const p of ['//evil.com', '/\\evil.com', '/\t/evil.com', 'https://evil.com', 'javascript:alert(1)', 'support', '', null, undefined, 3]) {
    expect(sitePath(p, '/support')).toBe('/support')
  }
})
