'use strict'
// release-manifest 生成器回归:只用临时目录里的假产物,不接触真实 dist/ 或 Release。
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { buildManifest, writeManifestAtomic, assetName, validateManifestShape } = require('./release-manifest')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dshm-manifest-test-'))
const CLI = path.join(__dirname, 'release-manifest.js')
let passed = 0
function ok(name, cond) {
  assert.ok(cond, name)
  passed++
  console.log(`  ✓ ${name}`)
}
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }
function fixture(name, version) {
  const dir = path.join(ROOT, name)
  const dist = path.join(dir, 'dist')
  fs.mkdirSync(dist, { recursive: true })
  const pkg = path.join(dir, 'package.json')
  fs.writeFileSync(pkg, JSON.stringify({ name: 'fixture', version }))
  return { dir, dist, pkg }
}
async function rejects(name, fn, pattern) {
  await assert.rejects(fn, pattern)
  passed++
  console.log(`  ✓ ${name}`)
}

;(async () => {
  const publishedAt = '2026-12-21T12:00:00.000Z'
  try {
    console.log('=== 1. 两份真实存在的产物 → 完整清单 ===')
    {
      const fx = fixture('both', '9.8.7')
      const setup = Buffer.from('fake-installer-payload\n', 'utf8')
      const portable = crypto.randomBytes(4096)
      fs.writeFileSync(path.join(fx.dist, assetName('9.8.7', 'setup')), setup)
      fs.writeFileSync(path.join(fx.dist, assetName('9.8.7', 'portable')), portable)
      // 同目录里别的版本/无关文件不能被误收
      fs.writeFileSync(path.join(fx.dist, assetName('9.8.6', 'setup')), 'old')
      fs.writeFileSync(path.join(fx.dist, 'unrelated.exe'), 'nope')
      const m = await buildManifest({ dir: fx.dist, packagePath: fx.pkg, tag: 'v9.8.7', repo: 'owner/repo', publishedAt })
      assert.deepEqual(m, {
        schema: 1,
        product: 'DeepSeekHarnessManager',
        version: '9.8.7',
        channel: 'stable',
        publishedAt,
        assets: {
          setup: {
            name: 'DeepSeek-Harness-Manager-9.8.7-setup.exe',
            size: setup.length,
            sha256: sha(setup),
            url: 'https://github.com/owner/repo/releases/download/v9.8.7/DeepSeek-Harness-Manager-9.8.7-setup.exe',
          },
          portable: {
            name: 'DeepSeek-Harness-Manager-9.8.7-portable.exe',
            size: portable.length,
            sha256: sha(portable),
            url: 'https://github.com/owner/repo/releases/download/v9.8.7/DeepSeek-Harness-Manager-9.8.7-portable.exe',
          },
        },
        releaseNotes: 'https://github.com/owner/repo/releases/tag/v9.8.7',
      })
      passed++
      console.log('  ✓ 字段、文件名、字节数、SHA-256 与独立计算完全一致')
      ok('只收录当前版本的实际产物', !JSON.stringify(m).includes('9.8.6') && !JSON.stringify(m).includes('unrelated'))

      const out = path.join(fx.dir, 'out', 'release-manifest.json')
      await writeManifestAtomic(m, out)
      const disk = JSON.parse(fs.readFileSync(out, 'utf8'))
      assert.deepEqual(disk, m)
      ok('原子写入后 JSON 可解析且与内存对象一致', true)
      ok('无临时文件残留', fs.readdirSync(path.dirname(out)).join(',') === 'release-manifest.json')
    }

    console.log('=== 2. 只有其中一份产物 → 只记录实际存在的那份 ===')
    {
      const fx = fixture('portable-only', '1.2.3')
      const buf = Buffer.from('portable-only')
      fs.writeFileSync(path.join(fx.dist, assetName('1.2.3', 'portable')), buf)
      const m = await buildManifest({ dir: fx.dist, packagePath: fx.pkg, tag: 'v1.2.3', publishedAt })
      assert.deepEqual(Object.keys(m.assets), ['portable'])
      ok('缺失的 setup 不写入清单', m.assets.setup === undefined)
      ok('存在的 portable 哈希正确', m.assets.portable.sha256 === sha(buf))
    }

    console.log('=== 3. 内容改变 → 哈希和大小随文件改变 ===')
    {
      const fx = fixture('changed', '2.0.0')
      const file = path.join(fx.dist, assetName('2.0.0', 'setup'))
      fs.writeFileSync(file, 'short')
      const a = await buildManifest({ dir: fx.dist, packagePath: fx.pkg, tag: 'v2.0.0', publishedAt })
      fs.writeFileSync(file, 'a longer replacement payload')
      const b = await buildManifest({ dir: fx.dist, packagePath: fx.pkg, tag: 'v2.0.0', publishedAt })
      ok('哈希不是写死的', a.assets.setup.sha256 !== b.assets.setup.sha256 && b.assets.setup.sha256 === sha(Buffer.from('a longer replacement payload')))
      ok('大小随真实文件改变', a.assets.setup.size === 5 && b.assets.setup.size === 28)
    }

    console.log('=== 4. 错误输入拒绝生成 ===')
    {
      const fx = fixture('none', '3.0.0')
      await rejects('没有任何安装包 → 拒绝', () => buildManifest({ dir: fx.dist, packagePath: fx.pkg, tag: 'v3.0.0', publishedAt }), /未找到/)
      const fx2 = fixture('mismatch', '3.0.1')
      fs.writeFileSync(path.join(fx2.dist, assetName('3.0.1', 'setup')), 'x')
      await rejects('tag 与 package.json 版本不一致 → 拒绝', () => buildManifest({ dir: fx2.dist, packagePath: fx2.pkg, tag: 'v3.0.9', publishedAt }), /不一致/)
      const fx3 = fixture('empty', '3.0.2')
      fs.writeFileSync(path.join(fx3.dist, assetName('3.0.2', 'setup')), '')
      await rejects('空文件 → 拒绝', () => buildManifest({ dir: fx3.dist, packagePath: fx3.pkg, tag: 'v3.0.2', publishedAt }), /空文件/)
      await rejects('不存在的产物目录 → 拒绝', () => buildManifest({ dir: path.join(fx3.dir, 'missing'), packagePath: fx3.pkg, tag: 'v3.0.2', publishedAt }), /目录不存在/)
      await rejects('无效时间 → 拒绝', () => buildManifest({ dir: fx2.dist, packagePath: fx2.pkg, tag: 'v3.0.1', publishedAt: 'not-a-date' }), /无效的发布时间/)
      await rejects('非法仓库名 → 拒绝', () => buildManifest({ dir: fx2.dist, packagePath: fx2.pkg, tag: 'v3.0.1', repo: 'x/y/z', publishedAt }), /无效的仓库名/)
      const fx4 = fixture('nodist', '3.0.3')
      fs.rmSync(fx4.dist, { recursive: true, force: true })
      await rejects('dist 缺失 → 拒绝', () => buildManifest({ dir: fx4.dist, packagePath: fx4.pkg, tag: 'v3.0.3', publishedAt }), /目录不存在/)
    }

    console.log('=== 5. CLI 真实退出码与输出文件 ===')
    {
      const fx = fixture('cli-ok', '4.5.6')
      fs.writeFileSync(path.join(fx.dist, assetName('4.5.6', 'setup')), 'cli-payload')
      const out = path.join(fx.dir, 'manifest.json')
      const stdout = execFileSync(process.execPath, [CLI, '--dir', fx.dist, '--package', fx.pkg, '--tag', 'v4.5.6', '--repo', 'owner/repo', '--published-at', publishedAt, '--out', out], { encoding: 'utf8' })
      ok('CLI 成功并打印产物信息', stdout.includes('setup: DeepSeek-Harness-Manager-4.5.6-setup.exe') && fs.existsSync(out))
      const good = JSON.parse(fs.readFileSync(out, 'utf8'))
      validateManifestShape(good)
      ok('CLI 产物通过结构校验', true)
      let err = null
      try {
        execFileSync(process.execPath, [CLI, '--dir', fx.dist, '--package', fx.pkg, '--tag', 'v0.0.1', '--out', path.join(fx.dir, 'bad.json')], { encoding: 'utf8', stdio: 'pipe' })
      } catch (e) { err = e }
      ok('CLI 失败时退出码非 0', err && err.status === 1)
      ok('CLI 失败时不写输出文件', !fs.existsSync(path.join(fx.dir, 'bad.json')))
    }

    console.log(`\nrelease-manifest tests: ${passed} assertions passed`)
  } finally {
    fs.rmSync(ROOT, { recursive: true, force: true })
  }
})().catch((e) => {
  console.error('release-manifest tests FAILED:', e)
  fs.rmSync(ROOT, { recursive: true, force: true })
  process.exit(1)
})
