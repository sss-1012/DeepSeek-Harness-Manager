'use strict'
// 组装 GitHub Pages 产物:复制静态站,并把最新稳定版 Release 的清单快照放到同源路径。
// 清单不是手写文件；它必须来自 GitHub Release Asset 且通过页面同一套交叉校验。
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { prerenderSite } = require('./prerender-site')

const ROOT = path.resolve(__dirname, '..')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

async function fetchWithTimeout(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) })
  return res
}

async function main() {
  const data = await import(pathToFileURL(path.join(ROOT, 'site', 'release-data.mjs')).href)
  const repo = process.env.GITHUB_REPOSITORY || data.REPO
  const source = path.resolve(arg('source', path.join(ROOT, 'site')))
  const out = path.resolve(arg('out', path.join(ROOT, '_site')))
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  const headers = { 'User-Agent': 'deepseek-harness-manager-download-center', Accept: 'application/vnd.github+json' }
  if (token) headers.Authorization = `Bearer ${token}`

  if (!fs.existsSync(path.join(source, 'index.html'))) throw new Error(`静态站源码缺失: ${source}`)

  const api = `https://api.github.com/repos/${repo}/releases?per_page=30`
  const res = await fetchWithTimeout(api, { headers })
  if (!res.ok) throw new Error(`GitHub Releases API HTTP ${res.status}`)
  const releases = data.parseStableReleases(await res.json())
  if (!releases.length) throw new Error('没有已发布的正式稳定版')
  const latest = releases[0]
  const manifestAsset = data.findManifestAsset(latest)
  if (!manifestAsset) throw new Error(`最新稳定版 ${latest.tagName} 的 Release 里没有 ${data.MANIFEST_NAME}`)
  if (!manifestAsset.apiUrl) throw new Error(`Release 资产没有可用的 API 地址: ${data.MANIFEST_NAME}`)

  const manifestHeaders = { 'User-Agent': headers['User-Agent'], Accept: 'application/octet-stream' }
  if (token) manifestHeaders.Authorization = `Bearer ${token}`
  const mres = await fetchWithTimeout(manifestAsset.apiUrl, { headers: manifestHeaders, redirect: 'follow' })
  if (!mres.ok) throw new Error(`下载 ${data.MANIFEST_NAME} 失败: HTTP ${mres.status}`)
  const raw = await mres.json()
  const manifest = data.validateManifest(raw, latest)
  const snapshot = data.buildSnapshot(releases, new Date().toISOString())

  fs.rmSync(out, { recursive: true, force: true })
  fs.cpSync(source, out, { recursive: true })
  fs.writeFileSync(path.join(out, data.MANIFEST_NAME), `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  fs.writeFileSync(path.join(out, data.SNAPSHOT_NAME), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  prerenderSite(out, releases, manifest, data)
  console.log(`site built: ${out}`)
  console.log(`  latest stable: ${latest.tagName} (${latest.publishedAt})`)
  for (const [kind, a] of Object.entries(manifest.assets)) {
    console.log(`  ${kind}: ${a.name} · ${a.size} bytes · ${a.sha256.slice(0, 12)}…`)
  }
  console.log(`  manifest snapshot: ${path.join(out, data.MANIFEST_NAME)}`)
  console.log(`  releases snapshot: ${path.join(out, data.SNAPSHOT_NAME)} (${snapshot.releases.length} stable releases)`)
}

main().catch((e) => {
  console.error(`build-site failed: ${e.message}`)
  process.exit(1)
})
