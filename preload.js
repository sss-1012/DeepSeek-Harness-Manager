'use strict'
// preload:通过 contextBridge 暴露白名单 API 给渲染进程
const { contextBridge, ipcRenderer } = require('electron')

const api = {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  // ---- 基础 ----
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  getProfile: (name) => ipcRenderer.invoke('profile:get', name),
  startProfile: (name, opts) => ipcRenderer.invoke('profile:start', name, opts),
  stopProfile: (name, opts) => ipcRenderer.invoke('profile:stop', name, opts),
  createProfile: (name) => ipcRenderer.invoke('profile:create', name),
  removeProfile: (name) => ipcRenderer.invoke('profile:remove', name),
  // ---- 插件 ----
  listPlugins: (profile) => ipcRenderer.invoke('plugins:list', profile),
  setPluginEnabled: (profile, id, enabled) => ipcRenderer.invoke('plugins:setEnabled', profile, id, enabled),
  uninstallPlugin: (profile, pkg) => ipcRenderer.invoke('plugins:uninstall', profile, pkg),
  searchPlugins: (query, selected) => ipcRenderer.invoke('plugins:search', query, selected),
  resolveDeps: (spec) => ipcRenderer.invoke('plugins:resolveDeps', spec),
  installPlugin: (profile, spec, opts) => ipcRenderer.invoke('plugins:install', profile, spec, opts),
  updatePlugin: (profile, pkg) => ipcRenderer.invoke('plugins:update', profile, pkg),
  pluginDetail: (pkg) => ipcRenderer.invoke('plugins:detail', pkg),
  // ---- 历史 / 诊断 / 更新 ----
  listHistory: (profile) => ipcRenderer.invoke('history:list', profile),
  runDiagnostics: (opts) => ipcRenderer.invoke('diagnose:run', opts),
  checkUpdate: (opts) => ipcRenderer.invoke('update:check', opts),
  listVersions: () => ipcRenderer.invoke('update:versions'),
  // ---- 管理器自更新 ----
  selfCheck: () => ipcRenderer.invoke('self:check'),
  selfDownload: (kind) => ipcRenderer.invoke('self:download', kind),
  selfInstall: (filePath) => ipcRenderer.invoke('self:install', filePath),
  selfOpenRelease: () => ipcRenderer.invoke('self:openRelease'),
  selfVersion: () => ipcRenderer.invoke('self:version'),
  onSelfProgress: (cb) => { ipcRenderer.on('self:progress', (_e, d) => cb(d)) },
  doUpdate: (opts) => ipcRenderer.invoke('update:do', opts),
  updatePreflight: () => ipcRenderer.invoke('update:preflight'),
  reinstallDsh: (opts) => ipcRenderer.invoke('update:reinstallDsh', opts),
  cancelInstall: () => ipcRenderer.invoke('install:cancel'),
  listBackups: () => ipcRenderer.invoke('update:backups'),
  backupStats: () => ipcRenderer.invoke('backup:stats'),
  removeBackup: (id) => ipcRenderer.invoke('backup:remove', id),
  clearBackups: () => ipcRenderer.invoke('backup:clear'),
  pruneBackups: () => ipcRenderer.invoke('backup:prune'),
  rollback: (id, opts) => ipcRenderer.invoke('update:rollback', id, opts),
  compatCheck: (opts) => ipcRenderer.invoke('compat:check', opts),
  compatFix: (profile) => ipcRenderer.invoke('compat:fix', profile),
  onCompatIssue: (cb) => { ipcRenderer.on('compat:issue', (_e, d) => cb(d)) },
  onThemeChanged: (cb) => { ipcRenderer.on('theme:changed', (_e, t) => cb(t)) },
  // ---- 官方桌面端 ----
  desktopInfo: () => ipcRenderer.invoke('desktop:info'),
  desktopOpen: () => ipcRenderer.invoke('desktop:open'),
  securityAudit: () => ipcRenderer.invoke('security:audit'),
  securityHarden: () => ipcRenderer.invoke('security:harden'),
  // ---- 设置 ----
  getSettings: () => ipcRenderer.invoke('settings:get'),
  i18n: () => ipcRenderer.invoke('i18n:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  setProfileSetting: (name, patch) => ipcRenderer.invoke('settings:profile', name, patch),
  getGithubToken: () => ipcRenderer.invoke('github:token'),
  setGithubToken: (t) => ipcRenderer.invoke('github:setToken', t),
  // ---- 余额 ----
  getBalance: () => ipcRenderer.invoke('balance:get'),
  setApiKey: (key) => ipcRenderer.invoke('balance:setKey', key),
  hasApiKey: () => ipcRenderer.invoke('balance:hasKey'),
  importDshKey: () => ipcRenderer.invoke('balance:importDsh'),
  // ---- 环境 ----
  envCheck: () => ipcRenderer.invoke('env:check'),
  envInstallDsh: () => ipcRenderer.invoke('env:installDsh'),
  envInstallNode: () => ipcRenderer.invoke('env:installNode'),
  envInstallNpm: () => ipcRenderer.invoke('env:installNpm'),
  envUpdateDsh: () => ipcRenderer.invoke('env:updateDsh'),
  envUninstallDsh: () => ipcRenderer.invoke('env:uninstallDsh'),
  envUninstallPnpm: () => ipcRenderer.invoke('env:uninstallPnpm'),
  envUninstallNode: () => ipcRenderer.invoke('env:uninstallNode'),
  // ---- 日志 / 系统 ----
  logTail: () => ipcRenderer.invoke('logs:tail'),
  // 异常记录(只在本机;是否生成、是否发送由用户决定)
  crashList: () => ipcRenderer.invoke('crash:list'),
  crashClear: () => ipcRenderer.invoke('crash:clear'),
  openPath: (p) => ipcRenderer.invoke('open:path', p),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  resetWindow: () => ipcRenderer.invoke('window:reset'),
  reloadUi: () => ipcRenderer.invoke('window:reload'),
  softwareRestart: () => ipcRenderer.invoke('window:software-restart'),
  windowInfo: () => ipcRenderer.invoke('window:info'),
  // ---- 事件订阅 ----
  onRefresh: (cb) => { ipcRenderer.on('app:refresh', () => cb()) },
  onStatus: (cb) => { ipcRenderer.on('status:changed', (_e, d) => cb(d)) },
  onLog: (cb) => { ipcRenderer.on('log:line', (_e, d) => cb(d)) },
  onCrash: (cb) => { ipcRenderer.on('crash:recorded', (_e, d) => cb(d)) },
  onUpdateProgress: (cb) => { ipcRenderer.on('update:progress', (_e, d) => cb(d)) },
  onProfileFailed: (cb) => { ipcRenderer.on('profile:failed', (_e, d) => cb(d)) },
}

contextBridge.exposeInMainWorld('dshm', api)
