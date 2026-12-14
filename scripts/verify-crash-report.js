'use strict'
// 离线自检:脱敏规则 + 崩溃记录 + 问题报告端到端。
//
// 隔离:DSH_HOME 与 DSH_MANAGER_HOME 都指向临时目录,绝不读写用户真实的 profile / 配置。
// 用法:node scripts/verify-crash-report.js   (退出码 0 = 全过)

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// ---- 必须在 require 业务模块之前设好,paths.js 在加载时就会读它们 ----
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dshm-verify-'))
process.env.DSH_MANAGER_HOME = path.join(tmpRoot, 'manager')
process.env.DSH_HOME = path.join(tmpRoot, 'dsh')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })

const { redact, scan } = require('../src/redact')
const crash = require('../src/crash')
const diagnose = require('../src/diagnose')

const HOME = os.homedir()
const FAKE_TOKEN = 'c'.repeat(36)
let failed = 0

function check(name, cond, detail) {
  if (cond) {
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail ? `  → ${detail}` : ''}`)
  }
}

// ---------------- 1. 脱敏 ----------------
console.log('\n[1] 脱敏规则')

check('绝对路径里的用户名被替换',
  !redact('C:\\Users\\alice\\AppData\\Roaming\\npm\\dsh.cmd').includes('alice'),
  redact('C:\\Users\\alice\\AppData\\Roaming\\npm\\dsh.cmd'))

check('本机 HOME 整体替换成 <home>',
  redact(`${HOME}\\projects\\x.js`).startsWith('<home>'),
  redact(`${HOME}\\projects\\x.js`))

check('POSIX 用户目录被替换',
  redact('/home/bob/.ssh/id_rsa') === '/home/<user>/.ssh/id_rsa',
  redact('/home/bob/.ssh/id_rsa'))

check('GitHub token 被抹掉',
  !redact(`token ghp_${'a'.repeat(36)} end`).includes('a'.repeat(36)))

check('npm token 被抹掉',
  !redact(`npm_${'b'.repeat(36)}`).includes('b'.repeat(36)))

check('sk- 形式密钥被抹掉',
  !redact(`sk-${'A1b2'.repeat(6)}`).includes('A1b2'.repeat(6)))

check('Bearer 凭据被抹掉',
  redact('Authorization: Bearer abcdefghijklmnopqrst') === 'Authorization: Bearer <redacted>',
  redact('Authorization: Bearer abcdefghijklmnopqrst'))

check('邮箱被替换',
  redact('联系 someone@example.com 谢谢') === '联系 <email> 谢谢',
  redact('联系 someone@example.com 谢谢'))

check('中文正文不被误伤(不over-redact)',
  redact('token: 已配置(余额功能可用)') === 'token: 已配置(余额功能可用)',
  redact('token: 已配置(余额功能可用)'))

check('干净文本不产生残留告警',
  scan('一切正常的诊断文本,没有敏感信息').length === 0)

check('泄漏的 token 能被 scan 抓到',
  scan(`ghp_${'d'.repeat(36)}`).some((x) => x.kind === 'token'))

// ---------------- 2. 崩溃记录 ----------------
console.log('\n[2] 崩溃记录(落盘 + 脱敏)')

crash.initCrash()
crash.record('selftest', new Error(`boom at ${HOME}\\x.js token ghp_${FAKE_TOKEN}`), { dir: `${HOME}\\y`, tag: 'unit' })

const storePath = path.join(process.env.DSH_MANAGER_HOME, 'crashes', 'recent.json')
check('记录条数为 1', crash.count() === 1, `count=${crash.count()}`)
check('已落盘到 crashes/recent.json', fs.existsSync(storePath))
check('落盘内容不含注入的令牌',
  !fs.readFileSync(storePath, 'utf8').includes(FAKE_TOKEN))
check('落盘内容不含真实用户名',
  !fs.readFileSync(storePath, 'utf8').includes(HOME),
  `文件里仍出现 ${HOME}`)

const entry = crash.list()[0] || {}
const dump = [entry.message, entry.stack, JSON.stringify(entry.extra)].join('\n')
check('内存记录同样已脱敏', !dump.includes(FAKE_TOKEN) && !dump.includes(HOME))
check('保留了 scope 与时间', entry.scope === 'selftest' && Boolean(entry.time))

// 环形上限:不该无限增长
for (let i = 0; i < 20; i++) crash.record('selftest-bulk', new Error(`e${i}`))
check('记录条数被限制在上限内', crash.count() <= 10, `count=${crash.count()}`)

crash.clear()
check('clear() 清空', crash.count() === 0)

// ---------------- 3. 问题报告端到端 ----------------
console.log('\n[3] 问题报告(includeCrash 端到端)')

crash.record('render-process-gone', {
  name: 'RendererGone',
  message: `reason=crashed exitCode=139 at ${HOME}\\renderer.js`,
})

diagnose.runDiagnostics({ includeCrash: true }).then((r) => {
  check('返回了检查项', Array.isArray(r.checks) && r.checks.length > 0, `checks=${(r.checks || []).length}`)
  check('返回了预览文本', typeof r.preview === 'string' && r.preview.length > 200)
  check('报告包含崩溃上下文', r.preview.includes('崩溃上下文'))
  check('报告包含日志尾部', r.preview.includes('日志尾部'))
  check('报告含生成说明(是否发送由用户决定)',
    r.preview.includes('是否发送完全由你决定'))
  check('报告不含真实用户名', !r.preview.includes(HOME), `仍出现 ${HOME}`)
  check('报告不含注入的令牌', !r.preview.includes(FAKE_TOKEN))
  check('报告已写盘', Boolean(r.reportPath) && fs.existsSync(r.reportPath), r.reportPath || '(空路径)')
  check('findings 是数组', Array.isArray(r.findings), typeof r.findings)
  check('crashCount 已回传', r.crashCount === 1, `crashCount=${r.crashCount}`)

  // 平诊(不带 includeCrash)不该拖出日志尾部
  return diagnose.runDiagnostics({ includeCrash: false })
}).then((r2) => {
  check('平诊不含日志尾部', !r2.preview.includes('日志尾部'))
  check('平诊不含崩溃上下文', !r2.preview.includes('崩溃上下文'))

  // 收尾:删掉临时目录,不留测试残留
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }

  console.log(`\n结果: ${failed === 0 ? 'PASS' : `${failed} 项失败`}`)
  process.exit(failed === 0 ? 0 : 1)
}).catch((e) => {
  console.error('\n自检异常:', e && e.stack ? e.stack : e)
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exit(1)
})
