'use strict'
// 构建期静态预渲染：把已通过交叉校验的稳定版信息直接写入 _site/*.html，
// 让搜索引擎、AI 网页读取工具、无 JS 环境以及首屏渲染都能立即可见真实版本、下载链接与 SHA-256。
const fs = require('node:fs')
const path = require('node:path')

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

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function iconSvg(symbolId, className = 'icon') {
  return `<svg class="${className}" aria-hidden="true" focusable="false"><use href="#${symbolId}"/></svg>`
}

function renderDownloadButtonsHtml(manifest, data) {
  const parts = []
  for (const kind of ['setup', 'portable']) {
    const asset = manifest.assets[kind]
    if (!asset) continue
    const copy = ASSET_COPY[kind]
    const size = data.formatBytes(asset.size)
    const badge = kind === 'setup' ? '<span class="recommended-badge">推荐</span>' : ''
    parts.push(
      `<a class="download-button download-button-${kind === 'setup' ? 'primary' : 'secondary'}"`
      + ` href="${escapeHtml(asset.url)}"`
      + ` data-download-official-url="${escapeHtml(asset.url)}"`
      + ` data-download-title="${escapeHtml(`${copy.title} v${manifest.version}`)}"`
      + ` data-download-file="${escapeHtml(`${asset.name} · ${size}`)}"`
      + ` aria-label="${escapeHtml(`下载${copy.title} v${manifest.version}，${size}，文件 ${asset.name}`)}">`
      + `<span class="download-icon">${iconSvg(kind === 'setup' ? 'i-download' : 'i-package')}</span>`
      + `<span class="download-text"><span class="download-title">${escapeHtml(copy.title)}${badge}</span>`
      + `<span class="download-note">${escapeHtml(copy.note)}</span></span>`
      + `<span class="download-action"><span class="download-cta">${escapeHtml(copy.cta)}${iconSvg('i-arrow-right', 'icon icon-cta')}</span>`
      + `<span class="download-meta">${escapeHtml(`v${manifest.version} · ${size}`)}</span></span>`
      + `</a>`,
    )
  }
  return parts.join('')
}

function renderSecurityAssetsHtml(manifest, data) {
  const parts = []
  const dateText = data.formatDateUTC(manifest.publishedAt)
  const dateTitle = data.formatDateTimeUTC(manifest.publishedAt)

  for (const kind of ['setup', 'portable']) {
    const asset = manifest.assets[kind]
    if (!asset) continue
    const copy = ASSET_COPY[kind]
    const readableSize = data.formatBytes(asset.size)
    const exactSize = data.formatExactBytes(asset.size)
    const psCommand = `Get-FileHash ".\\${asset.name}" -Algorithm SHA256`

    parts.push(
      `<article class="artifact">`
      + `<div class="artifact-head">`
      + `<div class="artifact-title"><span class="artifact-kind artifact-kind-${kind}">${escapeHtml(copy.kind)}</span>`
      + `<h4 class="artifact-name">${escapeHtml(asset.name)}</h4></div>`
      + `<span class="artifact-size">${escapeHtml(readableSize)}</span>`
      + `</div>`
      + `<dl class="artifact-facts">`
      + `<div class="artifact-fact"><dt>发布版本</dt><dd>${escapeHtml(`v${manifest.version}`)}</dd></div>`
      + `<div class="artifact-fact"><dt>文件大小</dt><dd>${escapeHtml(`${exactSize} · 约 ${readableSize}`)}</dd></div>`
      + `<div class="artifact-fact"><dt>发布日期</dt><dd title="${escapeHtml(dateTitle)}">${escapeHtml(dateText)}</dd></div>`
      + `</dl>`
      + `<div class="hash-row">`
      + `<span class="hash-label">SHA-256</span>`
      + `<code class="hash-value" title="${escapeHtml(asset.sha256)}">${escapeHtml(asset.sha256)}</code>`
      + `<button class="copy-button" type="button" data-sha256="${escapeHtml(asset.sha256)}" data-kind="${escapeHtml(copy.kind)}" aria-label="${escapeHtml(`复制${copy.kind} SHA-256`)}">`
      + `${iconSvg('i-copy')}${iconSvg('i-copy-check', 'icon icon-copied')}<span class="copy-label">复制</span></button>`
      + `</div>`
      + `<div class="verify-cmd-row">`
      + `<span class="verify-cmd-label">PowerShell 校验命令</span>`
      + `<code class="verify-cmd-value" title="${escapeHtml(psCommand)}">${escapeHtml(psCommand)}</code>`
      + `<button class="copy-button copy-button-subtle" type="button" data-copy-text="${escapeHtml(psCommand)}" data-copy-label="${escapeHtml(`${copy.kind}校验命令`)}" aria-label="${escapeHtml(`复制${copy.kind} PowerShell 校验命令`)}">`
      + `${iconSvg('i-copy')}${iconSvg('i-copy-check', 'icon icon-copied')}<span class="copy-label">复制命令</span></button>`
      + `</div>`
      + `</article>`,
    )
  }
  return parts.join('')
}

function renderHistoryItemsHtml(releases, data) {
  const older = releases.slice(1).reduce((list, release) => {
    const available = data.findDownloadAssets(release)
    if (Object.keys(available).length) list.push({ release, available })
    return list
  }, []).slice(0, data.MAX_HISTORY)

  if (!older.length) return ''

  return older.map(({ release, available }) => {
    const dateText = data.formatDateUTC(release.publishedAt)
    const dateTitle = data.formatDateTimeUTC(release.publishedAt)
    const summary = data.summarizeReleaseNotes(release.body, 120) || '此版本未附更新摘要，查看 Release Notes 了解完整变更。'
    const links = ['setup', 'portable']
      .filter((kind) => available[kind])
      .map((kind) => {
        const asset = available[kind]
        const size = data.formatBytes(asset.size)
        return (
          `<a class="history-download"`
          + ` href="${escapeHtml(asset.url)}"`
          + ` data-download-official-url="${escapeHtml(asset.url)}"`
          + ` data-download-title="${escapeHtml(`${ASSET_COPY[kind].title} ${release.tagName}`)}"`
          + ` data-download-file="${escapeHtml(`${asset.name} · ${size}`)}"`
          + ` aria-label="${escapeHtml(`下载 ${release.tagName} ${ASSET_COPY[kind].title}，${size}`)}">`
          + `${iconSvg('i-download', 'icon icon-xs')}<span>${escapeHtml(`${ASSET_COPY[kind].kind} · ${size}`)}</span></a>`
        )
      })
      .join('')

    return (
      `<li class="history-item">`
      + `<div class="history-version"><span class="version-mark">${escapeHtml(release.tagName)}</span>`
      + `<time class="history-date" datetime="${escapeHtml(release.publishedAt)}" title="${escapeHtml(dateTitle)}">${escapeHtml(dateText)}</time></div>`
      + `<div class="history-main">`
      + `<div class="history-heading"><h3 class="history-title">${escapeHtml(release.title)}</h3>`
      + `<a class="history-notes" href="${escapeHtml(release.htmlUrl)}" target="_blank" rel="noopener noreferrer">Release Notes${iconSvg('i-external', 'icon icon-xs')}</a></div>`
      + `<p class="history-summary">${escapeHtml(summary)}</p>`
      + `<div class="history-downloads">${links}</div>`
      + `</div></li>`
    )
  }).join('')
}

function prerenderIndexHtml(html, latest, manifest, data) {
  const dateText = data.formatDateUTC(latest.publishedAt)
  const dateTitle = data.formatDateTimeUTC(latest.publishedAt)
  const downloadsHtml = renderDownloadButtonsHtml(manifest, data)

  return html
    .replace('id="download" aria-labelledby="latest-heading" aria-busy="true"', 'id="download" aria-labelledby="latest-heading" aria-busy="false" data-prerendered="true"')
    .replace('id="release-loading" role="status" aria-live="polite"', 'id="release-loading" role="status" aria-live="polite" hidden')
    .replace('id="release-content" hidden', 'id="release-content"')
    .replace('<strong id="latest-version">—</strong>', `<strong id="latest-version">${escapeHtml(`v${manifest.version}`)}</strong>`)
    .replace('<dd id="latest-date">—</dd>', `<dd id="latest-date" title="${escapeHtml(dateTitle)}">${escapeHtml(dateText)}</dd>`)
    .replace(
      /id="latest-notes-link" href="[^"]*"/,
      `id="latest-notes-link" href="${escapeHtml(manifest.releaseNotes)}"`,
    )
    .replace(
      '<div class="downloads" id="latest-downloads" aria-label="下载最新稳定版"></div>',
      `<div class="downloads" id="latest-downloads" aria-label="下载最新稳定版">${downloadsHtml}</div>`,
    )
}

function prerenderSecurityHtml(html, manifest, data) {
  const assetsHtml = renderSecurityAssetsHtml(manifest, data)
  return html
    .replace('id="security-loading" role="status" aria-live="polite"', 'id="security-loading" role="status" aria-live="polite" hidden')
    .replace('id="security-content" hidden', 'id="security-content" data-prerendered="true"')
    .replace('<span class="version-chip" id="integrity-version">—</span>', `<span class="version-chip" id="integrity-version">${escapeHtml(`v${manifest.version}`)}</span>`)
    .replace('<div class="artifact-list" id="security-assets"></div>', `<div class="artifact-list" id="security-assets">${assetsHtml}</div>`)
    .replace(
      /id="security-release-link" class="text-link" href="[^"]*"/,
      `id="security-release-link" class="text-link" href="${escapeHtml(manifest.releaseNotes)}"`,
    )
}

function prerenderVersionsHtml(html, releases, data) {
  const itemsHtml = renderHistoryItemsHtml(releases, data)
  let next = html.replace('id="history-loading" role="status" aria-live="polite"', 'id="history-loading" role="status" aria-live="polite" hidden')
  if (itemsHtml) {
    next = next.replace('<ol class="history-list" id="history-list" hidden></ol>', `<ol class="history-list" id="history-list" data-prerendered="true">${itemsHtml}</ol>`)
  } else {
    next = next.replace('id="history-empty" hidden', 'id="history-empty" data-prerendered="true"')
  }
  return next
}

function prerenderSite(outDir, releases, manifest, data) {
  const latest = releases[0]
  const indexPath = path.join(outDir, 'index.html')
  if (fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, prerenderIndexHtml(fs.readFileSync(indexPath, 'utf8'), latest, manifest, data), 'utf8')
  }
  const securityPath = path.join(outDir, 'security.html')
  if (fs.existsSync(securityPath)) {
    fs.writeFileSync(securityPath, prerenderSecurityHtml(fs.readFileSync(securityPath, 'utf8'), manifest, data), 'utf8')
  }
  const versionsPath = path.join(outDir, 'versions.html')
  if (fs.existsSync(versionsPath)) {
    fs.writeFileSync(versionsPath, prerenderVersionsHtml(fs.readFileSync(versionsPath, 'utf8'), releases, data), 'utf8')
  }
}

module.exports = {
  escapeHtml,
  prerenderIndexHtml,
  prerenderSecurityHtml,
  prerenderVersionsHtml,
  prerenderSite,
}
