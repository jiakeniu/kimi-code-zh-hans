'use strict';

/**
 * Kimi Code 汉化与字号 —— 基线正向生成架构全量自测。
 * 只读取官方基线样本与临时目录，绝不写入本机正在运行的 Kimi Code 目录。
 *
 * 用法：node scripts/selftest.js [官方样本根目录（含 dist/webview.js、dist/extension.js、package.json）]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const patcher = require('../lib/patcher');
const scale = require('../lib/scale');
const i18n = require('../lib/i18n');
const scanCache = require('../lib/scanCache');
const streamFix = require('../lib/streamFix');
const baselineStore = require('../lib/baselineStore');
const officialVsix = require('../lib/officialVsix');
const hostAst = require('../lib/hostAst');
const streamAst = require('../lib/streamAst');
const txn = require('../lib/transaction');
const buildPlan = require('../lib/buildPlan');

const checks = [];
let lastCheckTime = Date.now();
function check(name, ok, detail) {
  const now = Date.now();
  const ms = now - lastCheckTime;
  lastCheckTime = now;
  checks.push({ name, ok: Boolean(ok), detail, ms });
  if (ms > 1500) console.log(`   [耗时 ${(ms / 1000).toFixed(1)}s] ${name}`);
}

function sha(s) {
  return txn.sha256(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
}

function findFixtureRoot() {
  if (process.env.KZ_SAMPLE_DIR) return path.resolve(process.env.KZ_SAMPLE_DIR);
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const fixture = path.resolve(__dirname, '..', '..', '.official-fixtures', '0.11.5');
  if (fs.existsSync(path.join(fixture, 'dist', 'webview.js'))) return fixture;
  const extDir = path.join(os.homedir(), '.vscode', 'extensions');
  try {
    const obFile = path.join(extDir, '.obsolete');
    const obsolete = fs.existsSync(obFile) ? JSON.parse(fs.readFileSync(obFile, 'utf8')) : {};
    const dirs = fs.readdirSync(extDir)
      .filter((d) => d.startsWith('moonshot-ai.kimi-code-') && !obsolete[d] && fs.existsSync(path.join(extDir, d, 'dist', 'webview.js')))
      .sort();
    if (dirs.length) return path.join(extDir, dirs[dirs.length - 1]);
  } catch { /* ignore */ }
  return null;
}

const root = findFixtureRoot();
if (!root || !fs.existsSync(path.join(root, 'dist', 'webview.js'))) {
  console.error('找不到纯官方样本目录（可用 KZ_SAMPLE_DIR 或第一个参数指定）。');
  process.exit(1);
}

const goldWv = fs.readFileSync(path.join(root, 'dist', 'webview.js'), 'utf8');
const goldExt = fs.readFileSync(path.join(root, 'dist', 'extension.js'), 'utf8');
const goldPkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
const dict = i18n.loadDict();
const version = JSON.parse(goldPkg).version;
const platform = officialVsix.currentPlatformTag();

const validate = (kind, t) => {
  if (kind === 'webview') i18n.assertValidScript(t, 'webview.js');
  else if (kind === 'extension') i18n.assertValidModule(t, 'extension.js');
  else JSON.parse(t);
};
const deps = {
  isFontPatched: (t) => patcher.inspect(t).patched,
  isI18nPatched: (t) => i18n.isPatched(t),
  hasStreamFix: (t) => streamFix.hasStreamingFix(t),
  hasHostTranslations: (t) => i18n.hasHostTranslations(t),
  isPackageLocalized: (t) => i18n.isPackageLocalized(t),
};

// ── 基础与词库 ──
const displayPx = 17.5;
const rootPx = scale.displayToRoot(displayPx);
const codePx = scale.defaultCodePx(displayPx);
check('样本文件可读且本身无任何本插件补丁',
  !i18n.isPatched(goldWv) && !patcher.inspect(goldWv).patched && !streamFix.hasStreamingFix(goldWv) &&
  !i18n.hasHostTranslations(goldExt) && !i18n.isPackageLocalized(goldPkg, dict));
check('换算：正文 17.5px → 根字号 22px', rootPx === 22);
check('默认代码：17.5 × 0.9 → 15.8px', codePx === 15.8);
check('词库加载成功且词条数充足', Object.keys(dict).length >= 200);
check('逆向伪造基线与旧宿主正则替换函数已从模块彻底删除',
  !i18n.normalizeWebview && !i18n.restoreHost && !i18n.restorePackageJson && !i18n.applyHost &&
  !patcher.normalize && !streamFix.stripStreamingFix);

// ── 生产 buildPlan 全开关组合生成（语法均通过） ──
const allPlans = [];
for (const chinese of [true, false]) {
  for (const fontDefault of [false, true]) {
    for (const streaming of [true, false]) {
      const settings = { chinese, fontDefault, rootSize: 22, codeSize: 15.8, streaming };
      const p = buildPlan.buildAll({ webview: goldWv, extension: goldExt, package: goldPkg }, settings);
      allPlans.push({ settings, p });
      const wantFont = !fontDefault;
      const wantStream = streaming;
      const extOk = chinese ? (p.extension !== goldExt && i18n.hasHostTranslations(p.extension)) : (p.extension === goldExt);
      const pkgOk = chinese ? i18n.isPackageLocalized(p.package, dict) : (p.package === goldPkg);
      if (p.webview.includes(patcher.MARK_START) !== wantFont ||
          patcher.inspect(p.webview).patched !== wantFont ||
          streamFix.hasStreamingFix(p.webview) !== wantStream ||
          i18n.isPatched(p.webview) !== chinese ||
          !extOk || !pkgOk) {
        check(`组合生成状态准确（chinese=${chinese}, font=${fontDefault}, stream=${streaming}）`, false);
      }
    }
  }
}
check('8 种开关组合生成的三文件标记状态与开关严格一致、语法全通过', allPlans.length === 8);

// 特殊组合：字号开启但代码字号等于基线原生码值 -> 代码字面量不动，基线其余字节保留
const nativePx = patcher.probeFont(goldWv).nativeCodePx;
const nativeCodePlan = buildPlan.buildAll(
  { webview: goldWv, extension: goldExt, package: goldPkg },
  { chinese: false, fontDefault: false, rootSize: 20, codeSize: nativePx, streaming: false }
);
const insertedNativeBlock = `/*kimi-typography:start*/html{font-size:20px}/*kimi-typography:end*/`;
check('代码字号与基线默认一致时不改代码字面量且只插根字号规则',
  nativeCodePlan.webview.includes(insertedNativeBlock) &&
  nativeCodePlan.webview.replace(insertedNativeBlock, '') === goldWv);

// 字号层能力不支持时只跳过字号，不影响汉化和流式（同时破坏两个根 CSS 候选锚点）
const brokenCssBase = goldWv
  .replace('html,body{height:100%', 'html,body{height:calc(100%)')
  .replace('body{font-family:var(--vscode-font-family', 'body{font-family:var(--vscode-font-missing');
const degraded = buildPlan.buildAll(
  { webview: brokenCssBase, extension: goldExt, package: goldPkg },
  { chinese: true, fontDefault: false, rootSize: 22, codeSize: 15.8, streaming: true }
);
check('字号锚点失效时只跳过字号层，汉化与流式照常应用',
  !patcher.inspect(degraded.webview).patched && i18n.isPatched(degraded.webview) &&
  streamFix.hasStreamingFix(degraded.webview) && degraded.warnings.length === 1);

// ── DOM 模拟测试（保留） ──
function runDomTest() {
  let capturedObserver = null;
  class MockElement {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attributes = Object.assign({}, attrs);
      this.childNodes = [];
      this.parentElement = null;
    }
    append(child) { child.parentElement = this; this.childNodes.push(child); return child; }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
    setAttribute(k, v) { this.attributes[k] = v; }
    textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent())).join(''); }
  }
  class MockText { constructor(text) { this.nodeType = 3; this.nodeValue = text; this.parentElement = null; } }
  const body = new MockElement('body');
  const btn = body.append(new MockElement('button'));
  btn.append(new MockText('Settings'));
  const input = body.append(new MockElement('input', { placeholder: 'Ask Kimi Code… (/ commands · @ files · Alt+K code)' }));
  const codeEl = body.append(new MockElement('code'));
  codeEl.append(new MockText('Settings'));
  const preEl = body.append(new MockElement('pre'));
  preEl.append(new MockText('Send'));
  const timeEl = body.append(new MockElement('span'));
  timeEl.append(new MockText(' 5m ago '));
  const editable = body.append(new MockElement('div', { contenteditable: 'true' }));
  editable.append(new MockText('Settings'));
  const curlyEl = body.append(new MockElement('span'));
  curlyEl.append(new MockText('If the browser didn’t open, visit this URL:'));

  const sandbox = {
    window: {},
    document: { body, addEventListener: () => {} },
    MutationObserver: class { constructor(cb) { this.cb = cb; capturedObserver = this; } observe() {} disconnect() {} },
  };
  vm.runInNewContext(i18n.buildRuntimeScript(dict), sandbox);

  const dynamicBtn = new MockElement('button');
  dynamicBtn.append(new MockText('Cancel'));
  dynamicBtn.setAttribute('title', 'New Conversation');
  capturedObserver.cb([{ type: 'childList', addedNodes: [dynamicBtn] }]);
  btn.childNodes[0].nodeValue = 'Retry';
  capturedObserver.cb([{ type: 'characterData', target: btn.childNodes[0] }]);

  return (
    btn.textContent() === '重试' &&
    input.getAttribute('placeholder') === '向 Kimi Code 提问…（/ 命令 · @ 文件 · Alt+K 引用代码）' &&
    codeEl.textContent() === 'Settings' &&
    preEl.textContent() === 'Send' &&
    timeEl.textContent() === ' 5 分钟前 ' &&
    editable.textContent() === 'Settings' &&
    curlyEl.textContent() === '如果浏览器没有自动打开，请手动访问以下链接：' &&
    dynamicBtn.textContent() === '取消' &&
    dynamicBtn.getAttribute('title') === '新对话'
  );
}
check('模拟 DOM：翻译文本/属性/动态节点/正则/弯撇号，跳过代码与可编辑区', runDomTest());

// ── 扫描缓存同步：原子写、一致不写、严格匹配与结构化报告 ──
function runScanScenario(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-scan-cache-'));
  try {
    const extDir = path.join(tmp, 'exts', 'moonshot-ai.kimi-code-0.11.4');
    const userData = path.join(tmp, 'UserData');
    const profDir = path.join(userData, 'CachedProfilesData', '__default__profile__');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    const pkgFile = path.join(extDir, 'package.json');
    const pkgObj = {
      name: 'kimi-code', publisher: 'moonshot-ai', version: '0.11.4',
      enabledApiProposals: ['exampleProposal@1.0.0'],
      __metadata: { size: 123 }, contributes: { commands: [{ command: 'k.open', title: '在新标签页中打开' }] },
    };
    fs.writeFileSync(pkgFile, JSON.stringify(pkgObj), 'utf8');
    const loc = '/' + extDir.replace(/\\/g, '/');
    const mkCache = () => ({
      result: [
        { identifier: { id: 'other.ext' }, location: { path: '/c/other' }, manifest: { name: 'other' } },
        { identifier: { id: 'moonshot-ai.kimi-code' }, location: { path: loc }, manifest: { name: 'kimi-code', stale: true } },
      ],
    });
    const writeCache = (file, data) => { fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), 'utf8'); };
    const readTarget = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).result.find((it) => it.identifier && it.identifier.id === 'moonshot-ai.kimi-code');
    const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
    fn({ tmp, extDir, userData, profDir, pkgFile, loc, mkCache, writeCache, readTarget, assert });
    return { ok: true };
  } catch (e) {
    return { ok: false, detail: e && e.message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

let scanR = runScanScenario(({ loc, profDir, pkgFile, mkCache, writeCache, readTarget, userData, assert }) => {
  const secondProf = path.join(path.dirname(profDir), 'profile-two');
  fs.mkdirSync(secondProf, { recursive: true });
  const zhCache = path.join(profDir, 'extensions.user.zh-cn.cache');
  const enCache = path.join(profDir, 'extensions.user.cache');
  const p2Cache = path.join(secondProf, 'extensions.user.cache');
  const builtinCache = path.join(profDir, 'extensions.builtin.cache');
  const c1 = mkCache();
  // 缺少 identifier 的同路径项不能被当作目标项修改
  c1.result.push({ location: { path: loc }, manifest: { name: 'no-id-sentinel' } });
  writeCache(zhCache, c1);
  writeCache(enCache, mkCache());
  writeCache(p2Cache, mkCache());
  writeCache(builtinCache, mkCache());
  const r = scanCache.syncManifestCache(pkgFile, userData, 'win32');
  const km = readTarget(zhCache).manifest;
  assert(r.candidateFiles === 3 && r.matchedFiles === 3 && r.updatedFiles === 3 && r.unchangedFiles === 0 && r.errors.length === 0, '报告计数错误: ' + JSON.stringify(r));
  assert(km.contributes.commands[0].title === '在新标签页中打开' && km.__metadata === undefined && km.originalEnabledApiProposals[0] === 'exampleProposal@1.0.0' && km.enabledApiProposals[0] === 'exampleProposal', 'manifest 规范化不符');
  assert(readTarget(p2Cache).manifest.contributes && readTarget(enCache).manifest.contributes, '多配置档未全部同步');
  assert(JSON.parse(fs.readFileSync(zhCache, 'utf8')).result[2].manifest.name === 'no-id-sentinel', '缺 identifier 项不应修改');
  assert(!fs.readFileSync(builtinCache, 'utf8').includes('在新标签页中打开'), '内置缓存被误改');
});
check('扫描缓存：多配置档/多语言更新、规范化与严格 ID+路径匹配', scanR.ok, scanR.detail);

scanR = runScanScenario(({ profDir, pkgFile, mkCache, writeCache, userData, assert }) => {
  const f = path.join(profDir, 'extensions.user.cache');
  writeCache(f, mkCache());
  const r1 = scanCache.syncManifestCache(pkgFile, userData, 'win32');
  const mtime1 = fs.statSync(f).mtimeMs;
  let writes = 0;
  const r2 = scanCache.syncManifestCache(pkgFile, userData, 'win32', { atomicWriteSync: () => { writes++; } });
  assert(r1.updatedFiles === 1 && r2.matchedFiles === 1 && r2.unchangedFiles === 1 && r2.updatedFiles === 0, '一致不写报告错误');
  assert(writes === 0 && fs.statSync(f).mtimeMs === mtime1, '已一致缓存仍被写盘');
});
check('扫描缓存：manifest 已一致时不创建写入（mtime 与写入次数不变）', scanR.ok, scanR.detail);

scanR = runScanScenario(({ profDir, pkgFile, mkCache, writeCache, userData, assert }) => {
  const f = path.join(profDir, 'extensions.user.cache');
  writeCache(f, mkCache());
  scanCache.syncManifestCache(pkgFile, userData, 'win32');
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  c.result.push(JSON.parse(JSON.stringify(c.result[1])));
  c.result[1].manifest = { name: 'partially-stale' };
  writeCache(f, c);
  let writes = 0;
  const orig = require('../lib/transaction').atomicWriteSync;
  const r = scanCache.syncManifestCache(pkgFile, userData, 'win32', { atomicWriteSync: (file, data) => { writes++; orig(file, data); } });
  const after = JSON.parse(fs.readFileSync(f, 'utf8')).result.filter((it) => it.identifier && it.identifier.id === 'moonshot-ai.kimi-code');
  assert(r.matchedFiles === 1 && r.updatedFiles === 1 && r.unchangedFiles === 0 && writes === 1, '部分一致未按单文件写一次: ' + JSON.stringify(r));
  assert(after.length === 2 && after.every((it) => it.manifest.contributes && !it.manifest.stale), '同文件多个目标项未全部处理');
});
check('扫描缓存：同文件部分一致时只改不一致项且整文件只写一次', scanR.ok, scanR.detail);

scanR = runScanScenario(({ pkgFile, userData, assert }) => {
  fs.rmSync(path.join(userData, 'CachedProfilesData'), { recursive: true, force: true });
  const r = scanCache.syncManifestCache(pkgFile, userData, 'win32');
  assert(r.cacheRootExists === false && r.candidateFiles === 0 && r.updatedFiles === 0 && r.errors.length === 0, '无缓存根目录不应记为写失败');
  assert(r.skipped.some((s) => s.reason === 'cache-root-missing'), '缺少 cache-root-missing 跳过原因');
});
check('扫描缓存：缓存根目录不存在时明确跳过且不抛错', scanR.ok, scanR.detail);

scanR = runScanScenario(({ userData, profDir, pkgFile, mkCache, writeCache, readTarget, assert }) => {
  const p2 = path.join(path.dirname(profDir), 'p2');
  fs.mkdirSync(p2, { recursive: true });
  writeCache(path.join(profDir, 'extensions.user.zh-cn.cache'), '{broken-json');
  writeCache(path.join(profDir, 'extensions.user.en.cache'), { result: {} });
  const good = path.join(p2, 'extensions.user.cache');
  writeCache(good, mkCache());
  const r = scanCache.syncManifestCache(pkgFile, userData, 'win32');
  assert(r.updatedFiles === 1 && r.errors.length === 0 && readTarget(good).manifest.contributes, '坏缓存不应影响其他合法缓存');
  assert(r.skipped.some((s) => s.reason === 'invalid-json') && r.skipped.some((s) => s.reason === 'invalid-structure'), '坏 JSON/结构原因未分别报告');
});
check('扫描缓存：损坏 JSON 与无效 result 结构分别报告并隔离', scanR.ok, scanR.detail);

scanR = runScanScenario(({ profDir, pkgFile, mkCache, writeCache, readTarget, userData, assert }) => {
  const bad = path.join(profDir, 'extensions.user.bad.cache');
  const good = path.join(profDir, 'extensions.user.cache');
  writeCache(bad, mkCache());
  writeCache(good, mkCache());
  const beforeBad = fs.readFileSync(bad, 'utf8');
  const origRename = fs.renameSync;
  fs.renameSync = (src, dst) => {
    if (path.resolve(dst) === path.resolve(bad)) { const e = new Error('injected busy'); e.code = 'EPERM'; throw e; }
    return origRename(src, dst);
  };
  let r;
  try { r = scanCache.syncManifestCache(pkgFile, userData, 'win32'); } finally { fs.renameSync = origRename; }
  assert(r.updatedFiles === 1 && r.matchedFiles === 2, '原子失败时其他文件应继续更新: ' + JSON.stringify(r));
  assert(fs.readFileSync(bad, 'utf8') === beforeBad && readTarget(good).manifest.contributes, '写失败原缓存未保持完整');
  assert(r.errors.some((e) => e.stage === 'write-cache' && e.code === 'EPERM'), '写失败未保留 stage/code');
  assert(!fs.readdirSync(profDir).some((n) => n.includes('.kztmp-')), '失败后残留临时文件');
});
check('扫描缓存：原子写失败保留原文件、清理临时文件并报告错误', scanR.ok, scanR.detail);

scanR = runScanScenario(({ tmp, pkgFile, userData, assert }) => {
  const r1 = scanCache.syncManifestCache(null, userData, 'win32');
  const r2 = scanCache.syncManifestCache(path.join(tmp, 'missing-package.json'), userData, 'win32');
  assert(r1.skipped.some((s) => s.reason === 'invalid-arguments'), '参数不足未报告');
  assert(r2.errors.some((e) => e.stage === 'read-manifest') && r2.skipped.some((s) => s.reason === 'manifest-unreadable'), '目标 package 读取失败未报告');
});
check('扫描缓存：参数不足与目标 package.json 读取失败返回报告不抛出', scanR.ok, scanR.detail);

async function runScanConcurrencyTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-scan-concurrent-'));
  try {
    const extDir = path.join(tmp, 'moonshot-ai.kimi-code-0.11.5');
    const userData = path.join(tmp, 'UserData');
    const profDir = path.join(userData, 'CachedProfilesData', '__default__profile__');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    const pkgFile = path.join(extDir, 'package.json');
    fs.writeFileSync(pkgFile, JSON.stringify({ name: 'kimi-code', publisher: 'moonshot-ai', version: '0.11.5', contributes: { commands: [{ title: '在新标签页中打开' }] } }));
    const cacheFile = path.join(profDir, 'extensions.user.zh-cn.cache');
    const loc = '/' + extDir.replace(/\\/g, '/');
    fs.writeFileSync(cacheFile, JSON.stringify({ input: { type: 1 }, result: [{ identifier: { id: 'moonshot-ai.kimi-code' }, location: { path: loc }, manifest: { name: 'stale' } }] }));

    const modPath = require.resolve('../lib/scanCache.js');
    const childSrc = `const s=require(${JSON.stringify(modPath)}); for(let i=0;i<25;i++){const r=s.syncManifestCache(${JSON.stringify(pkgFile)},${JSON.stringify(userData)},'win32'); if(r.errors.length) throw new Error(JSON.stringify(r.errors));}`;
    await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, ['-e', childSrc], { stdio: 'pipe' });
      let err = '';
      cp.stderr.on('data', (d) => { err += d.toString(); });
      cp.on('error', reject);
      cp.on('exit', (code) => code === 0 ? resolve() : reject(new Error('并发子进程退出码 ' + code + ': ' + err)));
    })));
    const finalData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const item = finalData.result.find((it) => it.identifier && it.identifier.id === 'moonshot-ai.kimi-code');
    const noTmp = !fs.readdirSync(profDir).some((n) => n.includes('.kztmp-'));
    check('多进程并发同步同一缓存：原子写无损坏、最终 manifest 一致且无临时文件残留',
      finalData.input && finalData.input.type === 1 && item.manifest.contributes.commands[0].title === '在新标签页中打开' && noTmp);
  } catch (e) {
    check('多进程并发同步同一缓存', false, e.message);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}


// ── 流式行为 12 组与锚点分支 ──
const streamSafeCases = [
  [['- $\\nabla\\times\\mathbf{u}$：速度的**旋度**，结果是向量；', 'a **b** and `c`', 'no delimiters'], ['- $\\nabla\\times\\mathbf{u}$：速度的**旋度**，结果是向量；', 'a **b** and `c`', 'no delimiters']],
  [['- $\\nabla\\times\\mathbf{u}', '$E = mc^2'], ['- ', '']],
  [['- $\\nabla\\times\\mathbf{u}$：速度的**', 'plain **bold'], ['- $\\nabla\\times\\mathbf{u}$：速度的', 'plain ']],
  [['before\n```python\nprint(1)\nprint(2)', '```js\nconst a = 1;'], ['before\n```python\nprint(1)\nprint(2)', '```js\nconst a = 1;']],
  [['before\n```python\nprint(1)\n```\nafter'], ['before\n```python\nprint(1)\n```\nafter']],
  [['$x_i$', 'value is $a_b$ here', '$$\\mathbf{u}_{i} = 1$$'], ['$x_i$', 'value is $a_b$ here', '$$\\mathbf{u}_{i} = 1$$']],
  [['$$\\mathbf{u}_{i} = 1$$ after'], ['$$\\mathbf{u}_{i} = 1$$ after']],
  [['**bold *and italic*** tail'], ['**bold *and italic*** tail']],
  [['```sh\necho $HOME\n```\nprose after', 'run `echo $HOME` now'], ['```sh\necho $HOME\n```\nprose after', 'run `echo $HOME` now']],
  [['foo_bar baz', '* item one\n* item two'], ['foo_bar baz', '* item one\n* item two']],
  [['```\n```not-a-close\nprose line\n'], ['```\n```not-a-close\nprose line\n']],
];
check('流式缓冲函数：PR #5927 全部 12 组行为用例一致',
  streamSafeCases.every(([ins, exps]) => ins.every((s, i) => streamFix.streamSafeMarkdown(s) === exps[i])));
const mkMd = (v) => `const ${v}=x.memo(function({content:i,className:r,enableEnrichment:t=!0,enableLocalImageRender:n=!0}){return content;});`;
const fakeOk = mkMd('cl1');
const fakeOrderArrow = 'const cl=x.memo(({enableLocalImageRender:q=!0,content:z,enableEnrichment:w=!0,className:y})=>{ return z; });';
const fakeOfficial = 'const cl=x.memo(function({content:i,className:r,enableEnrichment:t=!0,enableLocalImageRender:n=!0,streaming:s=false}){return content;});';
const sOk = streamAst.computeStreamAnchor(fakeOk);
const sOrder = streamAst.computeStreamAnchor(fakeOrderArrow);
check('流式 AST 锚点：普通函数、属性乱序+箭头函数、官方已内置、无锚点、多锚点判定准确',
  sOk.ok === true && sOk.contentVar === 'i' && sOk.enrichVar === 't' && fakeOk[sOk.insertIndex - 1] === '{' &&
  sOrder.ok === true && sOrder.contentVar === 'z' && sOrder.enrichVar === 'w' &&
  streamAst.computeStreamAnchor(fakeOfficial).reasonCode === 'official' &&
  streamAst.computeStreamAnchor('const foo=1;').reasonCode === 'noAnchor' &&
  streamAst.computeStreamAnchor(mkMd('cl1') + mkMd('cl2')).reasonCode === 'multiAnchor');

// 宿主 AST 角色定位、安全排除项与区间缓存测试
const astHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-ast-cache-'));
try {
  const r1 = hostAst.applyHostAst(goldExt, dict, astHostDir);
  const cacheFiles = fs.readdirSync(astHostDir).filter((f) => f.endsWith('.json'));
  // 词典译文值更新后，同一缓存仍返回新译文（证明缓存只存区间不存译文）
  const firstMsgEn = 'Kimi: Please open a folder first.';
  const customDict = { ...dict, [firstMsgEn]: 'Kimi：测试自定义译文' };
  const r2 = hostAst.applyHostAst(goldExt, customDict, astHostDir);
  // 篡改缓存中「词库会命中的条目」的 expectedRaw，必须被原文校验拒绝
  let tamperBlocked = false;
  try {
    const cf = path.join(astHostDir, cacheFiles[0]);
    const data = JSON.parse(fs.readFileSync(cf, 'utf8'));
    const hitIdx = data.items.findIndex((it) => Object.prototype.hasOwnProperty.call(dict, it.value));
    data.items[hitIdx].expectedRaw = '"__CORRUPTED__"';
    fs.writeFileSync(cf, JSON.stringify(data));
    hostAst.applyHostAst(goldExt, dict, astHostDir);
  } catch (e) {
    tamperBlocked = e.message.includes('原文校验失败');
  }

  const slashDescEn = 'Analyze the codebase and generate AGENTS.md';
  const slashDescZh = dict[slashDescEn];
  check('宿主 AST：消息首参命中且通过语法校验、斜杠命令描述已翻、按钮与导出名不误伤',
    i18n.assertValidModule(r1.text, 'extension.js') === undefined &&
    r1.stats.applied >= 9 &&
    (slashDescZh ? r1.text.includes(JSON.stringify(slashDescZh)) : true) &&
    r1.text.includes('"Show Logs"') &&
    !r1.text.includes(JSON.stringify(dict['Show Logs'] || '显示日志')) &&
    r1.text.includes('defineProperty(exports, "Name"'));
  check('宿主 AST 区间缓存：缓存文件生成、缓存不含译文（换词库即用新译文）、篡改区间被拦截',
    cacheFiles.length === 1 &&
    !fs.readFileSync(path.join(astHostDir, cacheFiles[0]), 'utf8').includes('测试自定义译文') &&
    r2.text.includes(JSON.stringify('Kimi：测试自定义译文')) &&
    tamperBlocked);
} finally {
  fs.rmSync(astHostDir, { recursive: true, force: true });
}

// ── 审查回归专项 1：宿主缓存与词库解耦、扩词库命中、空词典预热不产生空缓存 ──
{
  const rDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-host-cache-reg-'));
  try {
    const src = 'vscode.window.showInformationMessage("Alpha");vscode.window.showInformationMessage("Beta");';
    const c1 = path.join(rDir, 'c1');
    const first = hostAst.applyHostAst(src, { Alpha: '甲' }, c1);
    const second = hostAst.applyHostAst(src, { Alpha: '甲', Beta: '乙' }, c1);
    const cachedFile = fs.readdirSync(c1)[0];
    const cachedObj = JSON.parse(fs.readFileSync(path.join(c1, cachedFile), 'utf8'));

    const c2 = path.join(rDir, 'c2');
    hostAst.applyHostAst(src, undefined, c2); // 先用 undefined 词典预热缓存
    const afterWarm = hostAst.applyHostAst(src, { Alpha: '甲' }, c2);

    check('回归1：宿主缓存只按角色存候选（缓存含 Alpha 与 Beta 原文、不含译文），扩词库即翻新增词',
      first.text.includes('"甲"') && !first.text.includes('"乙"') &&
      second.text.includes('"甲"') && second.text.includes('"乙"') &&
      cachedObj.items.length === 2 &&
      cachedObj.items.some((it) => it.value === 'Alpha') &&
      cachedObj.items.some((it) => it.value === 'Beta') &&
      !fs.readFileSync(path.join(c1, cachedFile), 'utf8').includes('乙') &&
      afterWarm.text.includes('"甲"'));
  } finally {
    fs.rmSync(rDir, { recursive: true, force: true });
  }
}

// ── 审查回归专项 3：流式 AST 缓存正/负结果真实命中 ──
{
  const scDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-stream-cache-reg-'));
  try {
    streamAst.locateStreamAnchor(fakeOk, scDir);
    streamAst.locateStreamAnchor('const z=1;', scDir);
    const files = fs.readdirSync(scDir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      const p = path.join(scDir, f);
      const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (obj.data.ok) obj.data.contentVar = '__sentinelVar__';
      else obj.data.reasonCode = 'cachedNegReason';
      fs.writeFileSync(p, JSON.stringify(obj));
    }
    const hitOk = streamAst.locateStreamAnchor(fakeOk, scDir);
    const hitNeg = streamAst.locateStreamAnchor('const z=1;', scDir);
    check('回归3：流式 AST 缓存正结果与负结果都能真实命中（无需重解析）',
      hitOk.contentVar === '__sentinelVar__' && hitNeg.reasonCode === 'cachedNegReason');
  } finally {
    fs.rmSync(scDir, { recursive: true, force: true });
  }
}

// ── 审查回归专项 4、5：非 11px 原生码值不误拒；代码字号 4 类锚点不全则跳过字号层 ──
{
  const mkSample = (inlinePx, codeBlockPx, hlPx, hiPx) =>
    'html,body{height:100%' +
    `className:"bg-muted px-1 py-0.5 rounded text-[${inlinePx}px]"` +
    `className:"bg-muted rounded px-2 py-1 overflow-x-auto text-[${codeBlockPx}px]"` +
    `className:"text-[${hlPx}px] bg-zinc-100 dark:bg-zinc-800"` +
    `customStyle:{padding:"0.5rem",borderRadius:"0.375rem",fontSize:"${hiPx}px"}`;

  const native13 = mkSample(13, 13, 13, 13);
  let r13;
  try {
    r13 = patcher.applyFromBaseline(native13, { rootSize: 20, codeSize: 16 });
  } catch { r13 = null; }
  check('回归4：官方默认代码字号为 13px 的干净基线不被误判已补丁，且能正向改为 16px',
    r13 !== null && r13.text.includes('text-[16px]') && r13.text.includes('fontSize:"16px"') &&
    patcher.probeFont(native13).nativeCodePx === 13);

  const partialBase = goldWv.replace(
    'className:"bg-muted rounded px-2 py-1 overflow-x-auto text-[11px]"',
    'className:"plain-code-block"'
  );
  let partialErr = null;
  try { patcher.applyFromBaseline(partialBase, { rootSize: 22, codeSize: 15.8 }); } catch (e) { partialErr = e; }
  const degraded2 = buildPlan.buildAll(
    { webview: partialBase, extension: 'let x=1;', package: '{}' },
    { chinese: false, fontDefault: false, rootSize: 22, codeSize: 15.8, streaming: false }
  );
  check('回归5：4 类代码锚点缺 1 类时拒绝半成品字号（FONT_UNSUPPORTED），buildPlan 跳过字号层',
    partialErr && partialErr.code === 'FONT_UNSUPPORTED' &&
    !patcher.inspect(degraded2.webview).patched && degraded2.warnings.length === 1);
}

// ── VSIX package.json 安装态转换（离线确定性测试） ──
const vsixStylePkg = JSON.stringify(JSON.parse(goldPkg), (k, v) => (k === '__metadata' ? undefined : v), 2) + '\n';
check('VSIX package.json 转安装态后与金标准逐字节一致',
  officialVsix.toInstalledPackageBaseline(vsixStylePkg, goldPkg) === goldPkg);

// ── 基线、事务、锁、卸载主测试 ──
async function runCoreTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-core-test-'));
  try {
    const backupsDir = path.join(tmp, 'backups');
    const lockFile = path.join(backupsDir, '.write.lock');
    const stateFile = path.join(backupsDir, 'txn-state.json');
    const liveDir = path.join(tmp, 'live');
    fs.mkdirSync(path.join(liveDir, 'dist'), { recursive: true });
    const wvFile = path.join(liveDir, 'dist', 'webview.js');
    const extFile = path.join(liveDir, 'dist', 'extension.js');
    const pkgFile = path.join(liveDir, 'package.json');
    const resetLive = () => {
      fs.writeFileSync(wvFile, goldWv);
      fs.writeFileSync(extFile, goldExt);
      fs.writeFileSync(pkgFile, goldPkg);
    };
    resetLive();

    // 1. 本地原样捕获：三份基线均 verified 且逐字节一致
    for (const [kind, text] of [['webview', goldWv], ['extension', goldExt], ['package', goldPkg]]) {
      const r = baselineStore.tryCaptureLocal({ backupsDir, kind, version, platform, currentText: text, deps, validate });
      check(`本地捕获干净基线（${kind}）逐字节一致且 verified`, r && r.ok && r.baseline.text === text && r.baseline.verified);
    }
    const baseSha = {
      webview: sha(goldWv), extension: sha(goldExt), package: sha(goldPkg),
    };

    // 2. 已打补丁文件拒绝捕获（不生成伪造基线）
    const dirtyWv = buildPlan.buildAll({ webview: goldWv, extension: goldExt, package: goldPkg }, { chinese: true, fontDefault: false, rootSize: 22, codeSize: 15.8, streaming: true }).webview;
    fs.writeFileSync(wvFile, dirtyWv);
    const dirtyCap = baselineStore.tryCaptureLocal({ backupsDir: path.join(tmp, 'b2'), kind: 'webview', version, platform, currentText: dirtyWv, deps, validate });
    check('已打三层补丁的 webview 不能通过剥离伪造基线（拒绝捕获）', dirtyCap === null);

    // 3. 官方原生中文不被逆向改写成英文冒充基线：
    //    a) 非词库译文的原生中文 -> 原样捕获，一字节不改；
    //    b) 恰好等于词库译文的原生中文（本地无法区分来源） -> 拒绝本地捕获、不生成基线，绝不写成英文猜测值。
    const nativeZhUnique = 'const a="自定义会话面板";vscode.window.showInformationMessage("自定义会话面板");';
    const nativeCap = baselineStore.tryCaptureLocal({ backupsDir: path.join(tmp, 'b3'), kind: 'extension', version: '9.9.9', platform, currentText: nativeZhUnique, deps, validate });
    const ambiguousZh = 'const a="会话";vscode.window.showInformationMessage("会话");';
    const ambiguousCap = baselineStore.tryCaptureLocal({ backupsDir: path.join(tmp, 'b3b'), kind: 'extension', version: '9.9.9', platform, currentText: ambiguousZh, deps, validate });
    check('宿主原生中文：非译文原样捕获；歧义译文拒绝本地捕获而不伪造英文基线',
      nativeCap && nativeCap.baseline.text === nativeZhUnique && ambiguousCap === null &&
      !fs.existsSync(baselineStore.backupFilePaths(path.join(tmp, 'b3b'), 'extension', '9.9.9').file));

    // 4. 基线文件被篡改 1 字节 -> readBaseline 返回 null
    const tamperDir = path.join(tmp, 'b4');
    baselineStore.tryCaptureLocal({ backupsDir: tamperDir, kind: 'package', version: '9.9.9', platform, currentText: goldPkg, deps, validate });
    fs.appendFileSync(baselineStore.backupFilePaths(tamperDir, 'package', '9.9.9').file, '\n//x');
    check('基线文件被篡改 1 字节必被 .sha256 拦截', baselineStore.readBaseline(tamperDir, 'package', '9.9.9') === null);

    // 5. 旧备份标记 legacy-unverified 与后台官方 VSIX 核验升级/替换/平台拒绝（注入 fetchImpl，离线）
    const legacyDir = path.join(tmp, 'legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyPkg = baselineStore.backupFilePaths(legacyDir, 'package', version);
    fs.writeFileSync(legacyPkg.file, JSON.stringify(JSON.parse(goldPkg), null, 2) + '\n'); // 模拟旧版格式化后的备份
    fs.writeFileSync(legacyPkg.hashFile, sha(fs.readFileSync(legacyPkg.file)) + '\n');
    const marked = baselineStore.markLegacyIfNeeded(legacyDir, 'package', version, platform);
    check('旧备份无认证元数据时先标为 legacy-unverified', marked.verified === false && marked.source === 'legacy-unverified');

    let wrongPlatRejected = false;
    try {
      await baselineStore.fetchAndStoreOfficialBaselines({
        backupsDir: legacyDir, lockFile, version, platform,
        kinds: ['package'],
        fetchImpl: async () => ({ version, platform: 'darwin-arm64', files: { package: goldPkg, webview: goldWv, extension: goldExt } }),
      });
    } catch (e) { wrongPlatRejected = e.message.includes('平台'); }
    check('官方源平台不匹配时拒绝写入基线', wrongPlatRejected);

    const vres = await baselineStore.fetchAndStoreOfficialBaselines({
      backupsDir: legacyDir, lockFile, version, platform,
      kinds: ['package'],
      referencePkgText: goldPkg,
      fetchImpl: async () => ({ version, platform, files: { package: vsixStylePkg, webview: goldWv, extension: goldExt } }),
    });
    check('旧备份经官方 VSIX 核验后替换为安装态真原文并升级为 verified',
      vres.changedKinds.includes('package') && fs.readFileSync(legacyPkg.file, 'utf8') === goldPkg &&
      baselineStore.readBaseline(legacyDir, 'package', version).verified === true);

    // 6. 多进程写锁互斥（子进程持锁 1.2s，父进程短超时拿不到，子进程退出后拿到） + 死进程锁自动接管
    const child = spawn(process.execPath, ['-e', `
      const t = require(${JSON.stringify(path.resolve(__dirname, '..', 'lib', 'transaction.js'))});
      const l = t.acquireLockSync(${JSON.stringify(lockFile)});
      setTimeout(() => { l.release(); process.exit(0); }, 1200);
    `], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 200));
    let contended = false;
    try { await txn.acquireLock(lockFile, { timeoutMs: 200 }); } catch (e) { contended = e.code === 'LOCK_TIMEOUT'; }
    await new Promise((resolve) => child.on('exit', resolve));
    let afterRelease = false;
    const lk = await txn.acquireLock(lockFile, { timeoutMs: 1000 });
    afterRelease = Boolean(lk);
    lk.release();

    // 死进程锁接管
    const deadLockFile = path.join(tmp, 'dead.lock');
    fs.writeFileSync(deadLockFile, JSON.stringify({ pid: 99999999, token: 'dead', time: Date.now() - 5000 }));
    const tDead = Date.now();
    const lk2 = txn.acquireLockSync(deadLockFile, { timeoutMs: 200 });
    lk2.release();
    check('写锁：并发持锁互斥、释放后可获取、死进程残留锁立即接管',
      contended && afterRelease && fs.existsSync(deadLockFile) === false && Date.now() - tDead < 500);

    // 7. 未知外部修改拦截：两个文件中第二个被外部改动，两个都不写
    resetLive();
    fs.appendFileSync(extFile, '\n/* external */');
    const extBefore = fs.readFileSync(extFile);
    let blocked = false;
    try {
      txn.transactSync({
        lockFile, stateFile,
        targets: [{ kind: 'webview', file: wvFile, content: goldWv + '\n// desired' }, { kind: 'extension', file: extFile, content: goldExt }],
        baselineHashes: baseSha,
      });
    } catch (e) { blocked = e.code === 'EXTERNAL_MODIFIED'; }
    check('未知线上哈希在任何文件落盘前中止（不覆盖外部修改）',
      blocked && fs.readFileSync(wvFile, 'utf8') === goldWv && fs.readFileSync(extFile).equals(extBefore));

    // 8. 第二个文件写入故障 -> 第一个文件回滚到事务前字节
    resetLive();
    let calls = 0, rbErr = null;
    try {
      txn.transactSync({
        lockFile, stateFile,
        targets: [{ kind: 'webview', file: wvFile, content: dirtyWv }, { kind: 'package', file: pkgFile, content: i18n.applyPackageJson(goldPkg, dict) }],
        baselineHashes: baseSha,
        _writeFile: (file, buf) => { calls++; if (calls === 2) throw new Error('injected failure'); fs.writeFileSync(file, buf); },
      });
    } catch (e) { rbErr = e; }
    check('事务第二文件写失败时第一文件自动回滚，无半成品残留',
      rbErr && rbErr.rolledBack === true && fs.readFileSync(wvFile, 'utf8') === goldWv && fs.readFileSync(pkgFile, 'utf8') === goldPkg);

    // 9. 全开关组合在真实临时目标文件上连续切换（不手动还原中间态）+ 最终还原逐字节哈希一致
    resetLive();
    const liveTargets = [{ kind: 'webview', file: wvFile }, { kind: 'extension', file: extFile }, { kind: 'package', file: pkgFile }];
    let allSwitchesExact = true;
    for (const chinese of [true, false, true, false]) {
      for (const [fontDefault, rootSize, codeSize] of [[false, 22, 15.8], [false, 21, 11], [true, 22, 15.8]]) {
        for (const streaming of [true, false]) {
          const settings = { chinese, fontDefault, rootSize, codeSize, streaming };
          const plan = buildPlan.buildAll({ webview: goldWv, extension: goldExt, package: goldPkg }, settings);
          const targets = liveTargets.map((t) => ({
            kind: t.kind, file: t.file,
            content: t.kind === 'webview' ? plan.webview : t.kind === 'extension' ? plan.extension : plan.package,
          }));
          const r = txn.transactSync({
            lockFile, stateFile, targets, baselineHashes: baseSha,
          });
          const knownOutputs = txn.readTxnState(stateFile).outputs;
          const okAll = targets.every((t) => {
            const h = sha(Buffer.from(t.content, 'utf8'));
            const onDisk = sha(fs.readFileSync(t.file));
            const recorded = (knownOutputs[t.kind] || []).includes(h);
            return onDisk === h && (!r.changed || recorded);
          });
          if (!okAll) allSwitchesExact = false;
        }
      }
    }
    check('24 次跨状态连续切换（不经中间还原）每次都精确生成目标文件并记入共享输出哈希', allSwitchesExact);

    // 卸载同步还原：线上三层全打满 + 人为外部字节改动 -> 依然写回基线且逐字节等于金标准
    fs.writeFileSync(wvFile, dirtyWv + '\n/* manual external */');
    fs.writeFileSync(extFile, hostAst.applyHostAst(goldExt, dict).text);
    fs.writeFileSync(pkgFile, i18n.applyPackageJson(goldPkg, dict));
    const ures = baselineStore.restoreOfficialFromBackupsSync({
      backupsDir, lockFile, stateFile, version,
      targets: [{ kind: 'webview', file: wvFile }, { kind: 'extension', file: extFile }, { kind: 'package', file: pkgFile }],
    });
    check('卸载同步还原：三层全打满且被外部改动后仍写回与金标准逐字节一致的官方文件',
      ures.ok && sha(fs.readFileSync(wvFile)) === baseSha.webview &&
      sha(fs.readFileSync(extFile)) === baseSha.extension &&
      sha(fs.readFileSync(pkgFile)) === baseSha.package);

    // 卸载判定三分支
    const mf1 = path.join(tmp, 'm1.json'), mf2 = path.join(tmp, 'm2.json');
    fs.writeFileSync(mf1, JSON.stringify([{ identifier: { id: 'JiakeNiu.kimi-code-zh-hans' } }]));
    fs.writeFileSync(mf2, JSON.stringify([{ identifier: { id: 'moonshot-ai.kimi-code' } }]));
    // 回归（真机发现）：线上文件已等于目标字节但 txn-state.json 为空时，未重写的目标也必须记入输出哈希，
    // 随后执行严格哈希校验的还原（allowUnknownHashes=false）不得误报 EXTERNAL_MODIFIED。
    {
      const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-norewrite-'));
      try {
        const mBak = path.join(migDir, 'backups');
        const mLock = path.join(mBak, '.write.lock');
        const mState = path.join(mBak, 'txn-state.json');
        const w1 = path.join(migDir, 'a.js'), w2 = path.join(migDir, 'b.json');
        fs.mkdirSync(mBak, { recursive: true });
        const baseA = 'const A="clean";', newA = 'const A="patched-same";';
        const baseB = '{"v":1}\n', newB = '{"v":2}\n';
        // 线上 webview 已是新目标字节，package 还是基线（另一个文件会被重写）
        fs.writeFileSync(w1, newA);
        fs.writeFileSync(w2, baseB);
        const rA = txn.transactSync({
          lockFile: mLock, stateFile: mState,
          targets: [{ kind: 'webview', file: w1, content: newA }, { kind: 'package', file: w2, content: newB }],
          baselineHashes: { webview: sha(baseA), package: sha(baseB) },
        });
        const afterHashes = txn.readTxnState(mState).outputs;
        const recordedOk = (afterHashes.webview || []).includes(sha(newA)) && (afterHashes.package || []).includes(sha(newB));
        // 再测 changed=false 分支：只传一个线上已等于目标的文件，检查 state 也被补齐
        fs.rmSync(mState, { force: true });
        const rB = txn.transactSync({
          lockFile: mLock, stateFile: mState,
          targets: [{ kind: 'webview', file: w1, content: newA }],
          baselineHashes: { webview: sha(baseA) },
        });
        const emptyChangedRecorded = !rB.changed && (txn.readTxnState(mState).outputs.webview || []).includes(sha(newA));
        void rA;
        // 严格还原（不允许未知哈希）验证不抛 EXTERNAL_MODIFIED
        const rRestore = txn.transactSync({
          lockFile: mLock, stateFile: mState,
          targets: [{ kind: 'webview', file: w1, content: baseA }],
          baselineHashes: { webview: sha(baseA) },
        });
        check('真机回归：无需重写的已达标文件同样写入输出哈希，后续严格还原不误报外部修改',
          recordedOk && emptyChangedRecorded && rRestore.changed === true && fs.readFileSync(w1, 'utf8') === baseA);
      } finally {
        fs.rmSync(migDir, { recursive: true, force: true });
      }
    }

    check('卸载判定：清单含自己/已除名/缺文件三分支准确',
      baselineStore.isSelfRemovedFromManifest(mf1, 'jiakeniu.kimi-code-zh-hans') === false &&
      baselineStore.isSelfRemovedFromManifest(mf2, 'jiakeniu.kimi-code-zh-hans') === true &&
      baselineStore.isSelfRemovedFromManifest(path.join(tmp, 'missing.json'), 'jiakeniu.kimi-code-zh-hans') === false);
    await runScanConcurrencyTest();
    await runScanLockInterleaveTest();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function runScanLockInterleaveTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-scan-interleave-'));
  try {
    const extDir = path.join(tmp, 'moonshot-ai.kimi-code-0.11.5');
    const userData = path.join(tmp, 'UserData');
    const profDir = path.join(userData, 'CachedProfilesData', '__default__profile__');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    const pkgFile = path.join(extDir, 'package.json');
    const cnPkg = { name: 'kimi-code', publisher: 'moonshot-ai', version: '0.11.5', contributes: { commands: [{ title: '中文标题' }] } };
    const enPkg = { name: 'kimi-code', publisher: 'moonshot-ai', version: '0.11.5', contributes: { commands: [{ title: 'English Title' }] } };
    fs.writeFileSync(pkgFile, JSON.stringify(cnPkg));
    const cacheFile = path.join(profDir, 'extensions.user.cache');
    const loc = '/' + extDir.replace(/\\/g, '/');
    fs.writeFileSync(cacheFile, JSON.stringify({ result: [{ identifier: { id: 'moonshot-ai.kimi-code' }, location: { path: loc }, manifest: { title: 'stale' } }] }));
    scanCache.syncManifestCache(pkgFile, userData, 'win32');
    const lockFile = path.join(tmp, 'backups', '.write.lock');

    let releaseReadSignal;
    const aRead = new Promise((r) => { releaseReadSignal = r; });
    let aReturned = false;
    let bOvertook = false;
    // A 在共享锁内读到中文旧 manifest，延迟 350ms 再写缓存
    const taskA = scanCache.withCacheLock(lockFile, async () => {
      const staleRead = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      releaseReadSignal();
      await new Promise((r) => setTimeout(r, 350));
      const d = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      for (const it of d.result) if (it.identifier && it.identifier.id === 'moonshot-ai.kimi-code') it.manifest = staleRead;
      txn.atomicWriteSync(cacheFile, JSON.stringify(d));
      aReturned = true;
    });
    await aRead;
    // B 同时做英文还原本应等待 A 释放锁；无锁时 B 会先写完再被 A 的中文覆盖
    const taskB = scanCache.withCacheLock(lockFile, () => {
      bOvertook = !aReturned;
      fs.writeFileSync(pkgFile, JSON.stringify(enPkg));
      scanCache.syncManifestCache(pkgFile, userData, 'win32');
    });
    await Promise.all([taskA, taskB]);
    const finalTitle = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).result[0].manifest.contributes.commands[0].title;
    check('共享写锁交错回归：A 延迟写旧中文时被 B 串行，最终缓存跟随 B 的英文',
      !bOvertook && finalTitle === 'English Title' && !fs.existsSync(lockFile));

    // 锁被外部占用且短超时：withCacheLock 抛 LOCK_TIMEOUT，供调用方降级继续
    const held = txn.acquireLockSync(lockFile);
    let lockTimeoutCode = null;
    try {
      await scanCache.withCacheLock(lockFile, () => { throw new Error('不应进入回调'); }, { timeoutMs: 120, staleMs: 60000 });
    } catch (e) { lockTimeoutCode = e.code; } finally {
      held.release();
    }
    check('共享写锁超时返回 LOCK_TIMEOUT，可由重载调用方捕获降级', lockTimeoutCode === 'LOCK_TIMEOUT');
  } catch (e) {
    check('共享写锁交错回归', false, e.message);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runCoreTests().then(() => {
  let failed = 0;
  for (const c of checks) {
    console.log((c.ok ? '✓ ' : '✗ ') + c.name + (c.detail && !c.ok ? ` -> ${c.detail}` : ''));
    if (!c.ok) failed++;
  }
  console.log('');
  console.log(failed === 0 ? `全部通过（${checks.length} 项）` : `${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
}).catch((e) => {
  console.error(e);
  process.exit(1);
});
