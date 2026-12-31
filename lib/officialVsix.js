'use strict';

/**
 * 官方 VSIX 获取与原文提取（纯 Node 内置模块，零外部依赖）。
 *
 * 只用于可信官方基线的兜底恢复与旧备份核验：
 * - 下载地址强制匹配 publisher/extension/version 与 targetPlatform；
 * - 解压后核对 package.json version 与 .vsixmanifest TargetPlatform，不匹配直接拒绝；
 * - 自带纯 Node zip 读取器（支持 store / deflate），不依赖系统解压工具；
 * - 下载结果按 <platform>/<version>.vsix 缓存在本地，重复核验不重复联网。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');

const PUBLISHER = 'moonshot-ai';
const EXT_NAME = 'kimi-code';
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const PLATFORM_RE = /^[a-z0-9]+-[a-z0-9_]+$/i;

function currentPlatformTag() {
  return `${process.platform}-${process.arch}`;
}

function vsixUrl(version, platform) {
  return (
    `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/${PUBLISHER}` +
    `/vsextensions/${EXT_NAME}/${encodeURIComponent(version)}/vspackage` +
    `?targetPlatform=${encodeURIComponent(platform)}`
  );
}

function defaultProxyUrl() {
  return process.env.HTTPS_PROXY || process.env.https_proxy || null;
}

/** 支持直连或 HTTP CONNECT 代理的 GET，跟随重定向，返回完整响应 Buffer */
function httpGetBuffer(urlStr, opts = {}, redirects = 0) {
  const timeoutMs = opts.timeoutMs || 60000;
  const proxyUrl = opts.proxyUrl === undefined ? defaultProxyUrl() : opts.proxyUrl;

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'http:' ? http : https;

    const onResponse = (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirects >= 5) { reject(new Error('下载重定向次数过多')); return; }
        const nextUrl = new URL(res.headers.location, urlStr).toString();
        resolve(httpGetBuffer(nextUrl, opts, redirects + 1));
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error(`下载官方安装包失败：HTTP ${code}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          if ((res.headers['content-encoding'] || '').includes('gzip') || (buf[0] === 0x1f && buf[1] === 0x8b)) {
            buf = zlib.gunzipSync(buf);
          }
        } catch (e) {
          reject(new Error('官方安装包解压传输编码失败：' + e.message));
          return;
        }
        resolve(buf);
      });
      res.on('error', reject);
    };

    const reqOpts = {
      method: 'GET',
      headers: { 'User-Agent': 'VSCode kimi-code-zh-hans/backup-verifier' },
      timeout: timeoutMs,
    };

    let req;
    if (proxyUrl && u.protocol === 'https:') {
      let p;
      try { p = new URL(proxyUrl); } catch (e) { reject(new Error('代理地址无效')); return; }
      const connectReq = http.request({
        host: p.hostname,
        port: Number(p.port || 80),
        method: 'CONNECT',
        path: `${u.hostname}:${u.port || 443}`,
        headers: p.username
          ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64') }
          : {},
        timeout: timeoutMs,
      });
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`代理隧道建立失败：HTTP ${res.statusCode}`));
          return;
        }
        const secureSocket = tls.connect({ socket, servername: u.hostname });
        req = https.get({
          ...reqOpts,
          hostname: u.hostname,
          port: u.port || 443,
          path: u.pathname + u.search,
          createConnection: () => secureSocket,
          agent: false,
        }, onResponse);
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.on('error', reject);
      });
      connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
      connectReq.on('error', reject);
      connectReq.end();
      return;
    }

    req = mod.get(
      urlStr,
      { ...reqOpts, headers: { ...reqOpts.headers, 'Accept-Encoding': 'identity' } },
      onResponse
    );
    req.on('timeout', () => req.destroy(new Error('下载官方安装包超时')));
    req.on('error', reject);
  });
}

function writeFileAtomicSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** 纯 Node zip 读取：按中央目录提取指定文件，返回 { name: Buffer } */
function extractZipEntries(zipBuf, wantedNames) {
  const minEocd = 22;
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < minEocd || zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b) {
    throw new Error('下载结果不是有效的官方安装包（非 zip 格式）');
  }
  let eocd = -1;
  const scanStart = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - minEocd; i >= scanStart; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('官方安装包 zip 目录损坏');

  const count = zipBuf.readUInt16LE(eocd + 10);
  let offset = zipBuf.readUInt32LE(eocd + 16);
  const wanted = new Set(wantedNames);
  const out = {};

  for (let n = 0; n < count; n++) {
    if (offset + 46 > zipBuf.length || zipBuf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('官方安装包中央目录项损坏');
    }
    const method = zipBuf.readUInt16LE(offset + 10);
    const compSize = zipBuf.readUInt32LE(offset + 20);
    const uncompSize = zipBuf.readUInt32LE(offset + 24);
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localOffset = zipBuf.readUInt32LE(offset + 42);
    const name = zipBuf.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (!wanted.has(name)) continue;
    if (uncompSize > 200 * 1024 * 1024) throw new Error(`安装包内文件异常过大：${name}`);
    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`安装包本地文件头损坏：${name}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > zipBuf.length) throw new Error(`安装包数据越界：${name}`);
    const comp = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(comp) : method === 8 ? zlib.inflateRawSync(comp) : null;
    if (!data || data.length !== uncompSize) throw new Error(`安装包文件解压长度不符：${name}`);
    out[name] = data;
  }

  for (const name of wantedNames) {
    if (!out[name]) throw new Error(`官方安装包内缺少文件：${name}`);
  }
  return out;
}

/** 下载并提取指定版本与平台的官方三文件（带本地磁盘缓存） */
async function fetchOfficialFiles(opts) {
  const { version, cacheDir } = opts;
  const platform = opts.platform || currentPlatformTag();
  if (!VERSION_RE.test(String(version))) throw new Error(`非法的 Kimi Code 版本号：${version}`);
  if (!PLATFORM_RE.test(String(platform))) throw new Error(`非法的平台标识：${platform}`);

  fs.mkdirSync(path.join(cacheDir, platform), { recursive: true });
  const vsixPath = path.join(cacheDir, platform, `${EXT_NAME}-${version}-${platform}.vsix`);

  let zipBuf = null;
  if (fs.existsSync(vsixPath)) {
    const cached = fs.readFileSync(vsixPath);
    try {
      extractZipEntries(cached, ['extension/package.json']);
      zipBuf = cached;
    } catch {
      zipBuf = null; // 缓存损坏则重下
    }
  }

  if (!zipBuf) {
    zipBuf = await httpGetBuffer(vsixUrl(version, platform), {
      timeoutMs: opts.timeoutMs || 60000,
      proxyUrl: opts.proxyUrl,
    });
    extractZipEntries(zipBuf, ['extension/package.json']); // 落盘前校验 zip 完整性
    writeFileAtomicSync(vsixPath, zipBuf);
  }

  const names = [
    'extension/package.json',
    'extension/dist/webview.js',
    'extension/dist/extension.js',
  ];
  const entries = extractZipEntries(zipBuf, names);

  const pkgText = entries['extension/package.json'].toString('utf8');
  const pkg = JSON.parse(pkgText);
  if (pkg.version !== version) {
    try { fs.unlinkSync(vsixPath); } catch { /* ignore */ }
    throw new Error(`官方安装包版本不匹配：期望 ${version}，实际 ${pkg.version || '未知'}`);
  }

  // 检查 zip 内是否含清单以核对平台标识（可选，缺失时由 URL targetPlatform 与 version 约束）
  let manifestText = '';
  try {
    manifestText = extractZipEntries(zipBuf, ['extension.vsixmanifest'])['extension.vsixmanifest'].toString('utf8');
  } catch {
    manifestText = '';
  }
  const m = manifestText.match(/\bTargetPlatform="([^"]+)"/);
  if (m && m[1].toLowerCase() !== platform.toLowerCase()) {
    try { fs.unlinkSync(vsixPath); } catch { /* ignore */ }
    throw new Error(`官方安装包平台不匹配：期望 ${platform}，实际 ${m[1]}`);
  }

  return {
    version,
    platform,
    sourceFile: vsixPath,
    files: {
      package: pkgText,
      webview: entries['extension/dist/webview.js'].toString('utf8'),
      extension: entries['extension/dist/extension.js'].toString('utf8'),
    },
  };
}

/**
 * 把 VSIX 内的 package.json 转成「安装态官方原文」形式：
 * 保留安装目录里由 VS Code 安装器写入的 __metadata（含 targetPlatform/size 等），
 * 并沿用参考文件的缩进与换行风格。实测 0.11.5 转换后与安装态官方原文逐字节一致。
 */
function toInstalledPackageBaseline(vsixPkgText, refPkgText) {
  const obj = JSON.parse(vsixPkgText);
  let indent = 2;
  let crlf = false;
  let trailing = true;
  try {
    const ref = String(refPkgText || '');
    if (ref.includes('\n\t') || ref.startsWith('{\n\t') || ref.startsWith('{\r\n\t')) indent = '\t';
    crlf = ref.includes('\r\n');
    trailing = ref.endsWith('\n');
    const refMeta = JSON.parse(ref).__metadata;
    if (refMeta !== undefined) obj.__metadata = refMeta;
  } catch { /* 参考文件不可解析时用默认格式 */ }
  let out = JSON.stringify(obj, null, indent);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  if (trailing) out += crlf ? '\r\n' : '\n';
  return out;
}

module.exports = {
  currentPlatformTag,
  vsixUrl,
  httpGetBuffer,
  extractZipEntries,
  fetchOfficialFiles,
  toInstalledPackageBaseline,
};
