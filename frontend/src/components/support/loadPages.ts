// 第一页已到手后，把其余各页限量并发拉完：按页码顺序拼接，按 id 去重（翻页途中名单变动会让同一条出现在两页）。
// Fetch the pages after the first with bounded parallelism; joined in page order and de-duplicated
// by id (a list that shifts mid-paging can put one row on two pages).
export async function loadRemainingPages<T extends { id: string }>(
  first: { total: number; items: T[] },
  fetchPage: (offset: number) => Promise<{ items: T[] }>,
  opts: { pageSize: number; maxPages: number; parallel: number; isCurrent?: () => boolean },
): Promise<T[]> {
  const { pageSize, maxPages, parallel, isCurrent = () => true } = opts
  const pages: T[][] = [first.items]
  const count = first.items.length < first.total ? Math.min(maxPages, Math.ceil(first.total / pageSize)) : 1
  let next = 1
  let failed = false
  const worker = async () => {
    while (next < count && !failed && isCurrent()) {
      const page = next++
      try {
        pages[page] = (await fetchPage(page * pageSize)).items
      } catch (err) {
        failed = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, count - 1) }, worker))
  const seen = new Set<string>()
  const out: T[] = []
  for (const items of pages) {
    for (const item of items ?? []) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      out.push(item)
    }
  }
  return out
}
