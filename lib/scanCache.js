'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { atomicWriteSync: defaultAtomicWriteSync, acquireLock, acquireLockSync } = require('./transaction');

/**
 * 同步 VS Code 用户扩展扫描缓存里目标扩展的 manifest。
 *
 * 原因：VS Code 启动用 useCache 读扫描缓存后，会延迟重新扫描磁盘并深度比对。
 * 若 package.json 被本扩展汉化/还原而缓存未同步，校验会删除缓存、触发 onDidChangeCache，
 * 弹出官方通知「扩展在磁盘上已被修改。请重新加载窗口。」（无设置开关）。
 *
 * 保护原则：
 * - 只改用户语言缓存中 identifier + location 均匹配目标扩展的 manifest；
 * - manifest 已深比较一致时不写盘；写入走同目录临时文件 + 原子替换；
 * - 单文件失败不影响其他配置档；任何失败只进入结构化报告，绝不上抛。
 */

function normalizeDir(p, platform) {
  let s = String(p || '').replace(/\\/g, '/');
  if (platform === 'win32') {
    s = s.replace(/^\/([A-Za-z]:)/, '$1').toLowerCase();
  }
  return s.replace(/\/+$/, '');
}

function buildManifest(pkgFile) {
  const manifest = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  if (!manifest.publisher) manifest.publisher = 'undefined_publisher';
  delete manifest.__metadata;
  if (manifest.enabledApiProposals) {
    manifest.originalEnabledApiProposals = manifest.enabledApiProposals;
    manifest.enabledApiProposals = manifest.enabledApiProposals.map((s) => String(s).split('@')[0]);
  }
  return manifest;
}

function errorEntry(file, stage, e) {
  return {
    file: file || null,
    stage,
    code: e && e.code ? String(e.code) : null,
    message: String((e && e.message) || e),
  };
}

/**
 * @param {string} pkgFile Kimi 的 package.json 绝对路径
 * @param {string} userDataDir VS Code user-data 目录（globalStorage 上三级）
 * @param {string} [platform] 平台标识，默认取 process.platform（便于自测）
 * @param {{ atomicWriteSync?: Function }} [deps] 可选测试故障注入依赖
 */
function syncManifestCache(pkgFile, userDataDir, platform = process.platform, deps = {}) {
  const atomicWrite = (deps && deps.atomicWriteSync) || defaultAtomicWriteSync;
  const report = {
    cacheRootExists: false,
    candidateFiles: 0,
    matchedFiles: 0,
    updatedFiles: 0,
    unchangedFiles: 0,
    skipped: [],
    errors: [],
  };

  if (!pkgFile || !userDataDir) {
    report.skipped.push({ file: null, reason: 'invalid-arguments' });
    return report;
  }

  let manifest;
  try {
    manifest = buildManifest(pkgFile);
  } catch (e) {
    report.skipped.push({ file: pkgFile, reason: 'manifest-unreadable' });
    report.errors.push(errorEntry(pkgFile, 'read-manifest', e));
    return report;
  }

  const cacheRoot = path.join(userDataDir, 'CachedProfilesData');
  try {
    report.cacheRootExists = fs.existsSync(cacheRoot);
  } catch (e) {
    report.skipped.push({ file: cacheRoot, reason: 'cache-root-unreadable' });
    report.errors.push(errorEntry(cacheRoot, 'stat-cache-root', e));
    return report;
  }
  if (!report.cacheRootExists) {
    report.skipped.push({ file: cacheRoot, reason: 'cache-root-missing' });
    return report;
  }

  let profiles;
  try {
    profiles = fs.readdirSync(cacheRoot);
  } catch (e) {
    report.skipped.push({ file: cacheRoot, reason: 'cache-root-unreadable' });
    report.errors.push(errorEntry(cacheRoot, 'read-cache-root', e));
    return report;
  }

  const targetDir = normalizeDir(path.dirname(pkgFile), platform);
  const expectedId = `${manifest.publisher}.${manifest.name}`.toLowerCase();

  for (const prof of profiles) {
    const profDir = path.join(cacheRoot, prof);
    let files;
    try {
      if (!fs.statSync(profDir).isDirectory()) continue;
      files = fs.readdirSync(profDir);
    } catch { continue; }

    for (const name of files) {
      if (!/^extensions\.user(\.[a-z0-9-]+)?\.cache$/i.test(name)) continue;
      const cacheFile = path.join(profDir, name);
      report.candidateFiles++;

      let data;
      try {
        data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      } catch (e) {
        // 文件读取失败与 JSON 语法损坏都归入可读性跳过；I/O 失败另记 errors 便于诊断
        if (e instanceof SyntaxError) {
          report.skipped.push({ file: cacheFile, reason: 'invalid-json' });
        } else {
          report.skipped.push({ file: cacheFile, reason: 'read-failed' });
          report.errors.push(errorEntry(cacheFile, 'read-cache', e));
        }
        continue;
      }
      if (!data || !Array.isArray(data.result)) {
        report.skipped.push({ file: cacheFile, reason: 'invalid-structure' });
        continue;
      }

      let fileMatched = false;
      let fileChanged = false;
      for (const item of data.result) {
        const locPath = item && item.location && (item.location.path || item.location.fsPath);
        if (!locPath || normalizeDir(locPath, platform) !== targetDir) continue;
        if (!item.identifier || String(item.identifier.id).toLowerCase() !== expectedId) continue;
        fileMatched = true;
        if (!isDeepStrictEqual(item.manifest, manifest)) {
          item.manifest = JSON.parse(JSON.stringify(manifest));
          fileChanged = true;
        }
      }

      if (!fileMatched) continue;
      report.matchedFiles++;

      if (!fileChanged) {
        report.unchangedFiles++;
        continue;
      }

      try {
        atomicWrite(cacheFile, JSON.stringify(data));
        report.updatedFiles++;
      } catch (e) {
        report.skipped.push({ file: cacheFile, reason: 'write-failed' });
        report.errors.push(errorEntry(cacheFile, 'write-cache', e));
      }
    }
  }
  return report;
}

const CACHE_LOCK_OPTS = { timeoutMs: 3500, staleMs: 60000 };

// 仅供「当前未持有事务写锁」的调用方使用；事务 onAfterWrite 内不得调用，避免重复取锁自死锁
async function withCacheLock(lockFile, fn, lockOpts = CACHE_LOCK_OPTS) {
  const lock = await acquireLock(lockFile, lockOpts);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

function withCacheLockSync(lockFile, fn, lockOpts = CACHE_LOCK_OPTS) {
  const lock = acquireLockSync(lockFile, lockOpts);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

module.exports = { syncManifestCache, withCacheLock, withCacheLockSync, CACHE_LOCK_OPTS };
