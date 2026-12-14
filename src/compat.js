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
const { dshBin } = require('./dsh')
const { profileInfo, listProfiles } = require('./profiles')
const { profilesDir } = require('./paths')
const log = require('./log')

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
async function checkBundle(profile, name, { deep = true, info = null, registryProbe = null } = {}) {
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

async function checkBundles(profile, { deep = true, registryProbe = null } = {}) {
  const info = profileInfo(profile)
  if (info.external) {
    return {
      profile, ok: true, skipped: true, external: true, reason: info.externalReason,
      items: [], bad: [], detail: t("官方桌面端独占,跳过检查"),
    }
  }
  const items = []
  for (const b of info.bundles || []) items.push(await checkBundle(profile, b, { deep, info, registryProbe }))
  // 分档结论:
  //   error = 真的会启动失败(联接断链 / 包不存在 / 加载失败 / loader 缺失)
  //   info  = 仅 profile 内 —— dsh 0.2.x/0.3.x 都能直接解析(实测:web profile 有 4 个这样的插件且运行正常),
  //           所以不算失败;旧版 dsh 可能需要联接,修复按钮仍可手动建。
  const SEVERITY = { ok: 'ok', 'profile-only': 'info', 'link-dangling': 'error', 'retired-bundle': 'error', missing: 'error', 'load-failed': 'error', 'loader-missing': 'error', unknown: 'error' }
  for (const i of items) i.severity = SEVERITY[i.state] || 'error'
  const bad = items.filter((i) => i.severity === 'error')
  const infoItems = items.filter((i) => i.severity === 'info')
  return {
    profile,
    ok: bad.length === 0,
    items,
    bad: bad.map((i) => i.name),
    badItems: bad,
    infoItems,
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
  const ok = results.every((r) => r.status === 'ok' || r.status === 'linked' || r.status === 'skipped-optional')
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
  const linked = await fixBundles(profile, { deep, onLog, registryProbe })
  const results = [...(removed.results || []), ...(linked.results || [])]
  const verify = await checkBundles(profile, { deep: false, registryProbe })
  const ok = results.every((r) => r.status !== 'failed' && r.status !== 'verify-failed' && r.status !== 'remove-failed' && r.status !== 'retired' && r.status !== 'missing')
    && verify.ok
  return { profile, ok, results, removed: removed.removed || [], backup: removed.backup || null, verify: { ok: verify.ok, bad: verify.bad } }
}

function summarizeCheck(all) {
  const failed = all.profiles.filter((p) => !p.ok && !p.skipped)
  const skipped = all.profiles.filter((p) => p.skipped)
  const parts = []
  parts.push(failed.length ? `${failed.length} ${t("个")} profile ${t("有问题")}` : t("所有 profile 插件解析正常"))
  const infoCount = all.profiles.reduce((n, p) => n + ((p.infoItems || []).length), 0)
  if (infoCount) parts.push(`${infoCount} ${t("个插件仅存在于")} profile ${t("内")}(dsh 0.2.x/0.3.x ${t("可直接解析")},${t("无需处理")})`)
  if (skipped.length) parts.push(`${t("跳过")} ${skipped.length} ${t("个")}(${t("官方桌面端独占")})`)
  if (!all.global.ok) parts.push(`${t("全局")} dsh ${t("安装异常")}:${all.global.problems.join(';')}`)
  else if ((all.global.warnings || []).length) parts.push(`${t("提示")}:${all.global.warnings.join(';')}`)
  return parts.join(';')
}

async function checkAll({ deep = true } = {}) {
  const global = await checkGlobalDsh()
  const profiles = []
  for (const p of listProfiles()) profiles.push(await checkBundles(p.name, { deep }))
  return { global, profiles, summary: summarizeCheck({ global, profiles }) }
}

module.exports = {
  checkBundles, checkBundle, fixBundles, removeRetiredBundles, repair, checkAll, checkGlobalDsh,
  globalNodeModules, loaderBase, dshPkgDir, probeImport, registryHasVersion, removeBundleLine,
}
