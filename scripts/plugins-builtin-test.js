'use strict'
/*
 * 官方内置插件识别回归测试(隔离 DSH_HOME,绝不触碰真实 ~/.dsh):
 *
 * dsh 0.3.x 的官方 bundle 由全局 dsh 安装树的 node_modules 提供(安装清单 dependencies 声明),
 * 不在 profile/node_modules 里。旧版 listPlugins 只查 profile 与 profiles 共享两个目录,
 * 于是 @deepseek-ai/dsh-experimental-auto-review 等内置 bundle 全被标成 missing(界面显示「未安装」)。
 *
 * 这里构造一棵假的 dsh 安装树 + 隔离 profile,验证:
 *   1. 内置 bundle → installed + installSource='builtin',版本取自 dsh 安装树;
 *   2. 第三方 profile 本地包 / profiles 共享提升包 → installed + installSource='profile';
 *   3. 真正缺失的包仍是 missing;
 *   4. 官方按需安装包(subagent-codex)从 profile 解析,不被误判成内置;
 *   5. 内置包仍可经管理器 overrides 启用/禁用,禁用后 installed 状态不变;
 *   6. uninstall/update 拒绝内置包(不会调用 dsh CLI)。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const TMP = path.join(ROOT, '.tmp-plugin-origin-test')
const DSH_ROOT = path.join(TMP, 'global', 'node_modules', '@deepseek-ai', 'dsh')
const PROFILES_ROOT = path.join(TMP, 'profiles')
const PROFILE_DIR = path.join(PROFILES_ROOT, 'web')

const BUILTIN = '@deepseek-ai/dsh-experimental-auto-review'
const BUILTIN_BASE = '@deepseek-ai/dsh-base'
const ON_DEMAND = '@deepseek-ai/dsh-subagent-codex'

let failures = 0
function check(label, cond, extra) {
  if (cond) console.log(`  ✔ ${label}`)
  else { failures++; console.log(`  ✘ ${label}${extra ? ` — ${extra}` : ''}`) }
}

function writePkg(dir, pkg) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}

function setupFixture() {
  fs.rmSync(TMP, { recursive: true, force: true })

  // 假的全局 @deepseek-ai/dsh 安装:清单里声明它自带哪些 bundle,包体住在它的 node_modules 下
  fs.mkdirSync(path.join(DSH_ROOT, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(DSH_ROOT, 'lib', 'bin.js'), '// fake dsh bin for this test only\n')
  writePkg(DSH_ROOT, {
    name: '@deepseek-ai/dsh',
    version: '9.9.9',
    dependencies: { [BUILTIN]: '9.9.9', [BUILTIN_BASE]: '9.9.9' },
  })
  writePkg(path.join(DSH_ROOT, 'node_modules', ...BUILTIN.split('/')), {
    name: BUILTIN, version: '9.8.7', description: 'review bundle shipped with dsh',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writePkg(path.join(DSH_ROOT, 'node_modules', ...BUILTIN_BASE.split('/')), {
    name: BUILTIN_BASE, version: '9.8.7', description: 'base bundle shipped with dsh',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })

  // 隔离 profile:bundles 同时列出内置、第三方本地、共享提升、真缺失、以及官方按需安装包
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  fs.writeFileSync(path.join(PROFILE_DIR, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {
      'third-party-local': '^1.2.3',
      'dsh-shared-example': '^2.0.0',
      [ON_DEMAND]: '0.3.0',
    },
    dsh: {
      profile: {
        bundles: [BUILTIN_BASE, BUILTIN, 'third-party-local', 'dsh-shared-example', 'dsh-missing-plugin', ON_DEMAND],
      },
    },
  }, null, 2) + '\n')

  writePkg(path.join(PROFILE_DIR, 'node_modules', 'third-party-local'), {
    name: 'third-party-local', version: '1.4.0', description: 'local third-party', dsh: { bundle: {} },
  })
  writePkg(path.join(PROFILES_ROOT, 'node_modules', 'dsh-shared-example'), {
    name: 'dsh-shared-example', version: '2.1.0', description: 'hoisted third-party', dsh: { bundle: {} },
  })
  writePkg(path.join(PROFILE_DIR, 'node_modules', ...ON_DEMAND.split('/')), {
    name: ON_DEMAND, version: '0.3.0', description: 'on-demand official bundle installed in the profile', dsh: { bundle: {} },
  })
}

async function main() {
  setupFixture()
  process.env.DSH_HOME = TMP
  process.env.DSH_MANAGER_HOME = path.join(TMP, 'manager')
  process.env.DSH_CLI_BIN = path.join(DSH_ROOT, 'lib', 'bin.js')

  const plugins = require('../src/plugins')
  const overrides = require('../src/overrides')
  const { t, setLanguage } = require('../src/i18n')

  console.log('=== 1. 内置 bundle 识别 ===')
  const first = plugins.listPlugins('web')
  const byId = new Map(first.plugins.map((p) => [p.id, p]))
  const review = byId.get(BUILTIN)
  check('auto-review 不再显示为未安装', review && review.installState === 'installed', JSON.stringify(review))
  check('auto-review 标记为内置来源', review && review.installSource === 'builtin', review && review.installSource)
  check('版本/描述取自 dsh 安装树', review && review.version === '9.8.7' && review.description === 'review bundle shipped with dsh', JSON.stringify(review))
  check('hasDshBundle 仍为 true', review && review.hasDshBundle === true)
  check('enabled 仍来自管理器 overrides(默认启用)', review && review.enabled === true)

  const base = byId.get(BUILTIN_BASE)
  check('dsh-base 同样识别为内置已安装', base && base.installState === 'installed' && base.installSource === 'builtin' && base.version === '9.8.7', JSON.stringify(base))

  console.log('=== 2. 第三方 / 共享提升 / 真缺失 不受影响 ===')
  const local = byId.get('third-party-local')
  check('profile 本地第三方位 installed/profile', local && local.installState === 'installed' && local.installSource === 'profile' && local.version === '1.4.0', JSON.stringify(local))
  const shared = byId.get('dsh-shared-example')
  check('profiles 共享提升位 installed/profile', shared && shared.installState === 'installed' && shared.installSource === 'profile' && shared.version === '2.1.0', JSON.stringify(shared))
  const missing = byId.get('dsh-missing-plugin')
  check('真正缺失的包仍是 missing', missing && missing.installState === 'missing' && missing.installSource === 'missing' && missing.version === '?', JSON.stringify(missing))
  const onDemand = byId.get(ON_DEMAND)
  check('官方按需安装包来自 profile,不算内置', onDemand && onDemand.installState === 'installed' && onDemand.installSource === 'profile' && onDemand.version === '0.3.0', JSON.stringify(onDemand))

  console.log('=== 3. 管理器 overrides 里的禁用状态不影响已安装识别 ===')
  // 直接写 state.yml,模拟用户在管理器里禁用内置包后的状态(不依赖 setEnabled 的写盘实现)
  const stateFile = overrides.statePatchPath('web')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, `# test override\n- id: '${BUILTIN}'\n  disabled: true\n`)
  const disabled = plugins.listPlugins('web').plugins.find((p) => p.id === BUILTIN)
  check('禁用后 enabled=false', disabled && disabled.enabled === false, JSON.stringify(disabled))
  check('禁用后仍是 installed/builtin', disabled && disabled.installState === 'installed' && disabled.installSource === 'builtin', JSON.stringify(disabled))
  check('disabledIds 包含该内置包', plugins.listPlugins('web').disabledIds.includes(BUILTIN))

  console.log('=== 4. 内置包拒绝单独卸载/更新 ===')
  const un = await plugins.uninstall('web', BUILTIN)
  check('uninstall 返回失败并说明原因', un && un.ok === false && /官方内置插件/.test(un.error || ''), JSON.stringify(un))
  const up = await plugins.update('web', BUILTIN)
  check('update 返回失败并说明原因', up && up.ok === false && /不能单独更新/.test(up.error || ''), JSON.stringify(up))
  setLanguage('en')
  check('英文界面也拒绝内置包', /official built-in plugin/.test((await plugins.uninstall('web', BUILTIN)).error || '') === true, t('内置'))
  setLanguage('zh')

  console.log('=== 5. 无 dsh 依赖声明的包不会被安装树误认成内置 ===')
  // third-party-local 只存在于 profile;即使 installation anchor 能沿父级 node_modules 找到同名提升包,
  // 也只有在 dsh 清单 dependencies 里声明过的名字才标记 builtin。
  const notDeclared = plugins.pkgMeta(PROFILE_DIR, 'third-party-local')
  check('未在 dsh 清单声明的包不是 builtin', notDeclared.installSource === 'profile', JSON.stringify(notDeclared))

  console.log(failures ? `\nFAILED: ${failures} 项` : '\nALL PLUGIN ORIGIN TESTS PASSED')
  fs.rmSync(TMP, { recursive: true, force: true })
  process.exit(failures ? 1 : 0)
}

main().catch((e) => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
  console.error('TEST CRASHED:', e)
  process.exit(1)
})
