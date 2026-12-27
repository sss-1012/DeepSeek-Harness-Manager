'use strict'
const { t } = require('./i18n')
// 插件解析兼容性(重做版)
//
// 背景:dsh 从「全局 loader 位置」解析 profile 的 bundle 插件。全局 dsh 被 npm 更新(或更新失败留下
// 半更新状态)时,我们此前在全局 node_modules 里建的目录联接会被删掉或变成断链,于是 profile 启动时报
//   failed to import loader entry <name>: Cannot find package '<name>' imported from …cordis-plugin-loader…
//
// 与旧版的区别(旧版只做一次 require.resolve,loader 不存在时还会谎报 OK):
//   1. 逐 bundle 分档:可解析 / 仅 profile 内 / 联接断链 / 包不存在,并给出各自结论
//   2. 真加载探测:在独立 node 子进程里 import 入口,抓"能解析但加载失败"(依赖缺失/原生模块损坏)
//   3. 修复后立即复验,并在结果里带上每次复验结论
//   4. 跳过官方桌面端独占的 profile(CLI 不得修改它)
//   5. 全局 dsh 安装完整性自检(半更新状态下,插件级修复救不了,必须重装 CLI)
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { execFile } = require('node:child_process')
const yaml = require('js-yaml')
const semver = require('semver')
const { dshBin, execDsh } = require('./dsh')
const { profileInfo, listProfiles } = require('./profiles')
const { profilesDir, dshHome } = require('./paths')
const log = require('./log')

// 读取 cordis.patch.yml 时需要认识 dsh 的 `!!js` 标量;解析结果只用于检查引用,
// 真正改写时按原始行块删除(保留用户其余排版与注释),不会把 JS 表达式 dump 丢。
const JS_TAG_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (d) => String(d) }),
])
const PACKAGE_REF = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._\/-]+)?$/i

// t() 在中文模式只返回原文、不做占位符插值;这里统一在两种语言下都填入参数
function formatMessage(source, ...args) {
  let out = t(source)
  for (let i = 0; i < args.length; i++) out = out.split(`{${i}}`).join(String(args[i]))
  return out
}

function parsePatchText(text) {
  const value = yaml.load(String(text || ''), { schema: JS_TAG_SCHEMA })
  if (value == null) return []
  if (!Array.isArray(value)) throw new Error(t("顶层不是数组"))
  return value
}

function packageRoot(name) {
  const s = String(name || '')
  if (!s.startsWith('@')) return s.split('/')[0]
  const parts = s.split('/')
  return parts.slice(0, 2).join('/')
}

function packageDirFromAnchor(anchor, name) {
  const root = packageRoot(name)
  if (!root) return null
  try {
    for (const searchPath of createRequire(anchor).resolve.paths(root) || []) {
      const dir = path.join(searchPath, root)
      if (hasPackageJson(dir)) return dir
    }
  } catch { /* 包名非法/锚点不存在 */ }
  return null
}

// 与 loader / profile 的真实解析链一致:先全局安装树(官方内置),再 profile 自己的 node_modules
function installedPackageDir(profileDir, name) {
  const anchors = []
  try {
    const base = loaderBase()
    if (base && fs.existsSync(base)) anchors.push(base)
  } catch { /* ignore */ }
  anchors.push(path.join(profileDir, 'package.json'))
  for (const a of anchors) {
    const dir = packageDirFromAnchor(a, name)
    if (dir) return dir
  }
  const root = packageRoot(name)
  for (const base of [path.join(profileDir, 'node_modules'), path.join(profilesDir, 'node_modules')]) {
    const dir = path.join(base, root)
    if (hasPackageJson(dir)) return dir
  }
  return null
}

function packageAvailable(name, profileDir) {
  return Boolean(installedPackageDir(profileDir, name))
}

function isPathRef(ref) {
  return /^[A-Za-z]:[\\/]/.test(ref) || ref.startsWith('.') || ref.startsWith('/') || ref.startsWith('\\')
    || ref.includes('\\') || /\.(?:[cm]?[jt]sx?|json)$/i.test(ref)
}

// 一个 patch 条目引用的插件名:顶层 name / insert[].name / config.plugins[] 递归(含 cordis:group)
function collectPluginList(list, out) {
  for (const item of list || []) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.name === 'string') out.push(item.name.trim())
    if (Array.isArray(item.config)) collectPluginList(item.config, out)
    else if (item.config && typeof item.config === 'object' && Array.isArray(item.config.plugins)) collectPluginList(item.config.plugins, out)
  }
}

function pluginRefsFromEntry(entry) {
  const out = []
  if (!entry || typeof entry !== 'object') return out
  if (typeof entry.name === 'string') out.push(entry.name.trim())
  if (Array.isArray(entry.insert)) {
    for (const item of entry.insert) if (item && typeof item.name === 'string') out.push(item.name.trim())
  }
  if (entry.config && typeof entry.config === 'object' && Array.isArray(entry.config.plugins)) collectPluginList(entry.config.plugins, out)
  if (Array.isArray(entry.config)) collectPluginList(entry.config, out)
  return out
}

function refAvailable(ref, profileDir) {
  const name = String(ref || '').trim()
  if (!name || /^cordis:/i.test(name) || name.startsWith('!')) return true
  if (isPathRef(name)) {
    const p = path.isAbsolute(name) ? name : path.resolve(profileDir, name)
    return fs.existsSync(p)
  }
  if (!PACKAGE_REF.test(name)) return true
  return packageAvailable(name, profileDir)
}

// profile 自己的 cordis.patch.yml:只检查“引用的插件/路径在当前 dsh 安装里还存不存在”。
// 事故样本:0.4.0 移除了 workflow-ptc/tool-workflow,但旧的 preset-standard 整行覆盖仍引用它们,
// 导致所有会话实例化失败。静态检查不启动 dsh,可在启动预检里直接跑。
function checkProfilePatch(profile, { info = null } = {}) {
  const prof = info || profileInfo(profile)
  const file = path.join(prof.dir, 'cordis.patch.yml')
  const out = { file, exists: fs.existsSync(file), ok: true, items: [], entries: [], parseError: null }
  if (!out.exists) return out
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    out.ok = false
    out.parseError = e.message
    out.items.push({ name: 'cordis.patch.yml', kind: 'patch', state: 'patch-invalid', severity: 'error', detail: `${t("读不到 cordis.patch.yml")}: ${e.message}` })
    return out
  }
  let entries
  try { entries = parsePatchText(text) } catch (e) {
    out.ok = false
    out.parseError = e.message
    out.items.push({ name: 'cordis.patch.yml', kind: 'patch', state: 'patch-invalid', severity: 'error', detail: `${t("cordis.patch.yml 解析失败")}: ${e.message}` })
    return out
  }
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    const id = typeof entry.id === 'string' ? entry.id : (entry.insert ? `insert#${index + 1}` : `#${index + 1}`)
    const refs = [...new Set(pluginRefsFromEntry(entry))]
    const missing = refs.filter((ref) => !refAvailable(ref, prof.dir))
    if (!missing.length) return
    out.ok = false
    out.entries.push({ index, id, missing })
    out.items.push({
      name: `cordis.patch.yml#${id}`, kind: 'patch', state: 'stale-patch', severity: 'warn', repair: 'remove-patch-entry',
      entryId: id, entryIndex: index, missing,
      detail: `${t("cordis.patch.yml 的条目")}「${id}」${t("引用了当前 dsh 安装中找不到的插件")}: ${missing.join(', ')};${t("一键修复会移除这条过期覆盖并备份原文件")}`,
    })
  })
  out.ok = out.items.length === 0
  return out
}

// 解析 `dsh --profile X --dump-config` 的 stderr:版本闸门跳过 / patch 目标条目不存在
function parseDumpConfig(stderr, profileDir) {
  const result = { skipped: [], patchTargets: [] }
  const localPatch = path.resolve(profileDir, 'cordis.patch.yml').toLowerCase()
  for (const raw of String(stderr || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    let m = /^dsh: skipping profile bundle "([^"]+)": (.*)$/.exec(line)
    if (m) { result.skipped.push({ name: m[1], detail: m[2].slice(0, 500) }); continue }
    m = /patch: entry "([^"]+)" not found/.exec(line)
    if (m) {
      const bracket = /^dsh: \[([^\]]*)\]/.exec(line)
      const source = bracket ? bracket[1] : null
      let local = false
      if (source) {
        try {
          const resolved = path.resolve(source).toLowerCase()
          local = resolved === localPatch || (path.basename(resolved) === path.basename(localPatch) && path.dirname(resolved) === path.dirname(localPatch))
        } catch { local = false }
      }
      result.patchTargets.push({ entryId: m[1], source, local })
    }
  }
  return result
}

// 在独立 dsh 进程里真实组装 profile:能发现静态检查覆盖不到的运行期跳过/遗留 patch 目标
async function probeProfileRuntime(profile, { info = null, timeout = 60000 } = {}) {
  const prof = info || profileInfo(profile)
  if (prof.external) return { skipped: true, items: [], patchTargets: [], error: null }
  let r
  try { r = await execDsh(['--profile', profile, '--dump-config'], { timeout }) } catch (e) {
    return { skipped: false, items: [], patchTargets: [], error: e.message }
  }
  if (!r.ok) return { skipped: false, items: [], patchTargets: [], error: String(r.stderr || r.error || '').slice(0, 400) }
  const parsed = parseDumpConfig(r.stderr, prof.dir)
  const items = []
  for (const s of parsed.skipped) {
    items.push({
      name: s.name, kind: 'bundle', state: 'version-gated', severity: 'warn', repair: 'update-plugin-or-exempt',
      detail: `${t("启动组装时被版本闸门跳过")}: ${s.detail}`,
    })
  }
  for (const p of parsed.patchTargets) {
    if (p.local) {
      items.push({
        name: `cordis.patch.yml#${p.entryId}`, kind: 'patch', state: 'patch-target-missing', severity: 'warn', repair: 'remove-patch-entry', entryId: p.entryId,
        detail: `${t("patch 的目标条目")}「${p.entryId}」${t("在当前组合里已不存在(上游移除/改名);一键修复可清理这条过期覆盖")}`,
      })
    } else if (p.source) {
      items.push({
        name: `${p.source}#${p.entryId}`, kind: 'patch', state: 'patch-target-missing', severity: 'info',
        detail: `${t("第三方插件自带的 patch 指向不存在的条目")}「${p.entryId}」(${p.source});${t("不属于 profile 配置,管理器不会改动插件包")}`,
      })
    }
  }
  return { skipped: false, items, patchTargets: parsed.patchTargets, error: null }
}

// 按原始行块移除顶层 patch 条目:保留其他条目的注释/排版;失败返回 null 交给上层报错
function removeTopLevelEntries(text, indices) {
  const lines = String(text).split(/\r?\n/)
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n'
  const starts = []
  lines.forEach((line, i) => { if (/^-(?:\s|$)/.test(line)) starts.push(i) })
  const expected = parsePatchText(text).length
  if (starts.length !== expected) return null
  const remove = new Set()
  for (const index of indices) {
    if (index < 0 || index >= starts.length || remove.has(starts[index])) continue
    const start = starts[index]
    let end = index + 1 < starts.length ? starts[index + 1] : lines.length
    // 把下一条目之前紧挨着的注释/空行留给下一条目,不跟着被删
    while (end > start + 1 && (lines[end - 1].trim() === '' || /^\s*#/.test(lines[end - 1]))) end--
    for (let i = start; i < end; i++) remove.add(i)
  }
  const kept = lines.filter((_, i) => !remove.has(i))
  if (kept.every((l) => l.trim() === '' || /^\s*#/.test(l))) return `[]${eol}`
  return kept.join(eol)
}

// 删除 profile cordis.patch.yml 里过期/失效的条目(先备份,改完重新解析确认)
async function removeStalePatchEntries(profile, { info = null, entryIds = null, onLog = null } = {}) {
  const prof = info || profileInfo(profile)
  if (prof.external) return { profile, ok: true, skipped: true, results: [], removed: [] }
  const file = path.join(prof.dir, 'cordis.patch.yml')
  const out = { profile, ok: true, results: [], removed: [] }
  if (!fs.existsSync(file)) return out
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    return { profile, ok: false, results: [{ pkg: 'cordis.patch.yml', status: 'patch-remove-failed', error: `${t("读取失败")}: ${e.message}` }], removed: [] }
  }
  let entries
  try { entries = parsePatchText(text) } catch (e) {
    return { profile, ok: false, results: [{ pkg: 'cordis.patch.yml', status: 'patch-remove-failed', error: `${t("解析失败")}: ${e.message}` }], removed: [] }
  }
  const staticCheck = checkProfilePatch(profile, { info: prof })
  // entryIds 给定 = 调用方已合并好要删的条目(静态过期 + 运行期目标失效);否则用静态检查结果
  const targetIds = new Set(entryIds == null ? staticCheck.entries.map((e) => e.id) : (entryIds || []).filter(Boolean))
  if (!targetIds.size) return out
  const flagged = []
  entries.forEach((entry, index) => {
    const id = entry && typeof entry.id === 'string' ? entry.id : (entry && entry.insert ? `insert#${index + 1}` : null)
    const fallbackId = entry && entry.insert ? `insert#${index + 1}` : `#${index + 1}`
    if ((id && targetIds.has(id)) || targetIds.has(fallbackId)) flagged.push({ index, id: id || fallbackId })
  })
  if (!flagged.length) return out

  const next = removeTopLevelEntries(text, flagged.map((f) => f.index))
  if (next == null) {
    return {
      profile, ok: false, removed: [],
      results: flagged.map((f) => ({ pkg: `cordis.patch.yml#${f.id}`, status: 'patch-remove-failed', error: t("无法安全定位顶层条目(文件不是块状列表)") })),
    }
  }
  let verifyEntries
  try { verifyEntries = parsePatchText(next) } catch (e) {
    return {
      profile, ok: false, removed: [],
      results: flagged.map((f) => ({ pkg: `cordis.patch.yml#${f.id}`, status: 'patch-remove-failed', error: `${t("改写后 YAML 不合法")}: ${e.message}` })),
    }
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = `${file}.bak-${stamp}-stale`
  try {
    fs.copyFileSync(file, backup)
    fs.writeFileSync(file, next)
  } catch (e) {
    return {
      profile, ok: false, removed: [], backup: fs.existsSync(backup) ? backup : null,
      results: flagged.map((f) => ({ pkg: `cordis.patch.yml#${f.id}`, status: 'patch-remove-failed', error: `${t("写入失败")}: ${e.message}` })),
    }
  }
  const remainingIds = new Set(verifyEntries.map((en, i) => (en && typeof en.id === 'string' ? en.id : (en && en.insert ? `insert#${i + 1}` : `#${i + 1}`))))
  for (const f of flagged) {
    const gone = !remainingIds.has(f.id) && !remainingIds.has(`#${f.index + 1}`)
    out.results.push({
      pkg: `cordis.patch.yml#${f.id}`, status: gone ? 'patch-removed' : 'patch-remove-failed', backup,
      detail: gone ? t("已移除过期覆盖条目(原文件已备份),重启该 profile 后生效") : t("改写后条目仍在"),
    })
    if (gone) out.removed.push(`cordis.patch.yml#${f.id}`)
    onLog?.(`[${t("兼容性")}] cordis.patch.yml#${f.id}: ${gone ? '已移除过期覆盖条目' : '移除后仍存在'}(${t("备份")} ${backup})`)
  }
  out.ok = out.results.every((r) => r.status === 'patch-removed')
  out.backup = backup
  return out
}

// ---- 版本闸门:与 dsh-app-boot 的 evaluatePluginCompatibility 同口径 ----
// 有 engines.dsh 就只看它;否则逐个检查 @deepseek-ai/dsh 与 @deepseek-ai/dsh-* 的 peer 范围。
function readCompatibilityExemptions(profileDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(profileDir, 'compatibility.json'), 'utf8'))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {}
  } catch { return {} }
}

function satisfiesDshRange(runtimeVersion, range) {
  try { return semver.satisfies(runtimeVersion, range, { includePrerelease: true }) } catch { return false }
}

function unmetPluginRequirements(manifest, runtimeVersion) {
  const unmet = {}
  const engines = manifest && manifest.engines && typeof manifest.engines === 'object' ? manifest.engines : null
  if (engines && Object.prototype.hasOwnProperty.call(engines, 'dsh')) {
    const range = engines.dsh
    if (typeof range !== 'string' || !satisfiesDshRange(runtimeVersion, range)) unmet['engines.dsh'] = String(range)
    return unmet
  }
  const peers = manifest && manifest.peerDependencies && typeof manifest.peerDependencies === 'object' ? manifest.peerDependencies : null
  if (!peers) return unmet
  for (const [name, rawRange] of Object.entries(peers)) {
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    if (typeof rawRange !== 'string') { unmet[name] = String(rawRange); continue }
    const ok = /^workspace:[\^~*]$/.test(rawRange) ? true : satisfiesDshRange(runtimeVersion, rawRange)
    if (!ok) unmet[name] = rawRange
  }
  return unmet
}

function evaluateVersionGate(profileDir, name, runtimeVersion) {
  const dir = installedPackageDir(profileDir, name)
  if (!dir) return { ok: true }
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) } catch { return { ok: true } }
  const requirements = unmetPluginRequirements(manifest, runtimeVersion)
  const failed = Object.keys(requirements).length > 0
  if (!failed) return { ok: true, dir, version: manifest.version || null }
  const version = manifest.version || null
  const exemptions = readCompatibilityExemptions(profileDir)
  const key = version ? `${name}@${version}` : null
  const granted = Boolean(key && Array.isArray(exemptions[key]) && exemptions[key].includes(runtimeVersion))
  return { ok: granted, dir, version, requirements, exempted: granted }
}

// 官方包在 registry 上是否真有「当前 dsh 版本」这一版:yes / no(上游已撤销) / unknown(离线、超时)。
// 只在 bundle 缺失且名字属于 @deepseek-ai/dsh 时才查,结果按 name@version 缓存(一个进程只查一次)。
const registryVerdicts = new Map()

async function registryHasVersion(name, version, { timeout = 8000 } = {}) {
  if (!version) return 'unknown'
  const key = `${name}@${version}`
  if (registryVerdicts.has(key)) return registryVerdicts.get(key)
  let verdict = 'unknown'
  try {
    const { execTool } = require('./tool')
    const r = await execTool('npm', ['view', `${name}@${version}`, 'version', '--json'], { timeout })
    const text = `${r.stdout || ''} ${r.stderr || ''}`
    if (r.ok && text.includes(version)) verdict = 'yes'
    else if (/E404|is not in this registry|No match found|not found/i.test(text)) verdict = 'no'
  } catch { /* 离线/超时:保持 unknown —— 不能据此下「上游已废弃」的结论 */ }
  registryVerdicts.set(key, verdict)
  return verdict
}

async function currentDshVersion() {
  try { return await require('./dsh').version() } catch { return null }
}

// dshBin: <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js
// 注意:必须从 bin 文件向上找到 **package.json 里 name 为 @deepseek-ai/dsh 的那一层**,
// 不能简单地 '..','..'(那样会停在 @deepseek-ai 作用域目录,导致 loaderBase() 永远不存在 →
// 兼容性检查直接返回「未找到 loader,跳过检查」并谎报 ok:true,这正是历史上"检查没起作用"的原因)。
function dshPkgDir() {
  let dir
  try { dir = path.dirname(dshBin()) } catch { return null }
  for (let i = 0; i < 5 && dir && dir !== path.dirname(dir); i++) {
    const pj = path.join(dir, 'package.json')
    if (fs.existsSync(pj)) {
      try {
        if (JSON.parse(fs.readFileSync(pj, 'utf8')).name === '@deepseek-ai/dsh') return dir
      } catch { /* ignore */ }
    }
    dir = path.dirname(dir)
  }
  return null
}

function globalNodeModules() {
  const pkg = dshPkgDir()
  return pkg ? path.resolve(pkg, '..', '..') : null
}

function loaderBase() {
  const pkg = dshPkgDir()
  return pkg ? path.join(pkg, 'node_modules', '@deepseek-ai', 'cordis-plugin-loader', 'lib', 'index.js') : null
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink() } catch { return false }
}

function linkTarget(p) {
  try { return fs.readlinkSync(p) } catch { return null }
}

function hasPackageJson(dir) {
  try { return fs.existsSync(path.join(dir, 'package.json')) } catch { return false }
}

// 全局 node_modules 里该名字的状态:missing | link-ok | link-dangling | dir(真实目录)
function globalEntryState(name) {
  const globalNM = globalNodeModules()
  if (!globalNM) return { state: 'unknown' }
  const p = path.join(globalNM, name)
  if (!fs.existsSync(p) && !isLink(p)) return { state: 'missing', path: p }
  if (isLink(p)) {
    const target = linkTarget(p)
    const ok = target && fs.existsSync(target) && hasPackageJson(target)
    return { state: ok ? 'link-ok' : 'link-dangling', path: p, target }
  }
  return { state: hasPackageJson(p) ? 'dir' : 'dir-invalid', path: p }
}

// 真加载探测:独立 node 子进程 import 入口(cwd 取 loader 所在目录,与 loader 的解析链一致)
function probeImport(spec, { timeoutMs = 20000 } = {}) {
  const base = loaderBase()
  if (!base || !fs.existsSync(base)) return Promise.resolve({ ok: false, error: t("未找到 loader,跳过加载探测") })
  const { realNodeExe } = require('./tool')
  const exe = realNodeExe() || process.execPath
  const code = `import(${JSON.stringify(spec)}).then(() => process.exit(0), (e) => { console.error(String((e && (e.stack || e.message)) || e)); process.exit(3) })`
  return new Promise((resolve) => {
    execFile(exe, ['--input-type=module', '-e', code], {
      cwd: path.dirname(base), windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024,
    }, (err, _stdout, stderr) => {
      if (!err) return resolve({ ok: true })
      const text = String(stderr || (err && err.message) || '').trim()
      resolve({ ok: false, error: text.split('\n').slice(0, 4).join(' ').slice(0, 400) })
    })
  })
}

// 解析一个 bundle:给出分档结论
async function checkBundle(profile, name, { deep = true, info = null, registryProbe = null, dshVersion = undefined } = {}) {
  const prof = info || profileInfo(profile)
  const base = loaderBase()
  const item = { name, state: 'unknown', detail: '', resolvedFrom: null, target: null, loadError: null }

  if (!base || !fs.existsSync(base)) {
    item.state = 'loader-missing'
    item.detail = t("未找到 dsh 的 cordis-plugin-loader(全局 dsh 安装可能损坏)")
    return item
  }
  let req = null
  try { req = createRequire(base) } catch (e) {
    item.state = 'loader-missing'
    item.detail = `loader ${t("无法加载")}: ${e.message}`
    return item
  }

  let entry = null
  try { entry = req.resolve(name) } catch { /* 下面分档 */ }
  if (entry) {
    item.state = 'ok'
    item.resolvedFrom = entry
    if (deep) {
      const probe = await probeImport(name)
      if (!probe.ok) {
        item.state = 'load-failed'
        item.loadError = probe.error
        item.detail = `${t("可解析但加载失败")}:${probe.error}`
        return item
      }
    }
    item.detail = t("从 loader 可解析")
    // 0.4.0 起 dsh 启动时按 engines.dsh / dsh-* peer 做版本闸门:能解析但要求不满足的包会被静默跳过
    const version = dshVersion === undefined ? await currentDshVersion() : dshVersion
    if (version) {
      const gate = evaluateVersionGate(prof.dir, name, version)
      if (!gate.ok) return markVersionGated(item, name, version, gate, profile)
    }
    return item
  }

  const g = globalEntryState(name)
  if (g.state === 'link-dangling') {
    item.state = 'link-dangling'
    item.linkTarget = g.target || null
    item.detail = `${t("全局")} node_modules ${t("里的联接已断链")}${g.target ? `(目标不存在:${g.target})` : ''}`
  }
  const candidates = [
    path.join(prof.dir, 'node_modules', name),
    path.join(profilesDir, 'node_modules', name),
  ]
  const src = candidates.find((c) => hasPackageJson(c))
  if (src) {
    // 修复目标是磁盘上真实存在的包目录;断链的旧目标只用于报告
    item.target = src
    if (item.state === 'unknown') {
      item.state = 'profile-only'
      item.detail = `${t("只在")} ${path.relative(prof.dir, src).startsWith('..') ? 'profiles 共享目录' : 'profile 内'}${t("存在")},${t("需在全局")} node_modules ${t("建联接")}`
    } else {
      item.detail += `;${t("可用的包体在")} ${src}`
    }
    const version = dshVersion === undefined ? await currentDshVersion() : dshVersion
    if (version) {
      const gate = evaluateVersionGate(prof.dir, name, version)
      if (!gate.ok) return markVersionGated(item, name, version, gate, profile)
    }
    return item
  }
  if (item.state === 'unknown') {
    item.state = 'missing'
    item.detail = g.state === 'dir-invalid'
      ? `${t("全局")} node_modules ${t("里有同名目录但缺少")} package.json:${g.path}`
      : t("profile 与全局目录都找不到这个包,需要先安装该插件")
    item.target = g.path || null
  }

  // 官方 bundle 的缺失要分两种,给的结论完全相反(2026-11 实测 dsh 0.2.2-rc.5):
  //   registry 上有当前版本 → 安装树不完整,该重装 CLI;
  //   registry 上没有当前版本 → 上游把这个 bundle 撤销/并进别的包了,该从 profile 的 bundles 删掉。
  // 旧版一律报「需先安装该插件」,而那件事根本做不到(最后一个发布版本早于当前 dsh)。
  if (item.state === 'missing' && /^@deepseek-ai\/dsh/.test(name)) {
    const version = await currentDshVersion()
    const verdict = await (registryProbe || registryHasVersion)(name, version)
    item.registry = verdict
    item.dshVersion = version
    if (verdict === 'no') {
      item.state = 'retired-bundle'
      item.repair = 'remove-bundle'
      item.detail = `${t("官方")} dsh ${version || '(当前版本)'} ${t("已不再提供这个")} bundle(${t("上游移除或并入其它包")}),registry ${t("上也没有该版本的发布")};${t("应当从")} profile ${t("的")} dsh.profile.bundles ${t("里删掉这一条")},${t("而不是安装它")}`
    } else if (verdict === 'yes') {
      item.repair = 'reinstall-dsh'
      item.detail = `registry ${t("上有")} ${name}@${version},${t("但本地安装树里没有")}:${t("全局")} dsh ${t("安装不完整")},${t("建议重装")} CLI`
    } else {
      item.detail += t("(未能联网核对 registry;确认「上游已移除」请在有网环境下重试)")
    }
  }
  return item
}

function markVersionGated(item, name, version, gate, profile) {
  item.state = 'version-gated'
  item.severity = 'warn'
  item.repair = 'update-plugin-or-exempt'
  item.versionGated = { version: gate.version || null, requirements: gate.requirements || {}, dshVersion: version }
  const pkgSpec = gate.version ? `${name}@${gate.version}` : name
  item.detail = `${t("当前 dsh")} ${version} ${t("不满足该插件的版本要求")}: ${JSON.stringify(gate.requirements || {})};${t("启动组装时会被跳过(0.4.0 起的版本闸门)。请先更新插件到兼容版本;确认风险后也可在终端执行")} dsh plugin --profile ${profile} allow-version ${pkgSpec} --dsh-version ${version} --accept-risk ${t("放行此精确版本")}`
  return item
}

async function checkBundles(profile, { deep = true, registryProbe = null } = {}) {
  const info = profileInfo(profile)
  if (info.external) {
    return {
      profile, ok: true, skipped: true, external: true, reason: info.externalReason,
      items: [], bad: [], detail: t("官方桌面端独占,跳过检查"),
    }
  }
  const items = []
  const dshVersion = await currentDshVersion()
  for (const b of info.bundles || []) items.push(await checkBundle(profile, b, { deep, info, registryProbe, dshVersion }))
  // profile 的 cordis.patch.yml:静态检查过期覆盖引用(不启动 dsh)
  const patch = checkProfilePatch(profile, { info })
  const patchItems = patch.items.map((it) => ({ ...it, profile }))
  items.push(...patchItems)
  // 常见情况下静态检查就通过;只有发现可疑 patch 或深度检查时才真实跑 --dump-config。
  // 运行期结果决定:可疑覆盖的目标条目是否还存在(存在=会启动失败;不存在=只是无害遗留)。
  const staleCandidates = patchItems.filter((it) => it.state === 'stale-patch')
  if (deep || staleCandidates.length) {
    const runtime = await probeProfileRuntime(profile, { info })
    const localTargets = new Set((runtime.patchTargets || []).filter((p) => p.local).map((p) => p.entryId))
    for (const it of staleCandidates) {
      if (localTargets.has(it.entryId)) {
        it.state = 'patch-target-missing'
        it.detail = `${t("patch 的目标条目")}「${it.entryId}」${t("在当前组合里已不存在,该覆盖已被 dsh 忽略;一键修复可清理这条过期配置(引用的")} ${it.missing.join(', ')} ${t("也已找不到)")}`
      } else {
        it.state = 'stale-patch'
        it.detail = `${it.detail};${runtime.error ? `${t("运行期组装探测失败")}: ${runtime.error}` : t("该覆盖会生效,但引用的插件找不到,启动会失败;一键修复会移除这条过期覆盖并备份原文件")}`
      }
    }
    for (const it of runtime.items || []) {
      if (it.state === 'version-gated') {
        const existing = items.find((x) => x.name === it.name && x.state === 'version-gated')
        if (existing) continue
        const bundleItem = items.find((x) => x.name === it.name && x.kind !== 'patch' && x.state !== 'missing' && x.state !== 'retired-bundle')
        if (bundleItem) {
          Object.assign(bundleItem, { state: 'version-gated', severity: 'warn', repair: 'update-plugin-or-exempt', detail: it.detail })
          continue
        }
      }
      if (it.kind === 'patch' && items.some((x) => x.entryId === it.entryId && x.state === 'patch-target-missing')) continue
      items.push({ ...it, profile })
    }
  }
  // 分档结论:
  //   error = 真的会启动失败(联接断链 / 包不存在 / 加载失败 / loader 缺失)
  //   warn  = 不阻止启动但功能会被版本闸门跳过 / 遗留 patch 目标不存在
  //   info  = 仅 profile 内 —— dsh 0.2.x/0.3.x 都能直接解析(实测:web profile 有 4 个这样的插件且运行正常),
  //           所以不算失败;旧版 dsh 可能需要联接,修复按钮仍可手动建。
  const SEVERITY = {
    ok: 'ok', 'profile-only': 'info', 'link-dangling': 'error', 'retired-bundle': 'error', missing: 'error',
    'load-failed': 'error', 'loader-missing': 'error', unknown: 'error',
    'version-gated': 'warn', 'stale-patch': 'error', 'patch-invalid': 'error', 'patch-target-missing': 'warn',
  }
  for (const i of items) i.severity = SEVERITY[i.state] || 'error'
  const bad = items.filter((i) => i.severity === 'error')
  const warnItems = items.filter((i) => i.severity === 'warn')
  const infoItems = items.filter((i) => i.severity === 'info')
  return {
    profile,
    ok: bad.length === 0,
    items,
    bad: bad.map((i) => i.name),
    badItems: bad,
    warnItems,
    infoItems,
    patch: { ok: patch.ok, file: patch.file, parseError: patch.parseError, entries: patch.entries },
    needsReinstallDsh: items.some((i) => i.state === 'loader-missing'),
  }
}

// 全局 dsh 安装完整性:半更新状态下,插件级修复救不了
async function checkGlobalDsh() {
  const base = loaderBase()
  const pkg = dshPkgDir()
  const problems = []
  const warnings = []
  let version = null
  let cliError = null
  try {
    const { version: v } = require('./dsh')
    version = await v()
  } catch (e) { cliError = e.message }
  if (!pkg || !fs.existsSync(path.join(pkg, 'package.json'))) problems.push(t("未找到全局 @deepseek-ai/dsh 安装目录"))
  if (!base || !fs.existsSync(base)) problems.push(t("缺少 cordis-plugin-loader(loader)"))
  // 版本读不出来可能是“真损坏”,也可能只是子进程被拦/临时忙碌 —— 只在安装目录也缺失时才当错误
  if (!version) {
    const line = `dsh CLI ${t("版本未能读取")}${cliError ? `:${cliError}` : ''}`
    if (problems.length) problems.push(line); else warnings.push(line)
  }
  // bin.js 与 loader 同处一个安装树:用它们的 mtime 粗判"更新是否被中途打断"
  let partial = false
  try {
    const binM = fs.statSync(dshBin()).mtimeMs
    const loaderM = fs.statSync(base).mtimeMs
    partial = Math.abs(binM - loaderM) > 24 * 60 * 60 * 1000
  } catch { /* ignore */ }
  if (partial) problems.push(t("安装树内文件时间差异常(上次更新可能被中途打断,建议重装 dsh CLI)"))
  return {
    ok: problems.length === 0,
    version,
    dshDir: pkg,
    loader: base,
    globalNodeModules: globalNodeModules(),
    problems,
    warnings,
  }
}

// 修复:为"仅 profile 内/断链"的 bundle 在全局 node_modules 建/重建目录联接,并立即复验
async function fixBundles(profile, { deep = true, onLog, registryProbe = null } = {}) {
  const info = profileInfo(profile)
  if (info.external) return { profile, ok: true, skipped: true, results: [], reason: info.externalReason }
  const globalNM = globalNodeModules()
  if (!globalNM) return { profile, ok: false, results: [{ pkg: '*', status: 'failed', error: t("未找到全局 node_modules") }] }
  const results = []
  for (const b of info.bundles || []) {
    const before = await checkBundle(profile, b, { deep: false, info, registryProbe })
    if (before.state === 'ok') { results.push({ pkg: b, status: 'ok', detail: t("无需修复") }); continue }
    // 仅 profile 内:检查结果本身就说「无需处理」,这里必须真的不动它 ——
    // 旧版会为这 11 个健康插件往全局 node_modules 里建联接,而全局 dsh 一更新这些联接就断,
    // 等于亲手制造下一轮故障。
    // 版本闸门跳过的插件:建联接没有意义,也不该被当成故障去改 profile
    if (before.state === 'version-gated') {
      results.push({ pkg: b, status: 'skipped-version-gated', verify: 'version-gated', detail: before.detail })
      onLog?.(`[${t("兼容性")}] ${b}: ${before.detail}`)
      continue
    }
    if (before.state === 'profile-only') {
      results.push({ pkg: b, status: 'skipped-optional', detail: t("仅在 profile 内,dsh 0.2.x/0.3.x 可直接解析,无需修复") })
      continue
    }
    // 上游已撤销的官方 bundle:建联接没有意义,删除条目由 removeRetiredBundles 做
    if (before.state === 'retired-bundle') {
      results.push({ pkg: b, status: 'retired', detail: before.detail })
      onLog?.(`[${t("兼容性")}] ${b}: ${before.detail}`)
      continue
    }
    if (before.state === 'missing') {
      results.push({ pkg: b, status: 'missing', detail: before.detail })
      onLog?.(`[${t("兼容性")}] ${b}: ${before.detail}`)
      continue
    }
    if (before.state === 'loader-missing' || !before.target) {
      // 全局 dsh 安装本身不完整:插件级修复无意义(需要重装 CLI)
      results.push({ pkg: b, status: before.state === 'loader-missing' ? 'loader-missing' : 'failed', detail: before.detail, error: before.target ? undefined : t("没有可用的联接目标") })
      onLog?.(`[${t("兼容性")}] ${b}: ${before.detail}`)
      continue
    }
    const linkPath = path.join(globalNM, b)
    try {
      if (fs.existsSync(linkPath) || isLink(linkPath)) {
        if (isLink(linkPath)) fs.rmdirSync(linkPath)
        else fs.rmSync(linkPath, { recursive: true, force: true })
      }
      fs.mkdirSync(path.dirname(linkPath), { recursive: true })
      fs.symlinkSync(before.target, linkPath, 'junction')
    } catch (e) {
      results.push({ pkg: b, status: 'failed', error: e.message, target: before.target })
      onLog?.(`[${t("兼容性")}] ${b}: ${t("建联接失败")} ${e.message}`)
      continue
    }
    // 立即复验(旧版修完不复验,所以"点了没反应"也没人知道)
    const after = await checkBundle(profile, b, { deep, info, registryProbe })
    const status = after.state === 'ok' ? 'linked' : 'verify-failed'
    results.push({
      pkg: b, status, target: before.target,
      verify: after.state, detail: after.detail, loadError: after.loadError || null,
    })
    onLog?.(`[${t("兼容性")}] ${b}: ${t("已建联接")} → ${t("复验")} ${after.state === 'ok' ? '通过' : `仍未通过(${after.state}:${after.detail})`}`)
  }
  const ok = results.every((r) => r.status === 'ok' || r.status === 'linked' || r.status === 'skipped-optional' || r.status === 'skipped-version-gated')
  return { profile, ok, results }
}

// 把一条 bundle 从 package.json 文本里删掉(保留原文件排版),失败返回 null 交给结构化回写兜底
function removeBundleLine(text, name) {
  const lines = String(text).split('\n')
  const re = new RegExp(`^\\s*"${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*,?\\s*$`)
  const idx = lines.findIndex((l) => re.test(l))
  if (idx === -1) return null
  const hadComma = /,\s*$/.test(lines[idx])
  lines.splice(idx, 1)
  if (!hadComma) {
    // 删掉的是数组最后一条:把它前一条的尾逗号去掉,否则 JSON 不合法
    for (let i = idx - 1; i >= 0; i--) {
      if (/^\s*[\]}[]/.test(lines[i]) || !lines[i].trim()) continue
      lines[i] = lines[i].replace(/,\s*$/, '')
      break
    }
  }
  return lines.join('\n')
}

// 修复:把「上游已移除的官方 bundle」从 profile 的 package.json 里删除(先备份),再复验
async function removeRetiredBundles(profile, { onLog, registryProbe = null } = {}) {
  const info = profileInfo(profile)
  if (info.external) return { profile, ok: true, skipped: true, results: [], removed: [], reason: info.externalReason }
  const results = []
  const retired = []
  for (const b of info.bundles || []) {
    const c = await checkBundle(profile, b, { deep: false, info, registryProbe })
    if (c.state === 'retired-bundle') retired.push(b)
  }
  if (!retired.length) return { profile, ok: true, results, removed: [] }

  const pkgPath = path.join(info.dir, 'package.json')
  let text
  try { text = fs.readFileSync(pkgPath, 'utf8') } catch (e) {
    return { profile, ok: false, results: retired.map((b) => ({ pkg: b, status: 'remove-failed', error: `${t("读不到")} package.json: ${e.message}` })), removed: [] }
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backupPath = `${pkgPath}.bak-${stamp}-retired`
  try { fs.copyFileSync(pkgPath, backupPath) } catch (e) {
    return { profile, ok: false, results: retired.map((b) => ({ pkg: b, status: 'remove-failed', error: `${t("备份失败")}: ${e.message}` })), removed: [] }
  }

  let next = text
  for (const b of retired) {
    const removed = removeBundleLine(next, b)
    if (removed !== null) next = removed
  }
  let parsed = null
  try { parsed = JSON.parse(next) } catch { parsed = null }
  if (!parsed) {
    // 排版保留失败:退回结构化改写(仍然只动 bundles 这一项)
    try {
      const j = JSON.parse(text)
      const kept = (j.dsh?.profile?.bundles || []).filter((b) => !retired.includes(b))
      j.dsh = j.dsh || {}; j.dsh.profile = j.dsh.profile || {}
      j.dsh.profile.bundles = kept
      next = JSON.stringify(j, null, 2) + '\n'
      parsed = JSON.parse(next)
    } catch (e) {
      return { profile, ok: false, results: retired.map((b) => ({ pkg: b, status: 'remove-failed', error: `${t("改写失败")}: ${e.message}` })), removed: [], backup: backupPath }
    }
  }
  try { fs.writeFileSync(pkgPath, next) } catch (e) {
    return { profile, ok: false, results: retired.map((b) => ({ pkg: b, status: 'remove-failed', error: `${t("写入失败")}: ${e.message}` })), removed: [], backup: backupPath }
  }

  // 复验:条目真的不在了才算成功
  const after = profileInfo(profile)
  for (const b of retired) {
    const gone = !(after.bundles || []).includes(b)
    results.push({ pkg: b, status: gone ? 'removed' : 'remove-failed', detail: gone ? t("已从 dsh.profile.bundles 删除,重启该 profile 后生效") : t("仍留在 bundles 里"), backup: backupPath })
    onLog?.(`[${t("兼容性")}] ${b}: ${gone ? '已从 profile 删除' : '删除后仍在 bundles 里'}(${t("备份")} ${backupPath})`)
  }
  return { profile, ok: results.every((r) => r.status === 'removed'), results, removed: results.filter((r) => r.status === 'removed').map((r) => r.pkg), backup: backupPath }
}

// 一键修复总入口:先删上游已撤销的条目,再重建断链联接,最后整体复验
async function repair(profile, { deep = true, onLog, registryProbe = null } = {}) {
  const info = profileInfo(profile)
  if (info.external) return { profile, ok: true, skipped: true, results: [], reason: info.externalReason }
  const removed = await removeRetiredBundles(profile, { onLog, registryProbe })
  // 过期/patch 目标失效的 cordis.patch.yml 覆盖:先清理(备份),否则其它修复做完仍启动失败
  let runtimeIds = []
  try {
    const probe = await probeProfileRuntime(profile, { info })
    runtimeIds = (probe.patchTargets || []).filter((p) => p.local).map((p) => p.entryId)
    if (!probe.skipped) onLog?.(`[${t("兼容性")}] ${profile}: ${t("运行期组装探测完成")}${probe.error ? `(${probe.error})` : ''}`)
  } catch (e) {
    onLog?.(`[${t("兼容性")}] ${profile}: ${t("运行期组装探测跳过")}: ${e.message}`)
  }
  const staticIds = checkProfilePatch(profile, { info }).entries.map((e) => e.id)
  const patches = await removeStalePatchEntries(profile, { info, entryIds: [...new Set([...staticIds, ...runtimeIds])], onLog })
  const linked = await fixBundles(profile, { deep, onLog, registryProbe })
  const results = [...(removed.results || []), ...(patches.results || []), ...(linked.results || [])]
  const verify = await checkBundles(profile, { deep: false, registryProbe })
  const FAILED = ['failed', 'verify-failed', 'remove-failed', 'patch-remove-failed', 'retired', 'missing']
  const ok = results.every((r) => !FAILED.includes(r.status))
    && verify.ok
  return {
    profile, ok, results, removed: removed.removed || [], patchesRemoved: patches.removed || [],
    backup: removed.backup || patches.backup || null,
    verify: { ok: verify.ok, bad: verify.bad },
  }
}

function summarizeCheck(all) {
  const failed = all.profiles.filter((p) => !p.ok && !p.skipped)
  const skipped = all.profiles.filter((p) => p.skipped)
  const parts = []
  parts.push(failed.length ? `${failed.length} ${t("个")} profile ${t("有问题")}` : t("所有 profile 插件解析正常"))
  const infoCount = all.profiles.reduce((n, p) => n + ((p.infoItems || []).length), 0)
  const warnCount = all.profiles.reduce((n, p) => n + ((p.warnItems || []).length), 0)
  if (infoCount) parts.push(`${infoCount} ${t("个插件仅存在于")} profile ${t("内")}(dsh 0.2.x/0.3.x ${t("可直接解析")},${t("无需处理")})`)
  if (warnCount) parts.push(`${warnCount} ${t("个插件/配置项被版本闸门跳过或为遗留覆盖(不阻止启动,建议处理)")}`)
  if (skipped.length) parts.push(`${t("跳过")} ${skipped.length} ${t("个")}(${t("官方桌面端独占")})`)
  if (!all.global.ok) parts.push(`${t("全局")} dsh ${t("安装异常")}:${all.global.problems.join(';')}`)
  else if ((all.global.warnings || []).length) parts.push(`${t("提示")}:${all.global.warnings.join(';')}`)
  if (all.desktop && !all.desktop.ok) parts.push(`${t("桌面端/共享存储不兼容")}:${all.desktop.problems.join(';')}`)
  else if (all.desktop && (all.desktop.warnings || []).length) parts.push(`${t("桌面端")}:${all.desktop.warnings.join(';')}`)
  return parts.join(';')
}

// 官方桌面端与共享存储的版本兼容:0.4.0 首次启动会把 workspace.json / schedule.json 升到 v3,
// 更早的桌面端(如 0.2.2-rc.5)会以 version-mismatch 拒绝读取 → 工作区/会话加载不出来。
function readStorageUnitVersion(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const v = j && j.unit && Number(j.unit.version)
    return Number.isFinite(v) ? v : null
  } catch { return null }
}

function currentDshVersionSync() {
  try {
    const pkg = dshPkgDir()
    if (!pkg) return null
    const v = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version
    return v ? String(v) : null
  } catch { return null }
}

function checkDesktopStorage({ desktopInfo = undefined, cliVersion = undefined, home = dshHome } = {}) {
  // storage unit version → 支持它的最低官方桌面端版本(见 dsh docs/upgrade-guide/v0.4.0-alpha.1)
  const MIN_DESKTOP_BY_STORAGE = { 3: '0.4.0-0' }
  const storage = {
    workspace: readStorageUnitVersion(path.join(home, 'storages', 'workspace.json')),
    schedule: readStorageUnitVersion(path.join(home, 'storages', 'schedule.json')),
  }
  let desktop = desktopInfo
  if (desktop === undefined) {
    try { desktop = require('./desktop').detectCached() } catch { desktop = null }
  }
  const cli = cliVersion === undefined ? currentDshVersionSync() : cliVersion
  const problems = []
  const warnings = []
  const maxStorage = Math.max(0, ...Object.values(storage).filter((v) => Number.isFinite(v)))
  const installed = Boolean(desktop && desktop.installed)
  const desktopVersion = desktop && desktop.version ? String(desktop.version) : null
  const minDesktop = maxStorage > 0 ? (MIN_DESKTOP_BY_STORAGE[maxStorage] || null) : null
  if (installed && desktopVersion && semver.valid(desktopVersion)) {
    if (minDesktop && !semver.satisfies(desktopVersion, `>=${minDesktop}`, { includePrerelease: true })) {
      problems.push(formatMessage("共享存储已是 v{0}，桌面端 {1} 低于最低要求 {2}，会以 version-mismatch 拒绝加载工作区/会话；请将官方桌面端更新到 ≥ {2}(当前 CLI 版本 {3})", maxStorage, desktopVersion, minDesktop, cli || '?'))
    } else if (cli && semver.valid(cli) && semver.lt(desktopVersion, cli)) {
      warnings.push(formatMessage("官方桌面端 {0} 落后于 dsh CLI {1}；若 CLI 已升级共享存储，旧桌面端会拒绝读取。建议把桌面端一并更新到 {1}。", desktopVersion, cli))
    }
  }
  return {
    ok: problems.length === 0,
    storage,
    storageVersion: maxStorage || null,
    minDesktopVersion: minDesktop,
    cliVersion: cli || null,
    desktop: installed ? { installed: true, version: desktopVersion, running: desktop.running ?? null, location: desktop.location || null } : { installed: false },
    problems,
    warnings,
  }
}

async function checkAll({ deep = true } = {}) {
  const global = await checkGlobalDsh()
  const profiles = []
  for (const p of listProfiles()) profiles.push(await checkBundles(p.name, { deep }))
  const desktop = checkDesktopStorage()
  return { global, profiles, desktop, summary: summarizeCheck({ global, profiles, desktop }) }
}

module.exports = {
  checkBundles, checkBundle, fixBundles, removeRetiredBundles, removeStalePatchEntries, repair, checkAll, checkGlobalDsh,
  checkProfilePatch, checkDesktopStorage, probeProfileRuntime, parseDumpConfig, removeTopLevelEntries,
  unmetPluginRequirements, evaluateVersionGate, installedPackageDir, parsePatchText,
  globalNodeModules, loaderBase, dshPkgDir, probeImport, registryHasVersion, removeBundleLine,
}
