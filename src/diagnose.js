'use strict'
const { t } = require('./i18n')
// 诊断中心:环境 / dsh / profile / 插件冲突 / 端口 / API Key
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { dshBin, version } = require('./dsh')
const { listProfiles } = require('./profiles')
const { disabledIds } = require('./overrides')
const { managerDirs, dshHome, profilesDir } = require('./paths')
const { hasApiKey, encryptionStatus } = require('./store')
const { execToolSync } = require('./tool')
const { createRequire } = require('node:module')
const { redact, scan } = require('./redact')
const crash = require('./crash')
const log = require('./log')

const statusMark = { ok: '✓', warn: '⚠', error: '✗' }

/**
 * 跑一遍环境诊断并生成报告。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.includeCrash] 是否附上崩溃上下文与日志尾部(「问题报告」模式)。
 *   平诊不加:平时只是想看看环境,不需要把最近 200 行日志一起端出来。
 */
async function runDiagnostics(opts = {}) {
  const checks = []
  const add = (id, label, status, detail) => checks.push({ id, label, status, detail })

  for (const tool of ['node', 'npm', 'pnpm', 'git']) {
    const r = tool === 'node' || tool === 'git'
      ? (() => { try { return { ok: true, stdout: execFileSync(tool, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }) } } catch { return { ok: false } } })()
      : execToolSync(tool, ['--version'])
    if (r.ok) {
      add(tool, `${tool} ${t("版本")}`, 'ok', r.stdout.trim().split('\n')[0])
    } else {
      add(tool, `${tool} ${t("可用性")}`, 'warn', `${t("未找到")} ${tool}(${t("不影响核心功能")})` )
    }
  }

  const v = await version()
  if (v) add('dsh', t("dsh 版本"), 'ok', v)
  else add('dsh', t("dsh 安装"), 'error', t("dsh CLI 不可用"))

  try {
    const bin = dshBin()
    add('dsh-bin', t("dsh 全局安装"), fs.existsSync(bin) ? 'ok' : 'error', bin)
  } catch (e) {
    add('dsh-bin', t("dsh 全局安装"), 'error', e.message)
  }

  const profiles = listProfiles()
  if (!profiles.length) {
    add('profiles', 'Profile', 'warn', t("未检测到任何 profile($DSH_HOME/profiles 为空)"))
  }
  for (const p of profiles) {
    // 旧版只看 profile / profiles 共享目录的 node_modules,于是所有官方 bundle
    // (它们住在全局 dsh 安装树的 node_modules 里)都被误报成「缺失」—— 实测 rc.5 下
    // dsh-experimental-auto-review / -plugin-market-bundle 明明能正常解析却报缺失。
    // 这里改成和 loader 同一解析链,实在解析不到才算缺失。
    let loaderReq = null
    try {
      const base = require('./compat').loaderBase()
      if (base && fs.existsSync(base)) loaderReq = createRequire(base)
    } catch { /* 全局 dsh 不完整时下面会单独报 */ }
    const resolves = (b) => {
      if (loaderReq) { try { loaderReq.resolve(b); return true } catch { /* 继续往下探 */ } }
      return false
    }
    const exists = (b) => resolves(b)
      || fs.existsSync(path.join(p.dir, 'node_modules', b, 'package.json'))
      || fs.existsSync(path.join(profilesDir, 'node_modules', b, 'package.json'))
    const missing = (p.bundles || []).filter((b) => !exists(b))
    add(`profile-${p.name}`, `Profile: ${p.name} (${p.type})`,
      missing.length ? 'warn' : 'ok',
      `${p.bundles.length} ${t("个")} bundle${missing.length ? `, ${missing.length} 个缺失: ${missing.join(', ')}` : ''}`)
    const dis = disabledIds(p.name).filter((id) => !(p.bundles || []).includes(id))
    if (dis.length) add(`conflict-${p.name}`, `${t("禁用条目检查")}: ${p.name}`, 'warn', `${t("以下禁用")} id ${t("不在")} bundles ${t("中")}: ${dis.join(', ')}`)
    // 插件解析兼容性(新版 dsh 从全局 loader 位置解析 bundle)
    try {
      // 旧写法漏了 await:checkBundles 是 async,拿到的是 Promise,c.ok 永远 undefined、
      // c.bad.join 直接抛错又被外层 catch 吃掉 —— 这条诊断实际上从来没生效过。
      const c = await require('./compat').checkBundles(p.name, { deep: false })
      if (!c.ok) {
        const retired = (c.badItems || []).filter((i) => i.state === 'retired-bundle').map((i) => i.name)
        const hint = retired.length
          ? `;${t("其中")} ${retired.join(', ')} ${t("是上游已移除的")} bundle,${t("一键修复会从")} bundles ${t("删掉它")}`
          : ''
        add(`compat-${p.name}`, `${t("插件解析")}: ${p.name}`, 'error',
          `${t("以下插件在当前")} dsh ${t("版本下无法解析")},${t("启动会失败")}: ${c.bad.join(', ')}(${t("可在更新面板点「插件兼容性检查」一键修复")})${hint}`)
      } else if ((c.warnItems || []).length) {
        const gated = (c.warnItems || []).filter((i) => i.state === 'version-gated').map((i) => i.name)
        const stale = (c.warnItems || []).filter((i) => i.repair === 'remove-patch-entry').map((i) => i.name)
        const parts = []
        if (gated.length) parts.push(`${gated.length} ${t("个插件被版本闸门跳过(不满足 engines.dsh / peer 要求)")}: ${gated.join(', ')};${t("可更新插件,或按兼容性检查里的命令在终端放行精确版本")}`)
        if (stale.length) parts.push(`${stale.length} ${t("条过期 patch 配置可清理")}: ${stale.join(', ')}`)
        add(`compat-warn-${p.name}`, `${t("插件版本/过期配置")}: ${p.name}`, 'warn', parts.join('; '))
      }
    } catch { /* 忽略检查异常 */ }
  }

  try {
    const d = require('./compat').checkDesktopStorage()
    if (d.problems && d.problems.length) add('desktop-storage', t("桌面端/共享存储"), 'error', d.problems.join('; '))
    else if (d.warnings && d.warnings.length) add('desktop-storage', t("桌面端/共享存储"), 'warn', d.warnings.join('; '))
    else if (d.storageVersion) add('desktop-storage', t("桌面端/共享存储"), 'ok', `${t("共享存储")} v${d.storageVersion},${t("桌面端")} ${d.desktop && d.desktop.version ? d.desktop.version : t("未安装")},dsh ${d.cliVersion || '?'}`)
  } catch { /* 忽略检查异常 */ }

  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    const lines = out.split('\n').filter((l) => l.includes(':3080') && l.includes('LISTENING'))
    if (lines.length) {
      const pid = lines[0].trim().split(/\s+/).pop()
      add('port', t("端口 3080"), 'ok', `web ${t("服务运行中")} (PID ${pid})`)
    } else {
      add('port', t("端口 3080"), 'warn', t("web 服务未在运行(端口空闲)"))
    }
  } catch {
    add('port', t("端口 3080"), 'error', t("无法检查端口"))
  }

  const enc = encryptionStatus()
  const keyUsable = hasApiKey()
  add('apikey', 'API Key', keyUsable || enc === 'secure' ? 'ok' : 'warn',
    keyUsable ? t("已配置(余额功能可用)")
      : enc === 'secure' ? t("已加密存储(需在管理器应用内运行才能解密验证)")
        : enc === 'plain' ? t("⚠ 以明文存储(建议在余额页重新保存以迁移为加密存储)")
          : t("未配置(余额功能不可用,可在设置中配置)"))

  add('apikey-enc', t("密钥存储加密"), enc === 'secure' ? 'ok' : enc === 'plain' ? 'warn' : 'warn',
    enc === 'secure' ? t("系统凭据加密(safeStorage/DPAPI)") : enc === 'plain' ? t("⚠ 明文降级存储(仅测试模式),存在泄露风险") : t("未保存密钥"))

  // 密钥存储安全审计:明文凭据文件 / 文件权限
  try {
    for (const r of require('./security').audit()) add(r.id, r.label, r.status, r.detail)
  } catch (e) {
    add('security-audit', t("密钥安全审计"), 'warn', `${t("审计失败")}: ${e.message}`)
  }

  const section = buildCrashSection(Boolean(opts && opts.includeCrash))
  const { file, text } = writeReport(checks, [section])
  return {
    checks,
    reportPath: file,
    // 报告里都是脱敏后的路径,返回给界面时保持一致
    dshHome: redact(dshHome),
    preview: text,
    // 脱敏后仍像敏感信息的残留,交给界面提示「发送前看一眼」
    findings: scan(text),
    crashCount: crash.count(),
  }
}

/**
 * 拼「崩溃上下文」一节。只有「问题报告」模式(includeCrash)才加。
 * 平诊只回答「环境哪里有问题」,不该顺手把崩溃栈和最近 200 行日志一起端出来。
 */
function buildCrashSection(enabled) {
  if (!enabled) return ''
  const items = crash.list()
  const blocks = []
  if (items.length) {
    blocks.push(['', t("## 崩溃上下文"), '',
      `${t("本机记录了")} ${items.length} ${t("次异常。这些记录只保存在本机,管理器不会自动发送。")}`, ''].join('\n'))
    items.forEach((e, i) => {
      const body = [`${e.name}: ${e.message}`]
      if (e.stack) body.push(e.stack)
      if (e.extra) {
        try { body.push(`context: ${JSON.stringify(e.extra)}`) } catch { /* ignore */ }
      }
      blocks.push([
        `### ${i + 1}. ${e.scope} · ${e.time}`,
        '',
        '```',
        ...body,
        '```',
        '',
      ].join('\n'))
    })
  }
  // 日志尾部是排查「失控前的最后一步」最有效的证据,也是最容易夹带路径/密钥的地方,
  // 所以逐行 redact 之后再进报告。
  const tail = log.tail(200).map((l) => redact(l))
  if (tail.length) {
    blocks.push(['', t("## 日志尾部(最近 200 行)"), '', '```', ...tail, '```', ''].join('\n'))
  }
  return blocks.join('\n')
}

/**
 * 写报告。落盘的就是脱敏后的版本 —— 用户拿到手就能直接贴,不必先自己审一遍。
 * @returns {{file: string, text: string}}
 */
function writeReport(checks, extraSections) {
  const lines = [
    t("# DeepSeek Harness 诊断报告"), '',
    `${t("生成时间")}: ${new Date().toLocaleString()}`,
    `DSH_HOME: ${redact(dshHome)}`, '',
    t("## 检查结果"), '',
  ]
  for (const c of checks) {
    lines.push(`- [${statusMark[c.status] || '?'}] **${redact(c.label)}**: ${redact(c.detail || '')}`)
  }
  for (const s of extraSections || []) if (s) lines.push(s)
  lines.push('', '---', t("报告由 deepseek-harness-manager 诊断中心生成"))
  lines.push(t("本报告已在写盘前自动脱敏(用户名、令牌、邮箱)。是否发送完全由你决定。"))
  const text = lines.join('\n')

  let file = ''
  try {
    fs.mkdirSync(managerDirs.reports, { recursive: true })
    file = path.join(managerDirs.reports, `diagnostic-report-${Date.now()}.md`)
    fs.writeFileSync(file, text)
  } catch {
    // 写不了盘也要把内容交给界面,否则用户连复制都做不到
    file = ''
  }
  return { file, text }
}

module.exports = { runDiagnostics }
