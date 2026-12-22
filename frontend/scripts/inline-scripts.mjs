// 构建时注入页面的内联脚本：内容必须**每次构建都一样**，因为 vercel.json 的 CSP 用 sha256
// 哈希放行内联脚本（不再用 'unsafe-inline'）。随构建变化的数据（带哈希的 chunk 文件名）放进
// 不执行的 <script type="application/json"> 数据块，CSP 不管它；执行的那段只负责读它。
// 改这里的脚本文本 → 运行 node scripts/check-csp-hashes.mjs --write 更新 vercel.json。
//
// Inline scripts injected at build time. Their text must be identical on every build,
// because the CSP in vercel.json allows inline scripts by sha256 hash (no more
// 'unsafe-inline'). Per-build data (hashed chunk names) goes in a non-executing
// <script type="application/json"> block, which CSP ignores; the executing script just
// reads it. After editing a script here, run node scripts/check-csp-hashes.mjs --write.

export const SHELL_PRELOAD_DATA_ID = 'shell-preload'

// app.html：按打开的地址和上次选的语言预载（数据由 shell-preload.mjs 生成，字段含义见那里）。
//   · 登录、改密码这几页（d.o）：页面 + 基础语言包，登录与否都一样；
//   · 已登录（localStorage 有 prismx_token）：外壳 + 目标页 + 两份语言包；/ 会跳仪表盘，/c 会跳 /competitions；
//   · 未登录：只有公开比赛页 /c 预载页面，其余不下。
// 读 localStorage 必须 try/catch（隐私模式会抛）。只用 ES5，老引擎也要能跑。
// app.html: preload by address and remembered language (data from shell-preload.mjs). Sign-in pages (d.o)
// get page + base locale either way; signed in gets shell + target page + both locale halves (/ goes to the
// dashboard, /c to /competitions); signed out only the public competition page. try/catch because
// localStorage throws in private mode; ES5 only for old engines.
export const SHELL_PRELOAD_SCRIPT =
  "try{var d=JSON.parse(document.getElementById('" +
  SHELL_PRELOAD_DATA_ID +
  "').textContent),a=localStorage.getItem('prismx_token')," +
  "p=location.pathname.replace(/\\/+$/,'').replace(/^\\/(index|app)\\.html$/,'')||'/'," +
  "c=/^\\/c(\\/|$)/.test(p),o=d.o[p],g=d.l[localStorage.getItem('prismx_lang')]||d.l.zh," +
  "n=o?o.concat(g[0]):a?d.s.concat(d.r[c?'/competitions':p==='/'?'/dashboard':p]||[],g[0],g[1]):c?d.c:[];" +
  "n.filter(function(x,i){return n.indexOf(x)===i}).forEach(function(i){var f=d.f[i],l=document.createElement('link');" +
  "if(/\\.css$/.test(f)){l.rel='preload';l.as='style'}else l.rel='modulepreload';" +
  "l.crossOrigin='';l.href=d.p+f;document.head.appendChild(l)})}catch(e){}"

/** 数据块：JSON 里的 < 转义，防止文件名之类的值提前闭合 </script>。
 *  Data block; "<" is escaped so no value can close the element early. */
export function shellPreloadDataTag(data) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c')
  return `<script type="application/json" id="${SHELL_PRELOAD_DATA_ID}">${json}</script>`
}

/** 所有由构建脚本注入、需要放进 CSP 的执行型内联脚本 / every executing inline script the build injects */
export const BUILD_INJECTED_SCRIPTS = [SHELL_PRELOAD_SCRIPT]
