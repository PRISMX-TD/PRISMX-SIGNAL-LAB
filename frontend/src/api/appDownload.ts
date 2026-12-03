// 安卓 APK 直链。与桥接不同，APK 不走 releases/latest（那个位置归桥接），而是固定挂在
// tag 为 APP_RELEASE_TAG 的 Release 下：出新版时把同名资产覆盖上传即可，网页无需改代码：
//   gh release upload app-latest SignalLab.apk --clobber
// Android APK direct link. Unlike the bridge it can't use releases/latest (the bridge
// owns that slot), so it lives under a fixed APP_RELEASE_TAG Release: to ship a new
// build, re-upload the same-named asset with --clobber; no web change needed.
//
// 网页链接不直接指向 GitHub，而是走 /dl/SignalLab.apk：vercel.json 按访客国家 302 分流——
// 中国大陆（x-vercel-ip-country=CN）去腾讯云 COS 香港（dl.prismxsignallab.com，GitHub 在国内打不开），
// 其余去 GitHub Release。所以出新版要两边都更新：GitHub 照上面命令，COS 在控制台覆盖上传同名 SignalLab.apk。
// The link goes through /dl/SignalLab.apk, which vercel.json 302-routes by visitor country:
// mainland China → Tencent COS Hong Kong (GitHub is blocked there), everyone else → the GitHub
// Release. A new build must be uploaded to both. Absolute URL so the QR code and the native
// in-app updater (https only, follows redirects) can use it too.
export const APP_RELEASE_TAG = 'app-latest'
export const APP_FILENAME = 'SignalLab.apk'
export const APP_DOWNLOAD_URL = `https://www.prismxsignallab.com/dl/${APP_FILENAME}`
