'use strict';

/**
 * extension.js 端到端集成测试：以模拟 vscode API 在临时目录驱动生产 activate/commands/deactivate。
 * 绝不触碰本机真实扩展目录或 VS Code 配置。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const assert = require('assert');

const patcher = require('../lib/patcher');
const i18n = require('../lib/i18n');
const streamFix = require('../lib/streamFix');
const txn = require('../lib/transaction');
const scanCache = require('../lib/scanCache');
const { isDeepStrictEqual } = require('util');

function findSampleRoot() {
  if (process.env.KZ_SAMPLE_DIR) return path.resolve(process.env.KZ_SAMPLE_DIR);
  const fixture = path.resolve(__dirname, '..', '..', '.official-fixtures', '0.11.5');
  if (fs.existsSync(path.join(fixture, 'package.json'))) return fixture;
  const extDir = path.join(os.homedir(), '.vscode', 'extensions');
  const obFile = path.join(extDir, '.obsolete');
  const obsolete = fs.existsSync(obFile) ? JSON.parse(fs.readFileSync(obFile, 'utf8')) : {};
  const dirs = fs.readdirSync(extDir)
    .filter((d) => d.startsWith('moonshot-ai.kimi-code-') && !obsolete[d] && fs.existsSync(path.join(extDir, d, 'dist', 'webview.js')))
    .sort();
  return dirs.length ? path.join(extDir, dirs[dirs.length - 1]) : fixture;
}
const goldRoot = findSampleRoot();
if (!fs.existsSync(path.join(goldRoot, 'package.json'))) {
  console.error('找不到官方样本目录（可用 KZ_SAMPLE_DIR 指定）');
  process.exit(1);
}
const goldWv = fs.readFileSync(path.join(goldRoot, 'dist', 'webview.js'), 'utf8');
const goldExt = fs.readFileSync(path.join(goldRoot, 'dist', 'extension.js'), 'utf8');
const goldPkg = fs.readFileSync(path.join(goldRoot, 'package.json'), 'utf8');
const goldSha = { wv: txn.sha256(goldWv), ext: txn.sha256(goldExt), pkg: txn.sha256(goldPkg) };

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-e2e-'));
  const infoMsgs = [];
  const warnMsgs = [];
  const errMsgs = [];
  const executedCommands = [];
  const registered = new Map();
  const configListeners = [];
  let infoResponseQueue = [];
  let warnResponseQueue = [];
  let hangNextConfirmToast = false;
  let inputQueue = [];
  let pickFn = null;

  // 模拟扩展目录结构：<extRoot>/extensions.json + moonshot-ai.kimi-code-0.11.5/ + jiakeniu.kimi-code-zh-hans-0.4.4/
  const extRoot = path.join(tmp, 'extensions');
  const kimiDir = path.join(extRoot, 'moonshot-ai.kimi-code-0.11.5-win32-x64');
  const selfDir = path.join(extRoot, 'jiakeniu.kimi-code-zh-hans-0.4.4');
  fs.mkdirSync(path.join(kimiDir, 'dist'), { recursive: true });
  fs.mkdirSync(selfDir, { recursive: true });
  fs.writeFileSync(path.join(kimiDir, 'dist', 'webview.js'), goldWv);
  fs.writeFileSync(path.join(kimiDir, 'dist', 'extension.js'), goldExt);
  fs.writeFileSync(path.join(kimiDir, 'package.json'), goldPkg);

  const selfId = 'jiakeniu.kimi-code-zh-hans';
  let selfInstalled = true;
  const writeManifest = () => {
    const list = [
      { identifier: { id: 'moonshot-ai.kimi-code' }, location: { path: '/' + kimiDir.replace(/\\/g, '/') } },
    ];
    if (selfInstalled) list.push({ identifier: { id: selfId } });
    fs.writeFileSync(path.join(extRoot, 'extensions.json'), JSON.stringify(list));
  };
  writeManifest();

  const pkgDefaults = {
    bodyFontSize: 17.5,
    codeFontSize: 0,
    chineseUI: true,
    streamingFix: true,
    autoApplyOnStartup: true,
    autoApplyOnKimiUpdate: true,
    showNotifications: true,
  };
  const settingsStore = { ...pkgDefaults };
  let cfgTimerDebounce = 0;

  // 按真实 VS Code 目录层级布置隔离的 userData 与用户扩展扫描缓存
  const pkgFile = path.join(kimiDir, 'package.json');
  const userDataDir = path.join(tmp, 'userData');
  const gsDir = path.join(userDataDir, 'User', 'globalStorage', selfId);
  const profDir = path.join(userDataDir, 'CachedProfilesData', '__default__profile__');
  fs.mkdirSync(profDir, { recursive: true });
  const cacheFiles = [path.join(profDir, 'extensions.user.cache'), path.join(profDir, 'extensions.user.zh-cn.cache')];
  const kimiLocPath = '/' + kimiDir.replace(/\\/g, '/');
  const makeCacheData = () => ({
    result: [
      { identifier: { id: 'other.ext' }, location: { path: '/other' }, manifest: { name: 'other' } },
      { identifier: { id: 'moonshot-ai.kimi-code' }, location: { path: kimiLocPath }, manifest: JSON.parse(goldPkg) },
    ],
  });
  for (const f of cacheFiles) fs.writeFileSync(f, JSON.stringify(makeCacheData()));
  const expectedDiskManifest = () => {
    const m = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    if (!m.publisher) m.publisher = 'undefined_publisher';
    delete m.__metadata;
    if (m.enabledApiProposals) {
      m.originalEnabledApiProposals = m.enabledApiProposals;
      m.enabledApiProposals = m.enabledApiProposals.map((s) => String(s).split('@')[0]);
    }
    return m;
  };
  const cacheAllMatchDisk = () => cacheFiles.every((f) => {
    try {
      const items = JSON.parse(fs.readFileSync(f, 'utf8')).result.filter(
        (it) => it.identifier && it.identifier.id === 'moonshot-ai.kimi-code'
      );
      const expected = expectedDiskManifest();
      return items.length > 0 && items.every((it) => isDeepStrictEqual(it.manifest, expected));
    } catch { return false; }
  });
  const dirtyCaches = () => {
    for (const f of cacheFiles) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const it of d.result) if (it.identifier && it.identifier.id === 'moonshot-ai.kimi-code') it.manifest = { name: 'stale-cache-manifest' };
      fs.writeFileSync(f, JSON.stringify(d));
    }
  };
  const reloadEvents = [];
  const infoEvents = [];

  let statusBarItem = null;
  const vscodeMock = {
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    extensions: {
      getExtension: (id) => {
        if (String(id).toLowerCase() === 'moonshot-ai.kimi-code') {
          return { id, extensionPath: kimiDir, packageJSON: JSON.parse(fs.readFileSync(path.join(kimiDir, 'package.json'), 'utf8')) };
        }
        if (String(id).toLowerCase() === selfId && selfInstalled) return { id: selfId, extensionPath: selfDir };
        return undefined;
      },
      onDidChange: () => ({ dispose() {} }),
    },
    workspace: {
      getConfiguration: (ns) => ({
        get: (k) => settingsStore[k],
        update: async (k, v) => {
          settingsStore[k] = v;
          const listeners = [...configListeners];
          for (const cb of listeners) cb({ affectsConfiguration: (key) => key === ns || key === `${ns}.${k}` });
        },
      }),
      onDidChangeConfiguration: (cb) => { configListeners.push(cb); return { dispose() {} }; },
    },
    commands: {
      registerCommand: (id, fn) => { registered.set(id, fn); return { dispose() { registered.delete(id); } }; },
      executeCommand: async (cmd, ...args) => {
        executedCommands.push(cmd);
        if (cmd === 'workbench.action.reloadWindow') reloadEvents.push({ cacheMatches: cacheAllMatchDisk() });
        if (registered.has(cmd)) return registered.get(cmd)(...args);
        if (cmd === 'workbench.action.reloadWindow') return Promise.reject(new Error('Canceled'));
        return undefined;
      },
    },
    window: {
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => ({ dispose() {} }),
      tabGroups: { all: [] },
      createStatusBarItem: () => (statusBarItem = { show() {}, hide() {}, dispose() {}, text: '', tooltip: '', color: undefined }),
      showInformationMessage: async (msg, ...btns) => {
        infoMsgs.push({ msg, btns });
        infoEvents.push({ msg, cacheMatches: cacheAllMatchDisk() });
        return infoResponseQueue.length ? infoResponseQueue.shift() : undefined;
      },
      showWarningMessage: async (msg, ...btns) => {
        warnMsgs.push({ msg, btns });
        if (hangNextConfirmToast && btns.includes('恢复官方后再执行')) {
          return new Promise(() => {}); // 模拟用户永远不去点这条确认通知
        }
        return warnResponseQueue.length ? warnResponseQueue.shift() : undefined;
      },
      showErrorMessage: async (msg, ...btns) => {
        errMsgs.push({ msg, btns });
        return undefined;
      },
      showInputBox: async () => (inputQueue.length ? inputQueue.shift() : undefined),
      showQuickPick: async (items) => (pickFn ? pickFn(items) : undefined),
      withProgress: async (_opts, task) => task({ report() {} }),
    },
    ProgressLocation: { Notification: 15 },
    StatusBarAlignment: { Right: 2 },
    ConfigurationTarget: { Global: 1 },
    QuickPickItemKind: { Separator: -1 },
  };

  const gsData = new Map();
  const context = {
    globalStorageUri: { fsPath: gsDir },
    subscriptions: [],
    globalState: {
      get: (k) => gsData.get(k),
      update: async (k, v) => { gsData.set(k, v); },
    },
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return origLoad.apply(this, arguments);
  };

  const ext = require('../extension.js');
  const wvFile = path.join(kimiDir, 'dist', 'webview.js');
  const extJsFile = path.join(kimiDir, 'dist', 'extension.js');
  const readWv = () => fs.readFileSync(wvFile, 'utf8');
  const readExt = () => fs.readFileSync(extJsFile, 'utf8');
  const readPkg = () => fs.readFileSync(pkgFile, 'utf8');
  const isGoldAll = () =>
    txn.sha256(readWv()) === goldSha.wv &&
    txn.sha256(readExt()) === goldSha.ext &&
    txn.sha256(readPkg()) === goldSha.pkg;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const settle = () => sleep(500);
  const waitFor = async (cond, label, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await sleep(150);
    }
    throw new Error('等待超时：' + label);
  };

  try {
    ext.activate(context);

    // 1. 首装自动应用三条并自动整窗重载一次（轮询等待完成，避免固定 sleep 竞态）
    await waitFor(() => executedCommands.includes('workbench.action.reloadWindow'), '首装自动重载命令');
    await settle();
    assert(i18n.isPatched(readWv()), '首装后 webview 应带汉化');
    assert(patcher.inspect(readWv()).patched, '首装后应带字号补丁');
    assert(streamFix.hasStreamingFix(readWv()), '首装后应带流式修复');
    assert(i18n.hasHostTranslations(readExt()), '首装后宿主应汉化');
    assert(i18n.isPackageLocalized(readPkg()), '首装后 package 应汉化');
    assert(executedCommands.includes('workbench.action.reloadWindow'), '首装应触发一次自动重载');
    assert(reloadEvents.length === 1 && reloadEvents[0].cacheMatches, '首装自动重载前缓存必须与汉化后的 manifest 一致且只重载一次');
    assert(cacheAllMatchDisk(), '首装后缓存应与磁盘 package.json 一致');
    assert(errMsgs.length === 0, '首装过程不应有错误弹窗: ' + JSON.stringify(errMsgs));
    assert(statusBarItem.text === '$(kimi-code-zh)' && statusBarItem.color === '#8CC8FF' && statusBarItem.tooltip.includes('汉化：已开启') && statusBarItem.tooltip.includes('流式修复：已开启'), '状态栏应显示纯图标且深色正常品牌蓝与提示正确');
    console.log('✓ 1. 首装三条自动应用并自动重载窗口一次');

    // 2. 菜单结构与文案顺序检查
    let menuLabels = null;
    pickFn = (items) => {
      menuLabels = items.map((it) => ({ label: it.label, description: it.description }));
      return null;
    };
    await registered.get('kimiTypography.showMenu')();
    const nonSepLabels = menuLabels.filter((x) => x.label).map((x) => x.label);
    assert.deepStrictEqual(
      nonSepLabels.map((s) => s.replace(/^\$\([^)]+\)\s*/, '')),
      ['汉化', '正文字号', '代码字号', '流式修复', '还原', '重载窗口', '设置']
    );
    assert(menuLabels.find((x) => x.label && x.label.includes('正文字号')).description.endsWith('px'));
    console.log('✓ 2. 菜单分组与顺序保持用户定稿样式');

    // 3. 还原 -> 纯官方哈希 + 设置全关 + 待重载琥珀优先于关闭灰 -> 清待重载后变灰
    await registered.get('kimiTypography.restoreDefaults')();
    await settle();
    assert(isGoldAll(), '还原后三文件必须与官方金标准逐字节一致');
    assert(infoEvents.length > 0 && infoEvents[infoEvents.length - 1].cacheMatches, '还原成功通知出现前缓存必须已恢复英文');
    assert.strictEqual(settingsStore.chineseUI, false);
    assert.strictEqual(settingsStore.streamingFix, false);
    assert(statusBarItem.text === '$(kimi-code-zh)' && statusBarItem.color === '#E3B341' && statusBarItem.tooltip.includes('待重载窗口'), '待重载琥珀色应优先于关闭灰');
    const reloadsBefore = reloadEvents.length;
    await registered.get('kimiTypography.reloadKimiUi')();
    await waitFor(() => reloadEvents.length > reloadsBefore, '阶段3重载命令执行');
    assert(reloadEvents[reloadEvents.length - 1].cacheMatches, '重载前补同步缓存应一致');
    assert(statusBarItem.color && statusBarItem.color.id === 'disabledForeground' && statusBarItem.tooltip.includes('汉化：已关闭'), '清除待重载后关闭态应变灰');
    pickFn = (items) => { menuLabels = items; return null; };
    await registered.get('kimiTypography.showMenu')();
    assert(menuLabels.find((x) => x.label && x.label.includes('正文字号')).description.startsWith('默认 '));
    console.log('✓ 3. 还原写回纯官方金标准，菜单字号显示「默认」');

    // 4. 单项切换不串层：开汉化后只有汉化，字号与流式仍为官方关闭态
    infoResponseQueue.push('已重载');
    await registered.get('kimiTypography.toggleChineseUI')();
    await settle();
    assert(i18n.isPatched(readWv()) && !patcher.inspect(readWv()).patched && !streamFix.hasStreamingFix(readWv()));
    assert(i18n.hasHostTranslations(readExt()) && i18n.isPackageLocalized(readPkg()));
    assert(statusBarItem.color === '#8CC8FF' && statusBarItem.tooltip.includes('汉化：已开启'), '重新开启汉化且无待重载后恢复品牌蓝');
    console.log('✓ 4. 还原后单独开启汉化不影响字号与流式');

    // 5. 设置正文字号再留空恢复默认
    inputQueue.push('19.5');
    await registered.get('kimiTypography.setBodyFontSize')();
    await settle();
    assert(patcher.inspect(readWv()).patched && i18n.isPatched(readWv()));
    inputQueue.push('');
    await registered.get('kimiTypography.setBodyFontSize')();
    await settle();
    assert(!patcher.inspect(readWv()).patched && i18n.isPatched(readWv()), '正文字号留空后只去字号保留汉化');
    console.log('✓ 5. 字号自定义与留空恢复默认互不干扰汉化层');

    // 6. 外部修改拦截 -> 用户点击「恢复官方后再执行」 -> 写回干净状态
    infoResponseQueue.push('已重载');
    fs.appendFileSync(extJsFile, '\n/* user hand edit */');
    warnResponseQueue.push('恢复官方后再执行');
    await registered.get('kimiTypography.toggleChineseUI')(); // chinese -> false
    await settle();
    assert(!i18n.hasHostTranslations(readExt()), '确认恢复后宿主应回到干净英文');
    assert(!i18n.isPatched(readWv()), '宿主恢复后按当前开关重新应用 webview 状态');
    assert(warnMsgs.some((w) => w.btns.includes('恢复官方后再执行')), '应弹出外部修改确认框');
    assert(errMsgs.length === 0, '外部修改确认流程不应报错: ' + JSON.stringify(errMsgs));
    console.log('✓ 6. 外部修改先拦截确认、经用户同意后从基线安全覆盖');

    // 7. 回归：模拟从 0.4.3 升级（旧三层补丁态 + 已存在干净基线 + 尚无 txn-state.json）平滑迁移，不弹外部修改提示
    const dict = i18n.loadDict();
    const legacyLongZh = dict['Kimi: Please open a folder first.'];
    const legacyWv = i18n.applyWebview(patcher.applyFromBaseline(goldWv, { rootSize: 22, codeSize: 15.8 }).text, dict);
    const legacyExt = '/*legacy-translated:' + JSON.stringify(legacyLongZh) + '*/\n' + goldExt; // 旧正则长句替换产生的非 AST 输出
    const legacyPkg = i18n.applyPackageJson(goldPkg, dict);
    fs.writeFileSync(wvFile, legacyWv);
    fs.writeFileSync(extJsFile, legacyExt);
    fs.writeFileSync(pkgFile, legacyPkg);

    const txnStateFile = path.join(gsDir, 'backups', 'txn-state.json');
    if (fs.existsSync(txnStateFile)) fs.unlinkSync(txnStateFile);

    // 先测「还原」迁移路径（线上为旧补丁态，目标为纯官方基线），再测「应用」迁移路径
    infoResponseQueue.push('已重载');
    const warnCountBeforeMigrate = warnMsgs.length;
    await registered.get('kimiTypography.restoreDefaults')();
    await settle();
    assert(isGoldAll(), '0.4.3 旧补丁态升级到 0.4.4 执行还原不应被误判外部修改，应直接写回纯官方');
    assert(warnMsgs.length === warnCountBeforeMigrate, '旧版升级迁移不应弹「外部修改」确认框');

    // 再次放入旧补丁态并打开汉化，验证「应用」路径同样平滑迁移
    fs.writeFileSync(wvFile, legacyWv);
    fs.writeFileSync(extJsFile, legacyExt);
    fs.writeFileSync(pkgFile, legacyPkg);
    if (fs.existsSync(txnStateFile)) fs.unlinkSync(txnStateFile);
    const warnBeforeApplyMigrate = warnMsgs.length;
    infoResponseQueue.push('已重载');
    await registered.get('kimiTypography.toggleChineseUI')(); // chineseUI: false -> true
    await settle();
    assert(i18n.isPatched(readWv()) && i18n.hasHostTranslations(readExt()), '旧补丁态迁移应用后应正常生效');
    assert(warnMsgs.length === warnBeforeApplyMigrate, '旧版应用迁移同样不应弹外部修改确认框');
    console.log('✓ 7. 0.4.3 旧三层补丁态在无 txn-state.json 时升级还原/应用均平滑迁移，不误报外部修改');

    // 7b. 防堵回归：用户不点「外部修改」确认通知（Promise 永不 resolve）时，后续命令照常完成
    fs.appendFileSync(extJsFile, '\n/* hang-queue external edit */');
    hangNextConfirmToast = true;
    registered.get('kimiTypography.toggleChineseUI')().catch(() => {}); // 触发确认弹窗并挂起等待
    await sleep(1200);
    hangNextConfirmToast = false;
    warnResponseQueue.push('用官方原文覆盖并还原'); // 第二条命令若也触发确认，预置用户点了确认覆盖
    const secondCmd = registered.get('kimiTypography.restoreDefaults')(); // 从菜单/命令再执行还原
    infoResponseQueue.push('已重载');
    await Promise.race([
      secondCmd,
      sleep(6000).then(() => { throw new Error('后续还原命令被未点击的确认弹窗堵死超时'); }),
    ]);
    await settle();
    assert(isGoldAll(), '确认弹窗未点击时，后续还原命令也必须正常完成并写回官方');
    // 清掉之前未决弹窗的队列尾延迟可能写盘影响（isGoldAll 已确认官方）
    console.log('✓ 7b. 确认通知未被点击（Promise 挂起）时不阻塞串行队列，后续还原正常执行');

    // 7c. 手动重载先补同步；用户取消重载时不写缓存、不清待重载状态
    dirtyCaches();
    await context.globalState.update('kimiTypography.pendingReload', true);
    const rBeforeManual = reloadEvents.length;
    await registered.get('kimiTypography.reloadKimiUi')();
    await waitFor(() => reloadEvents.length > rBeforeManual, '手动重载触发');
    assert(reloadEvents[reloadEvents.length - 1].cacheMatches && cacheAllMatchDisk(), '手动重载前必须把旧缓存补到与磁盘一致');
    assert(context.globalState.get('kimiTypography.pendingReload') === false, '手动重载后应清掉待重载状态');

    vscodeMock.window.tabGroups.all = [{ tabs: [{ input: { viewType: 'kimi-code-editor' } }] }];
    await context.globalState.update('kimiTypography.pendingReload', true);
    dirtyCaches();
    warnResponseQueue.push('取消');
    const rBeforeCancel = reloadEvents.length;
    await registered.get('kimiTypography.reloadKimiUi')();
    await sleep(200);
    assert(reloadEvents.length === rBeforeCancel, '取消后不应执行重载');
    assert(context.globalState.get('kimiTypography.pendingReload') === true, '取消后不应清除待重载状态');
    assert(!cacheAllMatchDisk(), '取消重载时不应提前写缓存');
    vscodeMock.window.tabGroups.all = [];
    await context.globalState.update('kimiTypography.pendingReload', false);
    console.log('✓ 7c. 手动重载先补同步，取消重载不写缓存且保留待重载状态');

    // 7d. 应用成功通知与「立即重载窗口」都在缓存一致后执行；缓存写失败只降级不阻断主流程
    dirtyCaches();
    infoResponseQueue.push('立即重载窗口');
    const rBeforeNoticeReload = reloadEvents.length;
    await registered.get('kimiTypography.toggleChineseUI')(); // false -> true
    await waitFor(() => reloadEvents.length > rBeforeNoticeReload, '通知立即重载触发');
    assert(infoEvents[infoEvents.length - 1].cacheMatches && i18n.isPackageLocalized(readPkg()), '应用通知出现时缓存必须已与中文 manifest 一致');
    assert(reloadEvents[reloadEvents.length - 1].cacheMatches, '通知立即重载执行前缓存必须再次与磁盘一致');

    const origSyncCache = scanCache.syncManifestCache;
    const origConsoleWarn = console.warn;
    let degradeWarned = 0;
    scanCache.syncManifestCache = () => ({
      cacheRootExists: true, candidateFiles: 1, matchedFiles: 1, updatedFiles: 0, unchangedFiles: 0,
      skipped: [{ file: 'injected', reason: 'write-failed' }],
      errors: [{ file: 'injected', stage: 'write-cache', code: 'EPERM', message: 'injected cache failure' }],
    });
    console.warn = (...args) => { degradeWarned++; origConsoleWarn(...args); };
    const errBeforeDegrade = errMsgs.length;
    const infoBeforeDegrade = infoEvents.length;
    const reloadBeforeDegrade = reloadEvents.length;
    try {
      infoResponseQueue.push('立即重载窗口');
      await registered.get('kimiTypography.toggleChineseUI')(); // true -> false
      await waitFor(() => reloadEvents.length > reloadBeforeDegrade, '缓存失败降级后仍重载');
    } finally {
      scanCache.syncManifestCache = origSyncCache;
      console.warn = origConsoleWarn;
    }
    assert(degradeWarned >= 1, '缓存写失败应输出诊断日志');
    assert(errMsgs.length === errBeforeDegrade, '缓存写失败不得触发错误弹窗');
    assert(infoEvents.length > infoBeforeDegrade, '缓存写失败不得阻断应用成功后的重载提示');
    assert(!i18n.isPackageLocalized(readPkg()), '缓存写失败不得回滚已成功应用的汉化文件');
    console.log('✓ 7d. 通知前缓存已同步；缓存写失败仅降级日志且不阻断应用');

    // 7e. 重载补同步与事务共享写锁串行；锁超时只降级补同步、仍继续重载
    const sharedLockFile = path.join(gsDir, 'backups', '.write.lock');
    dirtyCaches();
    await context.globalState.update('kimiTypography.pendingReload', true);
    const heldLock = txn.acquireLockSync(sharedLockFile);
    const rBeforeLockedReload = reloadEvents.length;
    const reloadWhileLocked = registered.get('kimiTypography.reloadKimiUi')();
    await sleep(180);
    assert(reloadEvents.length === rBeforeLockedReload, '共享锁被持有时重载前补同步必须等待，不应抢跑');
    heldLock.release();
    await reloadWhileLocked;
    await waitFor(() => reloadEvents.length > rBeforeLockedReload, '释放锁后重载完成');
    assert(reloadEvents[reloadEvents.length - 1].cacheMatches, '获得共享锁后必须补同步最新 manifest 再重载');

    dirtyCaches();
    await context.globalState.update('kimiTypography.pendingReload', true);
    const lock2 = txn.acquireLockSync(sharedLockFile);
    const rBeforeTimeout = reloadEvents.length;
    const errBeforeTimeout = errMsgs.length;
    try {
      await registered.get('kimiTypography.reloadKimiUi')(); // 持锁超过 3.5s，内部超时降级后继续重载
    } finally {
      lock2.release();
    }
    await waitFor(() => reloadEvents.length > rBeforeTimeout, '锁超时后仍触发重载');
    assert(context.globalState.get('kimiTypography.pendingReload') === false && errMsgs.length === errBeforeTimeout, '锁超时不得阻断清待重载或产生错误弹窗');
    await registered.get('kimiTypography.reloadKimiUi')();
    await settle();
    console.log('✓ 7e. 重载补同步与事务共享锁串行；锁超时只跳过补同步并继续重载');

    // 8. 已安装状态下 deactivate 不还原；面板卸载后 deactivate 同步写回纯官方
    infoResponseQueue.push('已重载');
    await registered.get('kimiTypography.toggleChineseUI')(); // 重新打开汉化，确保处于补丁态
    await settle();
    assert(!isGoldAll(), '第 8 步前提：当前应处于补丁态');
    assert(cacheAllMatchDisk(), '第 8 步前提：卸载前缓存应与中文 manifest 一致');
    const uninstallLogPath = path.join(gsDir, 'backups', 'uninstall-restore.log');
    ext.deactivate(); // 此时仍在清单中，不应还原
    assert(!isGoldAll(), '清单仍含本扩展时 deactivate 不应触发还原');
    assert(!fs.existsSync(uninstallLogPath), '正常退出不应写卸载还原日志');

    // 再激活模拟新的宿主实例，随后用户点卸载：先移出清单再 deactivate
    const extModulePath = require.resolve('../extension.js');
    delete require.cache[extModulePath];
    const ext2 = require('../extension.js');
    const gsData2 = new Map();
    gsData2.set('kimiTypography.seen', true);
    const context2 = { ...context, subscriptions: [], globalState: { get: (k) => gsData2.get(k), update: async (k, v) => { gsData2.set(k, v); } } };
    ext2.activate(context2);
    selfInstalled = false;
    writeManifest();
    fs.writeFileSync(path.join(extRoot, '.obsolete'), JSON.stringify({ [`jiakeniu.kimi-code-zh-hans-0.4.4`]: true }));
    ext2.deactivate();

    assert(isGoldAll(), '卸载后 deactivate 必须把三文件还原为与官方金标准逐字节一致的原文');
    assert(cacheAllMatchDisk(), '卸载还原后缓存 manifest 必须同步恢复英文');
    assert(errMsgs.length === 0, '全流程不应出现任何红色错误弹窗: ' + JSON.stringify(errMsgs));
    const logText = fs.readFileSync(path.join(gsDir, 'backups', 'uninstall-restore.log'), 'utf8');
    assert(logText.includes('"ok":true'), '卸载还原日志应记录 ok:true');
    const lastLog = JSON.parse(logText.trim().split(/\r?\n/).pop());
    assert(lastLog.scanCache && typeof lastLog.scanCache.matchedFiles === 'number' &&
      (lastLog.scanCache.updatedFiles + lastLog.scanCache.unchangedFiles) >= 1 && lastLog.scanCache.errors.length === 0,
    '卸载日志必须包含成功同步的 scanCache 报告');
    console.log('✓ 8. 卸载面板移除清单后 deactivate 同步事务还原为纯官方');

    clearTimeout(cfgTimerDebounce);
    for (const s of context.subscriptions) { try { s.dispose && s.dispose(); } catch { /* ignore */ } }
    Module._load = origLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n集成测试全部通过');
    process.exit(0);
  } catch (e) {
    Module._load = origLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
    console.error('集成测试失败：', e);
    if (errMsgs.length) console.error('错误弹窗记录：', errMsgs);
    process.exit(1);
  }
}

main();
