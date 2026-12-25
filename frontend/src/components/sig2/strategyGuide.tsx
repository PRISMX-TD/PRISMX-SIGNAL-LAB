// 平台策略介绍的取字段规则。
// Field picking for platform strategy write-ups.

// 按当前界面语言取字段，缺失时回落到另一种语言——管理员可能只填了一种，
// 空白比串语言更糟。/ Pick the field for the current UI language, falling back to
// the other one: an admin may have filled in only one, and a blank reads worse
// than the wrong language.
export function pick(zh: string, en: string, isZh: boolean): string {
  const primary = isZh ? zh : en
  const fallback = isZh ? en : zh
  return (primary || '').trim() || (fallback || '').trim()
}
