'use strict';

/**
 * Kimi Code 界面汉化补丁器。
 *
 * 与 lib/patcher.js 一样，本模块只做纯字符串/文本转换（语法校验不写目标文件），
 * 方便在 scripts/selftest.js 中做“应用 → 官方化”往返测试。
 *
 * 分三层处理：
 * 1. dist/webview.js：在文件末尾追加带标记的 IIFE，用 MutationObserver 翻译
 *    渲染到 DOM 上的文本节点以及 placeholder / title / aria-label 属性。
 *    不改动 React 的 props、内部状态值、快捷键标识符和 postMessage 通信字段。
 * 2. dist/extension.js：只替换 show*Message 的第一个字符串字面量，以及词典里
 *    长句或明确 UI 属性的精确字面量。
 * 3. package.json：翻译命令标题与配置项 description / enumDescriptions。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const MARK_START = '/*kimi-i18n:start*/';
const MARK_END = '/*kimi-i18n:end*/';
const DICT_FILE = path.join(__dirname, '..', 'i18n', 'zh-CN.json');

let cachedDict = null;
let cachedZhValueSet = null;

function loadDict() {
  if (!cachedDict) {
    cachedDict = JSON.parse(fs.readFileSync(DICT_FILE, 'utf8'));
    cachedZhValueSet = new Set(Object.values(cachedDict));
  }
  return cachedDict;
}

// 本模块只在干净官方基线上做正向追加，不提供逆向剥离函数（还原直接写回基线原文）

function isPatched(content) {
  return String(content).includes(MARK_START);
}

/**
 * 运行在 Kimi webview 里的函数。必须完全自包含，不引用 Node 侧变量。
 * 通过 runtimeMain.toString() 序列化进 bundle，词典作为参数传入。
 */
function runtimeMain(DICT) {
  var OBSERVER_KEY = '__kimiTypographyI18nObserver';
  var READY_KEY = '__kimiTypographyI18nLoaded';
  if (window[OBSERVER_KEY]) {
    try { window[OBSERVER_KEY].disconnect(); } catch (e) { /* ignore */ }
    window[OBSERVER_KEY] = null;
  }

  var ATTRS = ['placeholder', 'title', 'aria-label'];
  var SKIP_TAGS = {
    SCRIPT: true, STYLE: true, CODE: true, PRE: true, KBD: true,
    SAMP: true, TEXTAREA: true, NOSCRIPT: true, SVG: true, MATH: true
  };
  var hasOwn = function (obj, k) {
    return Object.prototype.hasOwnProperty.call(obj, k);
  };

  // 带数字或固定前缀的动态文案规则
  var RULES = [
    [/^(\d+)s ago$/, '$1 秒前'],
    [/^(\d+)m ago$/, '$1 分钟前'],
    [/^(\d+)h ago$/, '$1 小时前'],
    [/^(\d+)d ago$/, '$1 天前'],
    [/^(\d+) files$/, '$1 个文件'],
    [/^(\d+) messages$/, '$1 条消息'],
    [/^(\d+) conversations$/, '$1 个对话']
  ];

  // 撇号直弯兼容：查表前统一把弯撇号 ’ 归一成直撇号 '
  var NORM_DICT = {};
  for (var dk in DICT) {
    if (hasOwn(DICT, dk)) {
      var nk = dk.split(String.fromCharCode(8217)).join("'");
      if (!hasOwn(NORM_DICT, nk)) NORM_DICT[nk] = DICT[dk];
    }
  }

  function lookup(core) {
    var norm = core.split(String.fromCharCode(8217)).join("'");
    if (hasOwn(NORM_DICT, norm)) return NORM_DICT[norm];
    for (var i = 0; i < RULES.length; i++) {
      if (RULES[i][0].test(core)) {
        return core.replace(RULES[i][0], RULES[i][1]);
      }
    }
    return null;
  }

  function trValue(raw) {
    if (typeof raw !== 'string' || raw.length < 1 || raw.length > 500) return null;
    if (!/[A-Za-z]/.test(raw)) return null;
    var m = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
    var core = m[2];
    if (!core) return null;
    var t = lookup(core);
    if (t === null || t === undefined || t === core) return null;
    return m[1] + t + m[3];
  }

  function isSkippedText(el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var tag = cur.tagName || '';
      if (SKIP_TAGS[tag] || tag === 'INPUT') return true;
      if (cur.getAttribute('contenteditable') === 'true') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isSkippedAttr(el) {
    var tag = el.tagName || '';
    return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG';
  }

  function processTextNode(node) {
    var p = node.parentElement;
    if (!p || isSkippedText(p)) return;
    var next = trValue(node.nodeValue);
    if (next !== null && next !== node.nodeValue) {
      node.nodeValue = next;
    }
  }

  function processAttr(el, attrName) {
    if (isSkippedAttr(el)) return;
    var v = el.getAttribute(attrName);
    if (!v) return;
    var next = trValue(v);
    if (next !== null && next !== v) {
      el.setAttribute(attrName, next);
    }
  }

  function processAttrs(el) {
    if (isSkippedAttr(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      processAttr(el, ATTRS[i]);
    }
  }

  function walk(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      processTextNode(node);
      return;
    }
    if (node.nodeType !== 1) return;
    if (!isSkippedAttr(node)) processAttrs(node);
    if (isSkippedText(node)) return;
    var children = Array.prototype.slice.call(node.childNodes);
    for (var i = 0; i < children.length; i++) {
      walk(children[i]);
    }
  }

  function start() {
    if (!document.body || window[READY_KEY]) return;
    window[READY_KEY] = true;
    walk(document.body);
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'characterData') {
          processTextNode(m.target);
        } else if (m.type === 'childList') {
          for (var j = 0; j < m.addedNodes.length; j++) {
            walk(m.addedNodes[j]);
          }
        } else if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
          processAttr(m.target, m.attributeName);
        }
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS
    });
    window[OBSERVER_KEY] = observer;
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

function buildRuntimeScript(dict) {
  const payload = JSON.stringify(dict || loadDict()).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return ';(' + runtimeMain.toString() + ')(' + payload + ');';
}

function applyWebview(cleanBaseline, dict) {
  const base = String(cleanBaseline);
  if (base.includes(MARK_START)) throw new Error('汉化层拒绝在非干净基线上重复追加。');
  return base + '\n' + MARK_START + buildRuntimeScript(dict) + MARK_END;
}

/** 校验普通 JS 脚本（webview.js）语法，只编译不执行 */
function assertValidScript(code, label) {
  new vm.Script(code, { filename: label || 'webview.js' });
}

/** 校验 ESM 模块（Kimi 的 dist/extension.js 是 ESM）语法 */
function assertValidModule(code, label) {
  const tmp = path.join(
    os.tmpdir(),
    `kimi-i18n-check-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`
  );
  try {
    fs.writeFileSync(tmp, code, 'utf8');
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  } catch (e) {
    const detail = (e.stderr && e.stderr.toString()) || e.message;
    throw new Error(`${label || 'extension.js'} 语法校验失败：${String(detail).slice(0, 500)}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

/** 解析 minified bundle 里的双引号或单引号字符串字面量（不做 eval） */
function decodeLiteral(lit) {
  if (lit[0] === '"') {
    try { return JSON.parse(lit); } catch (e) { return null; }
  }
  let out = '';
  for (let i = 1; i < lit.length - 1; i++) {
    const ch = lit[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = lit[++i];
    if (next === undefined) return null;
    const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
    out += hasOwnProp(map, next) ? map[next] : next;
  }
  return out;
}

function hasOwnProp(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k);
}



/**
 * 只读检测：宿主文件是否含当前词典译文（仅用于本地基线捕获前的状态鉴定，绝不修改文本）。
 * 先快速判断是否存在词库中文译文子串，避免在无中文文件上做无谓全量扫描。
 */
function hasHostTranslations(content, dict) {
  const map = dict || loadDict();
  const zhSet = dict ? new Set(Object.values(map)) : cachedZhValueSet || (loadDict(), cachedZhValueSet);
  const s = String(content);

  // 长句译文直接子串检索（C++ 级 indexOf，命中即返回）
  for (const [en, zh] of Object.entries(map)) {
    if (en.length >= 18 && en.includes(' ') && s.includes(JSON.stringify(zh))) return true;
  }
  // 消息首参短译文（带 CJK 筛选，只解包含中文的少量字面量）
  const shortMsgRe = /(\bshow(?:Information|Warning|Error)Message\(\s*)("(?:[^"\\]|\\.)*[一-鿿](?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*[一-鿿](?:[^'\\]|\\.)*')/g;
  for (const m of s.matchAll(shortMsgRe)) {
    const val = decodeLiteral(m[2]);
    if (val !== null && zhSet.has(val) && !hasOwnProp(map, val)) return true;
  }
  return false;
}

function serializePackageLike(original, obj) {
  const text = String(original);
  const indent = text.includes('\n\t') ? '\t' : 2;
  const crlf = text.includes('\r\n');
  let out = JSON.stringify(obj, null, indent);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  if (text.endsWith('\n')) out += crlf ? '\r\n' : '\n';
  return out;
}

function mapPackageStrings(pkg, mapFn) {
  const c = pkg.contributes;
  if (!c || typeof c !== 'object') return pkg;

  if (Array.isArray(c.commands)) {
    for (const cmd of c.commands) {
      if (cmd && typeof cmd.title === 'string') cmd.title = mapFn(cmd.title);
    }
  }

  const conf = c.configuration;
  const sections = Array.isArray(conf) ? conf : conf ? [conf] : [];
  for (const sec of sections) {
    if (!sec || typeof sec !== 'object') continue;
    if (typeof sec.title === 'string') sec.title = mapFn(sec.title);
    const props = sec.properties;
    if (props && typeof props === 'object') {
      for (const p of Object.values(props)) {
        if (!p || typeof p !== 'object') continue;
        if (typeof p.description === 'string') p.description = mapFn(p.description);
        if (Array.isArray(p.enumDescriptions)) {
          p.enumDescriptions = p.enumDescriptions.map((s) =>
            typeof s === 'string' ? mapFn(s) : s
          );
        }
      }
    }
  }
  return pkg;
}

function applyPackageJson(text, dict) {
  const map = dict || loadDict();
  const obj = JSON.parse(String(text));
  mapPackageStrings(obj, (s) => (hasOwnProp(map, s) ? map[s] : s));
  return serializePackageLike(text, obj);
}

/** 只读检测：package.json 的命令标题或配置描述是否已被当前词典汉化 */
function hasPackageTranslations(text, dict) {
  return isPackageLocalized(text, dict);
}

/** 检查 package.json 里是否已应用本词典的命令翻译 */
function isPackageLocalized(text, dict) {
  try {
    const obj = JSON.parse(String(text));
    const map = dict || loadDict();
    const cmds = obj && obj.contributes && obj.contributes.commands;
    if (!Array.isArray(cmds)) return false;
    return cmds.some(
      (c) => c && typeof c.title === 'string' &&
        Object.values(map).includes(c.title) && !hasOwnProp(map, c.title)
    );
  } catch (e) {
    return false;
  }
}

module.exports = {
  MARK_START,
  MARK_END,
  loadDict,
  isPatched,
  applyWebview,
  buildRuntimeScript,
  assertValidScript,
  assertValidModule,
  hasHostTranslations,
  applyPackageJson,
  isPackageLocalized,
  hasPackageTranslations,
};
