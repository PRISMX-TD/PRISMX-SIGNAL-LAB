import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSiteFiles, fingerprint } from './site-files.mjs'

const dir = mkdtempSync(join(tmpdir(), 'site-files-'))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('site-files.json', () => {
  it('记下页面、文件的指纹和线上的 CSP，不含 sw.js 和它自己 / pages, files and the live CSP', () => {
    mkdirSync(join(dir, 'assets'))
    for (const [p, body] of [['app.html', 'shell'], ['assets/a.js', 'a'], ['sw.js', 'sw'], ['site-files.json', '{}']]) writeFileSync(join(dir, p), body)
    const list = buildSiteFiles(dir)
    expect(list.html).toEqual([fingerprint('shell')])
    expect(list.files).toEqual({ '/assets/a.js': fingerprint('a') })
    expect(list.csp).toMatch(/^default-src 'self'/)
    expect(fingerprint('a')).toMatch(/^[A-Za-z0-9+/]{22}$/)
  })
})
