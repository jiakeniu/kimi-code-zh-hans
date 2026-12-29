'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 同步 VS Code 用户扩展扫描缓存里目标扩展的 manifest。
 *
 * 原因：VS Code 启动用 useCache 读扫描缓存后，会延迟重新扫描磁盘并深度比对。
 * 若 package.json 被本扩展汉化/还原而缓存未同步，校验会删除缓存、触发 onDidChangeCache，
 * 弹出官方通知「扩展在磁盘上已被修改。请重新加载窗口。」（无设置开关）。
 * 写完 package.json 后立刻同步缓存中的 manifest，即可让延迟校验一致通过。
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

/**
 * @param {string} pkgFile Kimi 的 package.json 绝对路径
 * @param {string} userDataDir VS Code user-data 目录（globalStorage 上三级）
 * @param {string} [platform] 平台标识，默认取 process.platform（便于自测）
 * @returns {number} 实际更新的缓存文件数
 */
function syncManifestCache(pkgFile, userDataDir, platform = process.platform) {
  try {
    if (!pkgFile || !userDataDir) return 0;
    const cacheRoot = path.join(userDataDir, 'CachedProfilesData');
    if (!fs.existsSync(cacheRoot)) return 0;

    const manifest = buildManifest(pkgFile);
    const targetDir = normalizeDir(path.dirname(pkgFile), platform);
    const expectedId = `${manifest.publisher}.${manifest.name}`.toLowerCase();
    let updated = 0;

    for (const prof of fs.readdirSync(cacheRoot)) {
      const profDir = path.join(cacheRoot, prof);
      let files;
      try {
        if (!fs.statSync(profDir).isDirectory()) continue;
        files = fs.readdirSync(profDir);
      } catch { continue; }

      for (const name of files) {
        if (!/^extensions\.user(\.[a-z0-9-]+)?\.cache$/i.test(name)) continue;
        const cacheFile = path.join(profDir, name);
        try {
          const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          if (!data || !Array.isArray(data.result)) continue;
          let touched = false;
          for (const item of data.result) {
            const locPath = item && item.location && item.location.path;
            if (!locPath || normalizeDir(locPath, platform) !== targetDir) continue;
            if (item.identifier && String(item.identifier.id).toLowerCase() !== expectedId) continue;
            item.manifest = JSON.parse(JSON.stringify(manifest));
            touched = true;
          }
          if (touched) {
            fs.writeFileSync(cacheFile, JSON.stringify(data), 'utf8');
            updated++;
          }
        } catch { /* 缓存被占用或损坏时跳过，不影响补丁写入 */ }
      }
    }
    return updated;
  } catch {
    return 0;
  }
}

module.exports = { syncManifestCache };
