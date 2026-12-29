'use strict';

/**
 * Kimi Code webview.js 补丁器。
 *
 * Kimi Code 的聊天界面是 dist/webview.js 里内联的 CSS + React 代码。
 * 本模块只做纯字符串处理，不读写文件，方便单测。
 *
 * 注入的 CSS 用 /*kimi-typography:start* / ... /*kimi-typography:end* / 包起来，
 * 恢复官方字号时整块删除即可。
 */

const BS = '\\';                 // 一个反斜杠字符
const DBS = BS + BS;             // 文件里的 CSS 选择器用的是双反斜杠（JS 字符串转义）
const OFFICIAL_CODE_PX = 11;     // Kimi Code 0.8.4 官方代码字号
const MARK_START = '/*kimi-typography:start*/';
const MARK_END = '/*kimi-typography:end*/';

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** 保留指定小数位的范围限制（根字号可能带小数，例如 22.01） */
function clampFloat(n, min, max, digits) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  const factor = Math.pow(10, digits || 0);
  return Math.min(max, Math.max(min, Math.round(v * factor) / factor));
}

/** 删除本扩展注入的标记块 */
function removeMarkerBlock(s) {
  return s.replace(/\/\*kimi-typography:start\*\/[\s\S]*?\/\*kimi-typography:end\*\//g, '');
}

/** 删除 html 根字号规则（包括手工改过的） */
function removeRootRule(s) {
  return s.replace(/html\{font-size:\d+(?:\.\d+)?px\}/g, '');
}

/** 删除注入的代码字号 CSS 规则（只删 >= 12px 的，保留官方 9/10/11px） */
function removeInjectedCodeRule(s) {
  return s.replace(
    /\.text-\\+\[(\d+(?:\.\d+)?)px\\+\]\{font-size:(\d+(?:\.\d+)?)px\}/g,
    (m, selectorSize, fontSize) =>
      Number(selectorSize) === Number(fontSize) && Number(selectorSize) >= 12 ? '' : m
  );
}

/** 把三处代码类名和语法高亮器的字号恢复成官方 11px */
function restoreCodeSizes(s) {
  s = s.replace(
    /(className:"bg-muted px-1 py-0\.5 rounded text-)\[\d+(?:\.\d+)?px\]"/g,
    `$1[${OFFICIAL_CODE_PX}px]"`
  );
  s = s.replace(
    /(className:"bg-muted rounded px-2 py-1 overflow-x-auto text-)\[\d+(?:\.\d+)?px\]"/g,
    `$1[${OFFICIAL_CODE_PX}px]"`
  );
  s = s.replace(
    /(className:"text-)\[\d+(?:\.\d+)?px\]( bg-zinc-100 dark:bg-zinc-800)/g,
    `$1[${OFFICIAL_CODE_PX}px]$2`
  );
  s = s.replace(
    /(customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:")\d+(?:\.\d+)?px(")/g,
    `$1${OFFICIAL_CODE_PX}px$2`
  );
  return s;
}

/** 去掉所有补丁，得到官方状态的文本（以 Kimi 0.8.4 的 11px 为准） */
function normalize(content) {
  let s = String(content);
  s = removeMarkerBlock(s);
  s = removeRootRule(s);
  s = removeInjectedCodeRule(s);
  s = restoreCodeSizes(s);
  return s;
}

/** 读取当前字号与补丁状态 */
function inspect(content) {
  const s = String(content);
  const rootMatch = s.match(/html\{font-size:(\d+(?:\.\d+)?)px\}/);
  const codeMatch = s.match(
    /(className:"bg-muted px-1 py-0\.5 rounded text-)\[(\d+(?:\.\d+)?)px\]"/
  );
  const hiMatch = s.match(
    /customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:"(\d+(?:\.\d+)?)px"/
  );

  const root = rootMatch ? Number(rootMatch[1]) : null;
  const code = codeMatch ? Number(codeMatch[2]) : null;
  const highlighter = hiMatch ? Number(hiMatch[1]) : null;
  const patched =
    s.includes(MARK_START) ||
    root !== null ||
    (code !== null && code !== OFFICIAL_CODE_PX);

  return { root, code, highlighter, patched };
}

/**
 * 应用字号补丁。
 * @param {string} content 原始 webview.js 文本
 * @param {{rootSize:number, codeSize:number}} options rootSize 是 html 根字号
 */
function apply(content, options) {
  const rootSize = clampFloat(options && options.rootSize, 8, 48, 1);
  const codeSize = clampFloat(options && options.codeSize, 6, 48, 1);
  let s = normalize(content);

  const codeRule =
    codeSize === OFFICIAL_CODE_PX
      ? ''
      : `.text-${DBS}[${codeSize}px${DBS}]{font-size:${codeSize}px}`;
  const block =
    MARK_START + `html{font-size:${rootSize}px}` + codeRule + MARK_END;

  // 锚点：Kimi 0.8.x 的两处稳定 CSS。取先找到的那个。
  const anchors = ['html,body{height:100%', 'body{font-family:var(--vscode-font-family'];
  let index = -1;
  for (const anchor of anchors) {
    index = s.indexOf(anchor);
    if (index >= 0) break;
  }
  if (index < 0) {
    throw new Error(
      '找不到 Kimi webview.js 的 CSS 锚点，可能 Kimi Code 版本不兼容。'
    );
  }
  s = s.slice(0, index) + block + s.slice(index);

  // 行内代码
  s = s.replace(
    /(className:"bg-muted px-1 py-0\.5 rounded text-)\[\d+(?:\.\d+)?px\]"/g,
    `$1[${codeSize}px]"`
  );
  // 普通代码块
  s = s.replace(
    /(className:"bg-muted rounded px-2 py-1 overflow-x-auto text-)\[\d+(?:\.\d+)?px\]"/g,
    `$1[${codeSize}px]"`
  );
  // 带语法高亮的代码块
  s = s.replace(
    /(className:"text-)\[\d+(?:\.\d+)?px\]( bg-zinc-100 dark:bg-zinc-800)/g,
    `$1[${codeSize}px]$2`
  );
  // 语法高亮器内联字号
  s = s.replace(
    /(customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:")\d+(?:\.\d+)?px(")/g,
    `$1${codeSize}px$2`
  );

  return s;
}

module.exports = {
  apply,
  normalize,
  inspect,
  clamp,
  clampFloat,
  OFFICIAL_CODE_PX,
  MARK_START,
  MARK_END,
};
