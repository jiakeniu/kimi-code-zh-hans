'use strict';

/**
 * 流式修复：移植 PR #5927 的 streamSafeMarkdown 为自包含纯 JS 函数。
 *
 * 流式进行中（enableEnrichment === false）在 Markdown 组件入口把未闭合的
 * 第一个内联定界符（$ 公式、` 行内代码、* / _ 强调）之后的尾巴截掉，已闭合
 * 部分照常渲染；空行重置强调栈；代码围栏行掩码跳过，不误判围栏内的 $ / *。
 *
 * 只在 Markdown 组件入口插 1 对标记块，不动字号层、i18n 层与调用处。
 */

// 注意：该函数体必须完全自包含（不引用外部变量），会通过 .toString() 注入 webview.js
function streamSafeMarkdown(source) {
  const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

  function maskFencedLines(text) {
    const lines = text.split('\n');
    const prose = [];
    let openChar = '';
    let openLen = 0;
    for (const line of lines) {
      const match = FENCE_LINE.exec(line);
      if (openChar === '') {
        if (match !== null && !(match[2][0] === '`' && match[3].includes('`'))) {
          openChar = match[2][0];
          openLen = match[2].length;
          prose.push(' '.repeat(line.length));
        } else {
          prose.push(line);
        }
      } else {
        prose.push(' '.repeat(line.length));
        if (match !== null && match[2][0] === openChar && match[2].length >= openLen && match[3].trim() === '') {
          openChar = '';
          openLen = 0;
        }
      }
    }
    return prose.join('\n');
  }

  function isBlankLineAfter(text, index) {
    const next = text.indexOf('\n', index + 1);
    return text.slice(index + 1, next === -1 ? text.length : next).trim() === '';
  }

  function findMathClose(text, fromIndex, runLen) {
    const n = text.length;
    let k = fromIndex;
    while (k < n) {
      if (text[k] === '$') {
        let l = k;
        while (l < n && text[l] === '$') l += 1;
        if (l - k === runLen && k > fromIndex) return k;
        k = l;
      } else {
        k += 1;
      }
    }
    return -1;
  }

  function firstUnclosedInline(text) {
    const stack = [];
    let i = 0;
    const n = text.length;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n') {
        if (isBlankLineAfter(text, i)) stack.length = 0;
        i += 1;
        continue;
      }
      if (ch === '`') {
        let runEnd = i;
        while (runEnd < n && text[runEnd] === '`') runEnd += 1;
        const runLen = runEnd - i;
        let close = -1;
        let k = runEnd;
        while (k < n) {
          if (text[k] === '`') {
            let l = k;
            while (l < n && text[l] === '`') l += 1;
            if (l - k === runLen) { close = l; break; }
            k = l;
          } else {
            k += 1;
          }
        }
        if (close === -1) return i;
        i = close;
        continue;
      }
      if (ch === '$') {
        let runEnd = i;
        while (runEnd < n && text[runEnd] === '$') runEnd += 1;
        const runLen = runEnd - i;
        if (runEnd >= n || /\s/u.test(text[runEnd])) {
          i = runEnd;
          continue;
        }
        const close = findMathClose(text, runEnd, runLen);
        if (close !== -1) {
          i = close + runLen;
          continue;
        }
        return i;
      }
      if (ch === '*' || ch === '_') {
        let runEnd = i;
        while (runEnd < n && text[runEnd] === ch) runEnd += 1;
        const before = i > 0 ? text[i - 1] : ' ';
        const after = runEnd < n ? text[runEnd] : ' ';
        const beforeSpace = /\s/u.test(before);
        const afterSpace = /\s/u.test(after);
        const beforePunct = /[\p{P}\p{S}]/u.test(before);
        const afterPunct = /[\p{P}\p{S}]/u.test(after);
        const leftFlanking = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
        const rightFlanking = !beforeSpace && (!beforePunct || afterSpace || afterPunct);
        let canOpen;
        let canClose;
        if (ch === '_') {
          canOpen = leftFlanking && (!rightFlanking || beforePunct);
          canClose = rightFlanking && (!leftFlanking || afterPunct);
        } else {
          canOpen = leftFlanking;
          canClose = rightFlanking;
        }
        let runLen = runEnd - i;
        let closed = false;
        if (canClose) {
          for (let s = stack.length - 1; s >= 0; s -= 1) {
            const entry = stack[s];
            if (entry.char === ch) {
              const consumed = Math.min(runLen, entry.len);
              entry.len -= consumed;
              runLen -= consumed;
              if (entry.len === 0) stack.splice(s, 1);
              if (runLen === 0) { closed = true; break; }
            }
          }
        }
        if (!closed && runLen > 0) {
          const atTail = runEnd >= n;
          const tailCanOpen = atTail && !beforeSpace && (ch === '*' || !/[\p{L}\p{N}]/u.test(before));
          if (canOpen || tailCanOpen) stack.push({ index: i, char: ch, len: runLen });
        }
        i = runEnd;
        continue;
      }
      i += 1;
    }
    return stack.length === 0 ? -1 : stack[0].index;
  }

  if (typeof source !== 'string') return source;
  const prose = maskFencedLines(source);
  const inline = firstUnclosedInline(prose);
  return inline === -1 ? source : source.slice(0, inline);
}

const MARK_START = '/*kimi-stream-fix:start*/';
const MARK_END = '/*kimi-stream-fix:end*/';

// Markdown 组件参数解构锚点（0.11.4 实测全文件恰好 1 处命中）
const MD_ANCHOR_RE = /\w+\s*=\s*\w+\.memo\(function\(\{content:([A-Za-z_$][\w$]*),className:([A-Za-z_$][\w$]*),enableEnrichment:([A-Za-z_$][\w$]*)=!0,enableLocalImageRender:([A-Za-z_$][\w$]*)=!0\}\)\{/g;

function countAnchor(code) {
  return [...String(code).matchAll(new RegExp(MD_ANCHOR_RE.source, 'g'))].length;
}

function hasStreamingFix(code) {
  return String(code).includes(MARK_START);
}

/** 只剥离本模块标记块，逐字节还原原函数开头，不碰字号与汉化层 */
function stripStreamingFix(code) {
  return String(code).replace(/\/\*kimi-stream-fix:start\*\/[\s\S]*?\/\*kimi-stream-fix:end\*\//g, '');
}

/** 开启前检查：官方是否已改结构或内置修复、锚点是否唯一可用 */
function checkStreaming(code) {
  const clean = stripStreamingFix(code);
  const count = countAnchor(clean);
  if (count === 1) return { ok: true };
  if (/enableEnrichment:[A-Za-z_$][\w$]*=!0,enableLocalImageRender:[A-Za-z_$][\w$]*=!0,streaming:/.test(clean)) {
    return { ok: false, reasonCode: 'official', message: '流式修复无需开启：当前版本已内置该功能' };
  }
  return {
    ok: false,
    reasonCode: count === 0 ? 'noAnchor' : 'multiAnchor',
    message: '流式修复暂不可用：当前 Kimi Code 版本未适配',
  };
}

/** 幂等注入：先剥离旧块再在唯一 Markdown 组件函数体开头插入自包含 helper 与 content 转换 */
function applyStreamingFix(code) {
  const base = stripStreamingFix(code);
  const check = checkStreaming(base);
  if (!check.ok) throw new Error(check.message);

  const re = new RegExp(MD_ANCHOR_RE.source, 'g');
  const m = re.exec(base);
  const contentVar = m[1];
  const enrichVar = m[3];
  const fnSrc = streamSafeMarkdown.toString().replace(/^function\s+[\w$]+/, 'function __kimiStreamSafeImpl');
  const block =
    MARK_START +
    'const __kimiStreamSafe=' + fnSrc + ';' +
    contentVar + '=' + enrichVar + '?' + contentVar + ':__kimiStreamSafe(' + contentVar + ');' +
    MARK_END;

  const end = re.lastIndex;
  return base.slice(0, end) + block + base.slice(end);
}

module.exports = {
  MARK_START,
  streamSafeMarkdown,
  stripStreamingFix,
  hasStreamingFix,
  checkStreaming,
  applyStreamingFix,
};
