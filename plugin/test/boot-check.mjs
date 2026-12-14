// dsh-harness-manager 插件端到端自检
//   隔离环境创建 mgr-test profile → 安装本插件 → 真实启动 dsh web → 校验路由 → 停止清理
// 安全保证:使用独立的 DSH_HOME / DSH_MANAGER_HOME 与非默认端口,不读写真实的
//          ~/.dsh、~/.dsh-manager,也不影响正在运行的服务。
//
// 用法: node plugin/test/boot-check.mjs [--port 3099] [--keep] [--spec <安装源>]
//   --spec 默认 link:<本仓库>/plugin;验证 npm 发布包时用 --spec dsh-harness-manager
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..').replace(/\\/g, '/')
const argv = process.argv.slice(2)
const port = Number((argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : null) || 3099)
const keep = argv.includes('--keep')
const spec = argv.includes('--spec') ? argv[argv.indexOf('--spec') + 1] : `link:${pluginDir}`
const root = process.env.DSHM_CHECK_ROOT || path.resolve(here, '..', '..', '.dshm-plugin-check')
const profileDir = path.join(root, 'profiles', 'mgr-test')
const bootLog = path.join(root, 'boot.log')
const dshBin = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

if (!fs.existsSync(dshBin)) throw new Error(`未找到 dsh CLI: ${dshBin}`)

const results = []
async function check(label, fn) {
  try { await fn(); results.push({ label, ok: true }); console.log(`✔ ${label}`) }
  catch (e) { results.push({ label, ok: false, error: e.message }); console.log(`✘ ${label} — ${e.message}`) }
}

const env = { ...process.env, DSH_HOME: root, DSH_MANAGER_HOME: root }
const dsh = (...args) => execFileSync(process.execPath, [dshBin, ...args], { env, stdio: 'ignore' })

await cleanup(root)
fs.mkdirSync(path.dirname(profileDir), { recursive: true })

console.log(`[1/5] 从内置 web 模板创建测试 profile(${profileDir})`)
dsh('--profile', 'mgr-test', '--from-default-profile', 'web', '--dump-config')
await check('profile 已创建', () => fs.accessSync(path.join(profileDir, 'package.json')))

console.log(`[2/5] 安装插件(${spec})`)
dsh('plugin', '--profile', 'mgr-test', 'add', spec)
const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
await check('插件已加入 dsh.profile.bundles', () => {
  if (!(pkg.dsh?.profile?.bundles || []).includes('dsh-harness-manager')) throw new Error(JSON.stringify(pkg.dsh))
})

// install.json 用于验证「已安装」分支;故意指向不可执行文件,确认启动失败被优雅处理
const stub = path.join(root, 'stub.exe')
fs.writeFileSync(stub, 'stub')
fs.writeFileSync(path.join(root, 'install.json'),
  JSON.stringify({ exe: stub, version: '0.0.0-check', updatedAt: new Date().toISOString() }), 'utf8')

console.log(`[3/5] 启动 dsh web (127.0.0.1:${port}, --no-open)`)
const out = fs.openSync(bootLog, 'w')
const child = spawn(process.execPath, [dshBin, '--profile', 'mgr-test', '--port', String(port), '--no-open'],
  { cwd: profileDir, env, stdio: ['ignore', out, out], windowsHide: true })
fs.closeSync(out)

// pnpm 会在 profile 里为 link: 依赖建立目录联接(junction)。递归删除前先断开,
// 否则删除可能跟随联接走到插件源码目录。
function dropJunctions(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir) } catch { return }
  for (const name of entries) {
    const p = path.join(dir, name)
    let link = false
    try { link = fs.lstatSync(p).isSymbolicLink() } catch { /* 忽略 */ }
    if (link) {
      try { fs.rmdirSync(p) } catch { try { fs.unlinkSync(p) } catch { /* 忽略 */ } }
    } else if (name.startsWith('@')) {
      dropJunctions(p) // scoped 目录(如 @scope/pkg)
    }
  }
}

async function cleanup(dir) {
  dropJunctions(path.join(dir, 'profiles', 'mgr-test', 'node_modules'))
  dropJunctions(path.join(dir, 'profiles', 'node_modules')) // profile 共享依赖目录
  for (let i = 0; i < 3; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      if (!fs.existsSync(dir)) return true
    } catch { /* 句柄尚未释放 */ }
    await new Promise((r) => setTimeout(r, 800))
  }
  // 被 kill 的子进程树可能仍短暂持有目录句柄,交给独立进程稍后清理
  const code = `setTimeout(() => { for (let i = 0; i < 30; i++) { try { require('fs').rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }) } catch {} ; if (!require('fs').existsSync(${JSON.stringify(dir)})) break ; } }, 3000)`
  try {
    spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    console.log('  (已交给后台进程清理该目录)')
  } catch { /* 忽略 */ }
  return !fs.existsSync(dir)
}

const base = `http://127.0.0.1:${port}`

/* dsh 0.3 起,Web 服务对「非导航请求」一律先过浏览器信任围栏:首页带 ?token= 换到的 cookie
 * 之前,连插件自己注册的路由都是 401;带上 cookie 才是 200。所以每个探测都得先拿 cookie,
 * 不能用裸 fetch。(0.2.x 上多带这个 cookie 也无副作用。) */
let trustCookie = ''

function rememberCookie(res) {
  const pairs = (res.headers['set-cookie'] || []).map((c) => String(c).split(';')[0]).filter(Boolean)
  if (pairs.length) trustCookie = pairs.join('; ')
}

function readToken() {
  try { return (fs.readFileSync(bootLog, 'utf8').match(/token=([\w-]+)/) || [])[1] || null } catch { return null }
}

// 首页带 token 访问:用 node:http 而不是 fetch —— fetch 会带上 Sec-Fetch-* 等头,
// 会被 web app 的浏览器信任围栏判为「非导航请求」并返回 401。
function httpGetText(url, maxRedirects = 4, cookies = '') {
  const cookie = cookies || trustCookie
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: cookie ? { Cookie: cookie } : {} }, (res) => {
      const setCookie = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ')
      rememberCookie(res)
      const nextCookies = setCookie || cookie
      const code = res.statusCode || 0
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && maxRedirects > 0) {
        res.resume()
        resolve(httpGetText(new URL(res.headers.location, url).href, maxRedirects - 1, nextCookies))
        return
      }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: code, body, headers: res.headers }))
    })
    req.setTimeout(8000, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

// 带 cookie 的任意方法请求(插件路由用它;返回体按文本给,调用方自己 JSON.parse)
function request(url, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = trustCookie ? { Cookie: trustCookie } : {}
    if (body != null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = http.request(url, { method, headers }, (res) => {
      rememberCookie(res)
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode || 0, body: text, headers: res.headers }))
    })
    req.setTimeout(8000, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}

let ready = false
let indexHtmlReady = ''
for (let i = 0; i < 40 && !ready; i++) {
  await new Promise((r) => setTimeout(r, 750))
  const token = readToken()
  if (!token) continue
  try {
    const r = await httpGetText(`${base}/?token=${token}`)
    if (r.status === 200 && r.body.includes('__DSH_BOOT__')) { ready = true; indexHtmlReady = r.body }
  } catch { /* 还没起来 */ }
}
await check('服务就绪', () => { if (!ready) throw new Error('40 次探测后仍未就绪(0.3 起探测必须先带 token 换 cookie)') })

try {
  if (ready) {
    console.log('[4/5] 校验路由')
    await check('status.json:已安装分支(读取 install.json)', async () => {
      const r = await request(`${base}/dsh-manager/status.json`)
      if (r.status !== 200) throw new Error(`status=${r.status}(带 cookie 仍被拒:信任围栏没换到 cookie?)`)
      const d = JSON.parse(r.body)
      if (d.installed !== true || d.version !== '0.0.0-check') throw new Error(JSON.stringify(d))
    })
    await check('status.json:给出下载地址', async () => {
      const d = JSON.parse((await request(`${base}/dsh-manager/status.json`)).body)
      if (!/releases\/latest$/.test(d.downloadUrl || '')) throw new Error(String(d.downloadUrl))
    })
    await check('panel.js:可执行脚本', async () => {
      const r = await request(`${base}/dsh-manager/panel.js`)
      if (r.status !== 200) throw new Error(`status=${r.status}`)
      if (!/javascript/.test(r.headers['content-type'] || '')) throw new Error(String(r.headers['content-type']))
      if (!r.body.includes('__dshManagerPanel')) throw new Error('脚本内容不含守卫标识')
    })
    let indexHtml = null
    await check('index:已注入 panel.js 标签', async () => {
      // 就绪探测已经用 token 换过一次页了,这里直接复用同一份;token 还没出现时再等一轮
      let html = indexHtmlReady
      if (!html) {
        const token = readToken()
        if (!token) throw new Error('boot log 中未找到 token')
        html = (await httpGetText(`${base}/?token=${token}`)).body
      }
      indexHtml = html
      fs.writeFileSync(path.join(root, 'index.html'), html)
      if (!html.includes('<script defer src="/dsh-manager/panel.js"></script>')) {
        throw new Error(`bytes=${html.length} hasPanelRef=${html.includes('panel.js')} tail=${JSON.stringify(html.slice(-200))}`)
      }
    })

    // 官方 client-modules:dsh.client 声明应当变成启动图里的一行,并且 bundle 能直接取到
    let bootEntry = null
    await check('client-modules:本插件已进入 __DSH_BOOT__ 启动图', () => {
      const m = indexHtml && indexHtml.match(/globalThis\["__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\})<\/script>/)
      if (!m) throw new Error('页面里没有 __DSH_BOOT__ 启动图')
      const boot = JSON.parse(m[1])
      bootEntry = (boot.entries || []).find((e) => e.id === 'dsh-harness-manager') || null
      if (!bootEntry) throw new Error(`启动图条目:${(boot.entries || []).map((e) => e.id).join(', ').slice(0, 400)}`)
      fs.writeFileSync(path.join(root, 'boot-entry.json'), JSON.stringify(bootEntry, null, 2))
    })

    await check('client-modules:client bundle 可取到我们的注册代码', async () => {
      if (!bootEntry) throw new Error('没有启动图条目,跳过')
      const url = new URL(bootEntry.url, `${base}/`).href
      const res = await httpGetText(url)
      if (res.status !== 200) throw new Error(`HTTP ${res.status} ${url}`)
      if (!res.body.includes('__ModuleLoader__.load')) throw new Error('bundle 内没有 __ModuleLoader__.load 注册')
      if (!res.body.includes('dsh-harness-manager')) throw new Error('bundle 内没有本插件 id')
    })

    await check('launch:GET 返回 405', async () => {
      const r = await request(`${base}/dsh-manager/launch`)
      if (r.status !== 405) throw new Error(`status=${r.status}`)
    })
    await check('launch:非可执行文件优雅失败', async () => {
      const r = await request(`${base}/dsh-manager/launch`, { method: 'POST', body: '{}' })
      if (r.status !== 200) throw new Error(`status=${r.status}`)
      const d = JSON.parse(r.body)
      if (d.ok !== false || d.code !== 'LAUNCH_FAILED') throw new Error(JSON.stringify(d))
    })
  }
} finally {
  console.log('[5/5] 停止测试实例并清理')
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* 已退出 */ }
  // 等进程真正消失再删:句柄未释放时 Windows 会拒绝删除整个目录树
  for (let i = 0; i < 50; i++) {
    try { process.kill(child.pid, 0) } catch { break }
    await new Promise((r) => setTimeout(r, 300))
  }
  await new Promise((r) => setTimeout(r, 1500))
  if (keep) {
    console.log(`保留目录以便排查:${root}`)
  } else {
    await cleanup(root)
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
