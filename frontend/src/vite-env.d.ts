/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string
  readonly VITE_GOOGLE_CLIENT_ID?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// 构建时算出的语言包缺口（见 scripts/locale-gap-plugin.mjs）。
// Build-time locale gap modules (see scripts/locale-gap-plugin.mjs).
declare module 'virtual:locale-gap/*' {
  const gap: Record<string, unknown>
  export default gap
}
