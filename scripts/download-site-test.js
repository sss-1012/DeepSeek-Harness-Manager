'use strict'
// 下载中心纯逻辑回归 + 静态 HTML 契约检查(不依赖网络或浏览器)。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

let passed = 0
function ok(name, cond) {
  assert.ok(cond, name)
  passed++
  console.log(`  ✓ ${name}`)
}
function eq(actual, expected, name) {
  assert.deepEqual(actual, expected, name)
  passed++
  console.log(`  ✓ ${name}`)
}
function throws(fn, pattern, name) {
  assert.throws(fn, pattern, name)
  passed++
  console.log(`  ✓ ${name}`)
}

function rawRelease(overrides = {}) {
  const tag = overrides.tagName || 'v1.2.3'
  const version = tag.replace(/^v/, '')
  return {
    tag_name: tag,
    name: `DeepSeek Harness Manager ${tag}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-14T16:19:31Z',
    html_url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/tag/${tag}`,
    body: '## 更新\n\n- 修复了一个**重要**问题。',
    assets: [
      { name: `DeepSeek-Harness-Manager-${version}-setup.exe`, size: 100, browser_download_url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/${tag}/DeepSeek-Harness-Manager-${version}-setup.exe`, url: 'https://api.github.com/repos/sss-1012/DeepSeek-Harness-Manager/releases/assets/1' },
      { name: `DeepSeek-Harness-Manager-${version}-portable.exe`, size: 90, browser_download_url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/${tag}/DeepSeek-Harness-Manager-${version}-portable.exe`, url: 'https://api.github.com/repos/sss-1012/DeepSeek-Harness-Manager/releases/assets/2' },
      { name: 'release-manifest.json', size: 900, browser_download_url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/${tag}/release-manifest.json`, url: 'https://api.github.com/repos/sss-1012/DeepSeek-Harness-Manager/releases/assets/3' },
      { name: 'SHA256SUMS.txt', size: 200, browser_download_url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/${tag}/SHA256SUMS.txt` },
    ],
    ...overrides,
  }
}

function rawManifest(release, patch = {}) {
  const tag = release.tag_name || release.tagName
  const version = tag.replace(/^v/, '')
  const a = (kind, size) => ({
    name: `DeepSeek-Harness-Manager-${version}-${kind}.exe`,
    size,
    sha256: 'a'.repeat(64),
    url: `https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/${tag}/DeepSeek-Harness-Manager-${version}-${kind}.exe`,
  })
  return {
    schema: 1,
    product: 'DeepSeekHarnessManager',
    version,
    channel: 'stable',
    publishedAt: '2026-12-14T16:19:31.000Z',
    assets: { setup: a('setup', 100), portable: a('portable', 90) },
    releaseNotes: release.html_url || release.htmlUrl,
    ...patch,
  }
}

;(async () => {
  const data = await import(pathToFileURL(path.join(__dirname, '..', 'site', 'release-data.mjs')).href)
  const ROOT = path.resolve(__dirname, '..')

  console.log('=== 1. Release 过滤、校验与排序 ===')
  {
    throws(() => data.parseStableReleases({ message: 'API rate limit exceeded' }), /不是数组/, '非数组响应被拒绝')
    const stableOld = rawRelease({ tagName: 'v1.0.0', published_at: '2026-01-01T00:00:00Z' })
    const stableNew = rawRelease({ tagName: 'v1.2.3' })
    const draft = rawRelease({ tagName: 'v9.0.0-draft', draft: true })
    const pre = rawRelease({ tagName: 'v9.0.0-rc.1', prerelease: true })
    const badUrl = rawRelease({ html_url: 'https://example.com/not-a-release' })
    const badDate = rawRelease({ published_at: 'not-a-date' })
    const malformed = rawRelease({ tagName: 'v1.1.0' })
    malformed.assets = [
      { name: 'evil.exe', size: 10, browser_download_url: 'https://evil.example/evil.exe' },
      { name: 'DeepSeek-Harness-Manager-1.1.0-setup.exe', size: -1, browser_download_url: 'https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/v1.1.0/x.exe' },
      { name: 'DeepSeek-Harness-Manager-1.1.0-setup.exe', size: 10, browser_download_url: 'https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/v1.1.0/DeepSeek-Harness-Manager-1.1.0-setup.exe' },
    ]
    const list = data.parseStableReleases([draft, stableOld, pre, stableNew, badUrl, badDate, null, malformed])
    eq(list.map((r) => r.tagName), ['v1.2.3', 'v1.1.0', 'v1.0.0'], '过滤 draft/pre-release/坏条目并按发布时间倒序')
    eq(list[0].version, '1.2.3', '标准化版本号去掉 v')
    eq(list[1].assets.length, 1, '丢弃非官方地址与非法大小，只保留可信资产')
    eq(list[0].assets.find((a) => a.name === 'release-manifest.json').apiUrl, 'https://api.github.com/repos/sss-1012/DeepSeek-Harness-Manager/releases/assets/3', '保留 manifest 的 API 地址')
  }

  console.log('=== 2. 下载入口只来自实际资产 ===')
  {
    const release = data.parseStableReleases([rawRelease()])[0]
    const found = data.findDownloadAssets(release)
    eq(Object.keys(found), ['setup', 'portable'], '识别 setup 与 portable')
    const onlySetup = data.parseStableReleases([rawRelease({ assets: [rawRelease().assets[0]] })])[0]
    eq(Object.keys(data.findDownloadAssets(onlySetup)), ['setup'], '缺少 portable 时不会凭空生成入口')
    const wrongVersion = rawRelease({ assets: [rawRelease({ tagName: 'v2.0.0' }).assets[0]] })
    const parsedWrong = data.parseStableReleases([wrongVersion])[0]
    eq(Object.keys(data.findDownloadAssets(parsedWrong)), [], '资产版本与 tag 不一致时不生成入口')
    ok('能定位 manifest 资产', data.findManifestAsset(release)?.name === 'release-manifest.json')
    ok('没有 manifest 时返回 null', data.findManifestAsset({ assets: [] }) === null)
  }

  console.log('=== 3. 清单与 Release 交叉校验 ===')
  {
    const release = data.parseStableReleases([rawRelease()])[0]
    const valid = data.validateManifest(rawManifest(release), release)
    eq(Object.keys(valid.assets), ['setup', 'portable'], '完整清单通过并返回两种资产')
    eq(valid.releaseNotes, release.htmlUrl, 'Release 来源保持 GitHub 地址')

    const cases = [
      ['版本不一致', rawManifest(release, { version: '0.9.9' }), /版本/],
      ['product 不一致', rawManifest(release, { product: 'Other' }), /product/],
      ['channel 不是 stable', rawManifest(release, { channel: 'beta' }), /stable/],
      ['schema 未知', rawManifest(release, { schema: 2 }), /schema/],
      ['无资产', rawManifest(release, { assets: {} }), /没有可下载/],
      ['额外未知资产', rawManifest(release, { assets: { ...rawManifest(release).assets, malware: rawManifest(release).assets.setup } }), /未知资产/],
    ]
    for (const [name, manifest, pattern] of cases) throws(() => data.validateManifest(manifest, release), pattern, name)

    for (const [name, mutate, pattern] of [
      ['文件名错误', (m) => { m.assets.setup.name = 'renamed-setup.exe' }, /文件名/],
      ['大小与 Release 不一致', (m) => { m.assets.setup.size = 101 }, /大小/],
      ['下载地址与 Release 不一致', (m) => { m.assets.setup.url = 'https://evil.example/a.exe' }, /下载地址/],
      ['SHA-256 不是 64 位小写十六进制', (m) => { m.assets.setup.sha256 = 'abc' }, /SHA-256/],
      ['Release 来源不一致', (m) => { m.releaseNotes = 'https://github.com/evil/repo/releases/tag/v1.2.3' }, /来源/],
      ['列出的文件不在 Release 内', (m) => { release.assets = [] }, /不存在/],
    ]) {
      const m = rawManifest(release)
      mutate(m)
      throws(() => data.validateManifest(m, release), pattern, name)
    }
  }

  console.log('=== 4. 展示格式与摘要清洗 ===')
  {
    eq(data.formatBytes(103881751), '99.1 MB', 'setup 字节数 → 99.1 MB')
    eq(data.formatBytes(103663370), '98.9 MB', 'portable 字节数 → 98.9 MB')
    eq(data.formatBytes(0), '0 B', '0 字节可显示')
    eq(data.formatExactBytes(103881751), '103,881,751 字节', '精确字节带千位分隔')
    eq(data.formatDateUTC('2026-12-14T16:19:31Z'), '2026-12-14', 'UTC 日期按 UTC 输出，不因时区漂移')
    eq(data.formatDateTimeUTC('2026-12-14T16:19:31Z'), '2026-12-14 16:19 UTC', 'UTC 时间包含时区标记')
    const summary = data.summarizeReleaseNotes('## 更新\r\n\r\n- 修复了 **重要** 问题，见[说明](https://example.com)。\r\n- 第二项 `code`。<script>alert(1)</script>')
    eq(summary, '更新 修复了 重要 问题，见说明。 第二项 code。', 'Markdown 摘要转纯文本且剥掉 HTML')
    eq(data.summarizeReleaseNotes(''), '', '空摘要返回空串')
    ok('超长摘要按字符截断并加省略号', data.summarizeReleaseNotes('中'.repeat(10), 5) === '中中中中中…')
  }

  console.log('=== 5. 静态页面契约 ===')
  {
    const html = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8')
    const css = fs.readFileSync(path.join(ROOT, 'site', 'style.css'), 'utf8')
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.mjs'), 'utf8')
    for (const text of ['当前稳定版', 'Windows 安装版', 'Windows 便携版', '当前版本尚未进行 Authenticode 代码签名', '版本记录', 'GitHub Releases', '问题反馈', '使用文档', 'DSH 插件市场收录页']) {
      ok(`页面包含「${text}」`, html.includes(text) || app.includes(text))
    }
    ok('页面无内联样式属性', !/\sstyle=/.test(html))
    ok('CSP 仅允许同源脚本和 GitHub API 连接', html.includes("script-src 'self'") && html.includes("connect-src 'self' https://api.github.com") && !html.includes("'unsafe-inline'"))
    ok('页面不引用第三方前端脚本或样式', !/<script[^>]+src="https?:/.test(html) && !/<link[^>]+href="https?:/.test(html))
    for (const id of ['release-loading', 'release-error', 'release-empty', 'release-content', 'security-loading', 'security-error', 'security-empty', 'security-content', 'history-loading', 'history-error', 'history-empty', 'history-list', 'latest-downloads', 'security-assets', 'copy-toast']) {
      ok(`#${id} 存在`, html.includes(`id="${id}"`))
    }
    ok('站内图片存在', fs.existsSync(path.join(ROOT, 'site', 'assets', 'icon.png')))
    ok('移动端断点与减少动效样式存在', css.includes('@media (max-width: 560px)') && css.includes('prefers-reduced-motion'))
    ok('加载骨架动画有定义', css.includes('@keyframes skeleton-shimmer'))
    ok('没有把 GitHub Token 或 API key 写进前端', !/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|npm_[A-Za-z0-9]{20,}/.test(html + css + app))
  }

  console.log(`\ndownload-site tests: ${passed} assertions passed`)
})().catch((e) => {
  console.error('download-site tests FAILED:', e)
  process.exit(1)
})
