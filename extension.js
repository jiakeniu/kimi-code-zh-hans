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
const baselineStore = require('./lib/baselineStore');
const buildPlan = require('./lib/buildPlan');
const hostAst = require('./lib/hostAst');
const officialVsix = require('./lib/officialVsix');
const txn = require('./lib/transaction');

const NS = 'kimiCodeZh';
const KEY_RESTORED = 'kimiTypography.restored';
const KEY_LAST_KIMI_VERSION = 'kimiTypography.lastKimiVersion';
const KEY_SEEN = 'kimiTypography.seen';
const KEY_PENDING_RELOAD = 'kimiTypography.pendingReload';
const KEY_SIGNATURE = 'kimiTypography.patchSignature';
const KEY_FONT_DEFAULT = 'kimiTypography.fontDefault';

// 状态栏使用品牌纯图标；汉化开启为正常前景色、关闭为灰色
const STATUS_ICON = '$(kimi-code-zh)';
const OFFICIAL_HTML_ROOT_PX = 16;
const SELF_ID = 'jiakeniu.kimi-code-zh-hans';

// 提示与按钮文案单点定义；判断分支一律引用常量，不写死字符串
const TEXT = {
  applySuccess: '已应用，重载后生效。',
  restoreSuccess: '已还原，重载后生效。',
  alreadyOfficial: '已是官方界面。',
  btnReloadNow: '立即重载窗口',
  btnAlreadyReloaded: '已重载',
  btnLater: '稍后',
  btnCancel: '取消',
  btnRepairOverwrite: '恢复官方后再执行',
  btnOverwriteOfficial: '用官方原文覆盖并还原',
  confirmExternalModified: '检测到 Kimi Code 文件被外部修改过。为保护修改，本扩展不会直接覆盖。可先获取官方原版文件恢复干净状态，再执行本次操作。',
  editorTabWarn: 'Kimi 开在编辑器标签页时，整窗重载后该标签页可能不会自动恢复。仍要重载窗口？',
};

let contextRef = null;
let uninstallRestoreCtx = null;
let locator = null;
let statusBar = null;
let updateTimer = null;
let configTimer = null;
let legacyVerifyTimer = null;
let lastOperationError = null;
let applyQueue = Promise.resolve();
let pendingConfig = false;

function clearPendingConfig() {
  if (configTimer) { clearTimeout(configTimer); configTimer = null; }
  pendingConfig = false;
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
  return scale.rootToDisplay(OFFICIAL_HTML_ROOT_PX);
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function syncScanCache(pkgFile) {
  try {
    const g = contextRef && contextRef.globalStorageUri;
    if (!g) return scanCache.syncManifestCache(pkgFile, null);
    return scanCache.syncManifestCache(pkgFile, path.resolve(g.fsPath, '..', '..', '..'));
  } catch (e) {
    return { matchedFiles: 0, updatedFiles: 0, unchangedFiles: 0, skipped: [], errors: [{ stage: 'unexpected', message: String((e && e.message) || e) }] };
  }
}

// 缓存同步是尽力而为的辅助层：只在发生异常时写诊断日志，绝不弹错误通知或阻断主流程
function diagnoseScanCacheReport(report) {
  try {
    if (report && Array.isArray(report.errors) && report.errors.length > 0) {
      console.warn('[Kimi Code 汉化] 扫描缓存同步降级（不影响主流程）：', JSON.stringify(report.errors.slice(0, 5)));
    }
  } catch { /* 日志失败忽略 */ }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

/** 所有影响最终补丁输出字节的代码与词库文件哈希（避免漏改补丁后签名不变） */
function computeCodeBundleHash() {
  const h = crypto.createHash('sha256');
  const rootDir = __dirname;
  const libDir = path.join(rootDir, 'lib');
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else if (name.endsWith('.js')) files.push(full);
      } catch { /* ignore */ }
    }
  };
  files.push(path.join(rootDir, 'extension.js'));
  walk(libDir);
  files.push(path.join(rootDir, 'i18n', 'zh-CN.json'));
  for (const f of files) {
    try {
      h.update(path.relative(rootDir, f).replace(/\\/g, '/') + '\0');
      h.update(fs.readFileSync(f));
    } catch { /* ignore */ }
  }
  return h.digest('hex');
}

let cachedCodeHash = null;
function getCodeBundleHash() {
  if (!cachedCodeHash) cachedCodeHash = computeCodeBundleHash();
  return cachedCodeHash;
}

function computeSignature() {
  return crypto.createHash('sha1').update(JSON.stringify({
    kimiVersion: locator ? locator.getVersion() : null,
    body: getBodyDisplayPx(),
    code: getCodeSize(getBodyDisplayPx()),
    fontDefault: isFontDefault(),
    chinese: isChineseUI(),
    streaming: isStreamingFix(),
    codeBundle: getCodeBundleHash(),
  })).digest('hex');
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

// ───────────────────────────── 可信基线库 ─────────────────────────────

function backupDir() {
  const dir = path.join(contextRef.globalStorageUri.fsPath, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function txnPaths() {
  const dir = backupDir();
  return {
    lockFile: path.join(dir, '.write.lock'),
    stateFile: path.join(dir, 'txn-state.json'),
  };
}

const cleanDeps = {
  isFontPatched: (t) => String(t).includes(patcher.MARK_START),
  isI18nPatched: (t) => i18n.isPatched(t),
  hasStreamFix: (t) => streamFix.hasStreamingFix(t),
  hasHostTranslations: (t) => i18n.hasHostTranslations(t),
  isPackageLocalized: (t) => i18n.isPackageLocalized(t),
};

function validateBaseline(kind, text) {
  if (kind === 'webview') i18n.assertValidScript(text, 'webview.js');
  else if (kind === 'extension') i18n.assertValidModule(text, 'extension.js');
  else JSON.parse(text);
}

function getTargets() {
  return {
    wvFile: locator.getWebviewFile(),
    extJsFile: locator.getExtensionJsFile(),
    pkgFile: locator.getPackageJsonFile(),
  };
}

function kindTargets(t) {
  return [
    { kind: 'webview', file: t.wvFile },
    { kind: 'extension', file: t.extJsFile },
    { kind: 'package', file: t.pkgFile },
  ].filter((x) => x.file && fs.existsSync(x.file));
}

/** 尝试本地无补丁原样捕获；任何非干净文件绝不修改后充当基线 */
function tryLocalCaptureAll(targets, version) {
  const platform = officialVsix.currentPlatformTag();
  for (const { kind, file } of kindTargets(targets)) {
    baselineStore.markLegacyIfNeeded(backupDir(), kind, version, platform);
    const m = baselineStore.getKindMeta(backupDir(), kind, version);
    if (m && m.verified) continue;
    try {
      baselineStore.tryCaptureLocal({
        backupsDir: backupDir(),
        kind,
        version,
        platform,
        currentText: readText(file),
        deps: cleanDeps,
        validate: validateBaseline,
      });
    } catch (e) {
      console.warn('本地基线捕获跳过：', e && e.message);
    }
  }
}

function verifiedMapOrNull(targets, version) {
  const kinds = kindTargets(targets).map((x) => x.kind);
  return baselineStore.verifiedBaselinesStatus(backupDir(), kinds, version, officialVsix.currentPlatformTag());
}

/**
 * 确保本次需要的全部基线都是 verified。
 * 本地原样捕获优先；仍有缺失或未核验时，从匹配版本与平台的官方 VSIX 提取原文写入基线。
 * 返回 { baselines, fromVsixChanged }，失败抛错（绝不伪造基线）。
 */
async function ensureVerifiedBaselines(targets, version) {
  tryLocalCaptureAll(targets, version);
  let status = verifiedMapOrNull(targets, version);
  if (status.allOk) return { baselines: status.baselines, fromVsixChanged: [] };

  const kinds = kindTargets(targets).map((x) => x.kind);
  const runFetch = () => baselineStore.fetchAndStoreOfficialBaselines({
    backupsDir: backupDir(),
    lockFile: txnPaths().lockFile,
    version,
    platform: officialVsix.currentPlatformTag(),
    referencePkgText: targets.pkgFile && fs.existsSync(targets.pkgFile) ? readText(targets.pkgFile) : undefined,
    kinds,
    validate: validateBaseline,
  });

  const result = (vscode.window.withProgress)
    ? await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在获取官方原版文件以建立干净基线…', cancellable: false },
      runFetch
    )
    : await runFetch();

  status = verifiedMapOrNull(targets, version);
  if (!status.allOk) throw new Error('官方基线仍不完整，已取消本次写盘。');
  return { baselines: status.baselines, fromVsixChanged: result.changedKinds || [] };
}

/** 后台核验 legacy-unverified 旧备份：只在基线内容真的与官方不同才考虑重打，且绝不强写未知哈希 */
function scheduleBackgroundBaselineVerification(delayMs = 8000) {
  if (legacyVerifyTimer) clearTimeout(legacyVerifyTimer);
  legacyVerifyTimer = setTimeout(async () => {
    legacyVerifyTimer = null;
    try {
      const targets = getTargets();
      const version = locator.getVersion();
      if (!version || !targets.wvFile) return;
      tryLocalCaptureAll(targets, version);
      const st = verifiedMapOrNull(targets, version);
      if (st.allOk) return;

      const res = await baselineStore.fetchAndStoreOfficialBaselines({
        backupsDir: backupDir(),
        lockFile: txnPaths().lockFile,
        version,
        platform: officialVsix.currentPlatformTag(),
        referencePkgText: targets.pkgFile && fs.existsSync(targets.pkgFile) ? readText(targets.pkgFile) : undefined,
        kinds: kindTargets(targets).map((x) => x.kind),
        validate: validateBaseline,
      });
      // 只有旧备份与官方原文有实质差异时，才需要按正确基线重建线上输出（严格哈希检查会保护外部修改）
      if (res.changedKinds && res.changedKinds.length > 0) {
        const restored = contextRef.globalState.get(KEY_RESTORED) === true;
        if (restored) await runGuardedRestore({ quiet: true });
        else await runGuardedApply({ quiet: true });
      }
    } catch (e) {
      console.warn('后台官方基线核验未完成（保留现有状态）：', e && e.message);
    }
  }, delayMs);
}

// ───────────────────────────── 基线正向生成 + 统一事务 ─────────────────────────────

/** 串行执行本窗口内的补丁任务 */
function enqueueOp(taskFn, opts) {
  const p = applyQueue.then(() => taskFn(opts || {}), () => taskFn(opts || {}));
  applyQueue = p.catch(() => {});
  return p;
}



/**
 * 由 verified 基线 + 当前开关组合一次性生成目标三文件全文。
 * 绝不对线上补丁态文件做单层剥离或叠加。
 */
function buildDesiredOutputs(targets, baselines, settings) {
  const plan = buildPlan.buildAll(
    {
      webview: baselines.webview.text,
      extension: baselines.extension ? baselines.extension.text : '',
      package: baselines.package ? baselines.package.text : '{}',
    },
    settings,
    { cacheDir: path.join(backupDir(), 'ast-cache') }
  );
  const out = [{ kind: 'webview', file: targets.wvFile, content: plan.webview }];
  if (targets.extJsFile && baselines.extension) out.push({ kind: 'extension', file: targets.extJsFile, content: plan.extension });
  if (targets.pkgFile && baselines.package) out.push({ kind: 'package', file: targets.pkgFile, content: plan.package });
  return { outputs: out, warnings: plan.warnings, streamSkipped: plan.streamSkipped };
}

/** 事务已知哈希：基线哈希 + 词典开关两态候选哈希（天然覆盖旧版本插件生成的合法译文输出） */
function allowedBaselineAndOutputHashes(baselines) {
  const baselineHashes = {};
  const extraAllowedHashes = {};
  const cacheDir = contextRef ? path.join(backupDir(), 'ast-cache') : null;
  for (const kind of Object.keys(baselines)) {
    const b = baselines[kind];
    baselineHashes[kind] = b.sha256;
    let localizedText = b.text;
    try {
      if (kind === 'extension') localizedText = hostAst.applyHostAst(b.text, i18n.loadDict(), cacheDir).text;
      else if (kind === 'package') localizedText = i18n.applyPackageJson(b.text);
    } catch (e) {
      localizedText = b.text;
    }
    extraAllowedHashes[kind] = [sha256Hex(localizedText)];
  }
  return { baselineHashes, extraAllowedHashes };
}

/**
 * 0.4.x 旧版本升级迁移：在共享事务记录（txn-state.json）尚未建立前，
 * 允许把「带本插件标记的 webview、含词典译文的宿主、已汉化的 package」识别为历史插件输出，
 * 无需用户手动确认。txn-state.json 建立后立即按严格哈希集判定。
 */
function migrationLegacyExtraHashes(stateFile, baseAllowed) {
  const extra = {};
  for (const k of Object.keys(baseAllowed || {})) extra[k] = [...(baseAllowed[k] || [])];
  if (!fs.existsSync(stateFile)) {
    const t = getTargets();
    if (t.wvFile && fs.existsSync(t.wvFile)) {
      const text = readText(t.wvFile);
      if (i18n.isPatched(text) || String(text).includes(patcher.MARK_START) || streamFix.hasStreamingFix(text)) {
        extra.webview = [...(extra.webview || []), sha256Hex(text)];
      }
    }
    if (t.extJsFile && fs.existsSync(t.extJsFile)) {
      const text = readText(t.extJsFile);
      if (i18n.hasHostTranslations(text)) extra.extension = [...(extra.extension || []), sha256Hex(text)];
    }
    if (t.pkgFile && fs.existsSync(t.pkgFile)) {
      const text = readText(t.pkgFile);
      if (i18n.isPackageLocalized(text)) extra.package = [...(extra.package || []), sha256Hex(text)];
    }
  }
  return extra;
}

/** 从已验证基线把线上文件写回官方原文（还原路径） */
async function runRestoreTransaction(targets, version, baselines, allowUnknown) {
  const p = txnPaths();
  const baseTargets = kindTargets(targets).map(({ kind, file }) => ({ kind, file, content: baselines[kind].text }));
  const baseHashes = {};
  for (const k of Object.keys(baselines)) baseHashes[k] = baselines[k].sha256;

  return txn.transact({
    lockFile: p.lockFile,
    stateFile: p.stateFile,
    targets: baseTargets,
    baselineHashes: baseHashes,
    extraAllowedHashes: migrationLegacyExtraHashes(p.stateFile, allowedBaselineAndOutputHashes(baselines).extraAllowedHashes),
    allowUnknownHashes: Boolean(allowUnknown),
    onAfterWrite: (written) => {
      if (written.some((w) => w.kind === 'package') && targets.pkgFile) {
        diagnoseScanCacheReport(syncScanCache(targets.pkgFile));
      }
    },
  });
}

async function runApplyTransaction(targets, baselines, built, allowUnknown) {
  const p = txnPaths();
  const { baselineHashes, extraAllowedHashes } = allowedBaselineAndOutputHashes(baselines);
  return txn.transact({
    lockFile: p.lockFile,
    stateFile: p.stateFile,
    targets: built.outputs,
    baselineHashes,
    extraAllowedHashes: migrationLegacyExtraHashes(p.stateFile, extraAllowedHashes),
    allowUnknownHashes: Boolean(allowUnknown),
    onAfterWrite: (written) => {
      if (written.some((w) => w.kind === 'package') && targets.pkgFile) {
        diagnoseScanCacheReport(syncScanCache(targets.pkgFile));
      }
    },
  });
}

function currentSettingsSnapshot() {
  const fontDefault = isFontDefault();
  const body = getBodyDisplayPx();
  return {
    chinese: isChineseUI(),
    fontDefault,
    rootSize: scale.displayToRoot(body),
    codeSize: getCodeSize(body),
    streaming: isStreamingFix(),
  };
}

/**
 * 队列内纯应用核心：只做基线读取、生成与事务写盘（外加毫秒级 globalState 状态更新）。
 * 铁律：绝不在这里 await 任何 vscode.window.show* 弹窗或 config().update，防止用户不点通知把串行队列堵死。
 */
async function applyCore(opts = {}) {
  const t = getTargets();
  const version = locator.getVersion();
  const { baselines } = await ensureVerifiedBaselines(t, version);
  let settings = currentSettingsSnapshot();
  let built = buildDesiredOutputs(t, baselines, settings);
  let streamSkipMessage = null;

  if (settings.streaming && built.streamSkipped) {
    streamSkipMessage = built.warnings.join('；') || '流式修复暂不可用';
    if (opts.fromStreamToggle) {
      settings = { ...settings, streaming: false };
      built = buildDesiredOutputs(t, baselines, settings);
    } else {
      console.warn('流式修复已跳过：' + streamSkipMessage);
    }
  }

  const res = await runApplyTransaction(t, baselines, built, Boolean(opts.forceAllowUnknown));
  await contextRef.globalState.update(KEY_RESTORED, false);
  await contextRef.globalState.update(KEY_SIGNATURE, computeSignature());
  if (res.changed && !opts.quiet) await contextRef.globalState.update(KEY_PENDING_RELOAD, true);
  updateStatusBar();

  const result = { ok: true, changed: res.changed };
  if (streamSkipMessage && opts.fromStreamToggle) result.streamSkipMessage = streamSkipMessage;
  return result;
}

/** 队列内纯还原核心：不写任何用户弹窗 */
async function restoreOfficialCore(opts = {}) {
  const t = getTargets();
  if (!t.wvFile) throw new Error('找不到 Kimi Code 的 dist/webview.js。');
  const version = locator.getVersion();
  const { baselines } = await ensureVerifiedBaselines(t, version);
  const res = await runRestoreTransaction(t, version, baselines, Boolean(opts.forceAllowUnknown));

  if (!opts.quiet) {
    await contextRef.globalState.update(KEY_RESTORED, true);
    await contextRef.globalState.update(KEY_PENDING_RELOAD, res.changed);
    updateStatusBar();
  }
  return { ok: true, changed: res.changed };
}

/**
 * 队列外应用调度：先排入纯核心；若遇外部修改，在队列外等待用户确认（用户不点也绝不堵住队列），
 * 确认后再把带 forceAllowUnknown 的纯任务排进队列。
 */
async function runGuardedApply(opts = {}) {
  if (!opts.quiet) lastOperationError = null;
  if (!locator.getExtension()) {
    if (!opts.quiet) showKimiMissing();
    updateStatusBar();
    return { ok: false, changed: false };
  }
  try {
    let res = await enqueueOp(applyCore, opts);
    if (res.streamSkipMessage && opts.fromStreamToggle) {
      await config().update('streamingFix', false, vscode.ConfigurationTarget.Global);
      if (!opts.quiet) vscode.window.showWarningMessage(res.streamSkipMessage);
    }
    if (res.ok && res.changed && !opts.quiet) updateStatusBar();
    return res;
  } catch (e) {
    if (e.code === 'EXTERNAL_MODIFIED' && !opts.forceAllowUnknown) {
      if (opts.quiet) {
        console.warn('跳过自动应用（检测到外部修改）：', e.message);
        return { ok: false, changed: false };
      }
      const choice = await vscode.window.showWarningMessage(
        TEXT.confirmExternalModified,
        TEXT.btnRepairOverwrite,
        TEXT.btnCancel
      );
      if (choice !== TEXT.btnRepairOverwrite) return { ok: false, changed: false };
      // 用户在确认弹窗上点了按钮后，才进入队列执行一次纯写盘
      return runGuardedApply({ ...opts, forceAllowUnknown: true });
    }
    console.error(e);
    if (!opts.quiet) {
      lastOperationError = String((e && e.message) || e);
      vscode.window.showErrorMessage(`应用失败：${e.message}`);
    }
    updateStatusBar();
    return { ok: false, changed: false };
  }
}

/** 队列外还原调度：同样保证任何确认弹窗都不占用串行队列 */
async function runGuardedRestore(opts = {}) {
  if (!opts.quiet) lastOperationError = null;
  if (!locator.getExtension()) {
    if (!opts.quiet) showKimiMissing();
    updateStatusBar();
    return { ok: false, changed: false };
  }
  try {
    return await enqueueOp(restoreOfficialCore, opts);
  } catch (e) {
    if (e.code === 'EXTERNAL_MODIFIED' && !opts.forceAllowUnknown) {
      if (opts.quiet) return { ok: false, changed: false };
      const choice = await vscode.window.showWarningMessage(
        TEXT.confirmExternalModified,
        TEXT.btnOverwriteOfficial,
        TEXT.btnCancel
      );
      if (choice !== TEXT.btnOverwriteOfficial) return { ok: false, changed: false };
      return runGuardedRestore({ ...opts, forceAllowUnknown: true });
    }
    console.error(e);
    if (!opts.quiet) {
      lastOperationError = String((e && e.message) || e);
      vscode.window.showErrorMessage(`还原失败：${e.message}`);
    }
    updateStatusBar();
    return { ok: false, changed: false };
  }
}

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
  return fontMatchesConfig() && chineseMatchesConfig() &&
    streamFix.hasStreamingFix(wvText) === isStreamingFix();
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
  await prepareAndTriggerReload();
}

// 所有真实整窗重载的唯一收尾顺序：补同步扫描缓存 → 清除待重载 → 更新状态栏 → 触发重载
async function prepareAndTriggerReload() {
  try {
    // 与 apply/restore 事务同锁串行，锁内现场读取最新 package.json，避免旧 manifest 后写覆盖新缓存
    await scanCache.withCacheLock(txnPaths().lockFile, () => {
      const t = getTargets();
      if (t.pkgFile && fs.existsSync(t.pkgFile)) diagnoseScanCacheReport(syncScanCache(t.pkgFile));
    });
  } catch (e) {
    console.warn('[Kimi Code 汉化] 重载前扫描缓存补同步未执行（继续重载）：', (e && e.message) || e);
  }
  try { await contextRef.globalState.update(KEY_PENDING_RELOAD, false); } catch { /* 卸载中忽略 */ }
  updateStatusBar();
  triggerWindowReload();
}

// 不 await 重载命令完成：unload 阶段 IPC 通道先关闭会使其 promise 以 Canceled/Channel closed 拒绝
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

/** 绝不自动重载窗口（首装自动重载除外）：只弹通知，由用户手动选择 */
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

function statusPalette() {
  const kind = vscode.window.activeColorTheme && vscode.window.activeColorTheme.kind;
  if (kind === 2) return { normal: '#8CC8FF', warning: '#E3B341', error: '#F85149' }; // 深色主题
  if (kind === 1) return { normal: '#0969DA', warning: '#9A6700', error: '#CF222E' }; // 浅色主题
  return null; // 高对比度等主题沿用状态栏自身前景色
}

function statusColor({ warning = false, zhOn = true } = {}) {
  const palette = statusPalette();
  if (lastOperationError && palette) return palette.error;
  if (warning) return palette ? palette.warning : undefined;
  if (!zhOn) return new vscode.ThemeColor('disabledForeground');
  return palette ? palette.normal : undefined;
}

function updateStatusBar() {
  if (!statusBar || !contextRef) return;

  if (!locator.getExtension()) {
    statusBar.text = '$(warning)';
    statusBar.color = statusColor({ warning: true });
    statusBar.tooltip = 'Kimi Code 汉化与字号\n未找到 Kimi Code 扩展\n点击打开菜单';
    return;
  }

  const st = readUiState();
  const fmtPx = (n) => `${Number(Number(n).toFixed(1))}px`;
  const pendingReload = contextRef.globalState.get(KEY_PENDING_RELOAD) === true;
  statusBar.text = STATUS_ICON;
  statusBar.color = statusColor({ warning: pendingReload, zhOn: st.zhOn });

  const lines = [
    'Kimi Code 汉化与字号',
    `汉化：${st.zhOn ? '已开启' : '已关闭'}`,
    st.fontPatched ? `字号：正文 ${fmtPx(st.bodyPx)} · 代码 ${fmtPx(st.codePx)}` : '字号：官方默认',
    `流式修复：${st.streamingOn ? '已开启' : '已关闭'}`,
    `Kimi Code ${locator.getVersion() || '?'}`,
  ];
  if (pendingReload) lines.push('待重载窗口');
  if (lastOperationError) lines.push(`上次操作失败：${lastOperationError.slice(0, 120)}`);
  lines.push('点击打开菜单');
  statusBar.tooltip = lines.join('\n');
}

async function toggleChineseUI() {
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('chineseUI', !isChineseUI(), vscode.ConfigurationTarget.Global);
  const res = await runGuardedApply();
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  updateStatusBar();
}

async function toggleStreamingFix() {
  await contextRef.globalState.update(KEY_RESTORED, false);
  await config().update('streamingFix', !isStreamingFix(), vscode.ConfigurationTarget.Global);
  const res = await runGuardedApply({ fromStreamToggle: true });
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

  await contextRef.globalState.update(KEY_RESTORED, false);
  if (input.trim() === '') {
    await contextRef.globalState.update(KEY_FONT_DEFAULT, true);
  } else {
    await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
    await config().update('bodyFontSize', scale.round1(Number(input)), vscode.ConfigurationTarget.Global);
  }
  const res = await runGuardedApply();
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
  const res = await runGuardedApply();
  if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
  updateStatusBar();
}

async function restoreDefaults() {
  clearPendingConfig();
  await config().update('chineseUI', false, vscode.ConfigurationTarget.Global);
  await config().update('streamingFix', false, vscode.ConfigurationTarget.Global);
  // 还原后字号恢复默认；后续再单独开汉化时不会顺带改字号
  await contextRef.globalState.update(KEY_FONT_DEFAULT, true);

  if (!locator.getExtension()) {
    showKimiMissing();
    updateStatusBar();
    return;
  }
  const res = await runGuardedRestore();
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
      if (contextRef.globalState.get(KEY_RESTORED) === true || config().get('autoApplyOnKimiUpdate') === false) {
        updateStatusBar();
        return;
      }
      const sigMatches = contextRef.globalState.get(KEY_SIGNATURE) === computeSignature();
      if (version !== lastVersion || !sigMatches || !filesMatchDesired()) {
        const res = await runGuardedApply();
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

  // 旧备份统一登记 legacy-unverified（命中内置已知官方哈希的自动升级），后台静默核验
  scheduleBackgroundBaselineVerification(8000);

  if (restored && !firstRun) return;

  if (firstRun) {
    // 首次安装：汉化、字号、流式修复按当前配置应用，并自动整窗重载一次（仅此路径自动重载）
    const res = await runGuardedApply();
    if (res.ok && res.changed) {
      await prepareAndTriggerReload();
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
    const res = await runGuardedApply();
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
    backupsDir: path.join(gsDir, 'backups'),
    lockFile: path.join(gsDir, 'backups', '.write.lock'),
    stateFile: path.join(gsDir, 'backups', 'txn-state.json'),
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

  if (vscode.window.onDidChangeActiveColorTheme) {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveColorTheme(() => updateStatusBar())
    );
  }

  if (vscode.workspace.onDidChangeConfiguration) {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e || !e.affectsConfiguration || !e.affectsConfiguration(NS)) return;
        // 只关心真正影响补丁内容的配置项
        const relevant = [`${NS}.chineseUI`, `${NS}.bodyFontSize`, `${NS}.codeFontSize`, `${NS}.streamingFix`];
        if (!relevant.some((k) => e.affectsConfiguration(k))) return;
        pendingConfig = true;
        if (configTimer) clearTimeout(configTimer);
        configTimer = setTimeout(async () => {
          configTimer = null;
          if (!pendingConfig) return;
          pendingConfig = false;
          try {
            await contextRef.globalState.update(KEY_RESTORED, false);
            // 设置页直接改字号时视为启用自定义字号；明确恢复默认走菜单输入框留空
            if (e.affectsConfiguration(`${NS}.bodyFontSize`) || e.affectsConfiguration(`${NS}.codeFontSize`)) {
              await contextRef.globalState.update(KEY_FONT_DEFAULT, false);
            }
            const res = await runGuardedApply();
            if (res.ok && res.changed) await offerReload(TEXT.applySuccess);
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
// 正常重载窗口/关闭软件时本扩展仍在清单里，因此不会误触发还原。全程同步、走同一事务锁、绝不联网。
function restoreOnUninstallSync() {
  if (!uninstallRestoreCtx) return;
  const ctx = uninstallRestoreCtx;
  const manifest = fs.existsSync(ctx.manifestPath) ? ctx.manifestPath : ctx.fallbackManifestPath;
  if (!baselineStore.isSelfRemovedFromManifest(manifest, SELF_ID)) return;

  const writeLog = (obj) => {
    try {
      fs.mkdirSync(ctx.backupsDir, { recursive: true });
      fs.appendFileSync(
        path.join(ctx.backupsDir, 'uninstall-restore.log'),
        JSON.stringify({ time: new Date().toISOString(), ...obj }) + '\n'
      );
    } catch { /* ignore */ }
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
    let cacheReport = null;
    const syncRestoredPackage = (pkg) => {
      cacheReport = scanCache.syncManifestCache(pkg, ctx.userDataDir);
      diagnoseScanCacheReport(cacheReport);
    };
    const res = baselineStore.restoreOfficialFromBackupsSync({
      backupsDir: ctx.backupsDir,
      lockFile: ctx.lockFile,
      stateFile: ctx.stateFile,
      version,
      targets: [
        { kind: 'webview', file: path.join(kimiDir, 'dist', 'webview.js') },
        { kind: 'extension', file: path.join(kimiDir, 'dist', 'extension.js') },
        { kind: 'package', file: pkgFile },
      ],
      onPackageRestored: syncRestoredPackage,
    });
    // 线上 package 已是官方字节、事务未走 onAfterWrite 时，在事务锁外补同步并串行取同一把写锁
    if (!cacheReport && res.ok && fs.existsSync(pkgFile)) {
      try {
        scanCache.withCacheLockSync(ctx.lockFile, () => syncRestoredPackage(pkgFile));
      } catch (e) {
        cacheReport = { cacheRootExists: true, candidateFiles: 0, matchedFiles: 0, updatedFiles: 0, unchangedFiles: 0, skipped: [{ file: ctx.lockFile, reason: 'lock-unavailable' }], errors: [{ file: ctx.lockFile, stage: 'lock', code: e.code || null, message: String(e.message || e) }] };
        diagnoseScanCacheReport(cacheReport);
      }
    }
    writeLog({ ...res, scanCache: cacheReport });
  } catch (e) {
    writeLog({ ok: false, reason: e.message });
  }
}

function deactivate() {
  if (updateTimer) clearTimeout(updateTimer);
  if (legacyVerifyTimer) clearTimeout(legacyVerifyTimer);
  clearPendingConfig();
  try { restoreOnUninstallSync(); } catch { /* 退出阶段绝不抛出 */ }
  if (statusBar) statusBar.dispose();
}

module.exports = { activate, deactivate };
