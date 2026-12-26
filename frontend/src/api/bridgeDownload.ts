// 桥接程序安装包直链（GitHub Releases 的 latest 资产）。在仓库建 Release、按这个文件名
// 上传安装包即可，网页无需改代码；版本号由后端抓 releases/latest 的 tag 提供。
// 下载入口在「连接 MT5」页的桥接折叠区（2026-09-07 起），/download 只剩教程与注意事项。
// Direct link to the Bridge installer (GitHub Releases "latest" asset). Publish a
// Release with this asset name and the link just works; the version badge comes
// from the backend. The download entry lives in the Bind page's bridge section
// since 2026-09-07; /download keeps the guide and notes.
export const GITHUB_REPO = 'https://github.com/PRISMX-TD/PRISMX-SIGNAL-LAB'
export const BRIDGE_FILENAME = 'PRISMX-Bridge-Setup.exe'
export const BRIDGE_DOWNLOAD_URL = `${GITHUB_REPO}/releases/latest/download/${BRIDGE_FILENAME}`

// 桥接暂不开放（2026-12-04 负责人决定）：为 false 时隐藏「连接 MT5」页的桥接折叠区、
// 新手卡片里的桥接一行，/download 和 /bind/bridge 都跳回 /bind。还有旧桥接账户的人在 /bind 底部删除。
// 重新开放：这里改成 true，后端 BRIDGE_ENABLED 也要打开。
// Bridge temporarily closed: hides the Bind page's bridge section and the onboarding
// line, and redirects /download and /bind/bridge to /bind, where leftover bridge accounts can be
// deleted. To reopen, flip this to true and turn on the backend's BRIDGE_ENABLED as well.
export const BRIDGE_OPEN = false
