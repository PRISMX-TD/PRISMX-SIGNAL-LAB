import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import localeGap from './scripts/locale-gap-plugin.mjs'
import cssSplit from './scripts/css-split/plugin.mjs'

// App 专用备用入口（2026-12-21 Rex 定）：以后新买的备用域名只进安卓 App 的自动切换列表，
// 网页 / iOS PWA 不带——它们的代码和 CSP 谁都看得到，写进去等于公开。只有 App 打包
// （APP Pack 的 apppack.config.json → source.env）设 APP_ONLY_API_ENTRIES（逗号分隔的
// https 基址，如 https://api.example.com）；Vercel 上不设，设了就拒绝构建。值编码后才进产物，
// 搜明文找不到。只在 build 时替换：vitest 里这个标识符不存在，测试用 stubGlobal 注入。
// App-only backup entries (2026-12-21, Rex): new backup domains go only into the Android App's
// failover list, never the web / iOS PWA, whose code and CSP anyone can read. Only the App build
// (APP Pack apppack.config.json → source.env) sets APP_ONLY_API_ENTRIES (comma-separated https
// bases); a Vercel build refuses it. Encoded in the output so a plain-text search misses it.
// Replaced at build time only; under vitest the identifier is absent and tests inject it.
// 没装 @types/node，经 globalThis 读环境变量。/ No @types/node here, so read env via globalThis.
const buildEnv: Record<string, string | undefined> =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

function appOnlyEntriesDefine(): string {
  const raw = (buildEnv.APP_ONLY_API_ENTRIES ?? '').trim()
  if (!raw) return JSON.stringify('')
  if (buildEnv.VERCEL) {
    throw new Error('APP_ONLY_API_ENTRIES must not be set on Vercel: it would publish the App-only entries on the website')
  }
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  for (const item of list) {
    if (!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/.test(item)) {
      throw new Error(`APP_ONLY_API_ENTRIES: not an https base without trailing slash: ${item}`)
    }
  }
  // 反转后 base64（全是 ASCII）；apiBase.ts 的 appOnlyEntries() 反过来解。
  // Reversed then base64 (all ASCII); apiBase.ts appOnlyEntries() undoes it.
  const encoded = btoa([...JSON.stringify(list)].reverse().join(''))
  return JSON.stringify(encoded)
}

export default defineConfig(({ command }) => ({
  define: command === 'build' ? { __APP_ONLY_ENTRIES__: appOnlyEntriesDefine() } : {},
  // localeGap：ja/th/vi 只下载缺的英文键，见 scripts/locale-gap-plugin.mjs
  // localeGap: ja/th/vi download only the English keys they lack (see that file).
  // cssSplit：全站 CSS 切成首屏 + 按页加载，见 scripts/css-split/plan.mjs / first-load + per-page CSS
  plugins: [react(), localeGap(), cssSplit()],
  server: {
    port: 5173,
    proxy: {
      // 开发期代理后端 REST 与 WebSocket
      '/api': { target: 'http://localhost:8000', changeOrigin: true },
      '/ws': { target: 'ws://localhost:8000', ws: true },
      // 看门狗运维接口（本地开发时跑 ops/watchdog/sg/prismx_watchdog.py 才有）
      '/ops': { target: 'http://localhost:8790', changeOrigin: true },
    },
  },
  build: {
    // 产出 dist/.vite/manifest.json 给 scripts/prerender.mjs 用：按它给预渲染的公开页
    // 注入对应页面 chunk 的 <link rel="modulepreload">（脚本读完即删，不随站点发布）。
    // Emits dist/.vite/manifest.json for scripts/prerender.mjs, which injects
    // modulepreload links for each prerendered page's chunk (deleted after reading).
    manifest: true,
    // 产物的语法下限：Chrome / 安卓 WebView 70（2018 年 10 月）、Safari 12、Firefox 68。
    //
    // Vite 默认是 'modules'（≈ Chrome 87），会把 `??` / `?.` / 类字段原样留在产物里——
    // 2020 年以前的引擎见到 `??` 直接语法错误，整个入口跑不起来，用户看到的是永久白屏；
    // 更新一点但不够新的（Chrome 80–94）能跑起来，却会在别处崩（见 winrate/shared.ts
    // 的 zoneOffsetMinutes）。大陆老手机（EMUI 9/10 的华为、没有 Play 服务因而 WebView
    // 停在出厂版本的机器）正是这个区间。esbuild 只降语法，运行时 API 由 src/polyfills.ts
    // 补，两者缺一不可。
    //
    // 代价：产物大约多几个百分点（可选链展开成 != null 判断、类字段展开成构造函数赋值）。
    // 不用 @vitejs/plugin-legacy：那是给不支持 ES 模块的浏览器（Chrome < 61）准备的双份
    // 产物 + SystemJS，体积和复杂度都翻倍，而这里要救的机器都支持模块，只是缺几个语法。
    //
    // Syntax floor for the build output: Chrome / Android WebView 70 (Oct 2018),
    // Safari 12, Firefox 68. Vite's default 'modules' (≈ Chrome 87) leaves `??` /
    // `?.` / class fields in place; pre-2020 engines hit a SyntaxError on `??` and
    // the entry never runs — a permanent blank page. Engines from Chrome 80–94 run
    // but break elsewhere (zoneOffsetMinutes in winrate/shared.ts). Older mainland
    // phones (Huawei on EMUI 9/10, devices without Play services whose WebView is
    // frozen at the factory build) sit exactly in that range. esbuild lowers syntax
    // only; runtime APIs come from src/polyfills.ts. Not plugin-legacy: that is for
    // browsers without ES modules (Chrome < 61), doubling output with SystemJS,
    // while every device we care about has modules and only lacks a few features.
    target: ['es2018', 'chrome70', 'safari12', 'firefox68', 'edge79'],
    rollupOptions: {
      output: {
        // 手动分包：把体积巨大的第三方库拆成独立、可长期缓存的 chunk，避免它们
        // 混进共享包里拖慢首屏，也让某个库升级时只失效对应 chunk 的缓存。
        // lightweight-charts 只在懒加载的图表路由里用到，单独成块后不进首屏关键路径。
        // Manual chunking: split the heavy third-party libs into their own,
        // long-cacheable chunks so they don't bloat the shared bundle or the first
        // paint, and so upgrading one only busts that chunk's cache.
        // lightweight-charts is only pulled in by its own lazy route, so isolating
        // it keeps it off the initial critical path.
        //
        // three 的分支曾在删除落地页 3D 棱镜场景时一并移除，现在又回来了：落地页
        // 的手机机身改用 WebGL 物理材质渲染（见 components/landing/PhoneGL.ts），
        // 但它是 PhoneStory 里的动态 import，只在桌面 scrub 模式下加载。独立成块
        // 因此是必要的——否则 three 会被并进首屏包，抵消掉懒加载的全部意义。
        // three's branch was removed when the landing page's 3D prism scene was
        // cut; it is back because the phone body is now rendered with WebGL
        // physical materials (see components/landing/PhoneGL.ts). It is a dynamic
        // import inside PhoneStory and only loads in desktop scrub mode, so its
        // own chunk is required - otherwise three would be folded into the
        // initial bundle and negate the lazy loading entirely.
        // 匹配式一律带包目录边界（`/node_modules/<pkg>/`），不要裸子串。
        //
        // 原来是 `id.includes('three')`：那是对**完整路径**做子串匹配，任何路径里
        // 恰好含 "three" 的依赖都会被塞进 three 块——将来新增的 `three-*` 子包、
        // 或名字里带 three 的传递依赖都会误伤，而误伤的表现是首屏包里多出一个跟
        // 3D 毫无关系的库、或者 three 块里少了本该在的东西，两种都很难一眼看出。
        // lightweight-charts 同理。Rollup 的 id 是规范化过的 posix 路径（Windows
        // 上也是正斜杠），所以这个判据跨平台成立。
        // react 那一条刻意保留宽松匹配：react-dom / react-router / react-i18next
        // 都该跟 react 同块，写死 `/node_modules/react/` 反而会把它们拆出去。
        //
        // Match on a package directory boundary (`/node_modules/<pkg>/`), never a
        // bare substring. This used to be `id.includes('three')`, a substring test
        // against the *full path*, so any dependency whose path happens to contain
        // "three" landed in the three chunk — a future `three-*` subpackage or a
        // transitive dependency with three in its name. The symptom either way is
        // an unrelated library in the initial bundle, or something missing from
        // the three chunk; neither is obvious at a glance. Same for
        // lightweight-charts. Rollup ids are normalised posix paths (forward
        // slashes on Windows too), so this holds cross-platform.
        // The react branch deliberately stays loose: react-dom, react-router and
        // react-i18next all belong in the same chunk, and `/node_modules/react/`
        // would split them out.
        manualChunks(id: string) {
          // three-lite.ts（落地页 3D 用到的 three 子集出口）只被动态 import，但 Rollup 会把
          // 它和别的共享小模块（实测是 festival/FestivalDecor，落地页 / Layout / 信号页都静态
          // 引用）并进同一个 chunk——于是 three 整块变成这三处的**静态**依赖，首屏跟着下
          // 500 KB。钉进 three 块，它就只会随动态 import 出现。
          // three-lite.ts (the three subset the landing 3D uses) is only imported
          // dynamically, but Rollup merged it with an unrelated shared module
          // (festival/FestivalDecor, statically used by landing / Layout / signals),
          // turning the whole three chunk into a static dependency of all three.
          // Pinning it into the three chunk keeps three behind the dynamic import.
          if (id.includes('/src/components/landing/three-lite')) return 'three'
          if (!id.includes('node_modules')) return
          if (id.includes('/node_modules/three/')) return 'three'
          if (id.includes('/node_modules/lightweight-charts/')) return 'charts'
          // qrcode.react 的路径里也含 "react"，会被下面那条宽松匹配吞进 vendor（首屏必下），
          // 而它只在懒加载页面里用到（二维码）。先挑出来、不指定块名，交给 Rollup 跟着用到
          // 它的懒页面走。
          // qrcode.react's path contains "react" too, so the loose match below pulled it
          // into vendor (on the critical path) although only lazy pages use it. Excluded
          // first with no chunk name, so Rollup places it with the lazy pages that use it.
          if (id.includes('/node_modules/qrcode.react/')) return
          if (
            id.includes('react') ||
            id.includes('scheduler') ||
            id.includes('i18next')
          )
            return 'vendor'
        },
      },
    },
  },
}))
