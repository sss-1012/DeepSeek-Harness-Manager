'use strict'
// DeepSeek Harness 管理器 — Electron 主进程
const path = require('node:path')
const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, nativeImage, screen } = require('electron')

const paths = require('./src/paths')
const store = require('./src/store')
const log = require('./src/log')
const dsh = require('./src/dsh')
const profiles = require('./src/profiles')
const overrides = require('./src/overrides')
const plugins = require('./src/plugins')
const sources = require('./src/plugins/sources')
const resolver = require('./src/plugins/resolver')
const history = require('./src/history')
const diagnose = require('./src/diagnose')
const update = require('./src/update')
const selfupdate = require('./src/selfupdate')
const balance = require('./src/balance')
const env = require('./src/env')
const compat = require('./src/compat')
const security = require('./src/security')
const status = require('./src/status')
const desktop = require('./src/desktop')
const icons = require('./src/icons')
const trayMod = require('./src/tray')
const i18n = require('./src/i18n')
const crash = require('./src/crash')
const { t } = require('./src/i18n')

const APP_VERSION = require('./package.json').version
const APP_NAME = require('./package.json').name

let mainWindow = null
let trayHandle = null
let statusTimer = null
let lastStatusJson = ''
let quitting = false

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())
}

// ---- 渲染后端选择(必须在 app ready 之前决定)----
// 现场证据:窗口、进程、渲染进程全正常,但窗口内容一个像素都没画出来(只有背景色),
// invalidate()/重画都无效 —— 这是 Chromium 合成层(GPU)没出画面。
// 因此提供软件渲染兜底:命令行 --disable-gpu / --software-rendering,或设置里的开关(多次自愈失败后自动打开)。
function wantsSoftwareRendering() {
  if (process.argv.includes('--disable-gpu') || process.argv.includes('--software-rendering')) return 'command-line'
  try { if (store.getSettings().softwareRendering) return 'settings' } catch { /* ignore */ }
  return null
}
const SOFTWARE_RENDERING = wantsSoftwareRendering()
if (SOFTWARE_RENDERING) {
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-gpu-compositing')
}

// GPU/工具进程崩溃是“窗口空白”的常见原因,必须留下证据(以前不记)
app.on('child-process-gone', (_e, details) => {
  const d = details || {}
  log.logWarn(`${t("子进程退出")}: type=${d.type} reason=${d.reason} exitCode=${d.exitCode}${d.serviceName ? ` service=${d.serviceName}` : ''}`)
  if (d.type === 'GPU' && d.reason && d.reason !== 'clean-exit') {
    log.logWarn(t("GPU 进程异常退出 → 若界面空白,可从托盘菜单选「以软件渲染重启」"))
  }
  // 非正常退出的子进程留证据(界面空白最常见的成因),用户才能在诊断页一键出报告
  if (d.reason && d.reason !== 'clean-exit') {
    crash.record('child-process-gone', {
      name: `ChildProcessGone(${d.type || 'unknown'})`,
      message: `reason=${d.reason} exitCode=${d.exitCode}${d.serviceName ? ` service=${d.serviceName}` : ''}`,
    })
  }
})

// 窗口尺寸兜底:隐藏到托盘期间可能因休眠/分辨率变化/DPI 切换被归零或挪到屏幕外,
// 那会让用户看到「窗口在、内容全没了」(卡片消失)。这里统一校验并修复。
const DEFAULT_BOUNDS = { width: 1360, height: 880 }
function boundsAreSane(bounds) {
  if (!bounds) return false
  if (!(bounds.width >= 400) || !(bounds.height >= 300)) return false
  try {
    const displays = screen.getAllDisplays()
    return displays.some((d) => {
      const a = d.workArea
      return bounds.x < a.x + a.width && bounds.x + bounds.width > a.x &&
        bounds.y < a.y + a.height && bounds.y + bounds.height > a.y
    })
  } catch { return true } // 拿不到显示器信息时不做判断,避免误重置
}

// 从托盘恢复 / 重新唤起时:修复尺寸 + 强制重绘 + 让渲染层重画当前视图
function showWindow() {
  if (!mainWindow) { createWindow(); return }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore()
    const b = mainWindow.getBounds()
    if (!boundsAreSane(b)) {
      log.logWarn(`${t("窗口尺寸")}/${t("位置异常")}(${b.width}x${b.height} @ ${b.x},${b.y}),${t("已重置为")} ${DEFAULT_BOUNDS.width}x${DEFAULT_BOUNDS.height} ${t("并居中")}`)
      mainWindow.setBounds(DEFAULT_BOUNDS)
      mainWindow.center()
    }
    mainWindow.show()
    mainWindow.focus()
    repaintWindow()
    log.logInfo(`${t("窗口已显示")} (${mainWindow.getBounds().width}x${mainWindow.getBounds().height})`)
    scheduleUiChecks()   // 显示后自检:隐藏久了容易出“窗口在但画面没出来”
  } catch (e) { log.logWarn(`${t("显示窗口失败")}: ${e.message}`) }
}

// 重置窗口:用户从托盘菜单显式触发,用于自助恢复「内容不见了」的窗口
function resetWindow() {
  if (!mainWindow) { createWindow(); return }
  try {
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false)
    mainWindow.unmaximize()
    mainWindow.setBounds(DEFAULT_BOUNDS)
    mainWindow.center()
    mainWindow.show()
    mainWindow.focus()
    repaintWindow()
    log.logInfo(`${t("窗口已重置为")} ${DEFAULT_BOUNDS.width}x${DEFAULT_BOUNDS.height} ${t("并居中")}`)
  } catch (e) { log.logWarn(`${t("重置窗口失败")}: ${e.message}`) }
}

// 手动重载界面(托盘菜单 / 设置里的按钮):不重启进程的最轻恢复手段
function reloadUi() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  log.logInfo(t("手动重载界面"))
  repaintWindow()
  try { mainWindow.webContents.reload() } catch { /* ignore */ }
  uiRecoveryAttempts = 0
}

// 以软件渲染重启:GPU 合成挂了时,这是最可靠的恢复手段(不关 harness)
function restartWithSoftwareRendering() {
  if (SOFTWARE_RENDERING) {
    log.logInfo(t("当前已是软件渲染,直接重启管理器"))
  } else {
    log.logWarn(t("切换到软件渲染(关闭硬件加速)并重启管理器"))
    try { store.setSettings({ softwareRendering: true }) } catch { /* ignore */ }
  }
  setTimeout(() => { try { app.relaunch(); app.exit(0) } catch { /* ignore */ } }, 300)
}

// 强制重绘:隐藏久了再次显示时,Chromium 可能保留旧帧或空白帧
function repaintWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try { mainWindow.webContents.invalidate() } catch { /* ignore */ }
  try { mainWindow.webContents.send('app:refresh') } catch { /* ignore */ }
  // 有些驱动不吃 invalidate,轻微改尺寸能强制重排一次
  try {
    const b = mainWindow.getBounds()
    mainWindow.setBounds({ ...b, width: b.width + 1 })
    setTimeout(() => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBounds(b) } catch { /* ignore */ } }, 60)
  } catch { /* ignore */ }
}

// ---- 界面健康自检 ----
// 分辨两种“卡片不见了”:页面没加载出来(DOM 空) vs 页面正常但没画到屏幕上(合成失败)。
// 现场实测过第二种:窗口、进程、渲染进程全正常,capturePage 只有背景色,invalidate() 无效。
let uiRecoveryAttempts = 0
let uiCheckTimer = null

async function uiHealth() {
  const wc = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  if (!wc) return null
  let dom
  try {
    dom = await wc.executeJavaScript(`(() => ({
      ready: document.readyState,
      bodyLen: document.body ? document.body.innerHTML.length : 0,
      cards: document.querySelectorAll('#status-cards .card').length,
      nav: document.querySelectorAll('.nav-item').length,
    }))()`, true)
  } catch (e) { dom = { error: e.message } }
  let colorCount = null
  try {
    const img = await wc.capturePage()
    const { width, height } = img.getSize()
    if (width && height) {
      const buf = img.toBitmap()
      const seen = new Set()
      const sx = Math.max(1, Math.floor(width / 32))
      const sy = Math.max(1, Math.floor(height / 32))
      for (let y = 0; y < height && seen.size <= 5; y += sy) {
        for (let x = 0; x < width && seen.size <= 5; x += sx) {
          const i = (y * width + x) * 4
          seen.add(`${buf[i]},${buf[i + 1]},${buf[i + 2]}`)
        }
      }
      colorCount = seen.size
    }
  } catch { colorCount = null }
  return { dom, colorCount }
}

async function checkUi(where) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return
  const h = await uiHealth()
  if (!h) return
  const dom = h.dom || {}
  const domEmpty = !dom.error && (dom.bodyLen || 0) < 200
  const noCards = !dom.error && (dom.cards || 0) === 0
  const blankPaint = h.colorCount !== null && h.colorCount <= 2
  const healthy = !dom.error && !domEmpty && !blankPaint && (dom.nav || 0) > 0
  log.logInfo(`${t("界面自检")}(${where}):ready=${dom.ready} ${t("侧栏")}=${dom.nav} ${t("卡片")}=${dom.cards} body=${dom.bodyLen} ${t("颜色数")}=${h.colorCount}${dom.error ? ` 错误=${dom.error}` : ''}`)
  if (healthy) { uiRecoveryAttempts = 0; return }
  recoverUi(domEmpty || noCards ? t("页面内容为空") : t("窗口只有背景色(合成失败)"))
}

// 恢复阶梯:重画 → 重载页面 → 重建窗口 → 软件渲染重启
function recoverUi(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  uiRecoveryAttempts++
  if (uiRecoveryAttempts === 1) {
    log.logWarn(`${t("界面异常")}(${reason}):${t("第")} 1 ${t("次恢复")} —— ${t("强制重绘")} + ${t("重新加载页面")}`)
    repaintWindow()
    try { mainWindow.webContents.reload() } catch { /* ignore */ }
    return
  }
  if (uiRecoveryAttempts === 2) {
    log.logWarn(`${t("界面异常")}(${reason}):${t("第")} 2 ${t("次恢复")} —— ${t("重建窗口")}`)
    recreateWindow()
    return
  }
  log.logWarn(`${t("界面异常")}(${reason}):${t("多次恢复无效")} —— ${t("改为软件渲染重启管理器")}(${t("判断为")} GPU ${t("合成问题")})`)
  try { store.setSettings({ softwareRendering: true }) } catch { /* ignore */ }
  setTimeout(() => { try { app.relaunch(); app.exit(0) } catch { /* ignore */ } }, 500)
}

function recreateWindow() {
  try {
    const old = mainWindow
    mainWindow = null
    if (old && !old.isDestroyed()) old.destroy()
  } catch { /* ignore */ }
  createWindow()
  showWindow()
}

function scheduleUiChecks() {
  if (uiCheckTimer) clearTimeout(uiCheckTimer)
  setTimeout(() => checkUi(t("加载后")), 2000)
  uiCheckTimer = setTimeout(() => checkUi(t("延迟复检")), 9000)
}

function createWindow() {
  const winIcon = nativeImage.createFromDataURL(`data:image/png;base64,${icons.ICONS['icon.png']}`)
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 640,
    title: t("DeepSeek Harness 管理器"),
    icon: winIcon.isEmpty() ? path.join(__dirname, 'assets', 'icon.png') : winIcon,
    backgroundColor: '#f3f5f9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'))
  // 显示时补一次重绘(异步,避开 show 的同帧)
  mainWindow.on('show', () => {
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      try { mainWindow.webContents.invalidate() } catch { /* ignore */ }
      scheduleUiChecks()
    }, 200)
  })
  // 渲染进程崩溃/无响应时自愈:否则窗口会永远停在一片空白(看起来就是「卡片全没了」)
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log.logWarn(`${t("渲染进程退出")}(${details && details.reason}),${t("正在重新加载界面")}`)
    crash.record('render-process-gone', {
      name: 'RendererGone',
      message: `reason=${(details && details.reason) || 'unknown'} exitCode=${(details && details.exitCode) || 0}`,
    })
    try { mainWindow.webContents.reload() } catch { /* ignore */ }
    setTimeout(() => scheduleUiChecks(), 1500)
  })
  mainWindow.webContents.on('unresponsive', () => log.logWarn(t("界面无响应(仍在等待渲染进程)")))
  mainWindow.webContents.on('responsive', () => log.logInfo(t("界面已恢复响应")))
  // 诊断:页面到底加载成了没有(以前这些事件不记日志,出现“空白窗口”时无从判断)
  mainWindow.webContents.on('did-finish-load', () => {
    log.logInfo(t("界面页面已加载,开始自检"))
    scheduleUiChecks()
  })
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => log.logWarn(`${t("界面页面加载失败")}(${code} ${desc}): ${url}`))
  mainWindow.webContents.on('preload-error', (_e, file, err) => log.logWarn(`preload ${t("执行出错")}: ${file} - ${err && err.message}`))
  mainWindow.webContents.on('console-message', (...args) => {
    try {
      const details = args[1]
      const msg = details && typeof details === 'object' && 'message' in details ? details.message : args[2]
      log.logInfo(`[renderer] ${msg}`)
    } catch { /* ignore */ }
  })
  mainWindow.on('close', (e) => {
    if (!quitting && store.getSettings().closeToTray) {
      e.preventDefault()
      mainWindow.hide()
      log.logInfo(t("窗口已最小化到托盘"))
    }
  })
  mainWindow.on('closed', () => { mainWindow = null })
}

function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send(channel, data) } catch { /* ignore */ }
  }
}

// ---- 安装/更新类长任务:统一走「进度面板 + 心跳 + 可取消」----
// 之前一键安装用的是不流式的 execTool,npm 静默下载期间界面完全没反馈,
// 用户只能看到「没反应」;这里改成与更新面板同一条通道。
let activeInstallChild = null
function cancelActiveInstall() {
  const child = activeInstallChild
  if (!child) return { ok: false, error: t("当前没有正在执行的安装任务") }
  try { if (child.__cancel) child.__cancel(); else child.kill() } catch { /* ignore */ }
  return { ok: true }
}

async function runEnvInstall(fn, label) {
  const registry = store.getSettings().npmRegistry || null
  const emit = (line, meta) => {
    const hb = Boolean(meta && meta.heartbeat)
    // 心跳只刷界面,不写日志文件(否则几小时就刷出成百上千行)
    if (!hb) log.logInfo(line)
    broadcast('update:progress', { phase: 'install', percent: null, line, heartbeat: hb })
    if (!hb) broadcast('log:line', line)
  }
  emit(`${label}…${registry ? `(镜像 ${env.NPM_REGISTRY[registry] || registry})` : ''}`)
  try {
    const r = await env[fn]({ onLog: emit, registry, onChild: (child) => { activeInstallChild = child } })
    if (r && r.cancelled) { broadcast('update:progress', { phase: 'failed', percent: 100, line: t("⏹ 已取消") }); return r }
    broadcast('update:progress', { phase: r && r.ok ? 'done' : 'failed', percent: 100, line: r && r.ok ? t("✔ 完成") : `✘ ${t("失败")}: ${(r && r.error) || '未知错误'}` })
    return r
  } catch (e) {
    log.logWarn(`${label}${t("失败")}: ${e.message}`)
    broadcast('update:progress', { phase: 'failed', percent: 100, line: `✘ ${t("失败")}: ${e.message}` })
    return { ok: false, error: e.message }
  } finally {
    activeInstallChild = null
  }
}

async function pollStatus() {
  try {
    const snap = await status.snapshot()
    const json = JSON.stringify(snap)
    if (json !== lastStatusJson) {
      lastStatusJson = json
      broadcast('status:changed', snap)
      if (trayHandle) trayHandle.update(snap.some((s) => s.running))
    }
  } catch { /* ignore */ }
}

// 退出前判定「哪些 harness 还在跑」。三条路都走一遍,任一命中就算在跑:
//  ① snapshot(主路径) ② TCP 直连端口(不依赖 netstat/PID 缓存) ③ snapshot 整体失败时直接探 web 端口
async function runningForQuit() {
  let snap = []
  let snapError = null
  try { snap = status.snapshot() } catch (e) { snapError = e; log.logWarn(`${t("退出前状态检测失败")}:${e.message}`) }
  const mine = snap.filter((s) => !s.external)
  const running = mine.filter((s) => s.running)
  const seen = new Set(running.map((s) => s.name))
  for (const s of mine) {
    if (seen.has(s.name) || s.type !== 'web') continue
    let port = s.port
    try { port = port || status.effectivePort(s.name) } catch { /* ignore */ }
    if (!port) continue
    try {
      if (await status.portOpen(port, 700)) { running.push({ ...s, running: true, port }); seen.add(s.name) }
    } catch { /* ignore */ }
  }
  if (snapError && !running.length) {
    try {
      const port = status.effectivePort('web')
      if (port && await status.portOpen(port, 700)) running.push({ name: 'web', type: 'web', port, running: true, external: false })
    } catch { /* ignore */ }
  }
  const detail = snap.length
    ? snap.map((s) => `${s.name}=${s.running ? '运行中' : '未运行'}${s.external ? '(外部托管)' : ''}`).join('; ')
    : t("(拿不到 profile 列表)")
  log.logInfo(`${t("退出前检测")}:${detail}${running.length ? ` → 需要询问 ${running.length} 个` : ' → 无需询问'}`)
  return running
}

function registerIpc() {
  // ---- 基础 ----
  ipcMain.handle('app:bootstrap', async () => {
    const snap = await status.snapshot()
    lastStatusJson = JSON.stringify(snap)
    return {
      appVersion: APP_VERSION,
      dshVersion: await dsh.version(),
      dshHome: paths.dshHome,
      managerHome: paths.managerHome,
      profiles: snap,
      settings: store.getSettings(),
      hasApiKey: store.hasApiKey(),
      hasGithubToken: Boolean(store.getGithubToken()),
    }
  })

  ipcMain.handle('profiles:list', async () => status.snapshot())

  ipcMain.handle('profile:get', async (_e, name) => {
    const info = profiles.profileInfo(name)
    return {
      info,
      plugins: plugins.listPlugins(name),
      cordisPatch: profiles.readFileText(name, 'cordis.patch.yml'),
      packageJson: JSON.stringify(info.pkg, null, 2),
      disabledIds: overrides.disabledIds(name),
      running: await status.isRunning(name),
    }
  })

  ipcMain.handle('profile:start', async (_e, name, opts = {}) => {
    const info = profiles.profileInfo(name)
    if (info.external) return { ok: false, error: info.externalReason, external: true }
    if (await status.isRunning(name)) return { ok: false, error: `「${name}${t("」已在运行")}` }
    return status.start(name, {
      args: opts.args || [],
      onLog: (line) => { log.logInfo(line); broadcast('log:line', line) },
      onEarlyExit: (info) => {
        const msg = `profile「${name}${t("」启动失败")}(${t("退出码")} ${info.code},${t("存活")} ${(info.aliveMs / 1000).toFixed(1)}s): ${info.summary}`
        log.logWarn(msg)
        broadcast('profile:failed', {
          profile: name,
          code: info.code,
          aliveMs: info.aliveMs,
          summary: info.summary,
          lines: info.lines,
        })
      },
    })
  })

  ipcMain.handle('profile:stop', async (_e, name, opts = {}) => {
    return status.stop(name, { force: opts.force })
  })

  ipcMain.handle('profile:create', async (_e, name) => {
    try {
      const info = profiles.createProfile(name)
      log.logInfo(`${t("创建")} profile: ${name}`)
      await pollStatus()
      return { ok: true, info }
    } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('profile:remove', async (_e, name) => {
    const info = profiles.profileInfo(name)
    if (info.external) return { ok: false, error: info.externalReason, external: true }
    try {
      profiles.removeProfile(name)
      log.logInfo(`${t("删除")} profile: ${name}`)
      await pollStatus()
      return { ok: true }
    } catch (e) { return { ok: false, error: e.message } }
  })

  // ---- 插件 ----
  ipcMain.handle('plugins:list', (_e, profile) => plugins.listPlugins(profile))

  ipcMain.handle('plugins:setEnabled', async (_e, profile, id, enabled) => {
    try {
      overrides.setEnabled(profile, id, enabled)
    } catch (e) {
      log.logWarn(`${t("插件启停被拒绝")}(${profile} / ${id}):${e.message}`)
      return { ok: false, error: e.message, external: Boolean(e.external) }
    }
    log.logInfo(`${t("插件")} ${enabled ? '启用' : '禁用'}: ${profile} / ${id}`)
    const running = await status.isRunning(profile)
    return { ok: true, disabledIds: overrides.disabledIds(profile), needRestart: running }
  })

  ipcMain.handle('plugins:uninstall', async (_e, profile, pkg) => {
    const info = profiles.profileInfo(profile)
    if (info.external) return { ok: false, error: info.externalReason, external: true }
    log.logInfo(`${t("卸载插件")}: ${profile} / ${pkg}`)
    return plugins.uninstall(profile, pkg)
  })

  ipcMain.handle('plugins:search', async (_e, query, selected) => {
    return sources.search(query, selected, {
      githubToken: store.getGithubToken(),
      insecureGitHub: Boolean(store.getSettings().insecureGitHub),
    })
  })

  ipcMain.handle('plugins:resolveDeps', async (_e, spec) => {
    return resolver.resolveDeps(spec)
  })

  ipcMain.handle('plugins:install', async (_e, profile, spec, opts = {}) => {
    const info = profiles.profileInfo(profile)
    if (info.external) return { ok: false, error: info.externalReason, external: true }
    return plugins.installWithDeps(profile, spec, {
      withDeps: opts.withDeps !== false,
      onLog: (line) => { log.logInfo(line); broadcast('log:line', line) },
    })
  })

  ipcMain.handle('plugins:update', async (_e, profile, pkg) => {
    const info = profiles.profileInfo(profile)
    if (info.external) return { ok: false, error: info.externalReason, external: true }
    log.logInfo(`${t("更新插件")}: ${profile} / ${pkg}`)
    return plugins.update(profile, pkg)
  })

  ipcMain.handle('plugins:detail', async (_e, pkg) => {
    return { url: await plugins.resolveDetailUrl(pkg) }
  })

  // ---- 密钥存储安全 ----
  ipcMain.handle('security:audit', () => security.audit())
  ipcMain.handle('security:harden', async () => {
    const r = security.hardenFilePerms()
    for (const x of r) log.logInfo(`${t("权限收紧")} ${x.file}: ${x.status}${x.error ? ' - ' + x.error : ''}`)
    return { ok: r.every((x) => x.status === 'hardened' || x.status === 'skip'), results: r }
  })

  // ---- 历史 / 诊断 / 更新 ----
  ipcMain.handle('history:list', (_e, profile) => history.listHistory(profile))

  ipcMain.handle('diagnose:run', async (_e, opts = {}) => {
    const r = await diagnose.runDiagnostics({ includeCrash: Boolean(opts && opts.includeCrash) })
    log.logInfo(`${t("诊断完成")}: ${r.checks.filter((c) => c.status === 'error').length} ${t("错误")}, ${r.checks.filter((c) => c.status === 'warn').length} ${t("警告")}`)
    return r
  })

  // 手动检查更新 → fresh;启动时由渲染层异步调用 → 命中缓存秒回
  ipcMain.handle('update:check', (_e, opts = {}) => update.checkUpdate({ fresh: Boolean(opts && opts.fresh) }))
  // 可选版本列表(ETARGET 时的出路:回退到已知可用版本)
  ipcMain.handle('update:versions', () => update.listVersions({ registry: store.getSettings().npmRegistry || null }))

  ipcMain.handle('update:do', async (_e, opts = {}) => {
    return update.doUpdate((evt) => {
      const line = typeof evt === 'string' ? evt : evt?.line
      // 心跳不写日志文件(避免刷屏),只进界面进度
      if (line && !(evt && evt.heartbeat)) log.logInfo(line)
      broadcast('update:progress', evt)
    }, {
      stopManaged: Boolean(opts.stopManaged),
      targetVersion: opts.targetVersion || null,
      registry: opts.registry || store.getSettings().npmRegistry || null,
      onChild: (child) => { activeInstallChild = child },
    }).finally(() => { activeInstallChild = null })
  })

  // 强制重装全局 dsh(npm 半更新 / EBUSY 之后的可靠修法)
  ipcMain.handle('update:reinstallDsh', async (_e, opts = {}) => {
    return update.reinstallDsh((evt) => {
      const line = typeof evt === 'string' ? evt : evt?.line
      // 心跳不写日志文件(避免刷屏),只进界面进度
      if (line && !(evt && evt.heartbeat)) log.logInfo(line)
      broadcast('update:progress', evt)
    }, {
      registry: (opts && opts.registry) || store.getSettings().npmRegistry || null,
      onChild: (child) => { activeInstallChild = child },
    }).finally(() => { activeInstallChild = null })
  })

  // 取消正在进行的安装/更新(用户点「取消」时调)
  ipcMain.handle('install:cancel', () => cancelActiveInstall())

  // ---- 管理器自更新 ----
  ipcMain.handle('self:check', async () => {
    const r = await selfupdate.checkLatest()
    log.logInfo(`${t("管理器更新检查")}:${t("当前")} ${r.current},${t("最新")} ${r.latest || '未知'}${r.error ? `(${r.error})` : ''}`)
    return r
  })
  ipcMain.handle('self:download', async (_e, kind = 'setup') => {
    const info = await selfupdate.checkLatest()
    if (info.error) return { ok: false, error: info.error }
    const asset = selfupdate.pickAsset(info.assets, kind)
    if (!asset) return { ok: false, error: `${t("该版本没有")}${kind === 'portable' ? '便携版' : '安装版'}${t("资产")}` }
    const emit = (percent, received, total) => {
      broadcast('self:progress', { phase: 'download', percent, received, total, line: `${t("下载中")} ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB` })
    }
    try {
      const r = await selfupdate.download(asset, { onProgress: emit })
      broadcast('self:progress', { phase: 'downloaded', percent: 100, line: t("✔ 下载完成,可立即安装") })
      return { ok: true, path: r.path, size: r.size, version: info.latest, kind }
    } catch (e) {
      log.logWarn(`${t("下载管理器更新包失败")}: ${e.message}`)
      broadcast('self:progress', { phase: 'failed', percent: 100, line: `✘ ${t("下载失败")}: ${e.message}` })
      return { ok: false, error: e.message }
    }
  })
  ipcMain.handle('self:install', (_e, filePath) => {
    const r = selfupdate.launchInstaller(filePath)
    if (r.ok) {
      log.logInfo(t("安装程序已启动,管理器即将退出"))
      // 先让安装程序起来,再退出,避免安装时文件被占用
      setTimeout(() => { quitting = true; app.quit() }, 800)
    }
    return r
  })
  ipcMain.handle('self:openRelease', () => selfupdate.openReleasePage())
  ipcMain.handle('self:version', () => ({ version: selfupdate.currentVersion(), page: selfupdate.RELEASES_PAGE }))

  // 更新/回滚前的进程预检(谁在占用全局 dsh)
  ipcMain.handle('update:preflight', () => update.runningWorkloads())

  // ---- 插件解析兼容性(新版 dsh 变更解析位置) ----
  ipcMain.handle('compat:check', async (_e, opts = {}) => {
    // quick = 只做解析层面的快速检查(不逐包真实加载),供启动时后台静默预检使用
    const deep = opts && opts.deep === false ? false : true
    const all = await compat.checkAll({ deep })
    log.logInfo(`${t("插件兼容性检查")}:${all.summary}`)
    for (const p of all.profiles) {
      for (const it of p.items || []) {
        if (it.state === 'ok') continue
        // 仅 profile 内不算失败(dsh 0.2.x 可直接解析),只记 info,避免刷一堆吓人的 WARN
        const line = `[${t("兼容性")}] ${p.profile} / ${it.name}: ${it.state} - ${it.detail}`
        if (it.severity === 'info') log.logInfo(line); else log.logWarn(line)
      }
    }
    if (all.desktop && !all.desktop.ok) log.logWarn(`[${t("桌面端")}] ${(all.desktop.problems || []).join('; ')}`)
    else if (all.desktop && (all.desktop.warnings || []).length) log.logInfo(`[${t("桌面端")}] ${all.desktop.warnings.join('; ')}`)
    return { ok: all.global.ok && all.profiles.every((p) => p.ok), ...all }
  })
  ipcMain.handle('compat:fix', async (_e, profile) => {
    const targets = profile ? [profile] : profiles.listProfiles().map((p) => p.name)
    const out = []
    for (const name of targets) {
      // 一键修复 = 删除上游已撤销的条目 + 重建断链联接 + 复验(仅 profile 内的健康插件不再被动)
      const r = await compat.repair(name, { deep: true, onLog: (l) => log.logInfo(l) })
      const line = r.skipped
        ? `[compat] ${name}: ${t("跳过")}(${r.reason})`
        : `[compat] ${name}: ${(r.results || []).map((x) => `${x.pkg}=${x.status}${x.verify && x.verify !== 'ok' ? '(' + x.verify + ')' : ''}`).join(', ')}${(r.removed || []).length ? ` | 已删除:${r.removed.join(',')}` : ''}${(r.patchesRemoved || []).length ? ` | 已清理过期patch:${r.patchesRemoved.join(',')}` : ''}`
      log.logInfo(line)
      broadcast('log:line', line)
      out.push(r)
    }
    const check = await compat.checkAll({ deep: false })
    return { ok: out.every((r) => r.ok), results: out, check }
  })

  ipcMain.handle('update:backups', () => update.listBackups())

  ipcMain.handle('update:rollback', async (_e, id, opts = {}) => {
    log.logInfo(`${t("回滚到备份")}: ${id}`)
    const r = await update.rollback(id, { stopManaged: Boolean(opts.stopManaged) })
    for (const s of r.steps || []) log.logInfo(`[${t("回滚")}] ${s.ok ? '✔' : '✘'} ${s.name}${s.detail ? ': ' + s.detail : ''}`)
    return r
  })

  // ---- 备份管理:手动删除 / 清空 / 立即按保留期清理 ----
  ipcMain.handle('backup:stats', () => update.backupStats())
  ipcMain.handle('backup:remove', (_e, id) => update.removeBackup(id))
  ipcMain.handle('backup:clear', () => update.clearBackups())
  ipcMain.handle('backup:prune', () => {
    const days = Number(store.getSettings().backupRetention) || 0
    const r = update.pruneBackups({ retentionDays: days })
    log.logInfo(`${t("立即清理备份")}:${r.skipped ? '保留策略为关闭,未删除' : `删除 ${(r.removed || []).length} 个`}`)
    return { ...r, retentionDays: days }
  })

  // ---- 官方桌面端 ----
  // 显式询问桌面端信息时用 fresh:用户在看卡片,要的是实时值
  ipcMain.handle('desktop:info', () => desktop.detectCached({ fresh: true }))
  ipcMain.handle('desktop:open', async () => {
    const info = desktop.detect()
    if (!info.exe) return { ok: false, error: t("未找到官方桌面端可执行文件") }
    try { await shell.openPath(info.exe); log.logInfo(`${t("打开官方桌面端")}: ${info.exe}`); return { ok: true, exe: info.exe } } catch (e) { return { ok: false, error: e.message } }
  })

  // ---- 设置 ----
  ipcMain.handle('i18n:get', () => ({ lang: i18n.getLanguage(), dict: i18n.dictionary() }))
  ipcMain.handle('settings:get', () => store.getSettings())
  ipcMain.handle('settings:set', (_e, patch) => {
    const r = store.setSettings(patch)
    // 主题变更立即广播,渲染层无需重启即生效
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'theme')) {
      try { broadcast('theme:changed', store.getSettings().theme) } catch { /* ignore */ }
    }
    // 语言变更:主进程立即生效(托盘、后续对话框),并通知渲染层重载
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'language')) {
      const lang = i18n.setLanguage(i18n.resolveLanguage(patch.language, app.getLocale()))
      try { if (trayHandle) trayHandle.update(status.isAnyRunning()) } catch { /* ignore */ }
      try { broadcast('language:changed', lang) } catch { /* ignore */ }
    }
    // 保留期变更后立即执行一次清理,用户不必等到下次启动
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'backupRetention')) {
      const days = Number(store.getSettings().backupRetention) || 0
      if (days > 0) { setTimeout(() => { try { update.pruneBackups({ retentionDays: days }) } catch { /* ignore */ } }, 200) }
    }
    return r
  })
  ipcMain.handle('settings:profile', (_e, name, patch) => store.setProfileSetting(name, patch))

  ipcMain.handle('github:token', () => store.getGithubToken())
  ipcMain.handle('github:setToken', (_e, t) => { store.setGithubToken(t); return { ok: true } })

  // ---- 余额 ----
  ipcMain.handle('balance:get', () => balance.getBalance())
  ipcMain.handle('balance:setKey', async (_e, key) => {
    const r = store.setApiKey(key ? String(key).trim() : null)
    log.logInfo(key ? t("已更新 API Key") : t("已清除 API Key"))
    return r
  })
  ipcMain.handle('balance:hasKey', () => store.hasApiKey())
  ipcMain.handle('balance:importDsh', () => balance.importFromDshCredentials())

  // ---- 环境检测 / 一键安装 ----
  ipcMain.handle('env:check', () => env.check())
  // 一键安装 dsh:流式输出 + 进度面板(以前用不流式的 execTool,用户只看到「没反应」)
  ipcMain.handle('env:installDsh', async () => {
    log.logInfo(t("一键安装 dsh"))
    return runEnvInstall('installDsh', t("正在安装 dsh"))
  })
  ipcMain.handle('env:installNode', async () => {
    log.logInfo(t("一键安装 Node.js"))
    return env.installNode((msg) => { log.logInfo(msg); broadcast('log:line', msg) })
  })
  ipcMain.handle('env:installNpm', async () => {
    log.logInfo(t("一键安装 npm"))
    const r = await env.installNpm((msg) => { log.logInfo(msg); broadcast('log:line', msg) })
    env.invalidateEnvCache()
    return r
  })
  ipcMain.handle('env:updateDsh', async () => {
    log.logInfo(t("更新 dsh"))
    const r = await runEnvInstall('updateDsh', t("正在更新 dsh"))
    env.invalidateEnvCache(); update.invalidateUpdateCache()
    return r
  })
  ipcMain.handle('env:uninstallDsh', async () => {
    log.logInfo(t("卸载 dsh"))
    const r = await runEnvInstall('uninstallDsh', t("正在卸载 dsh"))
    env.invalidateEnvCache(); update.invalidateUpdateCache()
    return r
  })
  ipcMain.handle('env:uninstallPnpm', async () => {
    log.logInfo(t("卸载 pnpm"))
    const r = await env.uninstallPnpm((msg) => { log.logInfo(msg); broadcast('log:line', msg) })
    env.invalidateEnvCache()
    return r
  })
  ipcMain.handle('env:uninstallNode', async () => {
    log.logInfo(t("卸载 Node.js"))
    const r = await env.uninstallNode((msg) => { log.logInfo(msg); broadcast('log:line', msg) })
    env.invalidateEnvCache()
    return r
  })

  // ---- 日志 / 系统 ----
  ipcMain.handle('logs:tail', () => log.tail(800))
  // 异常记录:界面启动时读一次决定要不要提示;用户也可以主动清空
  ipcMain.handle('crash:list', () => crash.list())
  ipcMain.handle('crash:clear', () => { crash.clear(); return { ok: true } })
  ipcMain.handle('open:path', (_e, p) => { try { shell.openPath(p) } catch { /* ignore */ } return { ok: true } })
  ipcMain.handle('open:external', (_e, url) => {
    try { shell.openExternal(url) } catch { /* ignore */ }
    return { ok: true }
  })
}

app.whenReady().then(() => {
  store.initSafeStorage(safeStorage)
  // 界面语言:system(跟随系统,非中文系统回落英文) | zh | en
  i18n.setLanguage(i18n.resolveLanguage(store.getSettings().language, app.getLocale()))
  paths.ensureManagerDirs()
  log.initLog()
  log.onLogLine((line) => broadcast('log:line', line))
  log.logInfo(`${APP_NAME} v${APP_VERSION} ${t("启动")}, DSH_HOME=${paths.dshHome}`)

  // 异常记录:必须在建窗之前装好,连启动阶段的异常也要留证据。
  // 只记录、不发送 —— 界面读到记录后由用户决定要不要生成报告。
  crash.initCrash()
  crash.install((entry) => { broadcast('crash:recorded', entry) })
  if (crash.count()) log.logWarn(`${t("检测到上次运行留下的异常记录")}: ${crash.count()}`)

  // 自注册:写入 ~/.dsh-manager/install.json,让 DSH 插件(dsh-harness-manager)能找到管理器
  // 仅在打包后写入,避免开发态把 electron.exe 当成管理器程序
  try {
    if (app.isPackaged) {
      require('node:fs').writeFileSync(paths.installInfoPath, JSON.stringify({
        exe: process.execPath,
        version: APP_VERSION,
        updatedAt: new Date().toISOString(),
      }, null, 2), 'utf8')
    }
  } catch (e) { log.logWarn(`install.json ${t("写入失败")}: ${e.message}`) }

  // 安全加固:启动时若检测到明文存储的密钥/Token,自动迁移为系统加密
  try {
    const c = store.load()
    for (const [field, label] of [['apiKeyEnc', 'API Key'], ['githubToken', 'GitHub Token']]) {
      const stored = c[field]
      if (typeof stored === 'string' && stored.startsWith('plain:')) {
        const plain = field === 'apiKeyEnc' ? store.getApiKey() : (() => { try { return Buffer.from(stored.slice(6), 'base64').toString('utf8') } catch { return null } })()
        if (plain) {
          const r = store.setApiKey ? (field === 'apiKeyEnc' ? store.setApiKey(plain) : (() => { store.setGithubToken(plain); return { ok: true } })()) : { ok: false }
          if (r.ok) log.logInfo(`✔ ${t("检测到明文存储的")} ${label},${t("已自动迁移为系统加密")}`)
          else log.logWarn(`${t("明文")} ${label} ${t("迁移失败")}: ${r.error}`)
        }
      }
    }
  } catch (e) { log.logWarn(`${t("密钥迁移检查失败")}: ${e.message}`) }

  registerIpc()
  createWindow()

  // 截图模式(app --screenshots):生成各视图截图到 docs/screenshots 后退出
  if (process.argv.includes('--screenshots')) {
    setTimeout(async () => {
      const fs = require('node:fs')
      const outDir = path.join(__dirname, 'docs', 'screenshots')
      fs.mkdirSync(outDir, { recursive: true })
      const views = ['overview', 'plugins', 'diagnose']
      await new Promise((r) => setTimeout(r, 3000))
      for (const v of views) {
        try {
          await mainWindow.webContents.executeJavaScript(`window.__switchView && window.__switchView('${v}')`)
          await new Promise((r) => setTimeout(r, 1600))
          const img = await mainWindow.webContents.capturePage()
          fs.writeFileSync(path.join(outDir, v + '.png'), img.toPNG())
          log.logInfo(`${t("截图完成")}: ${v}.png`)
        } catch (e) { log.logWarn(`${t("截图")} ${v} ${t("失败")}: ${e.message}`) }
      }
      app.exit(0)
    }, 100)
    return
  }

  trayHandle = trayMod.createTray({
    onStart: async () => {
      const r = await status.start('web', { onLog: (l) => { log.logInfo(l); broadcast('log:line', l) } })
      if (!r.ok) log.logWarn(`${t("托盘启动")} web ${t("失败")}: ${r.error}`)
    },
    onStop: async () => {
      const names = (await status.snapshot()).filter((s) => s.running).map((s) => s.name)
      for (const n of names) await status.stop(n, { force: false })
    },
    onShow: showWindow,
    onResetWindow: resetWindow,
    onReloadUi: reloadUi,
    onSoftwareRestart: restartWithSoftwareRendering,
    onQuit: () => app.quit(),
    isAnyRunning: () => lastStatusJson.includes('"running":true'),
  })

  statusTimer = setInterval(pollStatus, store.getSettings().pollIntervalMs || 2000)
  pollStatus()

  // 启动后延迟做两件后台维护工作(避开首屏,不阻塞界面):
  //  1) 按保留期自动清理旧备份  2) 静默快速插件兼容性预检
  setTimeout(async () => {
    try {
      const days = Number(store.getSettings().backupRetention) || 0
      if (days > 0) {
        const r = update.pruneBackups({ retentionDays: days })
        if ((r.removed || []).length) log.logInfo(`${t("启动自动清理备份")}:${t("删除")} ${r.removed.length} ${t("个")}(${t("保留最近")} ${days} ${t("天")})`)
      }
    } catch (e) { log.logWarn(`${t("自动清理备份失败")}: ${e.message}`) }
    try {
      const all = await compat.checkAll({ deep: false })   // 快速检查:只验证解析,不逐包真实加载
      const bad = all.profiles.filter((p) => !p.ok && !p.skipped)
      if (bad.length || !all.global.ok || (all.desktop && !all.desktop.ok)) {
        log.logWarn(`${t("启动预检发现插件解析问题")}:${all.summary}`)
        broadcast('compat:issue', { summary: all.summary, bad: bad.map((p) => p.profile) })
      } else {
        log.logInfo(`${t("启动预检通过")}:${all.summary}`)
      }
    } catch (e) { log.logWarn(`${t("启动预检失败")}: ${e.message}`) }
  }, 4000)

  // 全局快捷键之外的手动恢复入口:渲染层也可调
  ipcMain.handle('window:reset', () => { resetWindow(); return { ok: true } })
  ipcMain.handle('window:reload', () => { reloadUi(); return { ok: true } })
  ipcMain.handle('window:software-restart', () => { restartWithSoftwareRendering(); return { ok: true } })
  ipcMain.handle('window:info', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false }
    const b = mainWindow.getBounds()
    return {
      ok: true, bounds: b, sane: boundsAreSane(b), visible: mainWindow.isVisible(), minimized: mainWindow.isMinimized(),
      softwareRendering: Boolean(SOFTWARE_RENDERING), softwareSource: SOFTWARE_RENDERING,
    }
  })

  // 退出时询问是否一并关掉 dsh:直接退出会让人以为“管理器是控制台”,
  // 但用户可能并不想断掉正在用的会话 —— 每次退出都问一下。
  // 注意:这里的“在跑”必须用 snapshot 的 external(托管方)判断,而不是 adopted
  // (是不是本管理器启动的)——后者会把按端口认领到的 web 误当成外部 profile。
  app.on('before-quit', async (e) => {
    if (quitting) return
    e.preventDefault()
    if (statusTimer) clearInterval(statusTimer)

    // 判定“有没有在跑”必须可靠:探测失败也绝不静默当成“没在跑”,
    // 并且额外用 TCP 探端口兜底(不依赖 netstat / PID 缓存)。
    const running = await runningForQuit()
    quitting = true
    if (!running.length) {
      log.logInfo(t("退出管理器(没有运行中的 harness)"))
      app.exit(0)
      return
    }
    // 窗口可能已最小化到托盘:把窗口拿出来再弹模态框,否则对话框可能藏在后面
    try { if (mainWindow && !mainWindow.isVisible()) mainWindow.show() } catch { /* ignore */ }
    const names = running.map((s) => s.name).join('、')
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      title: t("退出管理器"),
      message: `${t("仍有")} ${running.length} ${t("个")} harness ${t("在运行")}(${names})`,
      detail: t("是否同时关闭它们?\\n\\n· 只退出管理器:dsh 继续运行,正在使用的界面(如 3080)不受影响。\\n· 退出并关闭 dsh:这些进程会被停止,相关会话断开。"),
      buttons: [t("只退出管理器"), t("退出并关闭 dsh"), t("取消")],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })

    if (choice === 2) { quitting = false; return }
    if (choice === 1) {
      log.logInfo(t("退出管理器:同时停止 harness"))
      try { await status.stopAll() } catch (err) { log.logWarn(`${t("停止")} harness ${t("失败")}: ${err.message}`) }
    } else {
      log.logInfo(t("退出管理器(保留正在运行的 harness)"))
    }
    app.exit(0)
  })

  app.on('window-all-closed', () => { /* 托盘常驻,不自动退出 */ })
})
