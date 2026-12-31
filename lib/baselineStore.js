'use strict';

/**
 * 可信官方基线库（取代旧 backupStore.js）。
 *
 * 铁律：
 * 1. 基线只来自两条路：
 *    a) 本地文件经「无本插件补丁特征」鉴定通过后，逐字节原样捕获（绝不先跑逆向剥离）；
 *    b) 官方 VSIX（严格匹配 version + targetPlatform）提取的原文。
 *    严禁用「从已打补丁文件反向翻译/剥离」的结果制造基线。
 * 2. SHA-256 只证明文件落盘后未被篡改。旧版本留下的带指纹备份一律先标 legacy-unverified，
 *    经官方 VSIX 或内置已知官方哈希核验后才升级为 verified。
 * 3. 元数据记录 verified / source / sha256，卸载等应急恢复也只读有 .sha256 一致性校验的基线文件。
 */

const fs = require('fs');
const path = require('path');
const officialVsix = require('./officialVsix');
const txn = require('./transaction');

// 跨机器一致的内置官方哈希（仅 JS 文件；package.json 因安装器写入 installedTimestamp 不可跨机哈希）
const KNOWN_OFFICIAL = {
  '0.11.5:win32-x64': {
    webview: 'e75b3759d48b4158b34db07a906deb459358a58289442e0ac87f05194d0cc7e5',
    extension: 'e748c69562ec1d53b254e2ad366a444f0cb37154eaa8aaa5b41eaf8de70f0f12',
  },
};

function backupFilePaths(backupsDir, kind, version) {
  const v = version || 'unknown';
  const name = kind === 'package' ? `package-${v}.json` : `${kind}-${v}.js`;
  const file = path.join(backupsDir, name);
  return { file, hashFile: `${file}.sha256`, name };
}

function metaFilePath(backupsDir) {
  return path.join(backupsDir, 'baseline-meta.json');
}

function readMeta(backupsDir) {
  try {
    const file = metaFilePath(backupsDir);
    if (fs.existsSync(file)) {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (obj && obj.entries && typeof obj.entries === 'object') return obj;
    }
  } catch { /* ignore */ }
  return { version: 1, entries: {} };
}

function writeMeta(backupsDir, meta) {
  txn.atomicWriteSync(metaFilePath(backupsDir), JSON.stringify(meta, null, 2) + '\n');
}

function getKindMeta(backupsDir, kind, version) {
  const meta = readMeta(backupsDir);
  return (meta.entries[version] && meta.entries[version][kind]) || null;
}

function setKindMeta(backupsDir, kind, version, entry) {
  const meta = readMeta(backupsDir);
  if (!meta.entries[version]) meta.entries[version] = {};
  meta.entries[version][kind] = { ...entry, updatedAt: new Date().toISOString() };
  writeMeta(backupsDir, meta);
  return meta.entries[version][kind];
}

/** 读取基线文件并核对 .sha256 侧车指纹；不一致视为不可用 */
function readBaseline(backupsDir, kind, version) {
  const { file, hashFile } = backupFilePaths(backupsDir, kind, version);
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  const sha = txn.sha256(buf);
  if (fs.existsSync(hashFile)) {
    const expected = fs.readFileSync(hashFile, 'utf8').trim();
    if (expected && expected !== sha) return null;
  }
  const m = getKindMeta(backupsDir, kind, version);
  return {
    text: buf.toString('utf8'),
    sha256: sha,
    verified: m ? m.verified === true && m.sha256 === sha : false,
    source: m && m.sha256 === sha ? m.source : 'legacy-unverified',
  };
}

function writeBaselineFiles(backupsDir, kind, version, text) {
  const { file, hashFile } = backupFilePaths(backupsDir, kind, version);
  const buf = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
  const sha = txn.sha256(buf);
  txn.atomicWriteSync(file, buf);
  txn.atomicWriteSync(hashFile, sha + '\n');
  return { sha256: sha, text: buf.toString('utf8') };
}

/**
 * 本地原样捕获：只做只读鉴定，通过后才逐字节写入，绝不修改文本。
 * 若内置已知官方哈希存在但不匹配，说明文件并非该版本官方构建，直接拒绝捕获。
 */
function tryCaptureLocal(opts) {
  const { backupsDir, kind, version, platform, currentText, deps, validate } = opts;

  const existingMeta = getKindMeta(backupsDir, kind, version);
  const existing = readBaseline(backupsDir, kind, version);
  if (existing && existing.verified && existingMeta) {
    return { ok: true, reused: true, baseline: existing };
  }

  try { validate(kind, currentText); } catch { return null; }
  if (!isCleanForLocalCapture(kind, currentText, deps)) return null;

  const buf = Buffer.from(currentText, 'utf8');
  const sha = txn.sha256(buf);
  const knownSha = (KNOWN_OFFICIAL[`${version}:${platform}`] || {})[kind];
  if (knownSha && sha !== knownSha) return null;

  const saved = writeBaselineFiles(backupsDir, kind, version, buf);
  const source = knownSha ? 'known-hash' : 'local-capture';
  const entry = setKindMeta(backupsDir, kind, version, { sha256: sha, verified: true, source });
  return {
    ok: true,
    reused: false,
    baseline: { text: saved.text, sha256: sha, verified: entry.verified, source },
  };
}

function isCleanForLocalCapture(kind, text, deps) {
  if (kind === 'webview') {
    return !deps.isFontPatched(text) && !deps.isI18nPatched(text) && !deps.hasStreamFix(text);
  }
  if (kind === 'extension') return !deps.hasHostTranslations(text);
  if (kind === 'package') return !deps.isPackageLocalized(text);
  return false;
}

/** 把已有但未登记的旧备份标为 legacy-unverified；若命中内置官方哈希则直接升级 */
function markLegacyIfNeeded(backupsDir, kind, version, platform) {
  const existingMeta = getKindMeta(backupsDir, kind, version);
  const b = readBaseline(backupsDir, kind, version);
  if (!b) return existingMeta;

  const knownSha = (KNOWN_OFFICIAL[`${version}:${platform}`] || {})[kind];
  const matchesKnown = knownSha && knownSha === b.sha256;

  if (existingMeta && existingMeta.sha256 === b.sha256) {
    if (!existingMeta.verified && matchesKnown) {
      return setKindMeta(backupsDir, kind, version, { sha256: b.sha256, verified: true, source: 'known-hash' });
    }
    return existingMeta;
  }

  return setKindMeta(backupsDir, kind, version, {
    sha256: b.sha256,
    verified: Boolean(matchesKnown),
    source: matchesKnown ? 'known-hash' : 'legacy-unverified',
  });
}

function officialTextForKind(kind, officialFiles, referencePkgText) {
  if (kind === 'package') {
    return officialVsix.toInstalledPackageBaseline(officialFiles.package, referencePkgText);
  }
  return officialFiles[kind];
}

/**
 * 用官方 VSIX 原文写回基线（版本与平台已由 officialVsix 严格核对）。
 * 调用方若需与线上补丁写入保持同一事务互斥，传入 lockFile 即可复用同一把锁。
 */
async function fetchAndStoreOfficialBaselines(opts) {
  const { backupsDir, lockFile, version, referencePkgText } = opts;
  const platform = opts.platform || officialVsix.currentPlatformTag();
  const fetchImpl = opts.fetchImpl || officialVsix.fetchOfficialFiles;
  const kinds = opts.kinds || ['webview', 'extension', 'package'];

  const official = await fetchImpl({
    version,
    platform,
    cacheDir: path.join(backupsDir, 'vsix-cache'),
    proxyUrl: opts.proxyUrl,
  });
  if (official.version !== version || String(official.platform).toLowerCase() !== String(platform).toLowerCase()) {
    throw new Error('官方安装包版本或平台与目标不匹配，已拒绝写入基线。');
  }

  const lock = lockFile ? await txn.acquireLock(lockFile, { timeoutMs: 20000 }) : { release: () => {} };
  try {
    const changedKinds = [];
    const baselines = {};
    for (const kind of kinds) {
      const text = officialTextForKind(kind, official.files, referencePkgText);
      if (kind === 'package') JSON.parse(text);
      else if (typeof opts.validate === 'function') opts.validate(kind, text);

      const prev = readBaseline(backupsDir, kind, version);
      const saved = writeBaselineFiles(backupsDir, kind, version, text);
      if (!prev || prev.text !== text) changedKinds.push(kind);
      const entry = setKindMeta(backupsDir, kind, version, { sha256: saved.sha256, verified: true, source: 'official-vsix' });
      baselines[kind] = { text: saved.text, sha256: saved.sha256, verified: entry.verified, source: entry.source };
    }
    return { changedKinds, baselines, platform };
  } finally {
    lock.release();
  }
}

/** 只检查当前版本三份基线是否都已 verified 可读 */
function verifiedBaselinesStatus(backupsDir, kinds, version, platform) {
  for (const kind of kinds) {
    markLegacyIfNeeded(backupsDir, kind, version, platform);
  }
  const out = {};
  let allOk = true;
  for (const kind of kinds) {
    const b = readBaseline(backupsDir, kind, version);
    out[kind] = b && b.verified ? b : null;
    if (!b || !b.verified) allOk = false;
  }
  return { allOk, baselines: out };
}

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
 * 卸载时的基线写回（纯同步、走同一事务与写锁、不联网）。
 * 卸载属于用户明确要求移除本插件痕迹，允许覆盖非基线哈希的线上文件（allowUnknownHashes）。
 */
function restoreOfficialFromBackupsSync(opts) {
  const { backupsDir, lockFile, stateFile, version, targets, onPackageRestored } = opts;
  const baseHashes = {};
  const writeTargets = [];
  const preSkipped = [];

  for (const { kind, file } of targets) {
    if (!file || !fs.existsSync(file)) { preSkipped.push(`${kind}:目标不存在`); continue; }
    const b = readBaseline(backupsDir, kind, version);
    if (!b) { preSkipped.push(`${kind}:无可用基线备份`); continue; }
    baseHashes[kind] = b.sha256;
    writeTargets.push({ kind, file, content: b.text });
  }

  if (writeTargets.length === 0) {
    return { restored: [], skipped: preSkipped, ok: false };
  }

  try {
    const res = txn.transactSync({
      lockFile,
      stateFile,
      lockOpts: { timeoutMs: 3500, staleMs: 60000 },
      targets: writeTargets,
      baselineHashes: baseHashes,
      allowUnknownHashes: true,
      onAfterWrite: (written) => {
        for (const w of written) {
          if (w.kind === 'package' && typeof onPackageRestored === 'function') {
            try { onPackageRestored(w.file); } catch { /* ignore */ }
          }
        }
      },
    });
    return {
      ok: true,
      restored: writeTargets.map((t) => path.basename(backupFilePaths(backupsDir, t.kind, version).file)),
      writtenKinds: res.written,
      skipped: preSkipped,
    };
  } catch (e) {
    return { ok: false, restored: [], skipped: [...preSkipped, `事务失败:${e.message}`], rolledBack: Boolean(e.rolledBack) };
  }
}

module.exports = {
  KNOWN_OFFICIAL,
  backupFilePaths,
  readMeta,
  writeMeta,
  getKindMeta,
  setKindMeta,
  readBaseline,
  writeBaselineFiles,
  isCleanForLocalCapture,
  tryCaptureLocal,
  markLegacyIfNeeded,
  fetchAndStoreOfficialBaselines,
  verifiedBaselinesStatus,
  isSelfRemovedFromManifest,
  restoreOfficialFromBackupsSync,
};
