'use strict';

/**
 * Kimi Code 字号换算。
 *
 * 用户设置的是“正文实际显示字号”（displayPx），
 * Kimi 的消息正文使用 text-xs = 0.795rem，
 * 而 rem 相对于 <html> 的根字号，所以：
 *
 *   displayPx = rootPx × 0.795
 *   rootPx    = displayPx ÷ 0.795
 */

const BODY_TEXT_REM = 0.795;
const BODY_MIN_PX = 8;
const BODY_MAX_PX = 38;
const CODE_MIN_PX = 6;
const CODE_MAX_PX = 48;

function round1(n) {
  return Math.round(n * 10) / 10;
}

/** 把用户输入/设置值规整到合法范围，保留 1 位小数 */
function clampDisplayPx(px) {
  const n = Number(px);
  const value = Number.isFinite(n) ? n : 17.5;
  return round1(Math.min(BODY_MAX_PX, Math.max(BODY_MIN_PX, value)));
}

/** 正文实际显示字号 → html 根字号（CSS 写入值，保留 1 位小数） */
function displayToRoot(displayPx) {
  return round1(clampDisplayPx(displayPx) / BODY_TEXT_REM);
}

/** html 根字号 → 正文实际显示字号 */
function rootToDisplay(rootPx) {
  const n = Number(rootPx);
  if (!Number.isFinite(n)) return null;
  return round1(n * BODY_TEXT_REM);
}

/** 代码默认字号 = 正文实际字号 × 0.9（保留 1 位小数） */
function defaultCodePx(displayPx) {
  return Math.max(CODE_MIN_PX, round1(clampDisplayPx(displayPx) * 0.9));
}

module.exports = {
  BODY_TEXT_REM,
  BODY_MIN_PX,
  BODY_MAX_PX,
  CODE_MIN_PX,
  CODE_MAX_PX,
  clampDisplayPx,
  displayToRoot,
  rootToDisplay,
  defaultCodePx,
  round1,
};
