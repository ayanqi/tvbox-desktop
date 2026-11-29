import { promises as fs } from 'node:fs'
import type {
  ConfigSource,
  HeaderRule,
  HtmlRules,
  LiveSource,
  ParseItem,
  ParsedConfig,
  Site,
  SiteType
} from '@shared/types'
import { fetchJson } from './http'

/** 配置解析层：原样读取 TVBox 订阅，保留桌面版自定义格式。 */
const STRING_TYPE_MAP: Record<string, SiteType> = {
  cms: 3,
  maccms: 3,
  apple: 3,
  apples: 3,
  '苹果cms': 3,
  api: 4,
  json: 4,
  html: 1,
  web: 1,
  rule: 1,
  rules: 1,
  page: 1,
  spider: 0,
  jar: 0,
  aggregate: 0,
  other: 2
}

/** 稳定短哈希，用于在没有 key 时生成站点标识。 */
function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function normalizeApi(raw: string): string {
  const api = (raw ?? '').trim()
  if (!api) return ''
  if (/^https?:\/\//i.test(api)) return api
  if (/^(proxy|file|assets|clan|to):\/\//i.test(api)) return api
  // 修改说明：使用纯 URL，去掉聊天粘贴混入的 HTML 和反引号。
  if (/^[\w.-]+\.[a-z]{2,}/i.test(api)) return `https://${api}`
  return api
}

function normalizeType(raw: unknown, api: string, rules?: HtmlRules, desktopFormat = false): SiteType {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (key && Object.prototype.hasOwnProperty.call(STRING_TYPE_MAP, key)) return STRING_TYPE_MAP[key]

  const numeric = typeof raw === 'number' ? raw : key ? Number(key) : NaN
  if (Number.isInteger(numeric) && numeric >= 0 && numeric <= 4) {
    // 修改说明：普通 TVBox 的 HTTP JSON 站点用 type 1，内部交给现有 CMS 服务（3）。
    // 保留显式桌面格式及有列表/搜索选择器的旧网页站，不改远端订阅原文。
    if (numeric === 1 && !desktopFormat && !rules?.list && !rules?.search && /^https?:\/\//i.test(api)) {
      return 3
    }
    return numeric as SiteType
  }
  if (key) return 2

  // 没有类型信息时保留原来的推断方式。
  if (rules && (rules.list || rules.search)) return 1
  if (/provide\/vod|api\.php|\/vod\//i.test(api)) return 3
  if (api) return 4
  return 2
}

function flag(raw: unknown, fallback = false): boolean {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  const n = Number(raw)
  if (!Number.isNaN(n)) return n !== 0
  const s = String(raw).toLowerCase()
  return s === 'true' || s === 'yes' || s === '1'
}

function normalizeRules(raw: unknown): HtmlRules | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = r[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }
  const rules: HtmlRules = {
    list: pick('list', 'vodList', 'listRule'),
    name: pick('name', 'vodName', 'title'),
    link: pick('link', 'vodLink', 'href'),
    pic: pick('pic', 'vodPic', 'image'),
    remarks: pick('remarks', 'vodRemarks', 'note'),
    search: pick('search', 'searchUrl'),
    detailName: pick('detailName'),
    detailContent: pick('detailContent', 'content'),
    playList: pick('playList', 'playFrom'),
    playItem: pick('playItem', 'playUrl')
  }
  const cleaned = Object.fromEntries(
    Object.entries(rules).filter(([, v]) => typeof v === 'string' && v)
  ) as HtmlRules
  return Object.keys(cleaned).length ? cleaned : undefined
}

export interface SiteNormalizeContext {
  sourceId: string
  sourceName: string
  defaults?: { timeout?: number; header?: Record<string, string> }
  /** 修改说明：由配置顶层标记决定是否保留桌面数字类型。 */
  desktopFormat?: boolean
}

export function normalizeSite(input: unknown, ctx: SiteNormalizeContext): Site | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, any>
  const name = String(raw.name ?? raw.title ?? '').trim()
  const api = normalizeApi(String(raw.api ?? raw.url ?? raw.ext?.api ?? ''))
  if (!name && !api) return null

  const rules = normalizeRules(raw.rules ?? raw.ext?.rules)
  const type = normalizeType(raw.type, api, rules, ctx.desktopFormat)
  const key = String(raw.key ?? raw.id ?? `csp_${shortHash(`${name}|${api}`)}`).trim()

  const site: Site = {
    key,
    name: name || key,
    type,
    api,
    ext: typeof raw.ext === 'string' ? raw.ext : raw.ext ? JSON.stringify(raw.ext) : undefined,
    jar: typeof raw.jar === 'string' ? raw.jar : undefined,
    searchable: flag(raw.searchable, true),
    quickSearch: flag(raw.quickSearch, flag(raw.searchable, true)),
    filterable: flag(raw.filterable, type === 3 || type === 4),
    playerType: Number(raw.playerType ?? 1) || 1,
    categories: Array.isArray(raw.categories) ? raw.categories.map(String) : undefined,
    style:
      raw.style && typeof raw.style === 'object'
        ? { type: raw.style.type, ratio: Number(raw.style.ratio) || undefined }
        : undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...(raw.header && typeof raw.header === 'object' ? raw.header : {})
    },
    timeout: Number(raw.timeout) || ctx.defaults?.timeout,
    sourceId: ctx.sourceId,
    sourceName: ctx.sourceName,
    enabled: flag(raw.enabled, true),
    rules
  }
  if (!Object.keys(site.header ?? {}).length) delete site.header

  if (!site.api || /^(proxy|assets|file|clan|to):/i.test(site.api)) {
    site.unsupported = '该站点依赖内置 Spider 或本地资源，桌面端无法直接请求'
    site.searchable = false
    site.quickSearch = false
  } else if (type === 0) {
    site.unsupported = '需要配套 Spider（jar/dex），桌面端无法运行'
    site.searchable = false
    site.quickSearch = false
  } else if (type === 2) {
    site.unsupported = '未知站点类型，暂不支持'
    site.searchable = false
    site.quickSearch = false
  }
  return site
}

function normalizeParses(raw: unknown): ParseItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): ParseItem | null => {
      if (!item || typeof item !== 'object') return null
      const p = item as Record<string, any>
      const url = String(p.url ?? '').trim()
      if (!url) return null
      return {
        name: String(p.name ?? '未命名解析'),
        type: Number(p.type ?? 1) || 1,
        url,
        ext: p.ext
      }
    })
    .filter((x): x is ParseItem => x !== null)
}

function normalizeLives(raw: unknown): LiveSource[] {
  if (!Array.isArray(raw)) return []
  const out: LiveSource[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push({ name: '直播源', type: 0, url: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const l = item as Record<string, any>
    const url = String(l.url ?? '').trim()
    if (!url || /^(proxy|assets|clan|file|to):/i.test(url)) continue
    out.push({
      name: String(l.name ?? '直播源'),
      type: l.type ?? 0,
      url,
      epg: l.epg ? String(l.epg) : undefined
    })
  }
  return out
}

function normalizeHeaderRules(raw: unknown): HeaderRule[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): HeaderRule | null => {
      if (!item || typeof item !== 'object') return null
      const h = item as Record<string, any>
      if (!h.host || !h.header) return null
      return { host: String(h.host), header: h.header as Record<string, string> }
    })
    .filter((x): x is HeaderRule => x !== null)
}

/** 把配置 JSON 归一化成内部结构，保留原文。 */
export function parseConfig(rawInput: unknown, ctx: SiteNormalizeContext): ParsedConfig {
  const raw = (rawInput ?? {}) as Record<string, any>
  const ext = (raw.tvboxDesktop ?? {}) as Record<string, any>
  const settings = (raw.settings ?? {}) as Record<string, any>

  const defaults = {
    timeout: Number(ext.timeout ?? settings.timeout ?? ctx.defaults?.timeout) || undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...(raw.header && typeof raw.header === 'object' ? raw.header : {})
    }
  }

  // 修改说明：URL 和本地文件使用同一个格式判断，不要求 TVBox 订阅添加标记。
  const siteCtx: SiteNormalizeContext = {
    ...ctx,
    defaults,
    desktopFormat: raw.format === 'tvbox-desktop/1'
  }
  const sitesRaw = Array.isArray(raw.sites) ? raw.sites : []
  const seen = new Set<string>()
  const sites: Site[] = []
  for (const item of sitesRaw) {
    const site = normalizeSite(item, siteCtx)
    if (!site) continue
    if (seen.has(site.key)) continue
    seen.add(site.key)
    sites.push(site)
  }

  return {
    name: String(raw.name ?? ext.name ?? ctx.sourceName ?? '未命名配置'),
    notice: raw.notice ? String(raw.notice) : undefined,
    sites,
    parses: normalizeParses(raw.parses),
    lives: normalizeLives(raw.lives),
    flags: Array.isArray(raw.flags) ? raw.flags.map(String) : [],
    headers: normalizeHeaderRules(raw.headers ?? settings.headers),
    theme: (raw.theme ?? ext.theme) as ParsedConfig['theme'],
    externalPlayer: (raw.externalPlayer ?? ext.externalPlayer) as ParsedConfig['externalPlayer'],
    home: (raw.home ?? ext.home) as ParsedConfig['home'],
    raw: rawInput
  }
}

/** 拉取或读取本地配置，再统一归一化。 */
export async function loadConfigSource(
  source: Pick<ConfigSource, 'id' | 'name' | 'url' | 'kind'>,
  timeout = 20
): Promise<ParsedConfig> {
  let json: unknown
  if (source.kind === 'file') {
    const text = await fs.readFile(source.url, 'utf-8')
    json = JSON.parse(text.replace(/^\uFEFF/, ''))
  } else {
    json = await fetchJson(source.url, { timeout })
  }
  return parseConfig(json, { sourceId: source.id, sourceName: source.name, defaults: { timeout } })
}
