'use strict';

/**
 * 干净官方备份库：捕获时一次性鉴定 + SHA-256 指纹锁定。
 *
 * 设计原则：
 * 1. 只在首次捕获（或迁移无指纹旧备份）时用精确的补丁特征鉴定干净状态；
 * 2. 备份写盘时同步写入 .sha256 指纹文件，之后读取只校验指纹，
 *    绝不再拿当前词库对旧备份做中文字符串猜测（官方原生中文或词库扩充都不会误伤）。
 * 3. 本模块只依赖 Node 内置模块，便于自测直接驱动生产实现。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/** 备份文件名沿用既有约定：webview-x.y.z.js / extension-x.y.z.js / package-x.y.z.json */
function backupFilePaths(backupsDir, kind, version) {
  const v = version || 'unknown';
  const name = kind === 'package' ? `package-${v}.json` : `${kind}-${v}.js`;
  const file = path.join(backupsDir, name);
  return { file, hashFile: `${file}.sha256`, name };
}

/**
 * 捕获/迁移时的一次性干净鉴定：只看本插件补丁特征，不查中文内容。
 * deps: { isFontPatched(t), isI18nPatched(t), hasStreamFix(t), restoreHost(t), isPackageLocalized(t) }
 */
function isCleanAtCapture(kind, text, deps) {
  if (kind === 'webview') {
    return !deps.isFontPatched(text) && !deps.isI18nPatched(text) && !deps.hasStreamFix(text);
  }
  if (kind === 'extension') return deps.restoreHost(text) === text;
  if (kind === 'package') return !deps.isPackageLocalized(text);
  return false;
}

/**
 * 获取带 SHA-256 指纹锁定的干净官方备份。
 * @param {object} opts
 *  - backupsDir, kind ('webview'|'extension'|'package'), version
 *  - currentRaw: 线上当前文本（仅无备份时兜底推导用）
 *  - toOfficialFallback(kind, raw): 从当前文件剥离本层得到干净候选
 *  - validate(kind, text): 语法/结构校验，不通过应抛错
 *  - deps: 传给 isCleanAtCapture 的补丁特征依赖
 */
function getLockedCleanBackup(opts) {
  const { backupsDir, kind, version, currentRaw, toOfficialFallback, validate, deps } = opts;
  const { file, hashFile, name } = backupFilePaths(backupsDir, kind, version);
  fs.mkdirSync(backupsDir, { recursive: true });

  if (fs.existsSync(file)) {
    const saved = fs.readFileSync(file, 'utf8');
    if (fs.existsSync(hashFile)) {
      const expected = fs.readFileSync(hashFile, 'utf8').trim();
      if (!expected || sha256(saved) !== expected) {
        throw new Error(`干净官方备份（${name}）与锁定指纹不一致，可能已被外部修改，已拒绝使用。`);
      }
      return saved;
    }
    // 旧版无指纹备份：仅做一次精确补丁特征鉴定 + 语法校验，然后补写指纹完成迁移
    if (!isCleanAtCapture(kind, saved, deps)) {
      throw new Error(`旧备份（${name}）含有本插件补丁，已拒绝写回并取消本次操作。`);
    }
    validate(kind, saved);
    writeFileAtomic(hashFile, sha256(saved) + '\n');
    return saved;
  }

  // 首次捕获：从当前文件推导干净候选，鉴定 + 语法校验通过后才落盘并写指纹
  const clean = toOfficialFallback(kind, currentRaw);
  if (!isCleanAtCapture(kind, clean, deps)) {
    throw new Error(`无法为 ${kind} 生成干净的官方备份，已取消写入。`);
  }
  validate(kind, clean);
  writeFileAtomic(file, clean);
  writeFileAtomic(hashFile, sha256(clean) + '\n');
  return clean;
}

/**
 * 卸载判定：只有确定读到了扩展清单且清单里已不含本扩展 ID 时才返回 true。
 * 文件缺失、解析失败或仍含本扩展时一律返回 false（宁可不还原，绝不误还原）。
 */
function isSelfRemovedFromManifest(extensionsJsonPath, selfId) {
  try {
    if (!extensionsJsonPath || !fs.existsSync(extensionsJsonPath)) return false;
    const list = JSON.parse(fs.readFileSync(extensionsJsonPath, 'utf8'));
    if (!Array.isArray(list)) return false;
    const want = String(selfId).toLowerCase();
    return !list.some(
      (it) => it && it.identifier && typeof it.identifier.id === 'string' &&
        it.identifier.id.toLowerCase() === want
    );
  } catch {
    return false;
  }
}

/**
 * 卸载时同步把已锁定的干净备份覆盖回官方三个文件（纯同步、字节级复制）。
 * 只使用能通过校验的干净备份，绝不现场推导；返回处理摘要。
 */
function restoreOfficialFromBackupsSync(opts) {
  const { backupsDir, version, targets, deps, onPackageRestored } = opts;
  // targets: [{ kind: 'webview'|'extension'|'package', file: string|null }]
  const restored = [];
  const skipped = [];

  for (const { kind, file } of targets) {
    if (!file || !fs.existsSync(file)) { skipped.push(`${kind}:目标不存在`); continue; }
    const { file: bak, hashFile, name } = backupFilePaths(backupsDir, kind, version);
    try {
      if (!fs.existsSync(bak)) { skipped.push(`${kind}:无干净备份`); continue; }
      const buf = fs.readFileSync(bak);
      if (fs.existsSync(hashFile)) {
        const expected = fs.readFileSync(hashFile, 'utf8').trim();
        if (sha256(buf) !== expected) { skipped.push(`${kind}:指纹不符`); continue; }
      } else if (!isCleanAtCapture(kind, buf.toString('utf8'), deps)) {
        skipped.push(`${kind}:旧备份非纯官方`);
        continue;
      }
      if (Buffer.compare(buf, fs.readFileSync(file)) !== 0) {
        fs.writeFileSync(file, buf);
      }
      if (kind === 'package' && typeof onPackageRestored === 'function') {
        try { onPackageRestored(file); } catch { /* 缓存同步失败不影响文件已还原 */ }
      }
      restored.push(name);
    } catch (e) {
      skipped.push(`${kind}:${e.message}`);
    }
  }
  return { restored, skipped };
}

module.exports = {
  sha256,
  backupFilePaths,
  isCleanAtCapture,
  getLockedCleanBackup,
  isSelfRemovedFromManifest,
  restoreOfficialFromBackupsSync,
};
