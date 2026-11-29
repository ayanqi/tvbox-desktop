import type { CategoryBucket, CategoryPage, CategorySiteIds, CategorySub, Site, SiteClass, SiteSearchResult, Vod } from '@shared/types'
import { buildCmsBrowseUrl, buildCmsUrl, asArray, isCmsOk } from './cms'
import { fetchText, parseLooseJson } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'

/** 「作品类型」之外的分类，连同它整棵子树一起丢掉 */
const SKIP = /(解说|演员|明星|资讯|新闻|预告|花絮|伦理|福利|写真|片花|榜单)/

/** 从上往下取第一个命中的大类。 */
const BUCKETS: Array<{ name: string; re: RegExp }> = [
  { name: '电影', re: /电影|影院/ },
  { name: '短剧', re: /短剧|微剧|竖屏/ },
  { name: '纪录片', re: /纪录|记录|纪实/ },
  { name: '动漫', re: /动漫|动画|番剧|漫画|漫剧/ },
  { name: '综艺', re: /综艺|真人秀|脱口秀/ },
  { name: '体育', re: /体育|赛事|足球|篮球|台球/ },
  { name: '少儿', re: /少儿|儿童|亲子|幼教|益智/ },
  { name: '电视剧', re: /电视剧|连续剧|电视|剧集|国产剧|美剧|韩剧|日剧|港剧|台剧|泰剧/ }
]

const ORDER = ['电影', '电视剧', '动漫', '综艺', '纪录片', '短剧', '体育', '少儿']

/** 动画片挂在电影分类下时，保留为动画电影。 */
const LEAF_FOLLOWS_PARENT: Array<{ leaf: RegExp; parent: RegExp; bucket: string }> = [
  { leaf: /^动画片$/, parent: /电影/, bucket: '电影' }
]

const SUBS: Record<string, Array<{ name: string; re: RegExp }>> = {
  电影: [
    { name: '动作', re: /动作/ },
    { name: '喜剧', re: /喜剧/ },
    { name: '爱情', re: /爱情/ },
    { name: '科幻', re: /科幻/ },
    { name: '恐怖', re: /恐怖|惊悚/ },
    { name: '剧情', re: /剧情/ },
    { name: '战争', re: /战争/ },
    { name: '动画', re: /动画|动漫/ }
  ],
  电视剧: [
    { name: '国产', re: /国产|大陆/ },
    { name: '香港', re: /香港|港澳|港剧/ },
    { name: '台湾', re: /台湾|台剧/ },
    { name: '韩国', re: /韩国|韩剧/ },
    { name: '日本', re: /日本|日剧/ },
    { name: '欧美', re: /欧美|美剧/ },
    { name: '泰国', re: /泰国|泰剧/ },
    { name: '海外', re: /海外|其他/ }
  ],
  动漫: [
    { name: '国产', re: /国产|中国/ },
    { name: '日本', re: /日本|日韩/ },
    { name: '欧美', re: /欧美/ },
    { name: '港台', re: /港台/ },
    { name: '海外', re: /海外/ },
    { name: '动画电影', re: /电影/ },
    { name: '动画片', re: /动画片/ }
  ],
  综艺: [
    { name: '大陆', re: /大陆|国产/ },
    { name: '港台', re: /港台/ },
    { name: '日韩', re: /日韩/ },
    { name: '欧美', re: /欧美/ }
  ],
  体育: [
    { name: '足球', re: /足球/ },
    { name: '篮球', re: /篮球/ },
    { name: '网球', re: /网球/ },
    { name: '台球', re: /台球|斯诺克/ },
    { name: '其他', re: /其他|综合/ }
  ],
  短剧: [
    { name: '擦边短剧', re: /擦边/ },
    { name: '古装仙侠', re: /古装|仙侠/ },
    { name: '现代都市', re: /现代|都市/ },
    { name: '穿越年代', re: /穿越|年代/ },
    { name: '言情总裁', re: /言情|总裁/ },
    { name: '重生民国', re: /重生|民国/ },
    { name: '反转爽剧', re: /反转|爽剧/ },
    { name: '脑洞悬疑', re: /脑洞|悬疑/ },
    { name: '短剧', re: /短剧|微剧|竖屏/ }
  ],
  纪录片: [{ name: '纪录片', re: /纪录|记录|纪实/ }]
}

interface ClassCacheEntry {
  at: number
  classes: SiteClass[]
}

const CLASS_TTL = 10 * 60 * 1000
const classCache = new Map<string, ClassCacheEntry>()
const inflight = new Map<string, Promise<SiteClass[]>>()
let categoryGeneration = 0

/** 配置源变化时清空缓存，并阻止旧请求把分类写回。 */
export function clearCategoryCache(): void {
  classCache.clear()
  inflight.clear()
  categoryGeneration++
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

export function normalizeClasses(raw: unknown): SiteClass[] {
  return asArray<Record<string, unknown>>(raw)
    .map((item) => ({
      id: str(item.type_id ?? item.id ?? item.tid),
      name: str(item.type_name ?? item.name ?? item.title),
      pid: str(item.type_pid ?? item.pid ?? '0') || '0'
    }))
    .filter((c) => c.id && c.name)
}

/** 父分类查询可能没有内容，因此递归到叶子。 */
export function leafIds(classes: SiteClass[], rootId: string): string[] {
  const children = classes.filter((c) => c.pid === rootId)
  if (!children.length) return [rootId]
  return children.flatMap((c) => leafIds(classes, c.id))
}

export function bucketOf(name: string): string | null {
  if (!name || SKIP.test(name)) return null
  for (const { name: bucket, re } of BUCKETS) if (re.test(name)) return bucket
  return null
}

export function subOf(bucket: string, leafName: string): string {
  for (const { name, re } of SUBS[bucket] ?? []) if (re.test(leafName)) return name
  return leafName
}

function ancestry(leaf: SiteClass, byId: Map<string, SiteClass>): SiteClass[] {
  const chain: SiteClass[] = []
  let cur: SiteClass | undefined = leaf
  for (let depth = 0; cur && depth < 8; depth++) {
    chain.push(cur)
    if (cur.pid === '0') break
    cur = byId.get(cur.pid)
  }
  return chain
}

interface Leaf {
  id: string
  bucket: string
  sub: string
  order: number
}

function collectLeaves(classes: SiteClass[]): Leaf[] {
  const byId = new Map(classes.map((c) => [c.id, c]))
  const parents = new Set(classes.filter((c) => c.pid !== '0').map((c) => c.pid))
  const leaves: Leaf[] = []

  for (const leaf of classes) {
    if (parents.has(leaf.id)) continue

    const chain = ancestry(leaf, byId)
    if (chain.some((c) => SKIP.test(c.name))) continue

    let bucket = chain.map((c) => bucketOf(c.name)).find((b): b is string => Boolean(b))
    const follow = LEAF_FOLLOWS_PARENT.find(
      (r) => r.leaf.test(leaf.name) && chain.some((c) => r.parent.test(c.name))
    )
    if (follow) bucket = follow.bucket
    // 修改说明：无法归入内置大类的叶子分类，保留资源站原名，不再直接跳过。
    if (!bucket) bucket = leaf.name

    const sub = subOf(bucket, leaf.name)
    const rules = SUBS[bucket] ?? []
    const at = rules.findIndex((r) => r.name === sub)
    leaves.push({ id: leaf.id, bucket, sub, order: at < 0 ? rules.length : at })
  }
  return leaves
}

async function loadClasses(site: Site): Promise<SiteClass[]> {
  const cached = classCache.get(site.key)
  if (cached && Date.now() - cached.at < CLASS_TTL) return cached.classes

  const pending = inflight.get(site.key)
  if (pending) return pending

  const gen = categoryGeneration
  const task = (async (): Promise<SiteClass[]> => {
    try {
      const url = buildCmsUrl(site, { ac: 'list' })
      const text = await fetchText(url, { header: await resolveHeader(site, url) })
      const payload = parseLooseJson(text)
      if (!isCmsOk(payload)) return []
      const classes = normalizeClasses((payload as Record<string, unknown>).class)
      if (gen === categoryGeneration) classCache.set(site.key, { at: Date.now(), classes })
      return classes
    } catch {
      return []
    } finally {
      inflight.delete(site.key)
    }
  })()

  inflight.set(site.key, task)
  return task
}

/** 汇总各站点的分类，按「大类 → 子分类」归并后返回目录。 */
export async function listCategories(): Promise<CategoryBucket[]> {
  const sites = (await getSites()).filter((s) => s.enabled && (s.type === 3 || s.type === 4))
  const trees = await Promise.all(
    sites.map(async (site) => ({ site, classes: await loadClasses(site) }))
  )

  const grouped = new Map<string, Map<string, Map<string, { name: string; ids: Set<string>; order: number }>>>()

  for (const { site, classes } of trees) {
    for (const leaf of collectLeaves(classes)) {
      const subs = grouped.get(leaf.bucket) ?? new Map()
      grouped.set(leaf.bucket, subs)
      const sitesOfSub = subs.get(leaf.sub) ?? new Map()
      subs.set(leaf.sub, sitesOfSub)
      const entry = sitesOfSub.get(site.key) ?? { name: site.name, ids: new Set<string>(), order: leaf.order }
      for (const id of leafIds(classes, leaf.id)) entry.ids.add(id)
      sitesOfSub.set(site.key, entry)
    }
  }

  const buckets: CategoryBucket[] = []
  for (const [bucket, subs] of grouped) {
    const list: Array<CategorySub & { order: number }> = []
    for (const [name, sitesOfSub] of subs) {
      const sitesOf: CategorySiteIds[] = [...sitesOfSub.entries()]
        .filter(([, v]) => v.ids.size)
        .map(([siteKey, v]) => ({ siteKey, siteName: v.name, typeIds: [...v.ids] }))
      if (!sitesOf.length) continue
      list.push({ name, sites: sitesOf, order: Math.min(...[...sitesOfSub.values()].map((v) => v.order)) })
    }
    list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'))
    if (list.length) buckets.push({ name: bucket, subs: list.map(({ name, sites: s }) => ({ name, sites: s })) })
  }

  const byName = new Map(buckets.map((b) => [b.name, b]))
  const known = ORDER.filter((n) => byName.has(n)).map((n) => byName.get(n)!)
  const rest = buckets
    .filter((b) => !ORDER.includes(b.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return [...known, ...rest]
}

function fail(site: Site, message: string, ms = 0): SiteSearchResult {
  return { siteKey: site.key, siteName: site.name, ok: false, ms, message, list: [] }
}

interface SitePage {
  result: SiteSearchResult
  pageCount: number
}

async function browseSite(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number
): Promise<SitePage> {
  const started = Date.now()
  try {
    const url = buildCmsBrowseUrl(site, 'detail', typeIds, page)
    const text = await fetchText(url, { header: await resolveHeader(site, url) })
    const ms = Date.now() - started
    const payload = parseLooseJson(text)
    if (!isCmsOk(payload)) {
      const msg = str((payload as Record<string, unknown>)?.msg) || '接口返回异常'
      return { result: fail(site, `接口返回异常：${msg}`, ms), pageCount: 0 }
    }
    const body = payload as Record<string, unknown>
    const raw = asArray<Record<string, unknown>>(body.list)
    const list = raw.slice(0, limit).map((item) => cmsItemToVod(item, site))
    const reported = Number(body.pagecount)
    const pageCount = Number.isFinite(reported) && reported > 0 ? reported : list.length ? page + 1 : page
    if (!list.length) return { result: fail(site, '这个分类下没有返回内容', ms), pageCount }
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms,
        message: `返回 ${list.length} 条`,
        list
      },
      pageCount
    }
  } catch (err) {
    return { result: fail(site, (err as Error).message, Date.now() - started), pageCount: 0 }
  }
}

/** 交替合并不同子分类的内容，按 vod_id 去重。 */
function interleave(lists: Vod[][]): Vod[] {
  const out: Vod[] = []
  const seen = new Set<string>()
  const depth = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const vod = list[i]
      if (!vod || seen.has(vod.vod_id)) continue
      seen.add(vod.vod_id)
      out.push(vod)
    }
  }
  return out
}

/** 打开大类或其指定子分类。空 sub 表示查询全部子分类后合并。 */
export async function browseCategory(bucket: string, sub = '', page = 1): Promise<CategoryPage> {
  const categories = await listCategories()
  const target = categories.find((c) => c.name === bucket)
  if (!target) throw new Error(`没有找到「${bucket}」这个分类`)

  const picked = sub ? target.subs.filter((s) => s.name === sub) : target.subs
  if (!picked.length) throw new Error(`「${bucket}」下没有「${sub}」这个子分类`)

  const limit = 30
  const all = await getSites()
  const byKey = new Map(all.map((s) => [s.key, s]))

  interface Job {
    siteKey: string
    siteName: string
    site: Site
    ids: string[]
  }
  const jobs: Job[] = []
  for (const s of picked) {
    for (const entry of s.sites) {
      const site = byKey.get(entry.siteKey)
      if (site) jobs.push({ siteKey: entry.siteKey, siteName: entry.siteName, site, ids: entry.typeIds })
    }
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const pages: SitePage[] = new Array(jobs.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= jobs.length) return
      const job = jobs[index]
      pages[index] = await browseSite(job.site, job.ids, page, limit)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

  const perSite = new Map<string, { siteName: string; results: SiteSearchResult[] }>()
  for (let i = 0; i < jobs.length; i++) {
    const slot = perSite.get(jobs[i].siteKey) ?? { siteName: jobs[i].siteName, results: [] }
    slot.results.push(pages[i].result)
    perSite.set(jobs[i].siteKey, slot)
  }

  const results: SiteSearchResult[] = []
  const siteDepth: number[] = []
  for (const [siteKey, slot] of perSite) {
    const ok = slot.results.filter((r) => r.ok)
    const list = interleave(ok.map((r) => r.list)).slice(0, limit)
    if (!list.length) {
      results.push(
        slot.results.find((r) => !r.ok) ?? {
          siteKey,
          siteName: slot.siteName,
          ok: false,
          ms: 0,
          message: '这个分类下没有返回内容',
          list: []
        }
      )
      continue
    }
    const depths = jobs
      .map((job, i) => (job.siteKey === siteKey ? pages[i].pageCount : 0))
      .filter((n) => n > 0)
    if (depths.length) siteDepth.push(Math.min(...depths))
    results.push({
      siteKey,
      siteName: slot.siteName,
      ok: true,
      ms: Math.max(...slot.results.map((r) => r.ms)),
      message: `返回 ${list.length} 条`,
      list
    })
  }

  const pageCount = Math.max(page, ...siteDepth)
  return { page, pageCount, bucket, sub, results }
}
