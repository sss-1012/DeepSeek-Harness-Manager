'use strict'
/*
 * 一键修复的回归测试(2026-11-20 事故):
 *   dsh 0.2.2-rc.5 把 @deepseek-ai/dsh-experimental-agent-team-profile 并入 dsh-base 后,
 *   旧版管理器只会说「找不到包,需先安装该插件」——而它已经没有可安装的版本;一键修复对
 *   state=missing 直接跳过,唯一真正会导致启动失败的问题反而修不了。
 *   同时旧版一键修复还会为「仅存在于 profile 内」的健康插件往全局 node_modules 建联接,
 *   而全局 dsh 一更新这些联接就断,等于亲手制造下一轮故障。
 *
 * 这里用隔离的 DSH_HOME 验证:
 *   1. 上游已撤销的官方 bundle 被判为 retired-bundle;
 *   2. repair() 会把它从 dsh.profile.bundles 删掉(保留原排版、留备份、JSON 仍合法);
 *   3. 删的是数组最后一条时,尾逗号被正确收掉;
 *   4. 仅 profile 内的健康插件不会被改动,也不会被焊进全局 node_modules。
 *
 * 绝不触碰真实 ~/.dsh。
 */
const fs = require('node:fs')
const path = require('node:path')
const semver = require('semver')

const ROOT = path.join(__dirname, '..')
const TMP = path.join(ROOT, '.compat-repair-test')

const RETIRED = '@deepseek-ai/dsh-experimental-agent-team-profile'
const OPTIONAL = 'fake-profile-only'

let failures = 0
function check(label, cond, extra) {
  if (cond) { console.log(`  ✔ ${label}`) } else { failures++; console.log(`  ✘ ${label}${extra ? ` — ${extra}` : ''}`) }
}

function writeProfile(name, bundles) {
  const dir = path.join(TMP, 'profiles', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${name}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles } },
  }, null, 2) + '\n')
  return path.join(dir, 'package.json')
}

function readBundles(pkgPath) {
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).dsh.profile.bundles
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(path.join(TMP, 'profiles', 'node_modules', OPTIONAL), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'profiles', 'node_modules', OPTIONAL, 'package.json'),
    JSON.stringify({ name: OPTIONAL, version: '1.0.0' }, null, 2))

  // npm 元数据查询要写缓存:隔离到临时目录,避免污染/被沙箱拦
  process.env.DSH_HOME = TMP
  process.env.DSH_MANAGER_HOME = path.join(TMP, 'manager')
  process.env.npm_config_cache = path.join(TMP, 'npm-cache')

  const compat = require('../src/compat')

  // registry 探测在这里用桩:沙箱/CI 里子进程拿不到管道(EPERM),网络不可用时真实探测只能返回
  // unknown(不能用 unknown 下"已废弃"结论)。真实探测逻辑另有手动验证:
  //   npm view '@deepseek-ai/dsh-experimental-agent-team-profile@0.2.2-rc.5' version --json  → E404
  const registryProbe = async () => 'no'

  // a: 已撤销的在最前;b: 已撤销的是最后一条(空格逗号处理)
  const pkgA = writeProfile('a', [RETIRED, OPTIONAL])
  const pkgB = writeProfile('b', [OPTIONAL, RETIRED])

  console.log('=== 1. 分档:上游已撤销 vs 仅 profile 内 ===')
  const checkA = await compat.checkBundles('a', { deep: false, registryProbe })
  const byName = new Map(checkA.items.map((i) => [i.name, i]))
  const retiredItem = byName.get(RETIRED)
  const optionalItem = byName.get(OPTIONAL)
  check(`${RETIRED} → retired-bundle`, retiredItem && retiredItem.state === 'retired-bundle', retiredItem && retiredItem.state)
  check('retired 项是 error 级', retiredItem && retiredItem.severity === 'error')
  check(`${OPTIONAL} → profile-only(info)`, optionalItem && optionalItem.state === 'profile-only' && optionalItem.severity === 'info', optionalItem && optionalItem.state)
  check('整体判为不通过', checkA.ok === false)

  console.log('=== 2. repair():删除已撤销条目 + 复验 ===')
  const fixedA = await compat.repair('a', { deep: false, registryProbe })
  check('repair 报成功', fixedA.ok === true, JSON.stringify(fixedA.verify))
  check('removed 含已撤销条目', (fixedA.removed || []).includes(RETIRED), JSON.stringify(fixedA.removed))
  check('a 的 bundles 只剩 profile-only 项', JSON.stringify(readBundles(pkgA)) === JSON.stringify([OPTIONAL]), JSON.stringify(readBundles(pkgA)))
  check('留下 package.json 备份', Boolean(fixedA.backup) && fs.existsSync(fixedA.backup))

  console.log('=== 3. 删除的是最后一条时尾逗号正确 ===')
  const fixedB = await compat.repair('b', { deep: false, registryProbe })
  check('repair 报成功', fixedB.ok === true, JSON.stringify(fixedB.verify))
  check('b 的 package.json 仍是合法 JSON 且只剩一项', JSON.stringify(readBundles(pkgB)) === JSON.stringify([OPTIONAL]), JSON.stringify(readBundles(pkgB)))
  const rawB = fs.readFileSync(pkgB, 'utf8')
  check('原排版(2 空格缩进 + 结尾换行)未被重写', rawB.includes('\n  "dsh": {') && rawB.endsWith('\n'), JSON.stringify(rawB.slice(-60)))

  console.log('=== 4. 健康插件不被焊进全局 node_modules ===')
  const globalNM = compat.globalNodeModules()
  check('找到全局 node_modules', Boolean(globalNM), globalNM || '')
  if (globalNM) {
    check(`全局 node_modules 里没有 ${OPTIONAL} 的联接`, !fs.existsSync(path.join(globalNM, OPTIONAL)))
  }

  console.log('=== 5. 过期 cordis.patch.yml 覆盖:静态识别 + 定点删除 + 保留其余内容 ===')
  const patchProfile = 'patch'
  const patchDir = path.join(TMP, 'profiles', patchProfile)
  fs.mkdirSync(patchDir, { recursive: true })
  fs.writeFileSync(path.join(patchDir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${patchProfile}`, private: true, dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2) + '\n')
  const patchFile = path.join(patchDir, 'cordis.patch.yml')
  const patchText = [
    '# keep me: unrelated override',
    '- id: keep-entry',
    '  name: "@deepseek-ai/dsh-definitely-missing-keep"',
    '  config:',
    '    enabled: true',
    '',
    '# stale preset override (mimics 0.4.0 regression)',
    '- id: preset-standard',
    '  name: "@deepseek-ai/dsh-base"',
    '  config:',
    '    plugins:',
    '      - id: group',
    '        name: cordis:group',
    '        config:',
    '          - id: removed-by-upstream',
    '            name: "@deepseek-ai/dsh-workflow-ptc"',
    '            config:',
    '              provider: spawn',
    '- id: after-entry',
    '  config:',
    '    threshold: 1',
    '',
  ].join('\n')
  fs.writeFileSync(patchFile, patchText)
  const pc = compat.checkProfilePatch(patchProfile)
  const staleIds = (pc.entries || []).map((e) => e.id)
  check('静态检查找出 2 条引用缺失包的覆盖(不含健康条目)', JSON.stringify(staleIds) === JSON.stringify(['keep-entry', 'preset-standard']), JSON.stringify(staleIds))
  check('缺失的官方包名被列出', (pc.items[1] && pc.items[1].missing || []).includes('@deepseek-ai/dsh-workflow-ptc'), JSON.stringify(pc.items[1]))
  const pr = await compat.removeStalePatchEntries(patchProfile, { entryIds: ['preset-standard'] })
  check('按 entryId 只删指定条目', pr.ok === true && pr.removed.length === 1, JSON.stringify(pr.results))
  const afterText = fs.readFileSync(patchFile, 'utf8')
  check('其余条目保留', afterText.includes('id: keep-entry') && afterText.includes('id: after-entry') && !afterText.includes('preset-standard'))
  check('保留用户注释与排版', afterText.includes('# keep me: unrelated override') && afterText.includes('    threshold: 1'))
  check('留下 cordis.patch.yml 备份', Boolean(pr.backup) && fs.existsSync(pr.backup) && fs.readFileSync(pr.backup, 'utf8') === patchText)
  check('改写后的 YAML 仍可解析', Array.isArray(compat.parsePatchText(afterText)))
  const fullRepair = await compat.removeStalePatchEntries(patchProfile)
  check('不带 entryId 时清理全部静态过期条目', fullRepair.ok === true && fullRepair.removed.length === 1 && !fs.readFileSync(patchFile, 'utf8').includes('keep-entry'), JSON.stringify(fullRepair.results))
  const afterFull = fs.readFileSync(patchFile, 'utf8')
  check('没有缺失引用的条目不被误删', afterFull.includes('id: after-entry') && afterFull.includes('threshold: 1'), JSON.stringify(afterFull))
  const emptyRepair = await compat.removeStalePatchEntries(patchProfile, { entryIds: ['after-entry'] })
  check('删到没有条目时写成空数组(而不是评论空白文件)', emptyRepair.ok === true && fs.readFileSync(patchFile, 'utf8').trim() === '[]', JSON.stringify(fs.readFileSync(patchFile, 'utf8')))

  console.log('=== 6. 版本闸门(engines.dsh / dsh peer)与精确版本豁免 ===')
  const runtime = await require('../src/dsh').version()
  const base = semver.coerce(runtime)
  const failRange = `<${base.major}.${base.minor}.${base.patch}-0`
  const okRange = `>=${base.major}.${base.minor}.0-0 <${base.major}.${base.minor + 1}.0-0`
  const gateProfile = 'gate'
  const gateDir = path.join(TMP, 'profiles', gateProfile)
  fs.mkdirSync(gateDir, { recursive: true })
  fs.writeFileSync(path.join(gateDir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${gateProfile}`, private: true, dependencies: {},
    dsh: { profile: { bundles: ['gated-old', 'gated-ok', 'gated-exempt', 'peers-old', 'engines-wins'] } },
  }, null, 2) + '\n')
  const writeFake = (name, manifest) => {
    const d = path.join(TMP, 'profiles', 'node_modules', name)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }, null, 2))
  }
  writeFake('gated-old', { engines: { dsh: failRange } })
  writeFake('gated-ok', { engines: { dsh: okRange } })
  writeFake('gated-exempt', { engines: { dsh: failRange } })
  writeFake('peers-old', { peerDependencies: { '@deepseek-ai/dsh-tools': failRange, 'left-pad': '^1.0.0' } })
  writeFake('engines-wins', { engines: { dsh: okRange }, peerDependencies: { '@deepseek-ai/dsh-tools': failRange } })
  fs.writeFileSync(path.join(gateDir, 'compatibility.json'), JSON.stringify({ 'gated-exempt@1.0.0': [runtime] }, null, 2))
  const gateCheck = await compat.checkBundles(gateProfile, { deep: false })
  const gatedNames = (gateCheck.warnItems || []).map((i) => i.name)
  check('engines.dsh 不满足 → version-gated 警告', gatedNames.includes('gated-old'), JSON.stringify(gatedNames))
  check('dsh-* peer 不满足 → version-gated 警告', gatedNames.includes('peers-old'), JSON.stringify(gatedNames))
  check('满足范围的不报', !gatedNames.includes('gated-ok') && !gatedNames.includes('engines-wins'), JSON.stringify(gatedNames))
  check('精确版本豁免后不报', !gatedNames.includes('gated-exempt'), JSON.stringify(gatedNames))
  check('版本闸门只算警告,不算启动失败', gateCheck.ok === true)
  check('修复跳过 version-gated 而不改 profile', (await compat.fixBundles(gateProfile, { deep: false })).results.some((r) => r.pkg === 'gated-old' && r.status === 'skipped-version-gated'))

  console.log('=== 7. 桌面端 / 共享存储版本不匹配 ===')
  const storageHome = path.join(TMP, 'storage-home')
  fs.mkdirSync(path.join(storageHome, 'storages'), { recursive: true })
  fs.writeFileSync(path.join(storageHome, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 3 } }))
  fs.writeFileSync(path.join(storageHome, 'storages', 'schedule.json'), JSON.stringify({ unit: { name: 'schedule', version: 3 } }))
  const oldDesktop = compat.checkDesktopStorage({ home: storageHome, cliVersion: '0.4.0-rc.1', desktopInfo: { installed: true, version: '0.2.2-rc.5', running: false } })
  check('v3 存储 + 旧桌面端 → 判为不兼容', oldDesktop.ok === false && oldDesktop.problems.join(' ').includes('version-mismatch'), JSON.stringify(oldDesktop))
  const newDesktop = compat.checkDesktopStorage({ home: storageHome, cliVersion: '0.4.0-rc.1', desktopInfo: { installed: true, version: '0.4.0-rc.1', running: true } })
  check('v3 存储 + 0.4.0-rc.1 → 通过', newDesktop.ok === true && newDesktop.warnings.length === 0, JSON.stringify(newDesktop))
  const lagDesktop = compat.checkDesktopStorage({ home: storageHome, cliVersion: '0.4.0-rc.1', desktopInfo: { installed: true, version: '0.4.0-alpha.1', running: false } })
  check('满足 ≥0.4.0-0 但落后 CLI → 仅警告', lagDesktop.ok === true && lagDesktop.warnings.length === 1, JSON.stringify(lagDesktop))

  console.log('=== 8. 解析 dump-config stderr:区分 profile 与第三方 patch ===')
  const dump = compat.parseDumpConfig([
    'dsh: skipping profile bundle "gated-old": Error: Plugin gated-old@1.0.0 is incompatible with dsh 0.4.0-rc.1: requirements {"engines.dsh":"<0.4.0-0"}.',
    `dsh: [${path.join(gateDir, 'cordis.patch.yml')}] patch: entry "vision-router" not found`,
    'dsh: [dsh-gitbash-shell] patch: entry "better-sidebar" not found',
    'dsh: [C:\\Users\\x\\.dsh\\profiles\\other\\cordis.patch.yml] patch: entry "nope" not found',
  ].join('\n'), gateDir)
  check('识别被版本闸门跳过的 bundle', dump.skipped.length === 1 && dump.skipped[0].name === 'gated-old', JSON.stringify(dump.skipped))
  const localTargets = dump.patchTargets.filter((p) => p.local).map((p) => p.entryId)
  check('只把 profile 自己的 patch 目标缺失标为可修', JSON.stringify(localTargets) === JSON.stringify(['vision-router']), JSON.stringify(dump.patchTargets))
  check('第三方插件 patch 不算本地可修', dump.patchTargets.some((p) => p.entryId === 'better-sidebar' && p.local === false))

  fs.rmSync(TMP, { recursive: true, force: true })
  console.log(failures ? `\nFAILED: ${failures} 项` : '\nALL COMPAT REPAIR TESTS PASSED')
  process.exit(failures ? 1 : 0)
}

main().catch((e) => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
  console.error('TEST CRASHED:', e)
  process.exit(1)
})
