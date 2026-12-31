'use strict';

/**
 * Kimi Code webview.js 字号补丁器（基线正向生成版）。
 *
 * 原则：
 * - apply 只接受「干净官方基线」，拒绝任何已带本层补丁的文件；
 * - 官方代码默认字号从基线本身读取，不写死假设；与基线一致时不改代码字面量；
 * - 应用前探测根 CSS 锚点与 4 处代码字号锚点并核对替换命中数；
 *   结构不支持时抛 FONT_UNSUPPORTED，由上层只跳过字号层、不影响汉化与流式；
 * - 不导出任何「逆向猜测官方原值」的 normalize 函数。
 */

const DBS = '\\' + '\\';         // 文件里 CSS 选择器用的是双反斜杠（JS 字符串转义）
const OFFICIAL_CODE_PX = 11;     // 仅作 inspect 展示兜底；基线默认码值由 detectNativeCodePx 读取
const MARK_START = '/*kimi-typography:start*/';
const MARK_END = '/*kimi-typography:end*/';

const ROOT_ANCHORS = ['html,body{height:100%', 'body{font-family:var(--vscode-font-family'];

const CODE_PATTERNS = {
  inline: /(className:"bg-muted px-1 py-0\.5 rounded text-)\[\d+(?:\.\d+)?px\]"/g,
  codeBlock: /(className:"bg-muted rounded px-2 py-1 overflow-x-auto text-)\[\d+(?:\.\d+)?px\]"/g,
  hlClass: /(className:"text-)\[\d+(?:\.\d+)?px\]( bg-zinc-100 dark:bg-zinc-800)/g,
  hiStyle: /(customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:")\d+(?:\.\d+)?px(")/g,
};

function clampFloat(n, min, max, digits) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  const factor = Math.pow(10, digits || 0);
  return Math.min(max, Math.max(min, Math.round(v * factor) / factor));
}

function detectNativeCodePx(baseline) {
  const s = String(baseline);
  const m = s.match(/className:"bg-muted px-1 py-0\.5 rounded text-\[(\d+(?:\.\d+)?)px\]"/) ||
    s.match(/customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:"(\d+(?:\.\d+)?)px"/);
  return m ? Number(m[1]) : OFFICIAL_CODE_PX;
}

function countMatches(s, re) {
  return [...String(s).matchAll(new RegExp(re.source, 'g'))].length;
}

/** 在干净基线上做只读能力探测 */
function probeFont(baseline) {
  const s = String(baseline);
  let rootAnchor = null;
  let rootIndex = -1;
  for (const a of ROOT_ANCHORS) {
    const i = s.indexOf(a);
    if (i >= 0) { rootAnchor = a; rootIndex = i; break; }
  }
  const nativeCodePx = detectNativeCodePx(s);
  const counts = {};
  for (const key of Object.keys(CODE_PATTERNS)) counts[key] = countMatches(s, CODE_PATTERNS[key]);

  // 代码字号锚点缺失时仍可只用根字号（CSS 控制全局），但自定义代码字号要求 4 类代码锚点齐全
  const codeAnchorsTotal = counts.inline + counts.codeBlock + counts.hlClass + counts.hiStyle;
  const codeComplete = Object.values(counts).every((n) => n >= 1);
  return {
    ok: rootIndex >= 0,
    codeComplete,
    rootAnchor,
    rootIndex,
    nativeCodePx,
    counts,
    codeAnchorsTotal,
  };
}

function replaceCounted(s, re, replacer) {
  let count = 0;
  const out = s.replace(new RegExp(re.source, 'g'), (...args) => {
    count++;
    return replacer(...args);
  });
  return { out, count };
}

/** 读取当前磁盘文件的字号与补丁状态（供菜单/状态栏展示，不改文件） */
function inspect(content, nativeCodePx = OFFICIAL_CODE_PX) {
  const s = String(content);
  const rootMatch = s.match(/html\{font-size:(\d+(?:\.\d+)?)px\}/);
  const codeMatch = s.match(/(className:"bg-muted px-1 py-0\.5 rounded text-)\[(\d+(?:\.\d+)?)px\]"/);
  const hiMatch = s.match(
    /customStyle:\{padding:"0\.5rem",borderRadius:"0\.375rem",fontSize:"(\d+(?:\.\d+)?)px"/
  );

  const root = rootMatch ? Number(rootMatch[1]) : null;
  const code = codeMatch ? Number(codeMatch[2]) : null;
  const highlighter = hiMatch ? Number(hiMatch[1]) : null;
  const patched =
    s.includes(MARK_START) ||
    root !== null ||
    (code !== null && code !== nativeCodePx);

  return { root, code, highlighter, patched };
}

/**
 * 从干净官方基线正向生成字号补丁文本。
 * @param {string} cleanBaseline 干净官方 webview.js 原文
 * @param {{rootSize:number, codeSize:number}} options
 * @returns {{text: string, applied: boolean, nativeCodePx: number, skippedReason?: string}}
 */
function applyFromBaseline(cleanBaseline, options) {
  const base = String(cleanBaseline);
  // 只按本层注入标记判断重复叠加：官方原生默认代码字号可能不是 11px，原生 CSS 也可能含 html 规则
  if (base.includes(MARK_START)) {
    throw new Error('字号补丁拒绝在非干净基线上叠加应用。');
  }

  const rootSize = clampFloat(options && options.rootSize, 8, 48, 1);
  const codeSize = clampFloat(options && options.codeSize, 6, 48, 1);
  const probe = probeFont(base);

  if (!probe.ok) {
    const err = new Error('找不到 Kimi webview.js 的根字号 CSS 锚点，当前版本未适配字号补丁。');
    err.code = 'FONT_UNSUPPORTED';
    throw err;
  }

  // 代码字号仅在与基线默认码值不同时才替换字面量；此时要求 4 类代码锚点在基线上全部存在
  let s = base;
  if (codeSize !== probe.nativeCodePx) {
    if (!probe.codeComplete) {
      const missing = Object.entries(probe.counts).filter(([, n]) => n === 0).map(([k]) => k).join(', ');
      const err = new Error(`代码字号锚点不完整（缺失角色：${missing}），为避免代码字号只改一部分已跳过字号补丁。`);
      err.code = 'FONT_UNSUPPORTED';
      throw err;
    }
    const counts = probe.counts;
    const jobs = [
      ['inline', (p1) => `${p1}[${codeSize}px]"`],
      ['codeBlock', (p1) => `${p1}[${codeSize}px]"`],
      ['hlClass', (p1, p2) => `${p1}[${codeSize}px]${p2}`],
      ['hiStyle', (p1, p2) => `${p1}${codeSize}px${p2}`],
    ];
    let replacedTotal = 0;
    for (const [key, tpl] of jobs) {
      const expected = counts[key];
      const r = replaceCounted(s, CODE_PATTERNS[key], (...args) => {
        // args: [full, p1, (p2 or offset), ...] —— inline/codeBlock 只有 p1，hlClass/hiStyle 有 p1,p2
        return tpl(...args.slice(1, -2));
      });
      if (r.count !== expected) {
        const err = new Error(`字号代码锚点命中数校验失败（${key}：期望 ${expected}，实际 ${r.count}），已跳过字号补丁。`);
        err.code = 'FONT_UNSUPPORTED';
        throw err;
      }
      s = r.out;
      replacedTotal += r.count;
    }
    if (replacedTotal === 0) {
      const err = new Error('字号代码锚点未命中任何位置，已跳过字号补丁。');
      err.code = 'FONT_UNSUPPORTED';
      throw err;
    }
  }

  const codeRule = codeSize === probe.nativeCodePx
    ? ''
    : `.text-${DBS}[${codeSize}px${DBS}]{font-size:${codeSize}px}`;
  const block = MARK_START + `html{font-size:${rootSize}px}` + codeRule + MARK_END;
  s = s.slice(0, probe.rootIndex) + block + s.slice(probe.rootIndex);

  return { text: s, applied: true, nativeCodePx: probe.nativeCodePx };
}

module.exports = {
  applyFromBaseline,
  probeFont,
  inspect,
  detectNativeCodePx,
  clampFloat,
  OFFICIAL_CODE_PX,
  MARK_START,
  MARK_END,
};
