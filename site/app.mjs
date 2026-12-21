import {
  MANIFEST_NAME,
  SNAPSHOT_NAME,
  MAX_HISTORY,
  parseSnapshot,
  findDownloadAssets,
  findManifestAsset,
  validateManifest,
  buildDownloadSources,
  verifyLocalFile,
  formatBytes,
  formatExactBytes,
  formatDateUTC,
  formatDateTimeUTC,
  summarizeReleaseNotes,
} from './release-data.mjs'

const REQUEST_TIMEOUT_MS = 15000
const CACHE_KEY = 'dsh-manager.download-center.v2'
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
const historyErrorDetail = $('history-error-detail')
const historyEmpty = $('history-empty')
const historyList = $('history-list')
const copyToast = $('copy-toast')
const downloadModal = $('download-modal')
const downloadModalTitle = $('download-modal-title')
const downloadModalFile = $('download-modal-file')
const downloadModalSources = $('download-modal-sources')
const downloadModalClose = $('download-modal-close')
const verifierCard = $('local-verifier')
const verifierFile = $('verifier-file')
const verifierDropzone = $('verifier-dropzone')
const verifierBusy = $('verifier-busy')
const verifierBusyDetail = $('verifier-busy-detail')
const verifierError = $('verifier-error')
const verifierErrorTitle = $('verifier-error-title')
const verifierErrorDetail = $('verifier-error-detail')
const verifierErrorReset = $('verifier-error-reset')
const verifierResult = $('verifier-result')
const verifierBanner = $('verifier-banner')
const verifierStatusIcon = $('verifier-status-icon')
const verifierStatusTitle = $('verifier-status-title')
const verifierStatusDetail = $('verifier-status-detail')
const verifierReset = $('verifier-reset')
const verifierFileName = $('verifier-file-name')
const verifierFileSize = $('verifier-file-size')
const verifierMatchLabel = $('verifier-match-label')
const verifierLocalHash = $('verifier-local-hash')
const verifierCopyLocal = $('verifier-copy-local')
const verifierExpectedRow = $('verifier-expected-row')
const verifierExpectedLabel = $('verifier-expected-label')
const verifierExpectedHash = $('verifier-expected-hash')
const verifierCopyExpected = $('verifier-copy-expected')

const hasRelease = Boolean(releasePanel && releaseLoading && releaseError && releaseEmpty && releaseContent)
const hasSecurity = Boolean(securityLoading && securityError && securityEmpty && securityContent && securityAssets)
const hasHistory = Boolean(historyLoading && historyError && historyEmpty && historyList)
const hasVerifier = Boolean(verifierCard && verifierFile && verifierDropzone && verifierResult && verifierBusy && verifierError)
const needsReleasesApi = hasRelease || hasSecurity || hasHistory
const needsManifest = hasRelease || hasSecurity

const SVG_NS = 'http://www.w3.org/2000/svg'
let loadGeneration = 0
let verifyGeneration = 0
let currentManifest = null
let lastVerifiedFile = null
let toastTimer = 0

function toggle(element, show) {
  if (element) element.hidden = !show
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
  currentManifest = null
  if (latestVersion) latestVersion.textContent = '—'
  if (latestDate) {
    latestDate.textContent = '—'
    latestDate.removeAttribute('title')
  }
  if (latestNotesLink) latestNotesLink.href = 'https://github.com/sss-1012/DeepSeek-Harness-Manager/releases'
  if (latestDownloads) latestDownloads.replaceChildren()
  if (securityVersion) securityVersion.textContent = '—'
  if (securityAssets) securityAssets.replaceChildren()
}

function setReleaseBusy(busy) {
  if (releasePanel) releasePanel.setAttribute('aria-busy', busy ? 'true' : 'false')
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
  if (releaseErrorTitle) releaseErrorTitle.textContent = title
  if (releaseErrorDetail) releaseErrorDetail.textContent = detail
  toggle(releaseLoading, false)
  toggle(releaseError, true)
  toggle(releaseEmpty, false)
  toggle(releaseContent, false)
  if (securityErrorDetail) {
    securityErrorDetail.textContent = detail || 'GitHub Releases 当前不可用，因此无法核对版本、下载地址与 SHA-256。'
  }
  toggle(securityLoading, false)
  toggle(securityError, true)
  toggle(securityEmpty, false)
  toggle(securityContent, false)
  if (historyErrorDetail) historyErrorDetail.textContent = detail || '无法读取历史版本。'
  toggle(historyLoading, false)
  toggle(historyError, true)
  toggle(historyEmpty, false)
  toggle(historyList, false)
}

function showManifestError(title, detail) {
  clearDynamicContent()
  setReleaseBusy(false)
  if (releaseErrorTitle) releaseErrorTitle.textContent = title
  if (releaseErrorDetail) releaseErrorDetail.textContent = detail
  toggle(releaseLoading, false)
  toggle(releaseError, true)
  toggle(releaseEmpty, false)
  toggle(releaseContent, false)
  if (securityErrorDetail) {
    securityErrorDetail.textContent = detail || '发布清单未通过核对，因此这里不展示 SHA-256 或下载按钮。可前往 GitHub Releases 查看原始资产。'
  }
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
  a.dataset.downloadOfficialUrl = asset.url
  a.dataset.downloadTitle = `${copy.title} v${version}`
  a.dataset.downloadFile = `${asset.name} · ${size}`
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

  const psCommand = `Get-FileHash ".\\${asset.name}" -Algorithm SHA256`
  const verifyRow = node('div', 'verify-cmd-row')
  const verifyLabel = node('span', 'verify-cmd-label', 'PowerShell 校验命令')
  const verifyCode = node('code', 'verify-cmd-value', psCommand)
  verifyCode.title = psCommand
  const verifyCopy = node('button', 'copy-button copy-button-subtle')
  verifyCopy.type = 'button'
  verifyCopy.dataset.copyText = psCommand
  verifyCopy.dataset.copyLabel = `${copy.kind}校验命令`
  verifyCopy.setAttribute('aria-label', `复制${copy.kind} PowerShell 校验命令`)
  iconButtonSvg(verifyCopy, 'i-copy')
  appendIcon(verifyCopy, 'i-copy-check', 'icon icon-copied')
  verifyCopy.append(node('span', 'copy-label', '复制命令'))
  verifyRow.append(verifyLabel, verifyCode, verifyCopy)

  article.append(head, facts, hashRow, verifyRow)
  return article
}

function renderLatest(latest, manifest) {
  currentManifest = manifest
  if (lastVerifiedFile && hasVerifier) renderVerifierResult(lastVerifiedFile)
  if (hasRelease) {
    latestVersion.textContent = `v${latest.version}`
    latestDate.textContent = formatDateUTC(latest.publishedAt)
    latestDate.title = formatDateTimeUTC(latest.publishedAt)
    latestNotesLink.href = manifest.releaseNotes
    latestDownloads.replaceChildren()

    for (const kind of ['setup', 'portable']) {
      const asset = manifest.assets[kind]
      if (asset) latestDownloads.appendChild(renderDownloadButton(kind, asset, manifest.version))
    }

    toggle(releaseLoading, false)
    toggle(releaseError, false)
    toggle(releaseEmpty, false)
    toggle(releaseContent, true)
    setReleaseBusy(false)
  }

  if (hasSecurity) {
    securityVersion.textContent = `v${manifest.version}`
    securityReleaseLink.href = manifest.releaseNotes
    securityAssets.replaceChildren()
    for (const kind of ['setup', 'portable']) {
      const asset = manifest.assets[kind]
      if (asset) securityAssets.appendChild(renderSecurityAsset(kind, asset, manifest.version, manifest.publishedAt))
    }

    toggle(securityLoading, false)
    toggle(securityError, false)
    toggle(securityEmpty, false)
    toggle(securityContent, true)
  }
}

function formatHistorySummary(body) {
  return summarizeReleaseNotes(body, 120) || '此版本未附更新摘要，查看 Release Notes 了解完整变更。'
}

function renderHistory(releases) {
  if (!hasHistory) return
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
      link.dataset.downloadOfficialUrl = asset.url
      link.dataset.downloadTitle = `${ASSET_COPY[kind].title} ${release.tagName}`
      link.dataset.downloadFile = `${asset.name} · ${formatBytes(asset.size)}`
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
    const parsed = parseSnapshot(cached.snapshot)
    if (!parsed.releases.length) return null
    const latest = parsed.releases[0]
    if (needsManifest) {
      if (!findManifestAsset(latest)) return null
      const manifest = validateManifest(cached.manifest, latest)
      return { stable: parsed.releases, manifestRaw: cached.manifest, manifest }
    }
    return { stable: parsed.releases, manifestRaw: null, manifest: null }
  } catch {
    try { sessionStorage.removeItem(CACHE_KEY) } catch { /* 沙箱或隐私模式禁用存储 */ }
    return null
  }
}

function writeCache(snapshotRaw, manifestRaw) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), snapshot: snapshotRaw, manifest: manifestRaw }))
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

async function fetchSnapshot() {
  const url = new URL(`./${SNAPSHOT_NAME}`, import.meta.url)
  const res = await request(url, { headers: { Accept: 'application/json' } })
  if (!res.ok) {
    const error = new Error(`发布快照 HTTP ${res.status}`)
    error.httpStatus = res.status
    throw error
  }
  try {
    return await res.json()
  } catch {
    throw new Error('发布快照不是有效的 JSON')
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
  if (hasHistory) renderHistory(stable)
  if (!needsManifest) return
  const latest = stable[0]
  const manifest = validateManifest(manifestRaw, latest)
  renderLatest(latest, manifest)
}

function describeReleaseError(error) {
  if (error && error.httpStatus) {
    return `同源发布快照返回 HTTP ${error.httpStatus}。为避免展示过期版本，下载入口已隐藏；请稍后重试或直接前往 GitHub Releases。`
  }
  if (error && /JSON|数据|解析/.test(error.message || '')) {
    return '发布快照数据格式异常。为避免展示错误版本，下载入口已隐藏；请直接前往 GitHub Releases 核对。'
  }
  return '无法读取同源发布快照。为避免展示过期版本，下载入口已隐藏；请检查网络后重试，或直接前往 GitHub Releases。'
}

async function load({ force = false } = {}) {
  if (!needsReleasesApi) return
  const generation = ++loadGeneration

  const isPrerendered = Boolean(
    (hasRelease && releasePanel.dataset.prerendered === 'true')
    || (hasSecurity && securityContent.dataset.prerendered === 'true')
    || (hasHistory && (historyList.dataset.prerendered === 'true' || historyEmpty.dataset.prerendered === 'true')),
  )

  if (!force) {
    const cached = readCache()
    if (cached) {
      if (!isPrerendered) showLoading()
      renderFromData(cached.stable, cached.manifestRaw)
      return
    }
  }

  if (force || !isPrerendered) showLoading()
  clearCache()

  let snapshotRaw
  try {
    snapshotRaw = await fetchSnapshot()
    if (generation !== loadGeneration) return
  } catch (error) {
    if (generation !== loadGeneration) return
    showFatalError('暂时无法读取发布信息', describeReleaseError(error))
    return
  }

  let stable
  try {
    stable = parseSnapshot(snapshotRaw).releases
  } catch {
    if (generation !== loadGeneration) return
    showFatalError('发布信息格式异常', '发布快照数据无法识别。下载入口已隐藏，请前往 GitHub Releases 核对。')
    return
  }

  if (!stable.length) {
    showEmpty()
    return
  }

  const latest = stable[0]
  renderHistory(stable)

  if (!needsManifest) {
    writeCache(snapshotRaw, null)
    return
  }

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
    writeCache(snapshotRaw, manifestRaw)
  } catch (error) {
    if (generation !== loadGeneration) return
    showManifestError(
      '发布清单校验未通过',
      `清单与发布快照不一致（${error.message}）。为避免展示错误版本，下载入口与校验信息已隐藏。`,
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
  if (!copyToast) return
  window.clearTimeout(toastTimer)
  copyToast.textContent = message
  copyToast.classList.add('is-visible')
  toastTimer = window.setTimeout(() => copyToast.classList.remove('is-visible'), 2600)
}

async function handleCopy(event) {
  const button = event.target.closest('.copy-button')
  if (!button) return

  let value = ''
  let labelName = ''
  let defaultBtnText = '复制'
  let defaultAria = ''

  if (button.dataset.sha256) {
    value = button.dataset.sha256
    if (!/^[0-9a-f]{64}$/.test(value)) return
    const kind = button.dataset.kind || ''
    labelName = `${kind} SHA-256`
    defaultAria = `复制${kind} SHA-256`
  } else if (button.dataset.copyText) {
    value = button.dataset.copyText
    labelName = button.dataset.copyLabel || '内容'
    defaultBtnText = button.querySelector('.copy-label')?.textContent || '复制'
    defaultAria = button.getAttribute('aria-label') || `复制${labelName}`
  } else {
    return
  }

  const copied = await copyText(value)
  if (!copied) {
    const code = button.closest('.hash-row, .verify-cmd-row, .cmd-box')?.querySelector('code')
    if (code) {
      const range = document.createRange()
      range.selectNodeContents(code)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }
    showToast(`复制失败，已选中${labelName}，请手动复制`)
    return
  }

  button.classList.add('is-copied')
  button.setAttribute('aria-label', `${labelName}已复制`)
  const label = button.querySelector('.copy-label')
  if (label) label.textContent = '已复制'
  showToast(`已复制${labelName}`)
  window.setTimeout(() => {
    button.classList.remove('is-copied')
    button.setAttribute('aria-label', defaultAria)
    if (label) label.textContent = defaultBtnText
  }, 2400)
}

function setVerifierIcon(symbolId) {
  if (!verifierStatusIcon) return
  verifierStatusIcon.replaceChildren()
  appendIcon(verifierStatusIcon, symbolId)
}

function bufferToHex(buffer) {
  const bytes = new Uint8Array(buffer)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

const MAX_VERIFY_BYTES = 512 * 1024 * 1024
const DSH_EXE_NAME_RE = /^DeepSeek-Harness-Manager-(.+)-(setup|portable)\.exe$/i

function showVerifierError(title, detail) {
  if (!hasVerifier) return
  if (verifierErrorTitle) verifierErrorTitle.textContent = title
  if (verifierErrorDetail) verifierErrorDetail.textContent = detail
  toggle(verifierDropzone, false)
  toggle(verifierBusy, false)
  toggle(verifierResult, false)
  toggle(verifierError, true)
}

function validateFileBeforeVerify(file) {
  const name = (file && typeof file.name === 'string') ? file.name.trim() : ''
  if (!name) return { title: '无法读取文件', detail: '未识别到有效的文件名。请拖入单个 Windows 安装包（.exe）。' }
  if (!/\.exe$/i.test(name)) {
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '无扩展名'
    return {
      title: '不支持的文件类型',
      detail: `当前拖入的是「${name}」（${ext}）。校验器仅支持 DeepSeek Harness Manager 的 Windows 安装包（.exe）。`,
    }
  }
  if (file.size === 0) {
    return {
      title: '文件为空（0 字节）',
      detail: `「${name}」没有内容，无法校验。请确认安装包已完整下载后重试。`,
    }
  }
  if (file.size > MAX_VERIFY_BYTES) {
    return {
      title: '文件体积异常',
      detail: `「${name}」大小为 ${formatBytes(file.size)}，超出管理器安装包正常范围（≤ 512 MB）。请确认没有拖错文件。`,
    }
  }
  return null
}

function renderVerifierResult(info) {
  if (!hasVerifier) return
  const check = verifyLocalFile(info, currentManifest)

  verifierBanner.classList.remove('is-match', 'is-mismatch', 'is-unmatched')
  verifierFileName.textContent = info.name || '未命名文件'
  verifierFileSize.textContent = `${formatExactBytes(info.size)} · 约 ${formatBytes(info.size)}`
  verifierLocalHash.textContent = info.sha256
  verifierLocalHash.title = info.sha256
  verifierCopyLocal.dataset.copyText = info.sha256

  if (check.status === 'match') {
    const kindText = ASSET_COPY[check.matchedKind]?.kind || check.matchedKind
    verifierBanner.classList.add('is-match')
    setVerifierIcon('i-shield')
    verifierStatusTitle.textContent = `校验通过 — 与 v${currentManifest.version} 官方${kindText}一致`
    verifierStatusDetail.textContent = check.renamed
      ? `文件内容与官方 ${check.expectedAsset.name} 完全一致（本地文件名已修改，不影响一致性）。`
      : `SHA-256 与官方发布清单中的 ${check.expectedAsset.name} 完全一致，可以安心使用。`
    verifierMatchLabel.textContent = `v${currentManifest.version} · ${kindText}（一致）`
    verifierExpectedRow.hidden = false
    verifierExpectedLabel.textContent = `官方清单 SHA-256（${check.expectedAsset.name}）`
    verifierExpectedHash.textContent = check.expectedAsset.sha256
    verifierExpectedHash.title = check.expectedAsset.sha256
    verifierCopyExpected.dataset.copyText = check.expectedAsset.sha256
  } else if (check.status === 'mismatch') {
    const kindText = ASSET_COPY[check.matchedKind]?.kind || check.matchedKind
    verifierBanner.classList.add('is-mismatch')
    setVerifierIcon('i-shield-x')
    verifierStatusTitle.textContent = `校验未通过 — 与官方${kindText}哈希不一致`
    verifierStatusDetail.textContent = check.reason === 'size-match-hash-mismatch'
      ? `文件大小与 ${check.expectedAsset.name} 相同，但 SHA-256 不一致。请勿运行，建议从官方 Release 重新下载。`
      : `文件名与 ${check.expectedAsset.name} 相同，但 SHA-256 不一致（可能下载不完整或被修改）。请勿运行，建议重新下载。`
    verifierMatchLabel.textContent = `v${currentManifest.version} · ${kindText}（不一致）`
    verifierExpectedRow.hidden = false
    verifierExpectedLabel.textContent = `官方清单 SHA-256（${check.expectedAsset.name}）`
    verifierExpectedHash.textContent = check.expectedAsset.sha256
    verifierExpectedHash.title = check.expectedAsset.sha256
    verifierCopyExpected.dataset.copyText = check.expectedAsset.sha256
  } else {
    if (check.reason === 'no-manifest') {
      verifierBanner.classList.add('is-unmatched')
      setVerifierIcon('i-alert')
      verifierStatusTitle.textContent = '已计算本地 SHA-256（暂未载入官方清单）'
      verifierStatusDetail.textContent = '当前未能取得官方发布清单，无法自动比对；你可以复制下方哈希，前往 GitHub Releases 核对 SHA256SUMS.txt。'
      verifierMatchLabel.textContent = '待核对'
    } else {
      verifierBanner.classList.add('is-mismatch')
      setVerifierIcon('i-shield-x')
      const nameMatch = DSH_EXE_NAME_RE.exec(info.name || '')
      if (nameMatch && nameMatch[1] !== currentManifest.version) {
        verifierStatusTitle.textContent = `版本不匹配（这是 v${nameMatch[1]}，当前为 v${currentManifest.version}）`
        verifierStatusDetail.textContent = `「${info.name}」看起来是其他版本的管理器安装包，不在当前稳定版 v${currentManifest.version} 的校验清单中。如需核对历史版本，请前往对应 GitHub Release 查看 SHA256SUMS.txt。`
        verifierMatchLabel.textContent = `其他版本（v${nameMatch[1]}）`
      } else {
        verifierStatusTitle.textContent = '非当前稳定版安装包'
        verifierStatusDetail.textContent = `「${info.name}」的文件名与 SHA-256 均未匹配 DeepSeek Harness Manager v${currentManifest.version}。请确认是否拖入了无关的 .exe 文件。`
        verifierMatchLabel.textContent = '未匹配当前稳定版'
      }
    }
    verifierExpectedRow.hidden = true
    verifierExpectedHash.textContent = '—'
    verifierCopyExpected.dataset.copyText = ''
  }

  toggle(verifierDropzone, false)
  toggle(verifierBusy, false)
  toggle(verifierError, false)
  toggle(verifierResult, true)
}

function resetVerifier() {
  if (!hasVerifier) return
  verifyGeneration++
  lastVerifiedFile = null
  verifierFile.value = ''
  verifierDropzone.classList.remove('is-dragover')
  toggle(verifierBusy, false)
  toggle(verifierError, false)
  toggle(verifierResult, false)
  toggle(verifierDropzone, true)
}

async function handleVerifyFile(file) {
  if (!hasVerifier || !file) return
  const generation = ++verifyGeneration

  const invalid = validateFileBeforeVerify(file)
  if (invalid) {
    showVerifierError(invalid.title, invalid.detail)
    return
  }

  if (!window.crypto || !window.crypto.subtle || typeof window.crypto.subtle.digest !== 'function') {
    showVerifierError(
      '当前环境不支持本地哈希计算',
      'Web Crypto API 需要 HTTPS 或 localhost 环境。请使用右侧的 PowerShell Get-FileHash 命令在本地校验。',
    )
    return
  }

  verifierBusyDetail.textContent = `${file.name} · ${formatBytes(file.size)}（${formatExactBytes(file.size)}）`
  toggle(verifierDropzone, false)
  toggle(verifierError, false)
  toggle(verifierResult, false)
  toggle(verifierBusy, true)

  try {
    const buffer = await file.arrayBuffer()
    if (generation !== verifyGeneration) return
    const digest = await window.crypto.subtle.digest('SHA-256', buffer)
    if (generation !== verifyGeneration) return
    const sha256 = bufferToHex(digest)
    lastVerifiedFile = { name: file.name, size: file.size, sha256 }
    renderVerifierResult(lastVerifiedFile)
  } catch (error) {
    if (generation !== verifyGeneration) return
    showVerifierError(
      '读取或计算文件失败',
      `未能读取「${file.name}」（${error?.message || '未知错误'}）。请确认拖入的不是文件夹且文件未被占用，或改用 PowerShell 校验。`,
    )
  }
}

function handleDroppedFiles(fileList) {
  if (!fileList || !fileList.length) return
  if (fileList.length > 1) {
    showVerifierError(
      '一次只能校验一个文件',
      `你同时拖入了 ${fileList.length} 个文件。请只拖入单个 DeepSeek Harness Manager 安装包（.exe）。`,
    )
    return
  }
  handleVerifyFile(fileList[0])
}

function bindVerifier() {
  if (!hasVerifier) return

  verifierFile.addEventListener('change', () => {
    handleDroppedFiles(verifierFile.files)
  })

  verifierReset.addEventListener('click', resetVerifier)
  if (verifierErrorReset) verifierErrorReset.addEventListener('click', resetVerifier)

  verifierDropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      verifierFile.click()
    }
  })

  const prevent = (event) => {
    event.preventDefault()
    event.stopPropagation()
  }

  for (const type of ['dragenter', 'dragover']) {
    verifierDropzone.addEventListener(type, (event) => {
      prevent(event)
      verifierDropzone.classList.add('is-dragover')
    })
  }

  for (const type of ['dragleave', 'dragend']) {
    verifierDropzone.addEventListener(type, (event) => {
      prevent(event)
      verifierDropzone.classList.remove('is-dragover')
    })
  }

  verifierDropzone.addEventListener('drop', (event) => {
    prevent(event)
    verifierDropzone.classList.remove('is-dragover')
    handleDroppedFiles(event.dataTransfer && event.dataTransfer.files)
  })

  // 如果用户在结果页或报错页直接拖入新文件，也支持无缝重新校验。
  verifierCard.addEventListener('dragover', (event) => {
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) {
      event.preventDefault()
    }
  })
  verifierCard.addEventListener('drop', (event) => {
    if (!event.dataTransfer || !event.dataTransfer.files || !event.dataTransfer.files.length) return
    event.preventDefault()
    handleDroppedFiles(event.dataTransfer.files)
  })
}

function initScrollReveal() {
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced || typeof IntersectionObserver === 'undefined') return

  const targets = [
    document.querySelector('#security .section-intro'),
    document.querySelector('#security .integrity-panel'),
    document.querySelector('#local-verifier'),
    document.querySelector('#versions .section-heading-row'),
    document.querySelector('#guide .section-heading-row'),
    ...document.querySelectorAll('.edition-card, .guide-card'),
    document.querySelector('#faq .section-intro'),
    document.querySelector('#faq .faq-list'),
  ].filter(Boolean)

  if (!targets.length) return
  document.documentElement.classList.add('js-motion')

  targets.forEach((el) => {
    el.classList.add('reveal')
    if (el.classList.contains('integrity-panel') || el.classList.contains('faq-list')) {
      el.classList.add('reveal-delay-1')
    }
  })

  const observer = new IntersectionObserver((entries, obs) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      entry.target.classList.add('is-visible')
      obs.unobserve(entry.target)
    }
  }, { threshold: 0.08, rootMargin: '0px 0px -5% 0px' })

  for (const el of targets) observer.observe(el)
}

function closeDownloadModal() {
  if (downloadModal && downloadModal.open) downloadModal.close()
}

function openDownloadModal({ url, title, file }) {
  if (!downloadModal || !downloadModalSources || typeof downloadModal.showModal !== 'function') return false
  let sources
  try {
    sources = buildDownloadSources(url)
  } catch {
    return false
  }

  if (downloadModalTitle) downloadModalTitle.textContent = title || '选择下载线路'
  if (downloadModalFile) downloadModalFile.textContent = file || ''
  downloadModalSources.replaceChildren()

  for (const source of sources) {
    const a = node('a', `source-option${source.id === 'gh-proxy' ? ' source-option-primary' : ''}`)
    a.href = source.url
    a.rel = 'noopener noreferrer'
    a.dataset.sourceLabel = source.label

    const text = node('span', 'source-option-text')
    const head = node('span', 'source-option-head')
    head.append(node('strong', '', source.label))
    if (source.badge) {
      head.append(node('span', `source-badge${source.isMirror ? ' source-badge-mirror' : ''}`, source.badge))
    }
    const meta = node('span', 'source-option-note', `${source.host} · ${source.note}`)
    text.append(head, meta)

    const action = node('span', 'source-option-cta')
    action.append(document.createTextNode('下载'))
    appendIcon(action, 'i-arrow-right', 'icon icon-cta')

    a.append(text, action)
    downloadModalSources.appendChild(a)
  }

  downloadModal.showModal()
  return true
}

function bindDownloadModal() {
  if (!downloadModal) return

  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('a[data-download-official-url]')
    if (!trigger) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    const opened = openDownloadModal({
      url: trigger.dataset.downloadOfficialUrl,
      title: trigger.dataset.downloadTitle,
      file: trigger.dataset.downloadFile,
    })
    if (opened) event.preventDefault()
  })

  if (downloadModalClose) {
    downloadModalClose.addEventListener('click', closeDownloadModal)
  }

  downloadModal.addEventListener('click', (event) => {
    if (event.target === downloadModal) {
      closeDownloadModal()
      return
    }
    const option = event.target.closest('.source-option')
    if (option) {
      const label = option.dataset.sourceLabel || '所选线路'
      window.setTimeout(() => {
        closeDownloadModal()
        showToast(`已开始通过「${label}」下载`)
      }, 80)
    }
  })
}

function bindEvents() {
  for (const button of document.querySelectorAll('[data-retry]')) {
    button.addEventListener('click', () => { load({ force: true }) })
  }
  document.addEventListener('click', handleCopy)
  bindDownloadModal()
  bindVerifier()
}

initScrollReveal()
bindEvents()
load()
