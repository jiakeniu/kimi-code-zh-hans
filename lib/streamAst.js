'use strict';

/**
 * 流式修复入口 AST 定位（基线正向注入）。
 *
 * 结构识别而非参数书写顺序：
 * - 目标为 .memo(fn)（兼容标识符直调 memo(fn)）；
 * - fn 为带块级函数体的 FunctionExpression / ArrowFunctionExpression，首参为 ObjectPattern；
 * - 解构 key 同时含 content 与 enableEnrichment；
 * - 若候选 key 中已有 streaming，视为官方已内置流式修复（返回 official）；
 * - 目标要求 enableEnrichment / enableLocalImageRender 默认值为 true（!0 或 true），且无 streaming key；
 * - 唯一命中才允许注入，插入点为函数体左花括号之后（fn.body.start + 1），并从 AST 读取压缩变量名。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const parser = require('./vendor/babelParser');

const STREAM_LOCATOR_REVISION = 'stream-ast-v1';

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const k in node) {
    if (k === 'loc' || k === 'extra' || k === 'leadingComments' || k === 'trailingComments') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') walk(c, visit);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      walk(v, visit);
    }
  }
}

function propKeyName(keyNode) {
  if (!keyNode) return null;
  if (keyNode.type === 'Identifier') return keyNode.name;
  if (keyNode.type === 'StringLiteral') return keyNode.value;
  return null;
}

function localIdentName(valNode) {
  if (!valNode) return null;
  if (valNode.type === 'Identifier') return valNode.name;
  if (valNode.type === 'AssignmentPattern' && valNode.left.type === 'Identifier') return valNode.left.name;
  return null;
}

function defaultIsTrue(valNode) {
  if (!valNode || valNode.type !== 'AssignmentPattern') return false;
  const r = valNode.right;
  if (!r) return false;
  if (r.type === 'BooleanLiteral') return r.value === true;
  return r.type === 'UnaryExpression' && r.operator === '!' && r.argument && r.argument.type === 'NumericLiteral' && r.argument.value === 0;
}

function computeStreamAnchor(code) {
  const ast = parser.parse(code, { sourceType: 'unambiguous', locations: false });
  const candidates = [];

  walk(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const c = node.callee;
    const isMemo =
      (c.type === 'MemberExpression' && propKeyName(c.property) === 'memo') ||
      (c.type === 'Identifier' && c.name === 'memo');
    if (!isMemo || !node.arguments || !node.arguments[0]) return;
    const fn = node.arguments[0];
    if (fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression') return;
    if (!fn.body || fn.body.type !== 'BlockStatement') return;
    const p0 = fn.params && fn.params[0];
    if (!p0 || p0.type !== 'ObjectPattern') return;

    const map = {};
    for (const prop of p0.properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed) continue;
      const k = propKeyName(prop.key);
      if (k) map[k] = prop.value;
    }
    if (!Object.prototype.hasOwnProperty.call(map, 'content') || !Object.prototype.hasOwnProperty.call(map, 'enableEnrichment')) return;

    candidates.push({
      map,
      hasStreamingKey: Object.prototype.hasOwnProperty.call(map, 'streaming'),
      bodyOpenBrace: fn.body.start,
    });
  });

  // 官方若已有同名候选且带 streaming 参数 -> 视为已内置
  if (candidates.some((c) => c.hasStreamingKey && c.map.enableEnrichment)) {
    return { ok: false, reasonCode: 'official', message: '流式修复无需开启：当前版本已内置该功能' };
  }

  const eligible = candidates.filter((c) =>
    !c.hasStreamingKey &&
    defaultIsTrue(c.map.enableEnrichment) &&
    defaultIsTrue(c.map.enableLocalImageRender)
  );

  if (eligible.length !== 1) {
    return {
      ok: false,
      reasonCode: eligible.length === 0 ? 'noAnchor' : 'multiAnchor',
      message: '流式修复暂不可用：当前 Kimi Code 版本未适配',
    };
  }

  const target = eligible[0];
  const contentVar = localIdentName(target.map.content);
  const enrichVar = localIdentName(target.map.enableEnrichment);
  const insertIndex = target.bodyOpenBrace + 1;
  if (!contentVar || !enrichVar || code[insertIndex - 1] !== '{') {
    return { ok: false, reasonCode: 'noAnchor', message: '流式修复暂不可用：目标函数参数结构异常' };
  }

  return { ok: true, contentVar, enrichVar, insertIndex };
}

function locateStreamAnchor(code, cacheDir) {
  if (!cacheDir) return computeStreamAnchor(code);
  const hash = crypto.createHash('sha256').update(Buffer.from(code, 'utf8')).digest('hex');
  const file = path.join(cacheDir, `${STREAM_LOCATOR_REVISION}-${hash}.json`);
  try {
    if (fs.existsSync(file)) {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      // 缓存写入结构为 { revision, data }，正/负定位结果（带布尔 ok 字段）都可直接命中返回
      if (cached && cached.revision === STREAM_LOCATOR_REVISION &&
          cached.data && typeof cached.data.ok === 'boolean') {
        return cached.data;
      }
    }
  } catch { /* 缓存损坏则重算 */ }

  const data = computeStreamAnchor(code);
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify({ revision: STREAM_LOCATOR_REVISION, data }));
    fs.renameSync(tmp, file);
  } catch { /* ignore */ }
  return data;
}

module.exports = {
  STREAM_LOCATOR_REVISION,
  computeStreamAnchor,
  locateStreamAnchor,
};
