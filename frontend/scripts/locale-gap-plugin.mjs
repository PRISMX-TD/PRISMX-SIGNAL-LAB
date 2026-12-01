// 语言包「缺口」虚拟模块：ja / th / vi 缺的键（主要是 legal.*、admin.* 没翻译的部分）以前
// 靠回退到英文，于是要把整份 en.more.json（约 270 KB）一起下载。现在构建时（开发期也一样）
// 只算出「英文有、该语言没有」的那些键，打成一个很小的模块：
//   import gap from 'virtual:locale-gap/ja/more'   // 或 /staff
// 运行时把它并进 en 资源，i18next 的 fallbackLng 照旧逐键回退，但只下载缺的那一点。
// 源文件不变，翻译补齐后缺口自动变小，不需要手工维护第二份文件。
//
// Locale "gap" virtual modules: ja / th / vi fall back to English for keys they lack
// (mostly untranslated legal.* / admin.*), which used to download the whole en.more.json
// (~270 KB). At build (and dev) time this computes only the keys English has and the
// language lacks, as a tiny module:
//   import gap from 'virtual:locale-gap/ja/more'   // or /staff
// At runtime it is merged into the en resources, so i18next's fallbackLng still falls back
// per key while only the missing keys are downloaded. Sources stay untouched; the gap
// shrinks by itself as translations land, with no second file to maintain.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PREFIX = 'virtual:locale-gap/'
const I18N = fileURLToPath(new URL('../src/i18n/', import.meta.url))
const FILES = {
  more: (lang) => `${I18N}${lang}.more.json`,
  staff: (lang) => `${I18N}staff/${lang}.json`,
}

/** a 里有、b 里没有的叶子，保持嵌套结构。/ Leaves present in `a` and missing from `b`, nested. */
export function gapOf(a, b) {
  const out = {}
  for (const [k, v] of Object.entries(a)) {
    const w = b && typeof b === 'object' ? b[k] : undefined
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sub = gapOf(v, w)
      if (Object.keys(sub).length) out[k] = sub
    } else if (w === undefined) {
      out[k] = v
    }
  }
  return out
}

export default function localeGapPlugin() {
  return {
    name: 'locale-gap',
    resolveId(id) {
      if (id.startsWith(PREFIX)) return '\0' + id
      return null
    },
    load(id) {
      if (!id.startsWith('\0' + PREFIX)) return null
      const [lang, half] = id.slice(PREFIX.length + 1).split('/')
      const file = FILES[half]
      if (!file || !/^[a-z]{2}$/.test(lang)) throw new Error(`locale-gap: bad id ${id}`)
      const en = file('en')
      const own = file(lang)
      this.addWatchFile(en)
      this.addWatchFile(own)
      const gap = gapOf(JSON.parse(readFileSync(en, 'utf8')), JSON.parse(readFileSync(own, 'utf8')))
      return `export default JSON.parse(${JSON.stringify(JSON.stringify(gap))})`
    },
  }
}
