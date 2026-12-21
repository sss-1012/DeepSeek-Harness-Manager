// 下载中心的数据校验与格式化（纯函数，无 DOM 依赖；浏览器和 Node 测试共用）。
export const REPO = 'sss-1012/DeepSeek-Harness-Manager'
export const RELEASES_API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=30`
export const RELEASES_PAGE_URL = `https://github.com/${REPO}/releases`
export const MANIFEST_NAME = 'release-manifest.json'
export const SNAPSHOT_NAME = 'releases-snapshot.json'
export const MAX_HISTORY = 6
export const ASSET_KINDS = ['setup', 'portable']
export const DOWNLOAD_MIRRORS = [
  {
    id: 'gh-proxy',
    label: '国内加速镜像',
    host: 'gh-proxy.com',
    badge: '国内推荐',
    note: '第三方 GitHub 加速代理，适合国内网络直接下载',
    prefix: 'https://gh-proxy.com/',
  },
  {
    id: 'ghfast',
    label: '备用加速镜像',
    host: 'ghfast.top',
    badge: null,
    note: '主镜像较慢或不可用时可切换到此备用线路',
    prefix: 'https://ghfast.top/',
  },
]

const SHA256_RE = /^[0-9a-f]{64}$/
const ASSET_FILE_RE = /^DeepSeek-Harness-Manager-(.+)-(setup|portable)\.exe$/i
const RELEASE_PREFIX = `https://github.com/${REPO}/releases/`
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validDate(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

export function normalizeTag(tagName) {
  return String(tagName || '').replace(/^v/i, '')
}

export function expectedAssetName(version, kind) {
  return `DeepSeek-Harness-Manager-${version}-${kind}.exe`
}

/** 接受 GitHub Releases API 的原始数组，只保留已发布、非预发布且字段可信的条目。 */
export function parseStableReleases(payload) {
  if (!Array.isArray(payload)) throw new Error('GitHub Releases 响应不是数组')

  const stable = []
  for (const raw of payload) {
    if (!isObject(raw) || raw.draft !== false || raw.prerelease !== false) continue
    if (typeof raw.tag_name !== 'string' || !raw.tag_name.trim()) continue
    if (!validDate(raw.published_at)) continue
    if (typeof raw.html_url !== 'string' || !raw.html_url.startsWith(`${RELEASE_PREFIX}tag/`)) continue
    if (!Array.isArray(raw.assets)) continue

    const assets = []
    for (const a of raw.assets) {
      if (!isObject(a)) continue
      if (typeof a.name !== 'string' || !a.name) continue
      if (!Number.isSafeInteger(a.size) || a.size < 0) continue
      if (typeof a.browser_download_url !== 'string' || !a.browser_download_url.startsWith(DOWNLOAD_PREFIX)) continue
      assets.push({
        name: a.name,
        size: a.size,
        url: a.browser_download_url,
        apiUrl: typeof a.url === 'string' && a.url.startsWith(`https://api.github.com/repos/${REPO}/releases/assets/`) ? a.url : null,
      })
    }

    stable.push({
      tagName: raw.tag_name.trim(),
      version: normalizeTag(raw.tag_name),
      title: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.tag_name.trim(),
      publishedAt: new Date(raw.published_at).toISOString(),
      htmlUrl: raw.html_url,
      body: typeof raw.body === 'string' ? raw.body : '',
      assets,
    })
  }

  // 不用 API 返回顺序猜测新旧；按实际发布时间倒序，同时间按 tag 稳定排序。
  stable.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.version.localeCompare(a.version, 'en'))
  const seen = new Set()
  return stable.filter((r) => {
    if (seen.has(r.tagName)) return false
    seen.add(r.tagName)
    return true
  })
}

/** 将已校验的稳定版列表裁剪为可公开部署的同源快照（去掉 apiUrl 等构建期字段）。 */
export function buildSnapshot(releases, generatedAt = new Date().toISOString()) {
  if (!Array.isArray(releases)) throw new Error('快照源数据不是数组')
  if (!validDate(generatedAt)) throw new Error('快照生成时间无效')
  return {
    schema: 1,
    product: 'DeepSeekHarnessManager',
    generatedAt: new Date(generatedAt).toISOString(),
    releases: releases.map((r) => ({
      tagName: r.tagName,
      version: r.version,
      title: r.title,
      publishedAt: new Date(r.publishedAt).toISOString(),
      htmlUrl: r.htmlUrl,
      body: typeof r.body === 'string' ? r.body : '',
      assets: (r.assets || []).map((a) => ({
        name: a.name,
        size: a.size,
        url: a.url,
      })),
    })),
  }
}

/** 校验同源 releases-snapshot.json，确保结构、来源和下载地址可信。 */
export function parseSnapshot(payload) {
  if (!isObject(payload)) throw new Error('发布快照不是 JSON 对象')
  if (payload.schema !== 1) throw new Error(`发布快照 schema 不受支持: ${String(payload.schema)}`)
  if (payload.product !== 'DeepSeekHarnessManager') throw new Error('发布快照 product 不匹配')
  if (!validDate(payload.generatedAt)) throw new Error('发布快照生成时间无效')
  if (!Array.isArray(payload.releases)) throw new Error('发布快照缺少 releases 数组')

  const releases = []
  for (const raw of payload.releases) {
    if (!isObject(raw)) continue
    if (typeof raw.tagName !== 'string' || !raw.tagName.trim()) continue
    if (!validDate(raw.publishedAt)) continue
    if (typeof raw.htmlUrl !== 'string' || !raw.htmlUrl.startsWith(`${RELEASE_PREFIX}tag/`)) continue
    if (!Array.isArray(raw.assets)) continue

    const assets = []
    for (const a of raw.assets) {
      if (!isObject(a)) continue
      if (typeof a.name !== 'string' || !a.name) continue
      if (!Number.isSafeInteger(a.size) || a.size < 0) continue
      if (typeof a.url !== 'string' || !a.url.startsWith(DOWNLOAD_PREFIX)) continue
      assets.push({ name: a.name, size: a.size, url: a.url, apiUrl: null })
    }

    const tagName = raw.tagName.trim()
    releases.push({
      tagName,
      version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : normalizeTag(tagName),
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : tagName,
      publishedAt: new Date(raw.publishedAt).toISOString(),
      htmlUrl: raw.htmlUrl,
      body: typeof raw.body === 'string' ? raw.body : '',
      assets,
    })
  }

  releases.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.version.localeCompare(a.version, 'en'))
  const seen = new Set()
  const unique = releases.filter((r) => {
    if (seen.has(r.tagName)) return false
    seen.add(r.tagName)
    return true
  })

  return {
    generatedAt: new Date(payload.generatedAt).toISOString(),
    releases: unique,
  }
}

/** 从 API 资产中找出某个版本实际存在的安装包；不凭文件名拼下载地址。 */
export function findDownloadAssets(release) {
  const found = {}
  for (const asset of release.assets || []) {
    const m = ASSET_FILE_RE.exec(asset.name)
    if (!m || m[1] !== release.version) continue
    const kind = m[2].toLowerCase()
    if (!ASSET_KINDS.includes(kind) || found[kind]) continue
    found[kind] = asset
  }
  return found
}

export function findManifestAsset(release) {
  return (release.assets || []).find((a) => a.name === MANIFEST_NAME) || null
}

/**
 * 把最新 Release 与其发布清单交叉校验。
 * 版本、文件名、大小或下载地址任一不一致都拒绝该清单，绝不修正成“看起来合理”的值。
 */
export function validateManifest(manifest, release) {
  if (!isObject(manifest)) throw new Error('发布清单不是 JSON 对象')
  if (manifest.schema !== 1) throw new Error(`发布清单 schema 不受支持: ${String(manifest.schema)}`)
  if (manifest.product !== 'DeepSeekHarnessManager') throw new Error('发布清单 product 不匹配')
  if (manifest.channel !== 'stable') throw new Error('发布清单不是 stable 通道')
  if (typeof manifest.version !== 'string' || manifest.version !== release.version) {
    throw new Error(`发布清单版本 ${String(manifest.version)} 与 Release ${release.tagName} 不一致`)
  }
  if (!validDate(manifest.publishedAt)) throw new Error('发布清单发布时间无效')
  if (typeof manifest.releaseNotes !== 'string' || manifest.releaseNotes !== release.htmlUrl) {
    throw new Error('发布清单的 Release 来源与当前版本不一致')
  }
  if (!isObject(manifest.assets)) throw new Error('发布清单缺少 assets')

  const apiAssets = new Map(release.assets.map((a) => [a.name, a]))
  const assets = {}
  for (const kind of Object.keys(manifest.assets)) {
    if (!ASSET_KINDS.includes(kind)) throw new Error(`发布清单包含未知资产类型: ${kind}`)
    const item = manifest.assets[kind]
    if (!isObject(item)) throw new Error(`发布清单的 ${kind} 无效`)
    const expectedName = expectedAssetName(release.version, kind)
    if (item.name !== expectedName) throw new Error(`${kind} 文件名与版本不一致`)
    if (!Number.isSafeInteger(item.size) || item.size <= 0) throw new Error(`${kind} 文件大小无效`)
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) throw new Error(`${kind} SHA-256 格式无效`)
    if (typeof item.url !== 'string') throw new Error(`${kind} 下载地址无效`)
    const fromApi = apiAssets.get(item.name)
    if (!fromApi) throw new Error(`Release 中不存在清单列出的文件: ${item.name}`)
    if (fromApi.size !== item.size) throw new Error(`${kind} 文件大小与 GitHub Release 不一致`)
    if (fromApi.url !== item.url) throw new Error(`${kind} 下载地址与 GitHub Release 不一致`)
    assets[kind] = {
      kind,
      name: item.name,
      size: item.size,
      sha256: item.sha256,
      url: item.url,
    }
  }
  if (!Object.keys(assets).length) throw new Error('发布清单没有可下载的安装包')

  return {
    version: manifest.version,
    publishedAt: manifest.publishedAt,
    releaseNotes: manifest.releaseNotes,
    assets,
  }
}

/** 根据官方 GitHub Release 下载地址生成可选下载源列表（仅接受本仓库官方链接）。 */
export function buildDownloadSources(officialUrl) {
  if (typeof officialUrl !== 'string' || !officialUrl.startsWith(DOWNLOAD_PREFIX)) {
    throw new Error('仅支持为官方 GitHub Release 下载地址生成下载源')
  }
  return [
    ...DOWNLOAD_MIRRORS.map((m) => ({
      id: m.id,
      label: m.label,
      host: m.host,
      badge: m.badge,
      note: m.note,
      url: `${m.prefix}${officialUrl}`,
      isMirror: true,
    })),
    {
      id: 'github',
      label: 'GitHub 官方直连',
      host: 'github.com',
      badge: '官方源',
      note: '直接从 GitHub Releases 下载原始安装包',
      url: officialUrl,
      isMirror: false,
    },
  ]
}

/** 人读的下载体积（Windows 惯例按 1024 进制显示 MB）。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
  const digits = i === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1')} ${units[i]}`
}

export function formatExactBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return '—'
  return `${String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} 字节`
}

export function formatDateUTC(iso) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  return new Date(t).toISOString().slice(0, 10)
}

export function formatDateTimeUTC(iso) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  return `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * 将浏览器本地计算出的文件信息与已核对的发布清单比对。
 * 返回 status: 'match' | 'mismatch' | 'unmatched'
 */
export function verifyLocalFile(fileInfo, manifest) {
  if (!isObject(fileInfo) || typeof fileInfo.sha256 !== 'string' || !SHA256_RE.test(fileInfo.sha256)) {
    throw new Error('本地 SHA-256 无效')
  }
  const name = typeof fileInfo.name === 'string' ? fileInfo.name : ''
  const size = Number.isSafeInteger(fileInfo.size) && fileInfo.size >= 0 ? fileInfo.size : null
  const sha256 = fileInfo.sha256

  if (!manifest || !isObject(manifest.assets)) {
    return { status: 'unmatched', reason: 'no-manifest', matchedKind: null, expectedAsset: null }
  }

  const entries = ASSET_KINDS
    .filter((kind) => isObject(manifest.assets[kind]))
    .map((kind) => ({ kind, asset: manifest.assets[kind] }))

  // 1. 优先按完整 SHA-256 精确匹配（即使文件被用户改名，也能确认内容一致）
  const hashHit = entries.find(({ asset }) => asset.sha256 === sha256)
  if (hashHit) {
    return {
      status: 'match',
      reason: size !== null && size !== hashHit.asset.size ? 'hash-match' : 'exact-match',
      matchedKind: hashHit.kind,
      expectedAsset: hashHit.asset,
      renamed: Boolean(name && name !== hashHit.asset.name),
    }
  }

  // 2. 文件名匹配但哈希不一致 → 明确警示可能损坏或被篡改
  const nameHit = entries.find(({ asset }) => name && name.toLowerCase() === asset.name.toLowerCase())
  if (nameHit) {
    return {
      status: 'mismatch',
      reason: 'name-match-hash-mismatch',
      matchedKind: nameHit.kind,
      expectedAsset: nameHit.asset,
      renamed: false,
    }
  }

  // 3. 文件大小恰好等于某产物但哈希不一致 → 也给出警示
  const sizeHit = size !== null ? entries.find(({ asset }) => asset.size === size) : null
  if (sizeHit) {
    return {
      status: 'mismatch',
      reason: 'size-match-hash-mismatch',
      matchedKind: sizeHit.kind,
      expectedAsset: sizeHit.asset,
      renamed: true,
    }
  }

  return { status: 'unmatched', reason: 'no-match', matchedKind: null, expectedAsset: null }
}

/** GitHub Release Markdown → 单段纯文本摘要；输出只作为 textContent 使用。 */
export function summarizeReleaseNotes(markdown, limit = 260) {
  if (typeof markdown !== 'string' || !markdown.trim()) return ''
  let text = markdown.replace(/\r\n?/g, '\n')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/<!--[\s\S]*?-->/g, ' ')
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  text = text.replace(/<br\s*\/?>/gi, ' ')
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/<\/?[a-z][^>]*>/gi, ' ')
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, '')
  text = text.replace(/^[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+/gm, '')
  text = text.replace(/[*_~`]/g, '')
  text = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(text)
  return chars.length > limit ? `${chars.slice(0, limit).join('').trimEnd()}…` : text
}
