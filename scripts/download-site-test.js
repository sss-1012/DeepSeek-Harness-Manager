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
  const { prerenderIndexHtml, prerenderSecurityHtml, prerenderVersionsHtml } = require('./prerender-site')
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

  console.log('=== 5. 静态页面契约（多页） ===')
  {
    const pages = ['index.html', 'security.html', 'guide.html', 'versions.html', 'faq.html']
    const pageHtml = Object.fromEntries(pages.map((p) => [p, fs.readFileSync(path.join(ROOT, 'site', p), 'utf8')]))
    const allHtml = pages.map((p) => pageHtml[p]).join('\n')
    const css = fs.readFileSync(path.join(ROOT, 'site', 'style.css'), 'utf8')
    const app = fs.readFileSync(path.join(ROOT, 'site', 'app.mjs'), 'utf8')

    for (const p of pages) {
      const h = pageHtml[p]
      ok(`${p} 无内联样式属性`, !/\sstyle=/.test(h))
      ok(
        `${p} CSP 仅允许同源资源与 GoatCounter 统计`,
        h.includes("script-src 'self' https://gc.zgo.at;")
          && h.includes("connect-src 'self' https://dsh-manager.goatcounter.com;")
          && h.includes("img-src 'self' data: https://dsh-manager.goatcounter.com;")
          && !h.includes('api.github.com')
          && !h.includes("'unsafe-inline'"),
      )
      ok(`${p} 仅引入 GoatCounter 统计脚本，无其他第三方前端资源`, !/<script[^>]+src="https?:(?!\/\/gc\.zgo\.at\/count\.js")/.test(h) && !/<link[^>]+href="https?:/.test(h))
      ok(`${p} 已配置 GoatCounter 站点地址`, h.includes('data-goatcounter="https://dsh-manager.goatcounter.com/count"'))
      ok(`${p} 标注当前导航页 aria-current="page"`, h.includes(`href="${p}" aria-current="page"`))
      ok(`${p} 包含 Open Graph 分享元信息`, h.includes('property="og:title"') && h.includes('property="og:image"'))
    }

    for (const text of ['当前稳定版', 'Windows 安装版', 'Windows 便携版', '当前版本尚未进行 Authenticode 代码签名', '版本记录', 'GitHub Releases', '问题反馈', '使用文档', 'DSH 插件市场收录页']) {
      ok(`站点包含「${text}」`, allHtml.includes(text) || app.includes(text))
    }

    const expectedIds = {
      'index.html': ['release-loading', 'release-error', 'release-empty', 'release-content', 'latest-downloads', 'copy-toast'],
      'security.html': ['security-loading', 'security-error', 'security-empty', 'security-content', 'security-assets', 'copy-toast'],
      'guide.html': ['guide', 'copy-toast'],
      'versions.html': ['history-loading', 'history-error', 'history-empty', 'history-list', 'copy-toast'],
      'faq.html': ['faq', 'copy-toast'],
    }
    for (const [p, ids] of Object.entries(expectedIds)) {
      for (const id of ids) {
        ok(`${p} 中 #${id} 存在`, pageHtml[p].includes(`id="${id}"`))
      }
    }

    ok('站内图片存在', fs.existsSync(path.join(ROOT, 'site', 'assets', 'icon.png')))
    ok('移动端断点与减少动效样式存在', css.includes('@media (max-width: 560px)') && css.includes('prefers-reduced-motion'))
    ok('加载骨架动画有定义', css.includes('@keyframes skeleton-shimmer'))
    ok('没有把 GitHub Token 或 API key 写进前端', !/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|npm_[A-Za-z0-9]{20,}/.test(allHtml + css + app))
    ok('包含 PowerShell SHA-256 校验命令与复制能力', app.includes('Get-FileHash') && app.includes('dataset.copyText'))
    ok('前端不直连 GitHub API，改为读取同源发布快照', app.includes('fetchSnapshot') && app.includes('SNAPSHOT_NAME') && !app.includes('RELEASES_API_URL') && !app.includes('api.github.com'))
    ok('guide.html 包含配套插件安装命令', pageHtml['guide.html'].includes('dsh plugin --profile web add dsh-harness-manager'))
    ok('faq.html 包含原生折叠问答', pageHtml['faq.html'].includes('<details class="faq-item"'))
    ok('静态说明页不浪费 GitHub API 配额', app.includes('needsReleasesApi') && app.includes('if (!needsReleasesApi) return'))
    ok('security.html 包含本地拖拽 SHA-256 校验器', pageHtml['security.html'].includes('id="local-verifier"') && pageHtml['security.html'].includes('id="verifier-dropzone"') && app.includes('crypto.subtle.digest'))
    ok('index.html 与 versions.html 包含下载源选择弹窗', pageHtml['index.html'].includes('id="download-modal"') && pageHtml['versions.html'].includes('id="download-modal"') && app.includes('buildDownloadSources'))
  }

  console.log('=== 6. 在线校验器匹配逻辑 ===')
  {
    const sampleHash = 'a'.repeat(64)
    const otherHash = 'b'.repeat(64)
    const manifest = {
      version: '0.4.8',
      assets: {
        setup: { name: 'DeepSeek-Harness-Manager-0.4.8-setup.exe', size: 100, sha256: sampleHash },
        portable: { name: 'DeepSeek-Harness-Manager-0.4.8-portable.exe', size: 90, sha256: 'c'.repeat(64) },
      },
    }
    const exact = data.verifyLocalFile({ name: 'DeepSeek-Harness-Manager-0.4.8-setup.exe', size: 100, sha256: sampleHash }, manifest)
    eq(exact.status, 'match', '完全一致返回 match')
    eq(exact.matchedKind, 'setup', '识别出匹配产物为 setup')
    eq(exact.renamed, false, '未改名时 renamed 为 false')

    const renamed = data.verifyLocalFile({ name: 'my-installer.exe', size: 100, sha256: sampleHash }, manifest)
    eq(renamed.status, 'match', '改名但哈希一致仍返回 match')
    eq(renamed.renamed, true, '改名时标记 renamed 为 true')

    const badHash = data.verifyLocalFile({ name: 'DeepSeek-Harness-Manager-0.4.8-setup.exe', size: 100, sha256: otherHash }, manifest)
    eq(badHash.status, 'mismatch', '同名但哈希不同返回 mismatch')
    eq(badHash.matchedKind, 'setup', '提示对应 setup')

    const sizeHit = data.verifyLocalFile({ name: 'unknown.exe', size: 90, sha256: otherHash }, manifest)
    eq(sizeHit.status, 'mismatch', '同大小但哈希不同返回 mismatch')
    eq(sizeHit.matchedKind, 'portable', '提示对应 portable')

    const unmatched = data.verifyLocalFile({ name: 'old.exe', size: 50, sha256: otherHash }, manifest)
    eq(unmatched.status, 'unmatched', '无法匹配返回 unmatched')

    const noManifest = data.verifyLocalFile({ name: 'a.exe', size: 50, sha256: otherHash }, null)
    eq(noManifest.reason, 'no-manifest', '缺少清单时仍返回 no-manifest 状态')

    throws(() => data.verifyLocalFile({ name: 'a.exe', size: 50, sha256: 'bad' }, manifest), /无效/, '非法本地哈希被拒绝')
  }

  console.log('=== 7. 同源发布快照生成与校验 ===')
  {
    const parsed = data.parseStableReleases([rawRelease({ tagName: 'v1.2.3' }), rawRelease({ tagName: 'v1.0.0', published_at: '2026-01-01T00:00:00Z' })])
    const snap = data.buildSnapshot(parsed, '2026-12-21T13:00:00.000Z')
    eq(snap.schema, 1, '快照 schema 为 1')
    eq(snap.product, 'DeepSeekHarnessManager', '快照 product 正确')
    eq(snap.releases.length, 2, '快照保留全部稳定版')
    ok('快照剥离构建期 apiUrl 字段', !('apiUrl' in snap.releases[0].assets[0]))

    const validated = data.parseSnapshot(snap)
    eq(validated.releases.map((r) => r.tagName), ['v1.2.3', 'v1.0.0'], '快照校验通过并保持时间倒序')
    throws(() => data.parseSnapshot({ ...snap, schema: 2 }), /schema/, '未知快照 schema 被拒绝')
    throws(() => data.parseSnapshot({ ...snap, product: 'Other' }), /product/, '错误 product 被拒绝')
    throws(() => data.parseSnapshot({ ...snap, generatedAt: 'bad-date' }), /时间/, '无效生成时间被拒绝')
    throws(() => data.parseSnapshot({ ...snap, releases: null }), /releases/, '缺少 releases 数组被拒绝')
  }

  console.log('=== 8. 下载源（镜像与官方直连） ===')
  {
    const official = 'https://github.com/sss-1012/DeepSeek-Harness-Manager/releases/download/v0.4.8/DeepSeek-Harness-Manager-0.4.8-setup.exe'
    const sources = data.buildDownloadSources(official)
    eq(sources.map((s) => s.id), ['gh-proxy', 'ghfast', 'github'], '按主镜像 → 备用镜像 → 官方直连顺序返回')
    eq(sources[0].url, `https://gh-proxy.com/${official}`, 'gh-proxy 镜像地址拼接正确')
    eq(sources[1].url, `https://ghfast.top/${official}`, 'ghfast 备用镜像地址拼接正确')
    eq(sources[2].url, official, '官方直连保持原始 GitHub Release 地址')
    throws(() => data.buildDownloadSources('https://evil.example/a.exe'), /官方 GitHub Release/, '拒绝为非官方地址生成镜像链接')
  }

  console.log('=== 9. 构建期静态预渲染（无 JS / AI 读取可见） ===')
  {
    const releases = data.parseStableReleases([
      rawRelease({ tagName: 'v1.2.3', body: '## 更新\n- 修复 `<script>` 转义问题' }),
      rawRelease({ tagName: 'v1.1.0', published_at: '2026-06-01T00:00:00Z', body: '历史版本说明' }),
    ])
    const manifest = data.validateManifest(rawManifest(releases[0]), releases[0])

    const indexOut = prerenderIndexHtml(fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8'), releases[0], manifest, data)
    ok('预渲染 index.html 展示真实版本号 v1.2.3', indexOut.includes('<strong id="latest-version">v1.2.3</strong>'))
    ok('预渲染 index.html 展示真实下载链接且取消 hidden', indexOut.includes('id="release-content">') && indexOut.includes('DeepSeek-Harness-Manager-1.2.3-setup.exe') && indexOut.includes('id="release-loading" role="status" aria-live="polite" hidden'))
    ok('预渲染 index.html 无内联样式属性', !/\sstyle=/.test(indexOut))

    const securityOut = prerenderSecurityHtml(fs.readFileSync(path.join(ROOT, 'site', 'security.html'), 'utf8'), manifest, data)
    ok('预渲染 security.html 展示真实 SHA-256 与 PowerShell 命令', securityOut.includes('a'.repeat(64)) && securityOut.includes('Get-FileHash') && securityOut.includes('id="security-content" data-prerendered="true">'))

    const versionsOut = prerenderVersionsHtml(fs.readFileSync(path.join(ROOT, 'site', 'versions.html'), 'utf8'), releases, data)
    ok('预渲染 versions.html 展示历史版本 v1.1.0', versionsOut.includes('v1.1.0') && versionsOut.includes('历史版本说明') && versionsOut.includes('id="history-list" data-prerendered="true">'))
  }

  console.log(`\ndownload-site tests: ${passed} assertions passed`)
})().catch((e) => {
  console.error('download-site tests FAILED:', e)
  process.exit(1)
})
