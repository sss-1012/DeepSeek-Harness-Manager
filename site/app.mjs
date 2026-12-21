import {
  RELEASES_API_URL,
  MANIFEST_NAME,
  MAX_HISTORY,
  parseStableReleases,
  findDownloadAssets,
  findManifestAsset,
  validateManifest,
  formatBytes,
  formatExactBytes,
  formatDateUTC,
  formatDateTimeUTC,
  summarizeReleaseNotes,
} from './release-data.mjs'

const REQUEST_TIMEOUT_MS = 15000
const CACHE_KEY = 'dsh-manager.download-center.v1'
const CACHE_TTL_MS = 5 * 60 * 1000
const ASSET_COPY = {
  setup: {
    title: 'Windows 安装版',
    note: '标准安装，创建快捷方式与卸载项',
    cta: '下载安装版',
    kind: '安装版',
  },
  portable: {
    title: 'Windows 便携版',
    note: '单个 EXE，免安装，适合临时使用或放入 U 盘',
    cta: '下载便携版',
    kind: '便携版',
  },
}

const $ = (id) => document.getElementById(id)
const releasePanel = $('download')
const releaseLoading = $('release-loading')
const releaseError = $('release-error')
const releaseErrorTitle = $('release-error-title')
const releaseErrorDetail = $('release-error-detail')
const releaseEmpty = $('release-empty')
const releaseContent = $('release-content')
const latestVersion = $('latest-version')
const latestDate = $('latest-date')
const latestSummary = $('latest-summary')
const latestNotesLink = $('latest-notes-link')
const latestDownloads = $('latest-downloads')
const securityLoading = $('security-loading')
const securityError = $('security-error')
const securityErrorDetail = $('security-error-detail')
const securityEmpty = $('security-empty')
const securityContent = $('security-content')
const securityVersion = $('integrity-version')
const securityAssets = $('security-assets')
const securityReleaseLink = $('security-release-link')
const historyLoading = $('history-loading')
const historyError = $('history-error')
const historyEmpty = $('history-empty')
const historyList = $('history-list')
const copyToast = $('copy-toast')

const SVG_NS = 'http://www.w3.org/2000/svg'
let loadGeneration = 0
let toastTimer = 0

function toggle(element, show) {
  element.hidden = !show
}

function node(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

function appendIcon(parent, symbolId, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', className)
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const use = document.createElementNS(SVG_NS, 'use')
  use.setAttribute('href', `#${symbolId}`)
  svg.appendChild(use)
  parent.appendChild(svg)
  return svg
}

function clearDynamicContent() {
  latestVersion.textContent = '—'
  latestDate.textContent = '—'
  latestDate.removeAttribute('title')
  latestSummary.textContent = ''
  latestNotesLink.href = 'https://github.com/sss-1012/DeepSeek-Harness-Manager/releases'
  latestDownloads.replaceChildren()
  securityVersion.textContent = '—'
  securityAssets.replaceChildren()
}

function setReleaseBusy(busy) {
  releasePanel.setAttribute('aria-busy', busy ? 'true' : 'false')
}

function showLoading() {
  clearDynamicContent()
  setReleaseBusy(true)
  toggle(releaseLoading, true)
  toggle(releaseError, false)
  toggle(releaseEmpty, false)
  toggle(releaseContent, false)
  toggle(securityLoading, true)
  toggle(securityError, false)
  toggle(securityEmpty, false)
  toggle(securityContent, false)
  toggle(historyLoading, true)
  toggle(historyError, false)
  toggle(historyEmpty, false)
  toggle(historyList, false)
}

function showEmpty() {
  clearDynamicContent()
  setReleaseBusy(false)
  toggle(releaseLoading, false)
  toggle(releaseError, false)
  toggle(releaseEmpty, true)
  toggle(releaseContent, false)
  toggle(securityLoading, false)
  toggle(securityError, false)
  toggle(securityEmpty, true)
  toggle(securityContent, false)
  toggle(historyLoading, false)
  toggle(historyError, false)
  toggle(historyEmpty, true)
  toggle(historyList, false)
}

function showFatalError(title, detail) {
  clearDynamicContent()
  setReleaseBusy(false)
  releaseErrorTitle.textContent = title
  releaseErrorDetail.textContent = detail
  toggle(releaseLoading, false)
  toggle(releaseError, true)
  toggle(releaseEmpty, false)
  toggle(releaseContent, false)
  securityErrorDetail.textContent = 'GitHub Releases 当前不可用，因此无法核对版本、下载地址与 SHA-256。'
  toggle(securityLoading, false)
  toggle(securityError, true)
  toggle(securityEmpty, false)
  toggle(securityContent, false)
  toggle(historyLoading, false)
  toggle(historyError, true)
  toggle(historyEmpty, false)
  toggle(historyList, false)
}

function showManifestError(title, detail) {
  clearDynamicContent()
  setReleaseBusy(false)
  releaseErrorTitle.textContent = title
  releaseErrorDetail.textContent = detail
  toggle(releaseLoading, false)
  toggle(releaseError, true)
  toggle(releaseEmpty, false)
  toggle(releaseContent, false)
  securityErrorDetail.textContent = '发布清单未通过核对，因此这里不展示 SHA-256 或下载按钮。可前往 GitHub Releases 查看原始资产。'
  toggle(securityLoading, false)
  toggle(securityError, true)
  toggle(securityEmpty, false)
  toggle(securityContent, false)
}

function iconButtonSvg(button, symbolId) {
  appendIcon(button, symbolId)
}

function renderDownloadButton(kind, asset, version) {
  const copy = ASSET_COPY[kind]
  const size = formatBytes(asset.size)
  const a = node('a', `download-button download-button-${kind === 'setup' ? 'primary' : 'secondary'}`)
  a.href = asset.url
  a.setAttribute('aria-label', `下载${copy.title} v${version}，${size}，文件 ${asset.name}`)

  const iconWrap = node('span', 'download-icon')
  appendIcon(iconWrap, kind === 'setup' ? 'i-download' : 'i-package')
  const textWrap = node('span', 'download-text')
  const title = node('span', 'download-title', copy.title)
  if (kind === 'setup') {
    const badge = node('span', 'recommended-badge', '推荐')
    title.appendChild(badge)
  }
  const note = node('span', 'download-note', copy.note)
  textWrap.append(title, note)

  const action = node('span', 'download-action')
  const cta = node('span', 'download-cta')
  cta.append(document.createTextNode(copy.cta))
  appendIcon(cta, 'i-arrow-right', 'icon icon-cta')
  const meta = node('span', 'download-meta', `v${version} · ${size}`)
  action.append(cta, meta)

  a.append(iconWrap, textWrap, action)
  return a
}

function renderSecurityAsset(kind, asset, version, publishedAt) {
  const copy = ASSET_COPY[kind]
  const article = node('article', 'artifact')
  const head = node('div', 'artifact-head')
  const nameWrap = node('div', 'artifact-title')
  const kindLabel = node('span', `artifact-kind artifact-kind-${kind}`, copy.kind)
  const name = node('h4', 'artifact-name', asset.name)
  nameWrap.append(kindLabel, name)
  const size = node('span', 'artifact-size', formatBytes(asset.size))
  head.append(nameWrap, size)

  const facts = node('dl', 'artifact-facts')
  const factVersion = node('div', 'artifact-fact')
  factVersion.append(node('dt', '', '发布版本'), node('dd', '', `v${version}`))
  const factSize = node('div', 'artifact-fact')
  factSize.append(node('dt', '', '文件大小'), node('dd', '', `${formatExactBytes(asset.size)} · 约 ${formatBytes(asset.size)}`))
  const factDate = node('div', 'artifact-fact')
  const dateValue = node('dd', '', formatDateUTC(publishedAt))
  dateValue.title = formatDateTimeUTC(publishedAt)
  factDate.append(node('dt', '', '发布日期'), dateValue)
  facts.append(factVersion, factSize, factDate)

  const hashRow = node('div', 'hash-row')
  const hashLabel = node('span', 'hash-label', 'SHA-256')
  const code = node('code', 'hash-value', asset.sha256)
  code.title = asset.sha256
  const copyButton = node('button', 'copy-button')
  copyButton.type = 'button'
  copyButton.dataset.sha256 = asset.sha256
  copyButton.dataset.kind = copy.kind
  copyButton.setAttribute('aria-label', `复制${copy.kind} SHA-256`)
  iconButtonSvg(copyButton, 'i-copy')
  appendIcon(copyButton, 'i-copy-check', 'icon icon-copied')
  copyButton.append(node('span', 'copy-label', '复制'))
  hashRow.append(hashLabel, code, copyButton)

  article.append(head, facts, hashRow)
  return article
}

function renderLatest(latest, manifest) {
  latestVersion.textContent = `v${latest.version}`
  latestDate.textContent = formatDateUTC(latest.publishedAt)
  latestDate.title = formatDateTimeUTC(latest.publishedAt)
  latestNotesLink.href = manifest.releaseNotes
  latestSummary.textContent = summarizeReleaseNotes(latest.body, 150) || '此版本未附更新摘要，请查看 GitHub Release 了解完整变更。'
  latestDownloads.replaceChildren()

  for (const kind of ['setup', 'portable']) {
    const asset = manifest.assets[kind]
    if (asset) latestDownloads.appendChild(renderDownloadButton(kind, asset, manifest.version))
  }

  securityVersion.textContent = `v${manifest.version}`
  securityReleaseLink.href = manifest.releaseNotes
  securityAssets.replaceChildren()
  for (const kind of ['setup', 'portable']) {
    const asset = manifest.assets[kind]
    if (asset) securityAssets.appendChild(renderSecurityAsset(kind, asset, manifest.version, manifest.publishedAt))
  }

  toggle(releaseLoading, false)
  toggle(releaseError, false)
  toggle(releaseEmpty, false)
  toggle(releaseContent, true)
  toggle(securityLoading, false)
  toggle(securityError, false)
  toggle(securityEmpty, false)
  toggle(securityContent, true)
  setReleaseBusy(false)
}

function formatHistorySummary(body) {
  return summarizeReleaseNotes(body, 120) || '此版本未附更新摘要，查看 Release Notes 了解完整变更。'
}

function renderHistory(releases) {
  const older = releases.slice(1).reduce((list, release) => {
    const available = findDownloadAssets(release)
    if (Object.keys(available).length) list.push({ release, available })
    return list
  }, []).slice(0, MAX_HISTORY)

  historyList.replaceChildren()
  toggle(historyLoading, false)
  toggle(historyError, false)
  if (!older.length) {
    toggle(historyEmpty, true)
    toggle(historyList, false)
    return
  }

  for (const { release, available } of older) {
    const item = node('li', 'history-item')
    const versionBlock = node('div', 'history-version')
    versionBlock.append(node('span', 'version-mark', release.tagName))
    const time = node('time', 'history-date', formatDateUTC(release.publishedAt))
    time.dateTime = release.publishedAt
    time.title = formatDateTimeUTC(release.publishedAt)
    versionBlock.appendChild(time)

    const main = node('div', 'history-main')
    const heading = node('div', 'history-heading')
    heading.appendChild(node('h3', 'history-title', release.title))
    const notes = node('a', 'history-notes')
    notes.href = release.htmlUrl
    notes.target = '_blank'
    notes.rel = 'noopener noreferrer'
    notes.append(document.createTextNode('Release Notes'))
    appendIcon(notes, 'i-external', 'icon icon-xs')
    heading.appendChild(notes)

    const summary = node('p', 'history-summary', formatHistorySummary(release.body))
    const downloads = node('div', 'history-downloads')

    for (const kind of ['setup', 'portable']) {
      const asset = available[kind]
      if (!asset) continue
      const link = node('a', 'history-download')
      link.href = asset.url
      link.setAttribute('aria-label', `下载 ${release.tagName} ${ASSET_COPY[kind].title}，${formatBytes(asset.size)}`)
      appendIcon(link, 'i-download', 'icon icon-xs')
      link.append(node('span', '', `${ASSET_COPY[kind].kind} · ${formatBytes(asset.size)}`))
      downloads.appendChild(link)
    }

    main.append(heading, summary, downloads)
    item.append(versionBlock, main)
    historyList.appendChild(item)
  }

  toggle(historyEmpty, false)
  toggle(historyList, true)
}

function readCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const cached = JSON.parse(raw)
    if (!cached || !Number.isFinite(cached.savedAt) || Date.now() - cached.savedAt > CACHE_TTL_MS) return null
    const stable = parseStableReleases(cached.releases)
    if (!stable.length) return null
    const latest = stable[0]
    if (!findManifestAsset(latest)) return null
    const manifest = validateManifest(cached.manifest, latest)
    return { stable, manifestRaw: cached.manifest, manifest }
  } catch {
    try { sessionStorage.removeItem(CACHE_KEY) } catch { /* 沙箱或隐私模式禁用存储 */ }
    return null
  }
}

function writeCache(releases, manifestRaw) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), releases, manifest: manifestRaw }))
  } catch { /* 存储已满或被禁用时不影响在线渲染 */ }
}

function clearCache() {
  try { sessionStorage.removeItem(CACHE_KEY) } catch { /* 忽略 */ }
}

async function request(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, cache: 'no-store', signal: controller.signal })
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('请求超时')
    throw error
  } finally {
    window.clearTimeout(timer)
  }
}

async function fetchReleases() {
  const res = await request(RELEASES_API_URL, { headers: { Accept: 'application/vnd.github+json' } })
  if (!res.ok) {
    const error = new Error(`GitHub API HTTP ${res.status}`)
    error.httpStatus = res.status
    throw error
  }
  try {
    return await res.json()
  } catch {
    throw new Error('GitHub API 返回了无法解析的数据')
  }
}

async function fetchManifest() {
  const url = new URL(`./${MANIFEST_NAME}`, import.meta.url)
  const res = await request(url, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`发布清单 HTTP ${res.status}`)
  try {
    return await res.json()
  } catch {
    throw new Error('发布清单不是有效的 JSON')
  }
}

function renderFromData(stable, manifestRaw) {
  const latest = stable[0]
  const manifest = validateManifest(manifestRaw, latest)
  renderLatest(latest, manifest)
  renderHistory(stable)
}

function describeReleaseError(error) {
  if (error && error.httpStatus) {
    const status = error.httpStatus
    if (status === 403 || status === 429) {
      return `GitHub API 暂时限制了访问（HTTP ${status}，可能达到频率上限）。为避免展示过期版本，下载入口已隐藏；请稍后重试或直接前往 GitHub Releases。`
    }
    return `GitHub API 返回 HTTP ${status}。下载入口已隐藏；请稍后重试或直接前往 GitHub Releases。`
  }
  if (error && /JSON|数据|解析/.test(error.message || '')) {
    return 'GitHub Releases 返回的数据格式异常。为避免展示错误版本，下载入口已隐藏；请直接前往 GitHub Releases 核对。'
  }
  return '无法连接 GitHub API。为避免展示过期版本，下载入口已隐藏；请检查网络后重试，或直接前往 GitHub Releases。'
}

async function load({ force = false } = {}) {
  const generation = ++loadGeneration

  if (!force) {
    const cached = readCache()
    if (cached) {
      showLoading()
      renderFromData(cached.stable, cached.manifestRaw)
      return
    }
  }

  showLoading()
  clearCache()

  let releasesRaw
  try {
    releasesRaw = await fetchReleases()
    if (generation !== loadGeneration) return
  } catch (error) {
    if (generation !== loadGeneration) return
    showFatalError('暂时无法读取发布信息', describeReleaseError(error))
    return
  }

  let stable
  try {
    stable = parseStableReleases(releasesRaw)
  } catch {
    if (generation !== loadGeneration) return
    showFatalError('发布信息格式异常', 'GitHub Releases 返回的数据无法识别。下载入口已隐藏，请前往 GitHub Releases 核对。')
    return
  }

  if (!stable.length) {
    showEmpty()
    return
  }

  const latest = stable[0]
  renderHistory(stable)

  if (!findManifestAsset(latest)) {
    showManifestError(
      '最新稳定版暂缺发布清单',
      `${latest.tagName} 的 Release 尚未附带 ${MANIFEST_NAME}，因此本站不提供未经核对的下载按钮。请前往 GitHub Releases 获取原始资产。`,
    )
    return
  }

  let manifestRaw
  try {
    manifestRaw = await fetchManifest()
    if (generation !== loadGeneration) return
  } catch {
    if (generation !== loadGeneration) return
    showManifestError(
      '发布清单暂时无法读取',
      '最新稳定版的发布清单当前不可用，或页面尚未同步该版本。下载入口已隐藏，请稍后重试或前往 GitHub Releases。',
    )
    return
  }

  try {
    const manifest = validateManifest(manifestRaw, latest)
    if (generation !== loadGeneration) return
    renderLatest(latest, manifest)
    writeCache(releasesRaw, manifestRaw)
  } catch (error) {
    if (generation !== loadGeneration) return
    showManifestError(
      '发布清单校验未通过',
      `清单与 GitHub Release 不一致（${error.message}）。为避免展示错误版本，下载入口与校验信息已隐藏。`,
    )
  }
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch { /* 浏览器拒绝时走兼容回退 */ }
  }
  const proxy = document.createElement('textarea')
  proxy.className = 'clipboard-proxy'
  proxy.value = text
  proxy.setAttribute('readonly', '')
  proxy.setAttribute('aria-hidden', 'true')
  document.body.appendChild(proxy)
  proxy.select()
  let copied = false
  try { copied = document.execCommand('copy') } catch { copied = false }
  proxy.remove()
  return copied
}

function showToast(message) {
  window.clearTimeout(toastTimer)
  copyToast.textContent = message
  copyToast.classList.add('is-visible')
  toastTimer = window.setTimeout(() => copyToast.classList.remove('is-visible'), 2600)
}

async function handleCopy(event) {
  const button = event.target.closest('.copy-button')
  if (!button) return
  const value = button.dataset.sha256 || ''
  if (!/^[0-9a-f]{64}$/.test(value)) return
  const kind = button.dataset.kind || ''
  const copied = await copyText(value)
  if (!copied) {
    const code = button.closest('.hash-row')?.querySelector('.hash-value')
    if (code) {
      const range = document.createRange()
      range.selectNodeContents(code)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }
    showToast('复制失败，已选中 SHA-256，请手动复制')
    return
  }

  button.classList.add('is-copied')
  button.setAttribute('aria-label', `${kind} SHA-256 已复制`)
  const label = button.querySelector('.copy-label')
  if (label) label.textContent = '已复制'
  showToast(`已复制${kind} SHA-256`)
  window.setTimeout(() => {
    button.classList.remove('is-copied')
    button.setAttribute('aria-label', `复制${kind} SHA-256`)
    if (label) label.textContent = '复制'
  }, 2400)
}

function bindEvents() {
  for (const button of document.querySelectorAll('[data-retry]')) {
    button.addEventListener('click', () => { load({ force: true }) })
  }
  securityAssets.addEventListener('click', handleCopy)
}

bindEvents()
load()
