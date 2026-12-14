'use strict'
// 崩溃上下文:把主进程/渲染进程的异常记在本机,供「问题报告」使用。
//
// 定位:只负责**记录**,不负责发送。管理器没有上报端点,也不打算有
// (见 PRIVACY.md)。这里做的唯一一件事是:别让异常无声无息地消失。
//
// 以前的行为:未捕获异常只进 stdout,用户看到的是「窗口自己关了」或「点了没反应」,
// 回头看日志也未必留得下(run 完就退出)。现在记进 reports/ 同级的 crashes/ 目录,
// 界面启动时能读到,并给出「生成问题报告」入口。
//
// 两点刻意的取舍:
// 1. 安装 uncaughtException 处理器后进程不会自动退出。对这类「控制台」应用是划算的:
//    状态都在磁盘上,继续运行的风险远小于「用户什么都没看到就没了」。
//    但也因此必须留下痕迹 —— 记录 + 日志 + 界面提示,三者缺一不可。
// 2. 记录时就脱敏,而不是等到展示或发送时。避免任何一条路径绕过 redact。

const fs = require('node:fs')
const path = require('node:path')
const { managerDirs } = require('./paths')
const log = require('./log')
const { redact, redactDeep } = require('./redact')

const MAX_ENTRIES = 10
const MAX_STACK_CHARS = 6000

let entries = []
let storeFile = null
let notifier = null
let recording = false
let installed = false

/** 读取上次运行留下的异常记录(用 DSH_MANAGER_HOME 隔离测试时不污染真实目录) */
function initCrash() {
  try {
    fs.mkdirSync(managerDirs.crashes, { recursive: true })
    storeFile = path.join(managerDirs.crashes, 'recent.json')
  } catch {
    storeFile = null
  }
  try {
    const raw = storeFile ? fs.readFileSync(storeFile, 'utf8') : ''
    const arr = raw ? JSON.parse(raw) : []
    entries = Array.isArray(arr) ? arr.slice(-MAX_ENTRIES) : []
  } catch {
    entries = []
  }
}

function persist() {
  if (!storeFile) return
  try {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true })
    fs.writeFileSync(storeFile, JSON.stringify(entries, null, 2), 'utf8')
  } catch {
    /* 记不下来也不能影响主流程 */
  }
}

/** 把任意 thrown 值整理成可记录的形态(字符串、Error、普通对象都可能出现) */
function describe(err) {
  if (err === null || err === undefined) return { name: 'Error', message: '未知错误', stack: '' }
  if (typeof err === 'string') return { name: 'Error', message: err, stack: '' }
  if (typeof err !== 'object') return { name: 'Error', message: String(err), stack: '' }
  const name = err.name ? String(err.name) : 'Error'
  const message = err.message ? String(err.message) : (() => {
    try { return JSON.stringify(err) } catch { return String(err) }
  })()
  const stack = typeof err.stack === 'string' ? err.stack.slice(0, MAX_STACK_CHARS) : ''
  return { name, message, stack }
}

/**
 * 记录一次异常。
 * @param {string} scope 来源,如 'uncaughtException' / 'render-process-gone'
 * @param {any} err 异常本身
 * @param {object} [extra] 附加上下文(会被递归脱敏)
 */
function record(scope, err, extra) {
  // 防止「记录过程本身抛错 → 又被 uncaughtException 捕获 → 再记录」的死循环
  if (recording) return null
  recording = true
  try {
    const d = describe(err)
    const entry = {
      time: new Date().toISOString(),
      scope: String(scope || 'main'),
      name: redact(d.name),
      message: redact(d.message),
      stack: redact(d.stack),
    }
    if (extra !== undefined) entry.extra = redactDeep(extra)

    entries.push(entry)
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES)
    persist()

    try { log.logError(`${entry.scope}: ${entry.name}: ${entry.message}`) } catch { /* ignore */ }

    if (typeof notifier === 'function') {
      try { notifier(entry) } catch { /* 界面没起来也不影响记录 */ }
    }
    return entry
  } catch (e) {
    try { log.logError(`crash.record ${'记录失败'}: ${e && e.message}`) } catch { /* ignore */ }
    return null
  } finally {
    recording = false
  }
}

/** 最近的异常(已脱敏)。渲染层启动时用它决定是否显示提示条。 */
function list() {
  return entries.slice()
}

function count() {
  return entries.length
}

function clear() {
  entries = []
  persist()
}

function setNotifier(fn) {
  notifier = typeof fn === 'function' ? fn : null
}

/**
 * 安装全局处理器。必须在 app ready 之后、创建窗口之前调用,
 * 这样启动阶段的异常也能被记下来。
 */
function install(notify) {
  if (notify) setNotifier(notify)
  if (installed) return
  installed = true

  process.on('uncaughtException', (err) => {
    record('uncaughtException', err)
  })
  process.on('unhandledRejection', (reason) => {
    record('unhandledRejection', reason)
  })
}

module.exports = { initCrash, record, list, count, clear, setNotifier, install }
