'use strict'
// 脱敏:把可能带个人信息 / 凭据的片段换成占位符。
//
// 为什么放在「产出报告」这一层,而不是「发送」那一步:
// 诊断报告的设计目标是「用户看一眼就能贴进 issue」。如果只在发送时脱敏,
// 落盘的那份仍然是原样,用户复制粘贴、截图、拖文件时就绕过了它。所以在写盘前统一过一遍。
// 代价是本机看到的路径也变成 C:\Users\<user>\…;排查仍然够用,安全性更值。
//
// 取向是「宁可多脱」:漏掉一个令牌的代价,远高于多盖掉一个路径段。

const os = require('node:os')

// 进程内的 HOME,用来把自己的绝对路径整体换成 <home>
const HOME = (() => {
  try { return os.homedir() } catch { return '' }
})()

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const HOME_RE = HOME ? new RegExp(escapeRe(HOME), 'gi') : null

// 凭据类。顺序上先长后短,避免 github_pat_ 被 ghp_ 规则截断。
const TOKEN_RULES = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'ghp_<redacted>'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_<redacted>'],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, 'npm_<redacted>'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-<redacted>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, 'Bearer <redacted>'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<jwt>'],
  // key=value / token: value 形态的密钥。值限定为 ASCII 且 ≥12 位,
  // 这样「token: 已配置(余额功能可用)」这类中文正文不会被误伤。
  [/\b(api[_-]?key|apikey|token|secret|password|passwd)\b(\s*[:=]\s*)(["']?)[A-Za-z0-9._~+/=+-]{12,}\3/gi, '$1$2$3<redacted>$3'],
]

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g

// 用户目录。HOME_RE 已经处理了「自己的」目录,这里兜住「别人的 / 别的写法」。
const PATH_RULES = [
  [/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"',;]+/g, '$1<user>'],
  [/([A-Za-z]:[\\/]+Documents and Settings[\\/]+)[^\\/\s"',;]+/gi, '$1<user>'],
  [/(\/(?:home|Users)\/)[^/\s"',;]+/g, '$1<user>'],
]

/**
 * 脱敏一段文本。
 * @param {any} value 任意值(null 原样返回)
 * @returns {string|null}
 */
function redact(value) {
  if (value === null || value === undefined) return value
  let s = typeof value === 'string' ? value : String(value)
  if (HOME_RE) s = s.replace(HOME_RE, '<home>')
  for (const [re, to] of TOKEN_RULES) s = s.replace(re, to)
  s = s.replace(EMAIL_RE, '<email>')
  for (const [re, to] of PATH_RULES) s = s.replace(re, to)
  return s
}

/**
 * 递归脱敏(对象 / 数组)。深度与数组长度都设上限,避免异常对象把报告撑爆。
 */
function redactDeep(value, depth = 0) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth > 6) return '<deep>'
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactDeep(v, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1)
    return out
  }
  return redact(String(value))
}

// 脱敏之后仍然「像敏感信息」的残留。给报告预览做二次校验:
// 规则没覆盖到的写法,用户能在点「复制」之前看到。
const SUSPICIOUS = [
  { kind: 'token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g },
  { kind: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { kind: 'absolute-path', re: /[A-Za-z]:[\\/]+Users[\\/]+(?!<user>)[^\\/\s"',;]+/gi },
]

/**
 * 检查文本里还有没有像敏感信息的东西。
 * @returns {{kind: string, count: number, sample: string}[]}
 */
function scan(text) {
  const s = String(text == null ? '' : text)
  const found = []
  for (const { kind, re } of SUSPICIOUS) {
    const m = s.match(re)
    if (m && m.length) found.push({ kind, count: m.length, sample: redact(m[0]).slice(0, 120) })
  }
  return found
}

module.exports = { redact, redactDeep, scan }
