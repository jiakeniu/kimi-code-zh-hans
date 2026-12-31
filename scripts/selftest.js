'use strict';

/**
 * 补丁器 + 字号换算 + 界面汉化自测：
 * 直接拿已安装的 Kimi Code 文件做“官方化 → 应用 → 官方化”的往返测试，
 * 不写回 Kimi 的任何原文件；并用极简模拟 DOM 运行注入的汉化脚本验证行为。
 *
 * 用法：node scripts/selftest.js [webview.js 路径]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const patcher = require('../lib/patcher');
const scale = require('../lib/scale');
const i18n = require('../lib/i18n');
const scanCache = require('../lib/scanCache');
const streamFix = require('../lib/streamFix');
const backupStore = require('../lib/backupStore');

function findDefaultWebview() {
  const base = path.join(os.homedir(), '.vscode', 'extensions');
  try {
    const obFile = path.join(base, '.obsolete');
    const obsolete = fs.existsSync(obFile) ? JSON.parse(fs.readFileSync(obFile, 'utf8')) : {};
    const dirs = fs
      .readdirSync(base)
      .filter((name) => name.startsWith('moonshot-ai.kimi-code-') && !obsolete[name])
      .map((name) => path.join(base, name))
      .filter((dir) => fs.existsSync(path.join(dir, 'dist', 'webview.js')))
      .sort()
      .reverse();
    if (dirs.length > 0) return path.join(dirs[0], 'dist', 'webview.js');
  } catch (e) {
    // 走兜底路径
  }
  return path.join(
    os.homedir(),
    '.vscode',
    'extensions',
    'moonshot-ai.kimi-code-win32-x64',
    'dist',
    'webview.js'
  );
}

const file = process.argv[2] || findDefaultWebview();

if (!fs.existsSync(file)) {
  console.error('找不到文件（可用参数指定 webview.js 路径）：', file);
  process.exit(1);
}

const displayPx = 17.5;
const rootPx = scale.displayToRoot(displayPx);
const codePx = scale.defaultCodePx(displayPx);
const dict = i18n.loadDict();

const raw = fs.readFileSync(file, 'utf8');
const official = streamFix.stripStreamingFix(i18n.normalizeWebview(patcher.normalize(raw)));
const applied = i18n.applyWebview(patcher.apply(official, { rootSize: rootPx, codeSize: codePx }), dict);
const roundTrip = i18n.normalizeWebview(patcher.normalize(applied));
const before = patcher.inspect(raw);
const after = patcher.inspect(applied);

const extJsFile = path.join(path.dirname(file), 'extension.js');
const pkgJsonFile = path.resolve(path.dirname(file), '..', 'package.json');

const hostRaw = fs.existsSync(extJsFile) ? fs.readFileSync(extJsFile, 'utf8') : null;
const hostOfficial = hostRaw !== null ? i18n.restoreHost(hostRaw, dict) : null;
const hostApplied = hostOfficial !== null ? i18n.applyHost(hostOfficial, dict) : null;
const hostRestored = hostApplied !== null ? i18n.restoreHost(hostApplied, dict) : null;

const pkgRaw = fs.existsSync(pkgJsonFile) ? fs.readFileSync(pkgJsonFile, 'utf8') : null;
const pkgOfficial = pkgRaw !== null ? i18n.restorePackageJson(pkgRaw, dict) : null;
const pkgApplied = pkgOfficial !== null ? i18n.applyPackageJson(pkgOfficial, dict) : null;

let syntaxWebviewOk = false;
let syntaxHostOk = false;
try {
  i18n.assertValidScript(applied, 'webview.js');
  syntaxWebviewOk = true;
} catch (e) {
  console.error(e.message);
}
if (hostApplied !== null) {
  try {
    i18n.assertValidModule(hostApplied, 'extension.js');
    syntaxHostOk = true;
  } catch (e) {
    console.error(e.message);
  }
}

// ── 用极简模拟 DOM 运行注入的 i18n 脚本 ──
let domTest = { ok: false, detail: '' };
try {
  let capturedObserver = null;

  class MockElement {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attributes = Object.assign({}, attrs);
      this.childNodes = [];
      this.parentElement = null;
    }
    append(child) {
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attributes, k)
        ? this.attributes[k]
        : null;
    }
    setAttribute(k, v) {
      this.attributes[k] = v;
    }
    textContent() {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent()))
        .join('');
    }
  }

  class MockText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = text;
      this.parentElement = null;
    }
  }

  const body = new MockElement('body');
  const btn = body.append(new MockElement('button'));
  btn.append(new MockText('Settings'));
  const input = body.append(
    new MockElement('input', { placeholder: 'Ask Kimi Code… (/ commands · @ files · Alt+K code)' })
  );
  const codeEl = body.append(new MockElement('code'));
  codeEl.append(new MockText('Settings'));
  const preEl = body.append(new MockElement('pre'));
  preEl.append(new MockText('Send'));
  const timeEl = body.append(new MockElement('span'));
  timeEl.append(new MockText(' 5m ago '));
  const editable = body.append(new MockElement('div', { contenteditable: 'true' }));
  editable.append(new MockText('Settings'));
  // 弯撇号 ’ 应能命中词库里直撇号 ' 的词条
  const curlyEl = body.append(new MockElement('span'));
  curlyEl.append(new MockText('If the browser didn’t open, visit this URL:'));

  const sandbox = {
    window: {},
    document: {
      body,
      addEventListener: () => {},
    },
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        capturedObserver = this;
      }
      observe() {}
      disconnect() {}
    },
  };

  const scriptSrc = i18n.buildRuntimeScript(dict);
  vm.runInNewContext(scriptSrc, sandbox);

  // 模拟后插入的新节点触发 MutationObserver
  const dynamicBtn = new MockElement('button');
  dynamicBtn.append(new MockText('Cancel'));
  dynamicBtn.setAttribute('title', 'New Conversation');
  capturedObserver.cb([{ type: 'childList', addedNodes: [dynamicBtn] }]);
  // 模拟文本被 React 改回英文后再次触发 characterData
  btn.childNodes[0].nodeValue = 'Retry';
  capturedObserver.cb([{ type: 'characterData', target: btn.childNodes[0] }]);

  domTest = {
    ok:
      btn.textContent() === '重试' &&
      input.getAttribute('placeholder') === '向 Kimi Code 提问…（/ 命令 · @ 文件 · Alt+K 引用代码）' &&
      codeEl.textContent() === 'Settings' &&
      preEl.textContent() === 'Send' &&
      timeEl.textContent() === ' 5 分钟前 ' &&
      editable.textContent() === 'Settings' &&
      curlyEl.textContent() === '如果浏览器没有自动打开，请手动访问以下链接：' &&
      dynamicBtn.textContent() === '取消' &&
      dynamicBtn.getAttribute('title') === '新对话',
    detail: JSON.stringify({
      btn: btn.textContent(),
      time: timeEl.textContent(),
      dynamic: dynamicBtn.textContent(),
      codeKept: codeEl.textContent(),
    }),
  };
} catch (e) {
  domTest = { ok: false, detail: e.message };
}

// 词典中是否有重复中文值导致反向映射歧义（仅报告 host 相关）
const reverseCollisions = (() => {
  const seen = new Map();
  const dups = [];
  for (const [en, zh] of Object.entries(dict)) {
    if (seen.has(zh) && (en.length >= 18 || zh.length >= 18)) dups.push(zh);
    else seen.set(zh, en);
  }
  return dups;
})();

function runScanCacheTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-scan-cache-'));
  try {
    const extDir = path.join(tmp, 'exts', 'moonshot-ai.kimi-code-0.11.4');
    const userData = path.join(tmp, 'UserData');
    const profDir = path.join(userData, 'CachedProfilesData', '__default__profile__');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    const pkgFile = path.join(extDir, 'package.json');
    fs.writeFileSync(pkgFile, JSON.stringify({
      name: 'kimi-code', publisher: 'moonshot-ai', version: '0.11.4',
      __metadata: { size: 123 }, contributes: { commands: [{ command: 'k.open', title: '在新标签页中打开' }] },
    }), 'utf8');

    const loc = '/c' + extDir.slice(1).replace(/\\/g, '/'); // '/c:/...' 形式
    const mkCache = () => ({
      input: { type: 1, language: 'zh-cn' },
      result: [
        { identifier: { id: 'other.ext' }, location: { $mid: 1, path: '/c/other', scheme: 'file' }, manifest: { name: 'other' } },
        { identifier: { id: 'moonshot-ai.kimi-code' }, location: { $mid: 1, path: loc, scheme: 'file' }, manifest: { name: 'kimi-code', stale: true } },
      ],
    });
    const zhCache = path.join(profDir, 'extensions.user.zh-cn.cache');
    const enCache = path.join(profDir, 'extensions.user.cache');
    const builtinCache = path.join(profDir, 'extensions.builtin.cache');
    fs.writeFileSync(zhCache, JSON.stringify(mkCache()), 'utf8');
    fs.writeFileSync(enCache, JSON.stringify(mkCache()), 'utf8');
    fs.writeFileSync(builtinCache, JSON.stringify(mkCache()), 'utf8');

    const n = scanCache.syncManifestCache(pkgFile, userData, 'win32');
    const z = JSON.parse(fs.readFileSync(zhCache, 'utf8'));
    const e = JSON.parse(fs.readFileSync(enCache, 'utf8'));
    const b = fs.readFileSync(builtinCache, 'utf8');
    const km = z.result[1].manifest;
    const ok = n === 2 &&
      km.title === undefined &&
      km.contributes.commands[0].title === '在新标签页中打开' &&
      km.__metadata === undefined &&
      e.result[1].manifest.contributes.commands[0].title === '在新标签页中打开' &&
      z.result[0].manifest.name === 'other' &&
      !b.includes('在新标签页中打开') &&
      km.publisher === 'moonshot-ai';
    return { ok, n };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const scanCacheTest = runScanCacheTest();

// PR #5927 原生测试用例（共 12 组，与上游行为一致）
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
const upstreamPass = streamSafeCases.every(([ins, exps]) => ins.every((s, i) => streamFix.streamSafeMarkdown(s) === exps[i]));

function runStreamLayerTest(cleanBase) {
  // 用干净官方 webview 叠加三层：字号 → 汉化 → 流式修复
  const threeLayers = streamFix.applyStreamingFix(i18n.applyWebview(patcher.apply(cleanBase, { rootSize: 22, codeSize: 15.8 })));
  const noStream = streamFix.stripStreamingFix(threeLayers);
  const fontAndZhOnly = i18n.applyWebview(patcher.apply(cleanBase, { rootSize: 22, codeSize: 15.8 }));
  new vm.Script(threeLayers, { filename: 'webview.js' });

  // 提取注入块在模拟函数参数里实际跑一遍：t=false 流式截尾、t=true 完成态原文
  const blockMatch = threeLayers.match(/\/\*kimi-stream-fix:start\*\/([\s\S]*?)\/\*kimi-stream-fix:end\*\//);
  let runtimeOk = false;
  if (blockMatch) {
    const block = blockMatch[1];
    const runBlock = (tVal, cVal) => {
      const ctx = vm.createContext({ i: cVal, t: tVal });
      vm.runInContext(block, ctx);
      return ctx.i;
    };
    runtimeOk =
      runBlock(false, 'before $x') === 'before ' &&
      runBlock(true, 'before $x') === 'before $x' &&
      runBlock(false, 'plain text') === 'plain text';
  }

  // 锚点检查降级分支
  const fakeSnippet = 'const cl=x.memo(function({content:i,className:r,enableEnrichment:t=!0,enableLocalImageRender:n=!0}){';
  const fakeOfficial = 'const cl=x.memo(function({content:i,className:r,enableEnrichment:t=!0,enableLocalImageRender:n=!0,streaming:s=false}){';
  const checkOk = streamFix.checkStreaming(fakeSnippet).ok === true;
  const checkOfficial = streamFix.checkStreaming(fakeOfficial).reasonCode === 'official';
  const checkNone = streamFix.checkStreaming('const foo=1;').reasonCode === 'noAnchor';
  const checkDup = streamFix.checkStreaming(fakeSnippet + fakeSnippet).reasonCode === 'multiAnchor';

  return {
    threeOk: streamFix.hasStreamingFix(threeLayers) && i18n.isPatched(threeLayers) && patcher.inspect(threeLayers).patched,
    stripExact: noStream === fontAndZhOnly,
    roundTrip: streamFix.stripStreamingFix(streamFix.applyStreamingFix(cleanBase)) === cleanBase,
    idempotent: streamFix.applyStreamingFix(threeLayers) === threeLayers,
    runtimeOk,
    anchorsOk: checkOk && checkOfficial && checkNone && checkDup,
  };
}

const streamLayer = runStreamLayerTest(official);

function runBackupStoreTests(wvOfficial, extOfficial, pkgOfficial) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-backup-store-'));
  try {
    const deps = {
      isFontPatched: (t) => patcher.inspect(t).patched,
      isI18nPatched: (t) => i18n.isPatched(t),
      hasStreamFix: (t) => streamFix.hasStreamingFix(t),
      restoreHost: (t) => i18n.restoreHost(t),
      isPackageLocalized: (t) => i18n.isPackageLocalized(t),
    };
    const toOfficialFallback = (kind, raw) =>
      kind === 'webview' ? i18n.normalizeWebview(patcher.normalize(raw)) :
      kind === 'extension' ? i18n.restoreHost(raw) : i18n.restorePackageJson(raw);
    const validate = (kind, t) => {
      if (kind === 'webview') i18n.assertValidScript(t, 'webview.js');
      else if (kind === 'extension') i18n.assertValidModule(t, 'extension.js');
      else JSON.parse(t);
    };
    const common = { backupsDir: tmp, toOfficialFallback, validate, deps };

    // 1. 官方原生中文（如 0.11.5 的「输入」「会话」）不误判，原样捕获并写指纹
    const captured = backupStore.getLockedCleanBackup({ ...common, kind: 'extension', version: 'v1', currentRaw: extOfficial });
    const extHashFile = backupStore.backupFilePaths(tmp, 'extension', 'v1').hashFile;
    const nativeChineseOk = captured === extOfficial && fs.existsSync(extHashFile);

    // 2. 已锁定备份后即使词库扩充（新 restoreHost 会改写文本）也只验指纹，不重审旧备份
    const futureDeps = { ...deps, restoreHost: (t) => t + '/*future-dict*/' };
    const again = backupStore.getLockedCleanBackup({ ...common, deps: futureDeps, kind: 'extension', version: 'v1', currentRaw: extOfficial });
    const dictExpandOk = again === captured;

    // 3. 篡改备份 1 个字节必被指纹拦截
    const bakFile = backupStore.backupFilePaths(tmp, 'extension', 'v1').file;
    const origBuf = fs.readFileSync(bakFile);
    fs.appendFileSync(bakFile, '\n// tampered\n');
    let tamperBlocked = false;
    try {
      backupStore.getLockedCleanBackup({ ...common, kind: 'extension', version: 'v1', currentRaw: extOfficial });
    } catch (e) { tamperBlocked = e.message.includes('锁定指纹'); }
    fs.writeFileSync(bakFile, origBuf);

    // 4. 旧版无指纹备份平滑迁移补写指纹
    const legacyPaths = backupStore.backupFilePaths(tmp, 'package', 'legacy');
    fs.writeFileSync(legacyPaths.file, pkgOfficial);
    const migrated = backupStore.getLockedCleanBackup({ ...common, kind: 'package', version: 'legacy', currentRaw: pkgOfficial });
    const legacyOk = migrated === pkgOfficial && fs.existsSync(legacyPaths.hashFile);

    // 5. 卸载清单判定：含自己=false，不含=true，文件缺失=false
    const mf1 = path.join(tmp, 'm1.json'), mf2 = path.join(tmp, 'm2.json');
    fs.writeFileSync(mf1, JSON.stringify([{ identifier: { id: 'JiakeNiu.kimi-code-zh-hans' } }]));
    fs.writeFileSync(mf2, JSON.stringify([{ identifier: { id: 'moonshot-ai.kimi-code' } }]));
    const manifestLogicOk =
      backupStore.isSelfRemovedFromManifest(mf1, 'jiakeniu.kimi-code-zh-hans') === false &&
      backupStore.isSelfRemovedFromManifest(mf2, 'jiakeniu.kimi-code-zh-hans') === true &&
      backupStore.isSelfRemovedFromManifest(path.join(tmp, 'missing.json'), 'jiakeniu.kimi-code-zh-hans') === false;

    // 6. 卸载还原只从锁定备份同步写回：三层被改过 -> 覆盖后逐字节等于官方
    const liveDir = path.join(tmp, 'live');
    fs.mkdirSync(liveDir);
    const liveWv = path.join(liveDir, 'webview.js'), liveExt = path.join(liveDir, 'extension.js'), livePkg = path.join(liveDir, 'package.json');
    fs.writeFileSync(liveWv, i18n.applyWebview(patcher.apply(wvOfficial, { rootSize: 22, codeSize: 15.8 })));
    fs.writeFileSync(liveExt, i18n.applyHost(extOfficial));
    fs.writeFileSync(livePkg, i18n.applyPackageJson(pkgOfficial));
    backupStore.getLockedCleanBackup({ ...common, kind: 'webview', version: 'v9', currentRaw: wvOfficial });
    backupStore.getLockedCleanBackup({ ...common, kind: 'extension', version: 'v9', currentRaw: extOfficial });
    backupStore.getLockedCleanBackup({ ...common, kind: 'package', version: 'v9', currentRaw: pkgOfficial });
    const rr = backupStore.restoreOfficialFromBackupsSync({
      backupsDir: tmp, version: 'v9',
      targets: [{ kind: 'webview', file: liveWv }, { kind: 'extension', file: liveExt }, { kind: 'package', file: livePkg }],
      deps,
    });
    const uninstallRestoreOk = rr.restored.length === 3 &&
      fs.readFileSync(liveWv, 'utf8') === wvOfficial &&
      fs.readFileSync(liveExt, 'utf8') === hostOfficial &&
      fs.readFileSync(livePkg, 'utf8') === pkgOfficial;

    return { nativeChineseOk, dictExpandOk, tamperBlocked, legacyOk, manifestLogicOk, uninstallRestoreOk };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const backupTests = runBackupStoreTests(official, hostOfficial, pkgOfficial);

const checks = [
  ['原文件可读取', raw.length > 1000000],
  ['反算：正文 17.5px → 根字号 22px', rootPx === 22],
  ['默认代码：17.5 × 0.9 → 15.8px', codePx === 15.8],
  ['反算可逆：根字号 22px → 正文 17.5px', scale.rootToDisplay(rootPx) === 17.5],
  ['官方化后没有 html 字号规则', !/html\{font-size:/.test(official)],
  ['官方化后代码类名回到 11px', (official.match(/text-\[11px\]/g) || []).length >= 3],
  ['官方化后没有 16px 注入规则', !official.includes('text-\\\\[16px\\\\]')],
  ['官方化后没有 i18n 标记块', !i18n.isPatched(official)],
  ['应用后带字号标记块', applied.includes('/*kimi-typography:start*/')],
  ['应用后 html 为反算根字号', applied.includes(`html{font-size:${rootPx}px}`)],
  ['应用后代码类名为 15.8px', (applied.match(/text-\[15\.8px\]/g) || []).length >= 3],
  ['应用后带 i18n 标记块且 inspect 一致', i18n.isPatched(applied) && i18n.inspect(applied).patched],
  ['字号 + 汉化往返后严格等于官方态', roundTrip === official],
  ['重复追加汉化幂等（只有一个 i18n 块）',
    (i18n.applyWebview(applied, dict).match(/\/\*kimi-i18n:start\*\//g) || []).length === 1],
  ['汉化后的 webview.js 通过语法编译校验', syntaxWebviewOk],
  ['词库加载成功且词条数充足', Object.keys(dict).length >= 200],
  ['模拟 DOM：翻译文本/属性/动态节点/正则/弯撇号，跳过代码与可编辑区', domTest.ok],
  ['extension.js 原生提示汉化后通过 ESM 语法校验', hostApplied !== null && syntaxHostOk],
  ['extension.js 汉化可逆恢复为英文原文', hostRestored !== null && hostRestored === hostOfficial],
  ['extension.js 在已汉化文件上重复应用幂等', hostApplied !== null && i18n.applyHost(hostApplied, dict) === hostApplied],
  ['package.json 命令标题已汉化且 JSON 合法',
    pkgApplied !== null &&
      pkgApplied.includes('Kimi Code：在新标签页中打开') &&
      i18n.isPackageLocalized(pkgApplied, dict)],
  ['package.json 汉化可逆恢复为英文原文', pkgOfficial !== null && i18n.restorePackageJson(pkgApplied, dict) === pkgOfficial],
  ['新补词条已生效', dict['AGENTS.md helps me understand your codebase'] && dict["If the browser didn't open, visit this URL:"]],
  ['备份指纹：官方原生中文文件首次捕获不误判', backupTests.nativeChineseOk],
  ['备份指纹：词库扩充后不重审已锁定旧备份', backupTests.dictExpandOk],
  ['备份指纹：篡改 1 个字节必被指纹拦截', backupTests.tamperBlocked],
  ['备份指纹：无指纹旧备份平滑补写指纹', backupTests.legacyOk],
  ['卸载判定：清单含自己/已除名/缺文件三分支准确', backupTests.manifestLogicOk],
  ['卸载还原：从锁定备份同步恢复三层且逐字节一致', backupTests.uninstallRestoreOk],
  ['长句反向映射无冲突', reverseCollisions.length === 0],
  ['扫描缓存同步：更新所有用户语言缓存的 Kimi manifest，不动内置缓存', scanCacheTest.ok],
  ['流式缓冲函数：PR #5927 全部 12 组行为用例一致', upstreamPass],
  ['流式三层叠加：与字号/汉化共存且语法编译通过', streamLayer.threeOk],
  ['流式剥离：只去流式层后严格等于字号+汉化态', streamLayer.stripExact],
  ['流式纯净文件往返剥离逐字节还原官方', streamLayer.roundTrip],
  ['流式重复注入幂等', streamLayer.idempotent],
  ['流式注入块运行：流式截尾未闭合定界符、完成态原样返回', streamLayer.runtimeOk],
  ['流式锚点检查：可用/官方已修复/无锚点/多锚点判定准确', streamLayer.anchorsOk],
];

console.log('文件：', file);
console.log(`换算：正文 ${displayPx}px → html 根字号 ${rootPx}px / 代码默认 ${codePx}px`);
console.log('原状态：', before);
console.log('应用后：', after);
if (!domTest.ok) console.log('DOM 测试失败详情：', domTest.detail);
if (reverseCollisions.length) console.log('反向映射冲突词条：', reverseCollisions);
console.log('');

let failed = 0;
for (const [name, ok] of checks) {
  if (name === '模拟 DOM 详情辅助') continue;
  console.log((ok ? '✓' : '✗') + ' ' + name);
  if (!ok) failed++;
}
console.log('');
console.log(failed === 0 ? '全部通过' : `${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
