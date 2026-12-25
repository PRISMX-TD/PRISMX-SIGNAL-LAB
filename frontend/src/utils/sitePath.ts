// 只放行站内路径。「/\evil.com」「//evil.com」都以 / 开头，浏览器却会当成别的网站，
// 所以按浏览器的规则解析完再比来源（安全审计 #162、#201）。
// Same-site paths only: "/\evil.com" and "//evil.com" start with "/" yet resolve elsewhere.
export function sitePath(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return fallback
  try {
    const { origin } = self.location
    return new URL(raw, origin).origin === origin ? raw : fallback
  } catch {
    return fallback
  }
}
