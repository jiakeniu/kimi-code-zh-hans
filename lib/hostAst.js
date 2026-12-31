'use strict';

/**
 * 宿主 extension.js 汉化：AST 角色白名单定位 + 原文区间替换（不重打整份 bundle）。
 *
 * 定位结果只记录 { start, end, expectedRaw, value, role }，按 (基线 SHA-256 + 定位规则版本) 缓存；
 * 译文 replacement 在应用时按当前词典即时生成，不写入缓存。
 *
 * 角色白名单（宁可漏翻也不猜）：
 *  - message.firstArg：showInformationMessage / showWarningMessage / showErrorMessage 的第 0 个 StringLiteral 参数；
 *  - ui.dialogProp：title / openLabel / placeHolder / label / prompt 这几个明确的 UI 对象属性字面量；
 *  - slash.description：带 aliases 属性的命令定义对象上的 description 字面量（斜杠技能描述）。
 *
 * 明确不做：
 *  - 不翻通知按钮参数（如 "Show Logs"）：官方用 action === "Show Logs" 判断点击结果，单翻按钮会弄坏回调；
 *  - 不翻普通长句全局字面量（避免撞到 Object.defineProperty 导出名、Headers 内部标识、协议字段）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const parser = require('./vendor/babelParser');

const HOST_LOCATOR_REVISION = 'host-ast-v2';
const MESSAGE_METHODS = new Set(['showInformationMessage', 'showWarningMessage', 'showErrorMessage']);
const DIALOG_PROPS = new Set(['title', 'openLabel', 'placeHolder', 'label', 'prompt']);

function walk(node, visit, parent) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const k in node) {
    if (k === 'loc' || k === 'extra' || k === 'leadingComments' || k === 'trailingComments') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') walk(c, visit, node);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      walk(v, visit, node);
    }
  }
}

function propKeyName(keyNode) {
  if (!keyNode) return null;
  if (keyNode.type === 'Identifier') return keyNode.name;
  if (keyNode.type === 'StringLiteral') return keyNode.value;
  return null;
}

function memberPropName(callee) {
  if (!callee) return null;
  if (callee.type === 'MemberExpression' && !callee.computed) return propKeyName(callee.property);
  if (callee.type === 'MemberExpression' && callee.computed && callee.property.type === 'StringLiteral') return callee.property.value;
  return null;
}

/**
 * 纯定位：解析干净官方宿主文本，按语法角色收集所有候选字符串字面量（绝不按词库过滤）。
 * 这样缓存只取决于「基线 + 定位规则版本」，日后词库扩充或首次用空词典预热都不会漏词。
 */
function computeHostItems(code) {
  const ast = parser.parse(code, { sourceType: 'module', locations: false });
  const items = [];
  const seen = new Set();
  const roleCounts = { message: 0, uiProp: 0, slashDesc: 0 };

  const pushItem = (node, role) => {
    if (node.type !== 'StringLiteral') return;
    if (seen.has(node.start)) return;
    const expectedRaw = code.slice(node.start, node.end);
    items.push({ start: node.start, end: node.end, expectedRaw, value: node.value, role });
    seen.add(node.start);
  };

  walk(ast, (node, parent) => {
    if (node.type === 'CallExpression') {
      const method = memberPropName(node.callee);
      if (method && MESSAGE_METHODS.has(method) && node.arguments && node.arguments[0] && node.arguments[0].type === 'StringLiteral') {
        pushItem(node.arguments[0], 'message');
      }
      return;
    }

    if (node.type === 'ObjectProperty' && node.value && node.value.type === 'StringLiteral' && !node.computed) {
      const key = propKeyName(node.key);
      if (!key) return;

      if (key === 'description') {
        const sibs = (parent && parent.type === 'ObjectExpression' && parent.properties) || [];
        const hasAliases = sibs.some((p) => p && p.type === 'ObjectProperty' && propKeyName(p.key) === 'aliases');
        if (hasAliases) {
          pushItem(node.value, 'slashDesc');
          return;
        }
      }
      if (DIALOG_PROPS.has(key)) pushItem(node.value, 'uiProp');
    }
  });

  for (const it of items) {
    if (it.role === 'message') roleCounts.message++;
    else if (it.role === 'uiProp') roleCounts.uiProp++;
    else if (it.role === 'slashDesc') roleCounts.slashDesc++;
  }

  items.sort((a, b) => a.start - b.start);
  return { revision: HOST_LOCATOR_REVISION, roleCounts, items };
}

/** 纯区间替换：校验区间不重叠且原文与 expectedRaw 完全一致后，从后往前应用 */
function applyIntervalEdits(source, edits) {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    if (typeof e.start !== 'number' || typeof e.end !== 'number' || e.start > e.end || e.end > source.length) {
      throw new Error('AST 补丁区间越界或非法，已中止。');
    }
    if (i > 0 && e.start < sorted[i - 1].end) throw new Error('AST 补丁区间重叠，已中止。');
    if (source.slice(e.start, e.end) !== e.expectedRaw) {
      throw new Error('AST 补丁区间原文校验失败（缓存与基线不匹配），已中止。');
    }
  }

  let out = source;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const e = sorted[i];
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}

function buildHostEdits(rawItems, dict) {
  const map = dict || {};
  const edits = [];
  for (const it of rawItems.items || rawItems) {
    const zh = map[it.value];
    if (typeof zh !== 'string' || zh === it.value) continue;
    edits.push({ start: it.start, end: it.end, expectedRaw: it.expectedRaw, replacement: JSON.stringify(zh) });
  }
  return edits;
}

/** 带磁盘缓存的宿主定位：缓存键 = 基线 SHA-256 + 定位规则版本（与词库无关） */
function loadOrComputeHostCache(cacheDir, baselineText) {
  const hash = crypto.createHash('sha256').update(Buffer.from(baselineText, 'utf8')).digest('hex');
  if (!cacheDir) return computeHostItems(baselineText);
  const file = path.join(cacheDir, `${HOST_LOCATOR_REVISION}-${hash}.json`);
  try {
    if (fs.existsSync(file)) {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cached && cached.revision === HOST_LOCATOR_REVISION && Array.isArray(cached.items)) return cached;
    }
  } catch { /* 缓存损坏则重算 */ }

  const computed = computeHostItems(baselineText);
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(computed));
    fs.renameSync(tmp, file);
  } catch { /* 缓存写失败不影响主流程 */ }
  return computed;
}

/** 在干净宿主基线上生成 AST 汉化结果 */
function applyHostAst(cleanBaseline, dict, cacheDir) {
  const cache = loadOrComputeHostCache(cacheDir, cleanBaseline);
  const edits = buildHostEdits(cache, dict);
  return {
    text: applyIntervalEdits(cleanBaseline, edits),
    stats: { ...cache.roleCounts, applied: edits.length },
  };
}

module.exports = {
  HOST_LOCATOR_REVISION,
  computeHostItems,
  buildHostEdits,
  loadOrComputeHostCache,
  applyIntervalEdits,
  applyHostAst,
};
