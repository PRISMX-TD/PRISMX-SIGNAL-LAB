// 构建最后一步：给产物里的每个文件记一份指纹，写成 dist/site-files.json。
// public/sw.js 在主域名连不上、改从备用域名拿页面和文件时，用它核对内容是不是我们发的。
// 指纹 = SHA-256 前 128 位的 base64（22 个字符），算法要和 sw.js 的 fingerprint() 一致。
// 必须排在 prerender 之后：之后再改 dist 里的任何文件，指纹就对不上了。
// Last build step: writes dist/site-files.json with a fingerprint of every output file. public/sw.js
// uses it to check what the backup domains hand out when the main one is unreachable. A fingerprint is
// the first 128 bits of SHA-256 in base64 (22 chars), same as fingerprint() in sw.js. Must run after
// prerendering; touching dist afterwards breaks the match.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FRONTEND_ROOT, readVercel } from './check-csp-hashes.mjs'

export const SITE_FILES = 'site-files.json'

export const fingerprint = (bytes) => createHash('sha256').update(bytes).digest().subarray(0, 16).toString('base64').slice(0, 22)

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
}

/** { csp, html: [指纹], files: { 路径: 指纹 } } —— sw.js 只会向备用域名要页面、/assets/、字体和图片 */
export function buildSiteFiles(distDir, vercel = readVercel()) {
  const csp = vercel.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value
  const html = new Set()
  const files = {}
  for (const p of walk(distDir).sort()) {
    const url = '/' + relative(distDir, p).replace(/\\/g, '/')
    if (url === `/${SITE_FILES}` || url === '/sw.js') continue
    if (url.endsWith('.html')) html.add(fingerprint(readFileSync(p)))
    else files[url] = fingerprint(readFileSync(p))
  }
  return { csp, html: [...html], files }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = join(FRONTEND_ROOT, 'dist')
  const list = buildSiteFiles(dist)
  writeFileSync(join(dist, SITE_FILES), JSON.stringify(list))
  console.log(`✓ ${SITE_FILES}：${list.html.length} 个页面、${Object.keys(list.files).length} 个文件`)
}
