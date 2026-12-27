# 常见问题排查

下面是实践中真正遇到过的故障与处理方式。拿不准时,先在应用里跑一次**诊断中心** —— 它会在
`~/.dsh-manager/reports/` 生成一份 Markdown 报告,可直接附到 issue 里。

## Harness 启动不起来

管理器会从 DSH 的启动输出里提炼出真正原因,以弹窗 + 日志面板的形式给出。实践中见过的三类:

| 日志中的症状 | 原因 | 处理 |
|---|---|---|
| `failed to import loader entry <包名>` / `plugin tree failed to load` | DSH 新版本从**与 profile 的 `node_modules` 不同的位置**解析 bundle 插件 | 更新面板 → **插件兼容性检查** → 一键修复。它会在全局 `node_modules` 里重建目录联接(不复制文件、可逆);若是新版**不再随发行提供的 bundle**,则标为「上游已移除」并改为删掉该条目(见下) |
| `EADDRINUSE` / 端口被占用 | 已有另一个 Harness 实例在运行 | 停掉那个实例,或在「配置启动项」里改检测端口 |
| `--expose-internals is required for HMR service` | 你用的管理器版本早于 **v0.1.2**,旧版本用 Electron 内建 Node 启动 DSH | 升级管理器 —— v0.1.2 起改为用真实 `node.exe` 启动 |

### DSH 更新后某个 bundle 消失了

症状:兼容性报告说找不到某个包,但**也没有可安装的版本**。v0.4.5 起管理器把两种缺失分开:

| 报告 | 含义 | 一键修复做什么 |
|---|---|---|
| `上游已移除该 bundle,需从 profile 删除`(retired) | 新版 DSH 把它合并或撤掉了,registry 上没有当前 dsh 版本的发布 —— 例:`@deepseek-ai/dsh-experimental-agent-team-profile` 在 dsh 0.2.2-rc.5 已并入 `dsh-base` | 先弹确认框,备份 `package.json` 后只删 `dsh.profile.bundles` 里的这一条,并复验。之后重启该 profile 生效 |
| `找不到包,需先安装该插件`(missing) | 这个版本确实有这个包,但本地安装树里没有 | 不会自动处理 —— 用「强制重装 dsh CLI」修复安装树 |

报告里只标为 **profile-only** 的条目在 dsh 0.2.x / 0.3.x 下本来就正常,一键修复会**故意不动它们**。
## 管理器窗口一闪就关

若管理器启动后 1 秒内消失,且 `~/.dsh-manager/logs/` 里**没有产生新日志文件**,说明它死在创建窗口之前。
最常见的原因是继承了 `ELECTRON_RUN_AS_NODE=1`:

```powershell
[Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE')
```

该变量为 `1` 时,Electron 会把应用当成普通 Node 运行:`require('electron')` 拿不到 `app`,main.js 在单实例
检查处就抛异常 —— 此时一行日志都来不及写。它不是系统级设置,而是从 Electron 父进程继承来的,而 **DSH 本身
就是 Electron 应用**:DSH 启动的任何东西(界面左下角的「管理器」胶囊、从 DSH 里打开的终端)都会把它带下去。
处理方式:

- 升级入口插件:新版 `dsh-harness-manager` 在启动管理器前会清掉该变量
- 或改用资源管理器 / 开始菜单启动管理器,不要从 DSH 派生的终端里启动

**不要**用「以管理员身份运行」绕过:UAC 会重建一份不含该变量的环境,所以看起来有效,但"请求提权"恰恰是
Windows SmartScreen 对未签名程序弹窗的触发条件 —— 而且它会掩盖真正的原因。

## 装进 DSH 的工作目录?应用会在启动前就被终结

DeepSeek Harness 会给它用作**工作目录**的文件夹打上**低完整性(Low Mandatory Level)标签**,里面所有文件
都会继承这个标签。因此装在那里的 Electron 应用,自身就是一堆**低完整性映像**;而 Chromium 启动时会启用
"禁止加载低完整性映像"的自我保护,于是 Windows 会拦掉它加载自己的 exe 与 DLL:

```text
Microsoft-Windows-Security-Mitigations/KernelMode,事件 ID 6
Process '...\DeepSeek-Harness-Manager.exe' was blocked from loading the low-integrity binary
'...\DeepSeek-Harness-Manager.exe'
```

表现出来就是**窗口永远不出现**:进程一秒内退出,`~/.dsh-manager/logs/` 不产生新日志,也没有任何报错输出。
可用下面的命令确认:

```powershell
icacls "E:\Work" | Select-String 'Mandatory'      # 工作目录根
```

两种修法:

1. **装到工作目录之外**(推荐,一劳永逸)—— 例如安装程序默认的按用户目录
   `%LOCALAPPDATA%\Programs\DeepSeek-Harness-Manager`,那里没有低完整性标签
2. **把已安装目录的标签提回 Medium**(快速):

   ```powershell
   icacls "<安装目录>" /setintegritylevel (OI)(CI)Medium /T /C
   ```

   改完再用 `icacls` 复核。若提示 *Access is denied*,请用管理员身份的终端执行

注意「以管理员身份运行」只是在掩盖问题:管理员令牌会让 Chromium 跳过上述自我保护,所以看起来"有效",
但它让每次启动都变成提权请求 —— 而这恰恰是未签名程序触发 SmartScreen 弹窗的原因。

从 GitHub 下载的文件不受影响:完整性标签是本地 NTFS 元数据,不属于文件内容,因此下载后安装是干净的。

## 检测不到 Harness

概览页 `dsh CLI` 那一行会显示它能找到的版本。若为空:

1. 在终端执行 `dsh --version`。若命令不存在,说明 CLI 未安装(或不在 `PATH` 上)
2. 用概览页的一键安装,或手动执行 `npm install -g @deepseek-ai/dsh`
3. 若终端可用但管理器找不到,把 `DSH_CLI_BIN` 指向 `.../node_modules/@deepseek-ai/dsh/lib/bin.js` 的绝对路径

## 插件安装失败

- **npm/pnpm 本身有问题** —— 先在普通终端确认两者可用。profile 内的安装依赖 pnpm:`npm install -g pnpm`
- **受限网络下 GitHub 报 `fetch failed`** —— 很可能存在 TLS 拦截。在搜索面板点一次「跳过证书校验」后重试,
  或改用 npm / 本地来源。该开关默认关闭,且只影响 GitHub 请求
- **提示找不到包** —— 核对完整包名,带 scope 的需要写全(`@scope/pkg`)
- **装上了但插件没生效** —— 跑诊断中心:插件解析检查会明确指出哪个 bundle 解析失败

## HTTPS 证书错误

### 应用内使用 GitHub 功能时

在设置里打开「GitHub 请求跳过证书校验」(默认关闭)。

### 安装依赖或打包时

Node 默认不信任本机安装的拦截 CA。可选方案:

1. 让 Node 改用 Windows 证书库(Node ≥ 22.15):
   ```powershell
   $env:NODE_OPTIONS = "--use-system-ca"
   ```
2. 或改用可达的镜像:
   ```powershell
   $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
   $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
   ```
3. 或把拦截 CA 加入 `NODE_EXTRA_CA_CERTS`

## 更新没走完 / 更新后 Harness 坏了

1. 打开**诊断中心**。每次更新后管理器都会自检插件解析,若失效可直接一键修复
2. 必要时回滚:更新面板会列出自动备份(含版本号与 profile 配置)。点「回滚到此版本」会重装记录的版本,
   并恢复各 profile 的 `package.json` / `cordis.patch.yml`
3. 回滚仍不够时,手动重装指定版本:`npm install -g @deepseek-ai/dsh@<版本>`

### dsh 0.4.x 升级后:会话不可用 / 桌面端打不开历史对话

- **所有会话都打不开(Web)**:先打开更新面板点「插件兼容性检查」。0.4.0 移除了一些旧包,若 profile 的 `cordis.patch.yml` 仍保留整行覆盖(如 `preset-standard`)并引用它们,启动会失败。管理器会把这类「引用了找不到的插件的覆盖」标为错误;确认后点「一键修复」会先备份 `cordis.patch.yml`,再只删掉过期条目并复验。只有当 `dsh --dump-config` 报告该 patch 目标条目已不存在时,才会降级为无害遗留的警告。
- **某个插件安静地消失**:0.4.0 起 `engines.dsh` / `@deepseek-ai/dsh*` peers 不满足的插件会在启动时被跳过(不再报错但功能没有)。兼容性检查会以 ⚠ 列出这些插件;先更新插件到兼容版本,确认风险后也可按详情里的 `dsh plugin --profile <p> allow-version … --accept-risk` 精确放行;管理器不会自动放行或改动 profile。
- **官方桌面端打不开会话 / 工作区注册表报 `version-mismatch`**:dsh 0.4.0 会把共享存储 `~/.dsh/storages/workspace.json`、`schedule.json` 升到 v3,低于 0.4.0 的桌面端会拒绝读取。管理器会提示桌面端版本低于最低要求;请把官方桌面端更新到与 CLI 相同或更高版本(≥ 0.4.0)。管理器不会修改 `profiles/desktop`。

## 插件的启用/禁用没有生效

启停状态是在**启动时注入**的,所以正在运行的 profile 仍保持旧状态。停止后重新启动即可。
状态文件位于 `~/.dsh-manager/plugins/<profile>/overrides/state.yml`。

## 我的数据在哪?

| 路径 | 内容 |
|---|---|
| `~/.dsh/` | DSH 自身:profile、会话、凭据(`.credentials.yaml`) |
| `~/.dsh-manager/config.json` | 管理器设置与加密后的密钥 |
| `~/.dsh-manager/plugins/<profile>/overrides/` | 启停状态补丁 |
| `~/.dsh-manager/backups/` | 更新前备份(版本 + profile 配置) |
| `~/.dsh-manager/history/`、`logs/`、`reports/` | 运行记录、日志、诊断报告 |

删除 `~/.dsh-manager/` 即可重置管理器(不影响 DSH 的 profile 与会话)。

## 凭据与文件权限

- 管理器用 Windows DPAPI 加密保存密钥;系统加密不可用时**拒绝明文保存**
- **DSH 自身以明文保存 provider 密钥**(`~/.dsh/.credentials.yaml`)。诊断中心会就此告警,并可收紧该文件权限
  (断开继承,仅保留 当前用户 / SYSTEM / Administrators)
- DSH 更新后建议重跑一次「🔒 收紧密钥文件权限」—— 该文件可能被重建并恢复为继承权限
