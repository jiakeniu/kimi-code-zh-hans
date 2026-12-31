'use strict';

/**
 * 补丁计划生成：cleanBaseline + 当前开关组合 -> 目标三文件全文。
 *
 * - 静态宿主汉化与流式入口均走 AST 定位 + 原文区间替换（可传 cacheDir 缓存定位区间）；
 * - 字号层走基线正向替换 + 命中数校验；webview 动态汉化走 DOM 运行时脚本；
 * - 不读写线上目标文件（除 node --check 需要的系统临时校验文件），
 *   供 extension.js 调度与 scripts/selftest.js 共用同一实现。
 */

const crypto = require('crypto');
const patcher = require('./patcher');
const i18n = require('./i18n');
const streamFix = require('./streamFix');
const hostAst = require('./hostAst');
const streamAst = require('./streamAst');

// 内容完全相同的输出已通过语法校验则不再重复校验（保留最近 64 个指纹）
const validatedHashes = new Set();
const validatedOrder = [];
function hashText(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}
function isValidated(text) {
  return validatedHashes.has(hashText(text));
}
function markValidated(text) {
  const h = hashText(text);
  if (validatedHashes.has(h)) return;
  validatedHashes.add(h);
  validatedOrder.push(h);
  if (validatedOrder.length > 64) validatedHashes.delete(validatedOrder.shift());
}

function buildAll(baselines, settings, options = {}) {
  const warnings = [];
  const cacheDir = options.cacheDir || null;
  const dict = options.dict || i18n.loadDict();
  let streamSkipped = false;
  let streamReasonCode = null;

  let webview = String(baselines.webview);
  if (!settings.fontDefault) {
    try {
      webview = patcher.applyFromBaseline(webview, {
        rootSize: settings.rootSize,
        codeSize: settings.codeSize,
      }).text;
    } catch (e) {
      if (e.code !== 'FONT_UNSUPPORTED') throw e;
      warnings.push(e.message);
    }
  }

  if (settings.streaming) {
    const anchor = streamAst.locateStreamAnchor(webview, cacheDir);
    if (anchor.ok) {
      webview = streamFix.applyStreamingFixAt(webview, anchor);
    } else {
      streamSkipped = true;
      streamReasonCode = anchor.reasonCode || 'unsupported';
      warnings.push(anchor.message);
    }
  }

  if (settings.chinese) webview = i18n.applyWebview(webview, dict);
  if (!isValidated(webview)) {
    i18n.assertValidScript(webview, 'webview.js');
    markValidated(webview);
  }

  const extension = settings.chinese
    ? hostAst.applyHostAst(baselines.extension, dict, cacheDir).text
    : baselines.extension;
  if (settings.chinese && !isValidated(extension)) {
    i18n.assertValidModule(extension, 'extension.js');
    markValidated(extension);
  }

  const pkg = settings.chinese ? i18n.applyPackageJson(baselines.package, dict) : baselines.package;
  JSON.parse(pkg);

  return { webview, extension, package: pkg, warnings, streamSkipped, streamReasonCode };
}

module.exports = { buildAll };
