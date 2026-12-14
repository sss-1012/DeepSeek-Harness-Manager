'use strict'
const { t } = require('../i18n')
// 插件服务:列表 / 启停(overrides)/ 卸载 / 安装
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { execDsh } = require('../dsh')
const { profileInfo } = require('../profiles')
const { disabledIds, setEnabled: setEnabledRaw } = require('../overrides')
const { isPluginLike } = require('./plugin-util')
const resolver = require('./resolver')
const npmSource = require('./sources/npm')
const { profilesDir } = require('../paths')

// 解析包目录:按 Node 自己的 node_modules 查找顺序(可跨过提升/符号链接),且不要求包导出 ./package.json。
function packageDirFromAnchor(anchor, name) {
  try {
    const searchPaths = createRequire(anchor).resolve.paths(name) || []
    for (const searchPath of searchPaths) {
      const dir = path.join(searchPath, name)
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    }
  } catch { /* dsh 未安装或包名非法:当作找不到 */ }
  return null
}

// 官方内置 bundle 住在全局 dsh 安装树的 node_modules 里(由安装清单 dependencies 声明),
// 不在 profile/node_modules 中;只查 profile 两个目录会把它们全判成「未安装」。
function dshInstallation() {
  try {
    const pkgDir = require('../compat').dshPkgDir()
    if (!pkgDir) return null
    const manifestPath = path.join(pkgDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    return { manifestPath, dependencies: manifest.dependencies || {} }
  } catch { return null }
}

function resolveInstalledPackage(profileDirPath, name) {
  // 与上游 resolveBundleDir 一致:安装树优先,内置 bundle 始终来自当前 dsh 安装。
  const install = dshInstallation()
  if (install && Object.prototype.hasOwnProperty.call(install.dependencies, name)) {
    const dir = packageDirFromAnchor(install.manifestPath, name)
    if (dir) return { dir, source: 'builtin' }
  }
  // 第三方/按需安装包:从 profile 的 package.json 解析(覆盖 profile 内与 profiles 共享目录的提升)。
  const fromProfile = packageDirFromAnchor(path.join(profileDirPath, 'package.json'), name)
  if (fromProfile) return { dir: fromProfile, source: 'profile' }
  // 兜底:profile 的 package.json 缺失/异常时仍按旧方式查两个显式目录。
  for (const dir of [path.join(profileDirPath, 'node_modules', name), path.join(profilesDir, 'node_modules', name)]) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return { dir, source: 'profile' }
  }
  return null
}

function pkgMeta(profileDirPath, name) {
  const resolved = resolveInstalledPackage(profileDirPath, name)
  if (!resolved) return { version: '?', description: '', hasDshBundle: false, installSource: 'missing' }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(resolved.dir, 'package.json'), 'utf8'))
    return {
      version: j.version || '?',
      description: j.description || '',
      hasDshBundle: Boolean(j.dsh?.bundle),
      installSource: resolved.source,
    }
  } catch {
    return { version: '?', description: '', hasDshBundle: false, installSource: 'missing' }
  }
}

// 列出 profile 的插件:bundles(可启停)+ 其他已安装的插件类依赖(信息展示)
function listPlugins(profile) {
  const info = profileInfo(profile)
  const disabled = disabledIds(profile)
  const bundles = (info.bundles || []).map((b) => {
    const meta = pkgMeta(info.dir, b)
    return {
      id: b,
      name: b,
      version: meta.version,
      description: meta.description,
      enabled: !disabled.includes(b),
      kind: 'bundle',
      installState: meta.version === '?' ? 'missing' : 'installed',
      installSource: meta.installSource,
      hasDshBundle: meta.hasDshBundle,
    }
  })
  const extraDeps = Object.entries(info.dependencies || {})
    .filter(([name]) => !(info.bundles || []).includes(name) && isPluginLike(name))
    .map(([name, ver]) => {
      const meta = pkgMeta(info.dir, name)
      return {
        id: name,
        name,
        version: ver,
        description: meta.description,
        enabled: false,
        kind: 'dependency',
        installState: 'installed',
        installSource: meta.installSource,
        hasDshBundle: meta.hasDshBundle,
      }
    })
  return { profile, plugins: [...bundles, ...extraDeps], disabledIds: disabled }
}

// 官方桌面端独占的 profile 不允许管理器改插件(与 src/status.js 的守卫一致)
function assertWritable(profile) {
  const info = profileInfo(profile)
  if (info.external) {
    const err = new Error(info.externalReason)
    err.external = true
    throw err
  }
}

function setEnabled(profile, id, enabled) {
  assertWritable(profile)
  return setEnabledRaw(profile, id, enabled)
}

async function uninstall(profile, pkg) {
  assertWritable(profile)
  const info = profileInfo(profile)
  if (pkgMeta(info.dir, pkg).installSource === 'builtin') {
    return { ok: false, code: -1, stdout: '', stderr: '', error: t("{0} 是随 DSH 安装提供的官方内置插件,不能单独卸载;请在列表中启用或禁用。", pkg) }
  }
  return execDsh(['plugin', '--profile', profile, 'remove', pkg], { cwd: info.dir, timeout: 180000 })
}

async function installSpec(profile, spec) {
  assertWritable(profile)
  return execDsh(['plugin', '--profile', profile, 'add', spec], { cwd: profileInfo(profile).dir, timeout: 300000 })
}

// 更新插件到最新版本(pnpm update --latest)
async function update(profile, pkg) {
  assertWritable(profile)
  const info = profileInfo(profile)
  if (pkgMeta(info.dir, pkg).installSource === 'builtin') {
    return { ok: false, code: -1, stdout: '', stderr: '', error: t("{0} 是随 DSH 安装提供的官方内置插件,请随 DSH 一起更新,不能单独更新。", pkg) }
  }
  return execDsh(['plugin', '--profile', profile, 'update', pkg, '--latest'], { cwd: info.dir, timeout: 300000 })
}

// 解析插件详情页(优先 GitHub 仓库地址)
async function resolveDetailUrl(pkg) {
  try {
    const j = await npmSource.getPackageJson(pkg)
    const repo = j.repository?.url || ''
    if (/github\.com/.test(repo)) return repo.replace(/^git\+/, '').replace(/\.git$/, '')
    if (/^https?:\/\//.test(repo)) return repo
    if (j.homepage && /^https?:\/\//.test(j.homepage)) return j.homepage
    return null
  } catch { return null }
}

async function installWithDeps(profile, spec, { withDeps = true, onLog } = {}) {
  const logs = []
  const run = async (label, fn) => {
    const r = await fn()
    const text = `[${label}] ${r.stdout || ''}${r.stderr ? '\n[stderr] ' + r.stderr : ''}`.trim()
    if (text) { logs.push(text); onLog?.(text) }
    if (!r.ok) throw new Error(`${label} ${t("失败")}:${r.stderr || r.error || r.stdout || ''}`.slice(0, 800))
    return r
  }
  let deps = []
  if (withDeps) {
    try { deps = await resolver.resolveDeps(spec) } catch { deps = [] }
  }
  await run(`${t("安装")} ${spec}`, () => installSpec(profile, spec))
  for (const d of deps) {
    try { await run(`${t("依赖")} ${d.name}`, () => installSpec(profile, d.name)) } catch (e) { logs.push(`${t("依赖")} ${d.name} ${t("安装失败")}(${t("已跳过")}): ${e.message}`) }
  }
  return { ok: true, logs, deps }
}

module.exports = { listPlugins, uninstall, installSpec, installWithDeps, update, resolveDetailUrl, setEnabled, pkgMeta }
