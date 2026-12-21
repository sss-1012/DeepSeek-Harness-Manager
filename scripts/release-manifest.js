'use strict'
// 从实际构建产物生成 GitHub Release 的 release-manifest.json。
// 发布流程里必须在 `gh release create` 之前运行:任何一步失败都不应创建 Release。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const SCHEMA = 1
const PRODUCT = 'DeepSeekHarnessManager'
const CHANNEL = 'stable'
const DEFAULT_REPO = 'sss-1012/DeepSeek-Harness-Manager'
const KINDS = ['setup', 'portable']
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA256_RE = /^[0-9a-f]{64}$/

function assetName(version, kind) {
  return `DeepSeek-Harness-Manager-${version}-${kind}.exe`
}

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`无法识别的参数: ${arg}`)
    const key = arg.slice(2)
    if (!['dir', 'out', 'tag', 'repo', 'published-at', 'package'].includes(key)) {
      throw new Error(`未知选项: ${arg}`)
    }
    const value = argv[++i]
    if (!value || value.startsWith('--')) throw new Error(`选项缺少值: ${arg}`)
    opts[key] = value
  }
  return opts
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    let size = 0
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => { size += chunk.length; hash.update(chunk) })
    stream.on('error', reject)
    stream.on('end', () => resolve({ size, sha256: hash.digest('hex') }))
  })
}

function readVersion(packagePath) {
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch (e) {
    throw new Error(`无法读取 package.json: ${e.message}`)
  }
  if (!pkg || typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error('package.json 缺少 version')
  }
  return pkg.version.trim()
}

function releaseAssetUrl(repo, tag, name) {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
}

async function buildManifest(options) {
  const {
    dir = path.resolve(__dirname, '..', 'dist'),
    packagePath = path.resolve(__dirname, '..', 'package.json'),
    repo = process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
    tag,
    publishedAt = new Date().toISOString(),
  } = options || {}

  if (!REPO_RE.test(repo)) throw new Error(`无效的仓库名: ${repo}`)
  const version = readVersion(packagePath)
  const expectedTag = `v${version}`
  if (!tag) throw new Error('缺少 Release tag(例如 v0.4.8)')
  if (tag !== expectedTag) {
    throw new Error(`tag ${tag} 与 package.json 版本 ${version} 不一致(期望 ${expectedTag})`)
  }
  const when = new Date(publishedAt)
  if (!publishedAt || Number.isNaN(when.getTime())) throw new Error(`无效的发布时间: ${publishedAt}`)

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`构建产物目录不存在: ${dir}`)
  }

  const assets = {}
  for (const kind of KINDS) {
    const name = assetName(version, kind)
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) continue
    const stat = fs.statSync(file)
    if (!stat.isFile()) throw new Error(`${name} 不是普通文件`)
    if (stat.size <= 0) throw new Error(`${name} 是空文件`)
    const digest = await sha256File(file)
    if (digest.size !== stat.size || digest.size <= 0) {
      throw new Error(`${name} 读取大小(${digest.size})与文件大小(${stat.size})不一致`)
    }
    assets[kind] = {
      name,
      size: digest.size,
      sha256: digest.sha256,
      url: releaseAssetUrl(repo, tag, name),
    }
  }

  if (!Object.keys(assets).length) {
    throw new Error(`未找到 ${version} 的实际安装包(期望 ${KINDS.map((k) => assetName(version, k)).join(' 或 ')})`)
  }

  return {
    schema: SCHEMA,
    product: PRODUCT,
    version,
    channel: CHANNEL,
    publishedAt: when.toISOString(),
    assets,
    releaseNotes: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
  }
}

function validateManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('清单不是对象')
  if (manifest.schema !== SCHEMA) throw new Error(`不支持的 schema: ${manifest.schema}`)
  if (manifest.product !== PRODUCT) throw new Error(`product 应为 ${PRODUCT}`)
  if (manifest.channel !== CHANNEL) throw new Error(`channel 应为 ${CHANNEL}`)
  if (typeof manifest.version !== 'string' || !manifest.version) throw new Error('清单缺少 version')
  if (typeof manifest.publishedAt !== 'string' || Number.isNaN(new Date(manifest.publishedAt).getTime())) {
    throw new Error('清单 publishedAt 无效')
  }
  if (typeof manifest.releaseNotes !== 'string' || !/^https:\/\/github\.com\//.test(manifest.releaseNotes)) {
    throw new Error('清单 releaseNotes 无效')
  }
  if (!manifest.assets || typeof manifest.assets !== 'object' || Array.isArray(manifest.assets)) {
    throw new Error('清单缺少 assets')
  }
  for (const kind of Object.keys(manifest.assets)) {
    if (!KINDS.includes(kind)) throw new Error(`未知资产类型: ${kind}`)
    const a = manifest.assets[kind]
    if (!a || typeof a !== 'object') throw new Error(`资产 ${kind} 无效`)
    if (typeof a.name !== 'string' || !a.name) throw new Error(`资产 ${kind} 缺少 name`)
    if (!Number.isSafeInteger(a.size) || a.size <= 0) throw new Error(`资产 ${kind} size 无效`)
    if (typeof a.sha256 !== 'string' || !SHA256_RE.test(a.sha256)) throw new Error(`资产 ${kind} sha256 无效`)
    if (typeof a.url !== 'string' || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(a.url)) {
      throw new Error(`资产 ${kind} url 无效`)
    }
  }
}

async function writeManifestAtomic(manifest, out) {
  validateManifestShape(manifest)
  const dir = path.dirname(out)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${out}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, out)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略清理失败 */ }
    throw e
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const dir = opts.dir ? path.resolve(opts.dir) : path.resolve(__dirname, '..', 'dist')
  const out = opts.out ? path.resolve(opts.out) : path.join(dir, 'release-manifest.json')
  const manifest = await buildManifest({
    dir,
    out,
    packagePath: opts.package ? path.resolve(opts.package) : undefined,
    repo: opts.repo || process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
    tag: opts.tag || process.env.GITHUB_REF_NAME,
    publishedAt: opts['published-at'],
  })
  await writeManifestAtomic(manifest, out)
  console.log(`release-manifest.json: ${out}`)
  console.log(`  ${manifest.product} v${manifest.version} · ${manifest.channel} · ${manifest.publishedAt}`)
  for (const [kind, a] of Object.entries(manifest.assets)) {
    console.log(`  ${kind}: ${a.name} (${a.size} bytes) sha256=${a.sha256}`)
  }
}

module.exports = { PRODUCT, CHANNEL, SCHEMA, KINDS, assetName, buildManifest, parseArgs, sha256File, validateManifestShape, writeManifestAtomic }

if (require.main === module) {
  main().catch((e) => {
    console.error(`release-manifest 生成失败: ${e.message}`)
    process.exit(1)
  })
}
