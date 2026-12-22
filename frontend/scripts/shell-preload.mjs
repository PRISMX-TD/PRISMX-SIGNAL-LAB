// app.html 的预载清单：哪个地址、哪种语言，分别要先拉哪些 chunk。
// 执行的脚本文本固定（见 inline-scripts.mjs），这里只产出它读的 JSON 数据，所以清单怎么变都不影响 CSP 哈希。
// 加了新的登录后页面就在 ROUTE_SOURCES 补一行（shell-preload.test.mjs 会核对路径与 App.tsx 一致）；
// 没列的地址只预载外壳和语言包，不会再顺手下仪表盘。
//
// Preload lists for app.html: which chunks each address and language needs first. The executing script's
// text is fixed (inline-scripts.mjs); this only builds the JSON it reads, so list changes never touch the
// CSP hashes. New signed-in pages get a line in ROUTE_SOURCES (shell-preload.test.mjs checks the paths
// against App.tsx). Unlisted addresses preload just the shell and locale, no longer the dashboard.

export const LAYOUT_SOURCE = 'src/components/Layout.tsx'
export const DASHBOARD_SOURCE = 'src/pages/DashboardPage.tsx'

// 在 Layout 里的页面（精确路径）/ pages inside Layout (exact paths)
export const ROUTE_SOURCES = {
  '/dashboard': DASHBOARD_SOURCE,
  '/app': 'src/pages/SignalsPage.tsx',
  '/charts': 'src/pages/ChartsPage.tsx',
  '/orders': 'src/pages/OrdersPage.tsx',
  '/bind': 'src/pages/BindPage.tsx',
  '/account': 'src/pages/AccountPage.tsx',
  '/strategies': 'src/pages/StrategiesPage.tsx',
  '/upgrade': 'src/pages/UpgradePage.tsx',
  '/app-download': 'src/pages/AppDownloadPage.tsx',
  '/support': 'src/pages/SupportPage.tsx',
  '/announcements': 'src/pages/AnnouncementsPage.tsx',
  '/calendar': 'src/pages/CalendarPage.tsx',
  '/fundamentals': 'src/pages/FundamentalsPage.tsx',
  '/achievements': 'src/pages/AchievementsPage.tsx',
  '/leaderboard': 'src/pages/LeaderboardPage.tsx',
  '/competitions': 'src/pages/CompetitionsPage.tsx',
  '/lucky': 'src/pages/LuckyPage.tsx',
}

// 不在 Layout 里的页面：登录与否都一样，只要页面和基础语言包
// Pages outside Layout: same signed in or not, page + base locale only
export const OUTSIDE_SOURCES = {
  '/login': 'src/pages/LoginPage.tsx',
  '/forgot-password': 'src/pages/ResetPasswordPage.tsx',
  '/reset-password': 'src/pages/ResetPasswordPage.tsx',
  '/verify-email': 'src/pages/VerifyEmailPage.tsx',
  '/complete-profile': 'src/pages/CompleteProfilePage.tsx',
}
export const PUBLIC_COMP_SOURCE = 'src/pages/PublicCompetitionPage.tsx'

// 每种语言的 [基础包, 按需包]，与 i18n/index.ts 的加载表一致：ja/th/vi/ar 缺的键回落英文，所以要带英文包和差额包。
// [base, on-demand] bundles per language, mirroring i18n/index.ts: ja/th/vi/ar fall back to English, hence
// the English bundle and the gap bundle.
const viaEnglish = (l) => [
  [`src/i18n/${l}.json`, 'src/i18n/en.json'],
  [`src/i18n/${l}.more.json`, `virtual:locale-gap/${l}/more`],
]
export const LANG_SOURCES = {
  zh: [[], ['src/i18n/zh.more.json']],
  en: [['src/i18n/en.json'], ['src/i18n/en.more.json']],
  ja: viaEnglish('ja'),
  th: viaEnglish('th'),
  vi: viaEnglish('vi'),
  ar: viaEnglish('ar'),
}

/** 源文件在 Vite manifest 里的键；找不到返回 undefined。页面 chunk 里并进了别的共享模块时，Vite 不再用
 *  源路径当键（ChartsPage 就是），改按「唯一一个同名的动态入口」认。
 *  Manifest key of a source file, or undefined. When a page's chunk also absorbs shared modules, Vite drops the
 *  source path as its key (ChartsPage does); then match the single dynamic entry with the page's name. */
export function manifestKey(manifest, src) {
  if (manifest[src]) return src
  const page = /([^/]+)\.tsx$/.exec(src)
  if (!page) return undefined
  const hits = Object.keys(manifest).filter((k) => manifest[k].isDynamicEntry && manifest[k].name === page[1])
  return hits.length === 1 ? hits[0] : undefined
}

const PREFIX = 'assets/'

/** filesOf(sources) → 这些源文件要下的产物路径（assets/…）/ output files for the given sources */
export function buildShellPreloadData(filesOf) {
  const files = []
  const ids = (sources) =>
    filesOf(sources).map((f) => {
      if (!f.startsWith(PREFIX)) throw new Error(`shell-preload: 产物不在 assets/ 下 / not under assets/: ${f}`)
      const name = f.slice(PREFIX.length)
      const at = files.indexOf(name)
      return at >= 0 ? at : files.push(name) - 1
    })
  const mapIds = (o) => Object.fromEntries(Object.entries(o).map(([k, src]) => [k, ids([src])]))
  const data = {
    p: '/' + PREFIX,
    s: ids([LAYOUT_SOURCE]),
    r: mapIds(ROUTE_SOURCES),
    o: mapIds(OUTSIDE_SOURCES),
    c: ids([PUBLIC_COMP_SOURCE]),
    l: Object.fromEntries(Object.entries(LANG_SOURCES).map(([k, [b, m]]) => [k, [ids(b), ids(m)]])),
    f: files,
  }
  // sw.js 从 app.html 里按完整的 /assets/… 路径找要离线备好的文件：只有 core 写全路径，
  // f 里不带前缀，免得每次发版把全部页面都下一遍。
  // sw.js finds what to keep offline by full /assets/… paths in app.html: only core spells them out;
  // f omits the prefix, or every release would download every page.
  data.core = filesOf([LAYOUT_SOURCE, DASHBOARD_SOURCE, 'src/i18n/zh.more.json', 'src/i18n/en.more.json'])
    .filter((f) => !f.endsWith('.css'))
    .map((f) => '/' + f)
  return data
}
