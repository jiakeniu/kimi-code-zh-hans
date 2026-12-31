'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Locator = require('./lib/locator');
const patcher = require('./lib/patcher');
const scale = require('./lib/scale');
const i18n = require('./lib/i18n');
const scanCache = require('./lib/scanCache');
const streamFix = require('./lib/streamFix');
const backupStore = require('./lib/backupStore');

const NS = 'kimiCodeZh';
const KEY_RESTORED = 'kimiTypography.restored';
const KEY_LAST_KIMI_VERSION = 'kimiTypography.lastKimiVersion';
const KEY_SEEN = 'kimiTypography.seen';
const KEY_PENDING_RELOAD = 'kimiTypography.pendingReload';
const KEY_SIGNATURE = 'kimiTypography.patchSignature';
const KEY_FONT_DEFAULT = 'kimiTypography.fontDefault';

// 固定简称：文字与宽度不变；图标与菜单“汉化”项同步表示汉化状态
const STATUS_LABEL = 'Kimi Code 汉化 • 字号';
const OFFICIAL_HTML_ROOT_PX = 16;

// 提示与按钮文案单点定义；判断分支一律引用常量，不写死字符串
const TEXT = {
  applySuccess: '已应用，重载后生效。',
  restoreSuccess: '已还原，重载后生效。',
  alreadyOfficial: '已是官方界面。',
  btnReloadNow: '立即重载窗口',
  btnAlreadyReloaded: '已重载',
  btnLater: '稍后',
  btnCancel: '取消',
  editorTabWarn: 'Kimi 开在编辑器标签页时，整窗重载后该标签页可能不会自动恢复。仍要重载窗口？',
};

let contextRef = null;
let uninstallRestoreCtx = null;
let locator = null;
let statusBar = null;
let updateTimer = null;
let configTimer = null;
let applyQueue = Promise.resolve();
let pendingConfigZh = false;
let pendingConfigFont = false;
let pendingConfigStream = false;

function clearPendingConfig() {
  if (configTimer) { clearTimeout(configTimer); configTimer = null; }
  pendingConfigZh = false;
  pendingConfigFont = false;
  pendingConfigStream = false;
}

// ───────────────────────────── 基础 ─────────────────────────────

function config() {
  return vscode.workspace.getConfiguration(NS);
}

function getBodyDisplayPx() {
  return scale.clampDisplayPx(config().get('bodyFontSize'));
}

function getCodeSize(bodyDisplayPx) {
  const value = Number(config().get('codeFontSize'));
  if (value > 0) {
    return patcher.clampFloat(value, scale.CODE_MIN_PX, scale.CODE_MAX_PX, 1);
  }
  return scale.defaultCodePx(bodyDisplayPx);
}

function isChineseUI() {
  return config().get('chineseUI') !== false;
}

function isStreamingFix() {
  return config().get('streamingFix') === true;
}

function isFontDefault() {
  return contextRef ? contextRef.globalState.get(KEY_FONT_DEFAULT) === true : false;
}

function defaultBodyDisplayPx() {
  return scale.rootToDisplay(OFFICIAL_HTML_ROOT_PX); // 官方 16px 根字号 × 0.795 ≈ 12.7px
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function writeText(file, text) {
  fs.writeFileSync(file, text, 'utf8');
}

function syncScanCache(pkgFile) {
  const g = contextRef && contextRef.globalStorageUri;
  if (!g) return;
  // globalStorageUri = <userData>/User/globalStorage/<extId>，上三级即 user-data 目录
  scanCache.syncManifestCache(pkgFile, path.resolve(g.fsPath, '..', '..', '..'));
}

function sha1(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function computeSignature() {
  return sha1(
    JSON.stringify({
      kimiVersion: locator ? locator.getVersion() : null,
      body: getBodyDisplayPx(),
      code: getCodeSize(getBodyDisplayPx()),
      chinese: isChineseUI(),
      fontDefault: isFontDefault(),
      streaming: isStreamingFix(),
      dict: sha1(JSON.stringify(i18n.loadDict())),
    })
  );
}

function showKimiMissing() {
  vscode.window.showErrorMessage('未找到 Kimi Code 扩展（moonshot-ai.kimi-code）。请先安装 Kimi Code。');
}

/** 读取当前磁盘上真实的汉化与字号状态（菜单和状态栏共用同一数据源） */
function readUiState() {
  try {
    const wvFile = locator.getWebviewFile();
    const text = wvFile ? readText(wvFile) : '';
    const ins = patcher.inspect(text);
    return {
      zhOn: i18n.isPatched(text),
      fontPatched: ins.patched,
      bodyPx: ins.patched && ins.root != null ? scale.rootToDisplay(ins.root) : defaultBodyDisplayPx(),
      codePx: ins.code != null ? ins.code : patcher.OFFICIAL_CODE_PX,
      streamingOn: streamFix.hasStreamingFix(text),
    };
  } catch (e) {
    return {
      zhOn: isChineseUI(),
      fontPatched: false,
      bodyPx: defaultBodyDisplayPx(),
      codePx: patcher.OFFICIAL_CODE_PX,
      streamingOn: isStreamingFix(),
    };
  }
}

function zhIcon(zhOn) {
  return zhOn ? '$(check)' : '$(circle-outline)';
}

// ───────────────────────────── 干净官方备份 ─────────────────────────────

function backupDir() {
  const dir = path.join(contextRef.globalStorageUri.fsPath, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 首次捕获/迁移旧备份时的补丁特征依赖：只看补丁标记与逆向恒等，不查中文字符串
const cleanDeps = {
  isFontPatched: (t) => patcher.inspect(t).patched,
  isI18nPatched: (t) => i18n.isPatched(t),
  hasStreamFix: (t) => streamFix.hasStreamingFix(t),
  restoreHost: (t) => i18n.restoreHost(t),
  isPackageLocalized: (t) => i18n.isPackageLocalized(t),
};

function validateClean(kind, text) {
  if (kind === 'webview') i18n.assertValidScript(text, 'webview.js');
  else if (kind === 'extension') i18n.assertValidModule(text, 'extension.js');
  else JSON.parse(text);
}

function toOfficialFallback(kind, raw) {
  if (kind === 'webview') return i18n.normalizeWebview(patcher.normalize(raw));
  if (kind === 'extension') return i18n.restoreHost(raw);
  if (kind === 'package') return i18n.restorePackageJson(raw);
  return raw;
}

function getCleanOfficial(kind, version, currentRaw) {
  return backupStore.getLockedCleanBackup({
    backupsDir: backupDir(),
    kind,
    version,
    currentRaw,
    toOfficialFallback,
    validate: validateClean,
    deps: cleanDeps,
  });
}

// ───────────────────────────── 独立补丁通道 ─────────────────────────────

function getTargets() {
  return {
    wvFile: locator.getWebviewFile(),
    extJsFile: locator.getExtensionJsFile(),
    pkgFile: locator.getPackageJsonFile(),
  };
}

/** 串行执行补丁任务：利用确定性幂等（next === raw 时 changed=false）自然去重 */
function enqueueOp(taskFn) {
  const p = applyQueue.then(taskFn, taskFn);
  applyQueue = p.catch(() => {});
  return p;
}

async function markAppliedCommon(changed) {
  if (changed) await contextRef.globalState.update(KEY_PENDING_RELOAD, true);
  updateStatusBar();
}

function wrapTask(inner) {
  return async () => {
    if (!locator.getExtension()) {
      showKimiMissing();
      updateStatusBar();
      return { ok: false, changed: false };
    }
    const t = getTargets();
    if (!t.wvFile) {
      vscode.window.showErrorMessage('找不到 Kimi Code 的 dist/webview.js。');
      updateStatusBar();
      return { ok: false, changed: false };
    }
    try {
      return await inner(t, locator.getVersion());
    } catch (error) {
      console.error(error);
      vscode.window.showErrorMessage(`应用失败：${error.message}`);
      updateStatusBar();
      return { ok: false, changed: false };
    }
  };
}

/** 只切汉化：绝不动 webview 里的字号 CSS；宿主与 package.json 从干净官方备份生成 */
const applyChineseTask = wrapTask(async ({ wvFile, extJsFile, pkgFile }, version) => {
  const chinese = isChineseUI();
  const rawWv = readText(wvFile);
  const rawExt = extJsFile ? readText(extJsFile) : null;
  const rawPkg = pkgFile ? readText(pkgFile) : null;
  const fontBefore = patcher.inspect(rawWv);

  const baseWv = i18n.normalizeWebview(rawWv);
  const nextWv = chinese ? i18n.applyWebview(baseWv) : baseWv;
  i18n.assertValidScript(nextWv, 'webview.js');

  let nextExt = null;
  if (extJsFile) {
    const cleanExt = getCleanOfficial('extension', version, rawExt);
    nextExt = chinese ? i18n.applyHost(cleanExt) : cleanExt;
    if (nextExt !== rawExt) i18n.assertValidModule(nextExt, 'extension.js');
  }

  let nextPkg = null;
  if (pkgFile) {
    const cleanPkg = getCleanOfficial('package', version, rawPkg);
    nextPkg = chinese ? i18n.applyPackageJson(cleanPkg) : cleanPkg;
    JSON.parse(nextPkg);
  }

  let changed = false;
  if (nextWv !== rawWv) { writeText(wvFile, nextWv); changed = true; }
  if (nextExt !== null && nextExt !== rawExt) { writeText(extJsFile, nextExt); changed = true; }
  if (nextPkg !== null && nextPkg !== rawPkg) { writeText(pkgFile, nextPkg); changed = true; syncScanCache(pkgFile); }

  const finalText = readText(wvFile);
  const fontAfter = patcher.inspect(finalText);
  if (i18n.isPatched(finalText) !== chinese || fontAfter.patched !== fontBefore.patched || fontAfter.root !== fontBefore.root) {
    throw new Error('写入后校验失败：汉化状态未生效或影响了字号');
  }
  if (streamFix.hasStreamingFix(finalText) !== streamFix.hasStreamingFix(rawWv)) {
    throw new Error('写入后校验失败：影响了流式修复层');
  }

  await contextRef.globalState.update(KEY_RESTORED, false);
  await markAppliedCommon(changed);
  return { ok: true, changed };
});

/** 只改字号：绝不动 webview 末尾的汉化脚本与流式修复层，也不碰宿主文件 */
const applyFontTask = wrapTask(async ({ wvFile }, version) => {
  const fontDefault = isFontDefault();
  const body = getBodyDisplayPx();
  const root = scale.displayToRoot(body);
  const code = getCodeSize(body);
  const rawWv = readText(wvFile);
  const zhBefore = i18n.isPatched(rawWv);
  const streamBefore = streamFix.hasStreamingFix(rawWv);

  const nextWv = fontDefault ? patcher.normalize(rawWv) : patcher.apply(rawWv, { rootSize: root, codeSize: code });
  i18n.assertValidScript(nextWv, 'webview.js');
  if (i18n.isPatched(nextWv) !== zhBefore || streamFix.hasStreamingFix(nextWv) !== streamBefore) {
    throw new Error('字号补丁校验失败：影响了汉化或流式修复层');
  }

  const changed = nextWv !== rawWv;
  if (changed) writeText(wvFile, nextWv);

  await contextRef.globalState.update(KEY_RESTORED, false);
  await markAppliedCommon(changed);
  return { ok: true, changed };
});

/** 只切流式修复：绝不动字号层与汉化层；不可用时保持关闭并给出黄色警告提示 */
const applyStreamingTask = wrapTask(async ({ wvFile }) => {
  const want = isStreamingFix();
  const rawWv = readText(wvFile);
  const zhBefore = i18n.isPatched(rawWv);
  const fontBefore = patcher.inspect(rawWv);
  const baseWv = streamFix.stripStreamingFix(rawWv);

  let nextWv = baseWv;
  let unsupported = false;
  if (want) {
    const check = streamFix.checkStreaming(baseWv);
    if (check.ok) {
      nextWv = streamFix.applyStreamingFix(baseWv);
    } else {
      unsupported = true;
      console.warn('流式修复已跳过：' + check.message);
      await config().update('streamingFix', false, vscode.ConfigurationTarget.Global);
      vscode.window.showWarningMessage(check.message);
    }
  }

  i18n.assertValidScript(nextWv, 'webview.js');
  if (i18n.isPatched(nextWv) !== zhBefore || patcher.inspect(nextWv).patched !== fontBefore.patched) {
    throw new Error('流式修复校验失败：影响了汉化或字号层');
  }

  const changed = nextWv !== rawWv;
  if (changed) writeText(wvFile, nextWv);

  await contextRef.globalState.update(KEY_RESTORED, false);
  await markAppliedCommon(changed);
  return { ok: true, changed, unsupported };
});

/** 启动 / 更新自动应用：从干净官方备份按各独立开关合成（字号 + 汉化 + 流式修复；流式不可用时静默跳过） */
const applyFullTask = wrapTask(async ({ wvFile, extJsFile, pkgFile }, version) => {
  const fontDefault = isFontDefault();
  const body = getBodyDisplayPx();
  const root = scale.displayToRoot(body);
  const code = getCodeSize(body);
  const chinese = isChineseUI();

  const rawWv = readText(wvFile);
  const rawExt = extJsFile ? readText(extJsFile) : null;
  const rawPkg = pkgFile ? readText(pkgFile) : null;

  const cleanWv = getCleanOfficial('webview', version, rawWv);
  const nextWvBase = fontDefault ? patcher.normalize(cleanWv) : patcher.apply(cleanWv, { rootSize: root, codeSize: code });
  let nextWv = chinese ? i18n.applyWebview(nextWvBase) : i18n.normalizeWebview(nextWvBase);
  if (isStreamingFix()) {
    const check = streamFix.checkStreaming(nextWv);
    if (check.ok) nextWv = streamFix.applyStreamingFix(nextWv);
    else console.warn('自动重打跳过流式修复：' + check.message);
  }
  i18n.assertValidScript(nextWv, 'webview.js');

  let nextExt = null;
  if (extJsFile) {
    const cleanExt = getCleanOfficial('extension', version, rawExt);
    nextExt = chinese ? i18n.applyHost(cleanExt) : cleanExt;
    if (nextExt !== rawExt) i18n.assertValidModule(nextExt, 'extension.js');
  }

  let nextPkg = null;
  if (pkgFile) {
    const cleanPkg = getCleanOfficial('package', version, rawPkg);
    nextPkg = chinese ? i18n.applyPackageJson(cleanPkg) : cleanPkg;
    JSON.parse(nextPkg);
  }

  let changed = false;
  if (nextWv !== rawWv) { writeText(wvFile, nextWv); changed = true; }
  if (nextExt !== null && nextExt !== rawExt) { writeText(extJsFile, nextExt); changed = true; }
  if (nextPkg !== null && nextPkg !== rawPkg) { writeText(pkgFile, nextPkg); changed = true; syncScanCache(pkgFile); }

  await contextRef.globalState.update(KEY_RESTORED, false);
  await contextRef.globalState.update(KEY_SIGNATURE, computeSignature());
  await markAppliedCommon(changed);
  return { ok: true, changed };
});

function fontMatchesConfig() {
  const t = getTargets();
  if (!t.wvFile) return false;
  const ins = patcher.inspect(readText(t.wvFile));
  if (isFontDefault()) return !ins.patched;
  if (!ins.patched) return false;
  const root = scale.displayToRoot(getBodyDisplayPx());
  const code = getCodeSize(getBodyDisplayPx());
  return ins.root != null && Math.abs(ins.root - root) < 0.05 &&
    ins.code != null && Math.abs(ins.code - code) < 0.05;
}

function chineseMatchesConfig() {
  const t = getTargets();
  if (!t.wvFile) return false;
  const chinese = isChineseUI();
  if (i18n.isPatched(readText(t.wvFile)) !== chinese) return false;
  if (t.pkgFile && i18n.isPackageLocalized(readText(t.pkgFile)) !== chinese) return false;
  if (t.extJsFile && readText(t.extJsFile).includes('Kimi：请先打开一个文件夹。') !== chinese) return false;
  return true;
}

function filesMatchDesired() {
  const t = getTargets();
  if (!t.wvFile) return false;
  const wvText = readText(t.wvFile);
  const streamingDesired = isStreamingFix() && streamFix.checkStreaming(wvText).ok;
  return fontMatchesConfig() && chineseMatchesConfig() &&
    streamFix.hasStreamingFix(wvText) === streamingDesired;
}

async function restoreOfficial() {
  clearPendingConfig();
  if (!locator.getExtension()) {
    showKimiMissing();
    updateStatusBar();
    return { ok: false, changed: false };
  }
  const { wvFile, extJsFile, pkgFile } = getTargets();
  if (!wvFile) {
    vscode.window.showErrorMessage('找不到 Kimi Code 的 dist/webview.js。');
    return { ok: false, changed: false };
  }

  const version = locator.getVersion();
  try {
    const rawWv = readText(wvFile);
    const rawExt = extJsFile ? readText(extJsFile) : null;
    const rawPkg = pkgFile ? readText(pkgFile) : null;

    const cleanWv = getCleanOfficial('webview', version, rawWv);
    const cleanExt = extJsFile ? getCleanOfficial('extension', version, rawExt) : null;
    const cleanPkg = pkgFile ? getCleanOfficial('package', version, rawPkg) : null;

    i18n.assertValidScript(cleanWv, 'webview.js');
    if (cleanExt !== null && cleanExt !== rawExt) i18n.assertValidModule(cleanExt, 'extension.js');
    if (cleanPkg !== null) JSON.parse(cleanPkg);

    let changed = false;
    if (cleanWv !== rawWv) { writeText(wvFile, cleanWv); changed = true; }
    if (cleanExt !== null && cleanExt !== rawExt) { writeText(extJsFile, cleanExt); changed = true; }
    if (cleanPkg !== null && cleanPkg !== rawPkg) { writeText(pkgFile, cleanPkg); changed = true; syncScanCache(pkgFile); }

    if (patcher.inspect(readText(wvFile)).patched || i18n.isPatched(readText(wvFile))) {
      throw new Error('还原后校验失败：仍有补丁残留');
    }

    await contextRef.globalState.update(KEY_RESTORED, true);
    await contextRef.globalState.update(KEY_PENDING_RELOAD, changed);
    updateStatusBar();
    return { ok: true, changed };
  } catch (error) {
    console.error(error);
    vscode.window.showErrorMessage(`还原失败：${error.message}`);
    updateStatusBar();
    return { ok: false, changed: false };
  }
}

// ───────────────────────────── 整窗重载 ─────────────────────────────

function hasKimiEditorTab() {
  try {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const viewType = tab && tab.input && tab.input.viewType;
        if (typeof viewType === 'string' && /kimi/i.test(viewType)) return true;
      }
    }
  } catch (e) {
    // 旧版 VS Code 忽略
  }
  return false;
}

async function reloadWindow() {
  if (hasKimiEditorTab()) {
    const choice = await vscode.window.showWarningMessage(
      TEXT.editorTabWarn,
      TEXT.btnReloadNow,
      TEXT.btnCancel
    );
    if (choice !== TEXT.btnReloadNow) return;
  }
  try { await contextRef.globalState.update(KEY_PENDING_RELOAD, false); } catch { /* 卸载中忽略 */ }
  triggerWindowReload();
}

// 不 await 重载命令完成：unload 阶段 IPC 通道先关闭会使其 promise 以 Canceled/Channel closed 拒绝，
// 若冒泡给命令调用方会弹红色错误提示（随即被重载刷掉，表现为“红色一闪而过”）。
function triggerWindowReload() {
  setTimeout(() => {
    try {
      Promise.resolve(vscode.commands.executeCommand('workbench.action.reloadWindow')).then(
        () => {},
        () => {}
      );
    } catch { /* 窗口正在重载 */ }
  }, 50);
}

/** 绝不自动重载窗口：只弹通知，由用户手动选择立即重载、确认已重载或稍后 */
async function offerReload(message) {
  if (config().get('showNotifications') === false) return;

  const choice = await vscode.window.showInformationMessage(
    message,
    TEXT.btnReloadNow,
    TEXT.btnAlreadyReloaded,
    TEXT.btnLater
  );
  if (choice === TEXT.btnReloadNow) {
    await reloadWindow();
  } else if (choice === TEXT.btnAlreadyReloaded) {
    await contextRef.globalState.update(KEY_PENDING_RELOAD, false);
    updateStatusBar();
  }
}

// ───────────────────────────── 状态栏 / 菜单 ─────────────────────────────

function updateStatusBar() {
  if (!statusBar || !contextRef) return;

  if (!locator.getExtension()) {
    statusBar.text = `$(warning) ${STATUS_LABEL}`;
    statusBar.tooltip = '未找到 Kimi Code 扩展';
    return;
  }

  const st = readUiState();
  statusBar.text = `${zhIcon(st.zhOn)} ${STATUS_LABEL}`;

  const lines = [`Kimi Code ${locator.getVersion() || '?'}`];
  if (contextRef.globalState.get(KEY_PENDING_RELOAD) === true) lines.push('待重载窗口');
  statusBar.tooltip = lines.join('\n');
}

async function toggleChineseUI() {
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('chineseUI', !isChineseUI(), vscode.ConfigurationTarget.Global);
  const res = await enqueueOp(applyChineseTask);
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  updateStatusBar();
}

async function toggleStreamingFix() {
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('streamingFix', !isStreamingFix(), vscode.ConfigurationTarget.Global);
  const res = await enqueueOp(applyStreamingTask);
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
}

function openExtensionSettings() {
  return vscode.commands.executeCommand('workbench.action.openSettings', NS);
}

async function showMenu() {
  const st = readUiState();
  const Separator = vscode.QuickPickItemKind ? vscode.QuickPickItemKind.Separator : -1;
  const sep = () => ({ label: '', kind: Separator });

  const items = [
    { label: `${zhIcon(st.zhOn)} 汉化`, description: '点击切换状态', run: toggleChineseUI },
    sep(),
    { label: '$(symbol-text) 正文字号', description: st.fontPatched ? `${st.bodyPx}px` : `默认 ${st.bodyPx}px`, run: setBodyFontSize },
    { label: '$(code) 代码字号', description: st.fontPatched ? `${st.codePx}px` : `默认 ${st.codePx}px`, run: setCodeFontSize },
    sep(),
    { label: `${zhIcon(st.streamingOn)} 流式修复`, description: '点击切换状态，修复部分输出未渲染的问题', run: toggleStreamingFix },
    sep(),
    { label: '$(discard) 还原', run: restoreDefaults },
    { label: '$(refresh) 重载窗口', run: reloadWindow },
    { label: '$(gear) 设置', run: openExtensionSettings },
  ];

  const pick = await vscode.window.showQuickPick(items, { placeHolder: '选择操作' });
  if (pick && typeof pick.run === 'function') {
    try { await pick.run(); } catch (e) { console.error(e); }
  }
}

// ───────────────────────────── 命令 ─────────────────────────────

async function setBodyFontSize() {
  const st = readUiState();
  const input = await vscode.window.showInputBox({
    title: 'Kimi Code 正文字号',
    prompt: '正文实际显示字号（px），如 17.5；留空恢复默认字号',
    value: String(st.bodyPx),
    validateInput: (value) => {
      if (value.trim() === '') return '';
      const n = Number(value);
      return Number.isFinite(n) && n >= scale.BODY_MIN_PX && n <= scale.BODY_MAX_PX
        ? ''
        : `请输入 ${scale.BODY_MIN_PX}–${scale.BODY_MAX_PX} 之间的数字，或留空恢复默认`;
    },
  });
  if (input === undefined) return;

  if (input.trim() === '') {
    await contextRef.globalState.update(KEY_FONT_DEFAULT, true);
    await contextRef.globalState.update(KEY_RESTORED, false);
    const res = await enqueueOp(applyFontTask);
    if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
    updateStatusBar();
    return;
  }

  const display = scale.round1(Number(input));
  await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('bodyFontSize', display, vscode.ConfigurationTarget.Global);
  const res = await enqueueOp(applyFontTask);
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  updateStatusBar();
}

async function setCodeFontSize() {
  const st = readUiState();
  const body = getBodyDisplayPx();
  const auto = scale.defaultCodePx(body);

  const pick = await vscode.window.showQuickPick(
    [
      { label: `默认（${auto}px）`, value: 0 },
      { label: '手动输入', value: -1 },
    ],
    { placeHolder: '选择操作' }
  );
  if (!pick) return;

  let code = 0;
  if (pick.value === -1) {
    const input = await vscode.window.showInputBox({
      title: 'Kimi Code 代码字号',
      prompt: `代码字号（px，6–48），留空用默认 ${auto}px`,
      value: String(getCodeSize(body)),
      validateInput: (value) => {
        if (value.trim() === '') return '';
        const n = Number(value);
        return Number.isFinite(n) && n >= 6 && n <= 48 ? '' : '请输入 6–48 之间的数字';
      },
    });
    if (input === undefined) return;
    code = input.trim() === '' ? 0 : scale.round1(Number(input));
  }

  await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('codeFontSize', code, vscode.ConfigurationTarget.Global);
  const res = await enqueueOp(applyFontTask);
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  updateStatusBar();
}

async function restoreDefaults() {
  await config().update('chineseUI', false, vscode.ConfigurationTarget.Global);
  await config().update('streamingFix', false, vscode.ConfigurationTarget.Global);
  await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
  clearPendingConfig();
  const res = await enqueueOp(restoreOfficial);
  clearPendingConfig();
  if (res.ok && res.changed) await offerReload(TEXT.restoreSuccess);
  else if (res.ok && !res.changed) vscode.window.showInformationMessage(TEXT.alreadyOfficial);
}

// ───────────────────────────── 启动 / 更新 ─────────────────────────────

function scheduleUpdateCheck() {
  if (updateTimer) clearTimeout(updateTimer);
  updateTimer = setTimeout(async () => {
    updateTimer = null;
    if (!locator.getExtension()) {
      updateStatusBar();
      return;
    }

    try {
      const version = locator.getVersion();
      const lastVersion = contextRef.globalState.get(KEY_LAST_KIMI_VERSION);
      await contextRef.globalState.update(KEY_LAST_KIMI_VERSION, version);

      const restored = contextRef.globalState.get(KEY_RESTORED) === true;
      if (restored || config().get('autoApplyOnKimiUpdate') === false) {
        updateStatusBar();
        return;
      }

      const sigMatches = contextRef.globalState.get(KEY_SIGNATURE) === computeSignature();
      if (version !== lastVersion || !sigMatches || !filesMatchDesired()) {
        const res = await enqueueOp(applyFullTask);
        if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
      }
      updateStatusBar();
    } catch (e) {
      console.error(e);
    }
  }, 1500);
}

async function onStartup() {
  await contextRef.globalState.update(KEY_PENDING_RELOAD, false);
  updateStatusBar();

  const ext = locator.getExtension();
  if (!ext) return;

  const version = locator.getVersion();
  const lastVersion = contextRef.globalState.get(KEY_LAST_KIMI_VERSION);
  await contextRef.globalState.update(KEY_LAST_KIMI_VERSION, version);

  const firstRun = contextRef.globalState.get(KEY_SEEN) !== true;
  await contextRef.globalState.update(KEY_SEEN, true);

  const restored = contextRef.globalState.get(KEY_RESTORED) === true;
  if (restored && !firstRun) return;

  if (firstRun) {
    // 首次安装：汉化、字号、流式修复默认三样全应用，并自动整窗重载一次（仅此路径自动重载）
    const res = await enqueueOp(applyFullTask);
    if (res.ok && res.changed) {
      await contextRef.globalState.update(KEY_PENDING_RELOAD, false);
      updateStatusBar();
      triggerWindowReload();
      return;
    }
    updateStatusBar();
    return;
  }

  const versionChanged = version !== lastVersion;
  if (versionChanged && config().get('autoApplyOnKimiUpdate') === false) return;
  if (!versionChanged && config().get('autoApplyOnStartup') === false) return;

  try {
    const sigMatches = contextRef.globalState.get(KEY_SIGNATURE) === computeSignature();
    if (sigMatches && !versionChanged && filesMatchDesired()) {
      updateStatusBar();
      return;
    }
    const res = await enqueueOp(applyFullTask);
    if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  } catch (e) {
    console.error(e);
  }
  updateStatusBar();
}

// ───────────────────────────── 激活 / 停用 ─────────────────────────────

function activate(context) {
  contextRef = context;
  locator = new Locator();

  const homeExtDir = path.join(process.env.USERPROFILE || process.env.HOME || '', '.vscode', 'extensions');
  const kimiPath = locator.getExtensionPath();
  const extDir = kimiPath ? path.dirname(kimiPath) : homeExtDir;
  const gsDir = context.globalStorageUri.fsPath;
  uninstallRestoreCtx = {
    backupsDir: backupDir(),
    extensionsDir: extDir,
    manifestPath: path.join(extDir, 'extensions.json'),
    fallbackManifestPath: path.join(homeExtDir, 'extensions.json'),
    userDataDir: path.resolve(gsDir, '..', '..', '..'),
  };

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusBar.command = 'kimiTypography.showMenu';
  statusBar.show();
  context.subscriptions.push(statusBar);
  updateStatusBar();

  const register = (id, handler) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  register('kimiTypography.toggleChineseUI', toggleChineseUI);
  register('kimiTypography.setBodyFontSize', setBodyFontSize);
  register('kimiTypography.setCodeFontSize', setCodeFontSize);
  register('kimiTypography.reloadKimiUi', reloadWindow);
  register('kimiTypography.restoreDefaults', restoreDefaults);
  register('kimiTypography.showMenu', showMenu);

  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      scheduleUpdateCheck();
    })
  );

  if (vscode.workspace.onDidChangeConfiguration) {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e || !e.affectsConfiguration || !e.affectsConfiguration(NS)) return;
        if (e.affectsConfiguration(`${NS}.chineseUI`)) pendingConfigZh = true;
        if (e.affectsConfiguration(`${NS}.bodyFontSize`) || e.affectsConfiguration(`${NS}.codeFontSize`)) pendingConfigFont = true;
        if (e.affectsConfiguration(`${NS}.streamingFix`)) pendingConfigStream = true;
        if (!pendingConfigZh && !pendingConfigFont && !pendingConfigStream) return;

        if (configTimer) clearTimeout(configTimer);
        configTimer = setTimeout(async () => {
          configTimer = null;
          const runZh = pendingConfigZh;
          const runFont = pendingConfigFont;
          const runStream = pendingConfigStream;
          clearPendingConfig();
          try {
            await contextRef.globalState.update(KEY_RESTORED, false);
            if (runFont) await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
            let anyOk = true;
            let anyChanged = false;
            const runOne = async (task) => {
              const r = await enqueueOp(task);
              if (!r.ok) anyOk = false;
              if (r.changed) anyChanged = true;
            };
            if (runZh && runFont) await runOne(applyFullTask);
            else {
              if (runZh) await runOne(applyChineseTask);
              if (runFont) await runOne(applyFontTask);
            }
            if (runStream) await runOne(applyStreamingTask);
            if (anyOk && anyChanged) await offerReload(TEXT.applySuccess);
          } catch (err) {
            console.error(err);
          }
        }, 300);
      })
    );
  }

  setTimeout(onStartup, 1500);
}

// 面板卸载流程：VS Code 先从清单移除本扩展再关停扩展宿主调用 deactivate；
// 正常重载窗口/关闭软件时本扩展仍在清单里，因此不会误触发还原。全程同步写盘，不依赖 vscode API。
function restoreOnUninstallSync() {
  if (!uninstallRestoreCtx) return;
  const ctx = uninstallRestoreCtx;
  const manifest = fs.existsSync(ctx.manifestPath) ? ctx.manifestPath : ctx.fallbackManifestPath;
  if (!backupStore.isSelfRemovedFromManifest(manifest, 'jiakeniu.kimi-code-zh-hans')) return;

  const writeLog = (obj) => {
    try {
      fs.appendFileSync(
        path.join(ctx.backupsDir, 'uninstall-restore.log'),
        JSON.stringify({ time: new Date().toISOString(), ...obj }) + '\n'
      );
    } catch { /* 写日志失败不影响主流程 */ }
  };

  try {
    const extDir = path.dirname(manifest);
    const list = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const item = Array.isArray(list) && list.find(
      (it) => it && it.identifier && String(it.identifier.id).toLowerCase() === 'moonshot-ai.kimi-code'
    );
    let kimiDir = item && item.location && item.location.path ? item.location.path : null;
    if (kimiDir) kimiDir = kimiDir.replace(/^\/([A-Za-z]:)/, '$1');
    if (!kimiDir || !fs.existsSync(kimiDir)) {
      const obFile = path.join(extDir, '.obsolete');
      const obsolete = fs.existsSync(obFile) ? JSON.parse(fs.readFileSync(obFile, 'utf8')) : {};
      const dirs = fs.readdirSync(extDir)
        .filter((d) => d.startsWith('moonshot-ai.kimi-code-') && !obsolete[d] && fs.existsSync(path.join(extDir, d, 'package.json')))
        .sort();
      kimiDir = dirs.length ? path.join(extDir, dirs[dirs.length - 1]) : null;
    }
    if (!kimiDir) { writeLog({ ok: false, reason: '未找到官方 Kimi 目录' }); return; }

    const pkgFile = path.join(kimiDir, 'package.json');
    const version = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version;
    const res = backupStore.restoreOfficialFromBackupsSync({
      backupsDir: ctx.backupsDir,
      version,
      targets: [
        { kind: 'webview', file: path.join(kimiDir, 'dist', 'webview.js') },
        { kind: 'extension', file: path.join(kimiDir, 'dist', 'extension.js') },
        { kind: 'package', file: pkgFile },
      ],
      deps: cleanDeps,
      onPackageRestored: (pkg) => scanCache.syncManifestCache(pkg, ctx.userDataDir),
    });
    writeLog({ ok: true, ...res });
  } catch (e) {
    writeLog({ ok: false, reason: e.message });
  }
}

function deactivate() {
  if (updateTimer) clearTimeout(updateTimer);
  clearPendingConfig();
  try { restoreOnUninstallSync(); } catch { /* 退出阶段绝不抛出 */ }
  if (statusBar) statusBar.dispose();
}

module.exports = { activate, deactivate };
