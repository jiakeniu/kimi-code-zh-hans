'use strict';

/**
 * 跨窗口写锁 + 多文件事务写入（纯 Node 内置模块）。
 *
 * 保证：
 * 1. 写锁通过原子创建 lock 文件获取，带 PID 与时间戳，死进程/超期锁原子接管；
 * 2. 所有写入前置条件在锁内复核：线上文件哈希必须等于基线哈希或已记录的插件输出哈希
 *    （或调用方显式 allowUnknownHashes），否则在任何文件落盘前中止，不静默覆盖外部修改；
 * 3. 同目录临时文件 + 原子替换；任一文件写入或收尾失败时，把已替换的文件回滚到事务前字节；
 * 4. state.json 记录各目标已知的插件输出哈希，在锁内读写，供多窗口互相识别对方刚写的文件。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_VERSION = 1;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* ignore */ }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function renameWithRetry(tmp, target) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (e) {
      lastErr = e;
      if (!['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(e.code)) throw e;
      sleepSync(50 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** 同目录临时文件 + 原子替换（失败清理临时文件并抛错） */
function atomicWriteSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.kztmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmp, data);
    renameWithRetry(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function readLockRecord(lockFile) {
  try {
    const text = fs.readFileSync(lockFile, 'utf8');
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function tryTakeOverStaleLockSync(lockFile, staleMs) {
  let st;
  try { st = fs.statSync(lockFile); } catch { return false; }
  const rec = readLockRecord(lockFile);
  const time = typeof rec.time === 'number' ? rec.time : st.mtimeMs;
  const deadPid = rec.pid && !isPidAlive(rec.pid);
  const tooOld = Date.now() - Math.min(time, st.mtimeMs) > staleMs || Date.now() - st.mtimeMs > staleMs;
  if (!deadPid && !tooOld) return false;

  // 原子重命名为墓碑文件：避免多进程同时 unlink 后误删新锁
  const tomb = `${lockFile}.stale-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(lockFile, tomb);
    try { fs.unlinkSync(tomb); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

function makeRelease(lockFile, token) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    try {
      const rec = readLockRecord(lockFile);
      if (rec.token === token) fs.unlinkSync(lockFile);
    } catch { /* ignore */ }
  };
}

function acquireLockSync(lockFile, opts = {}) {
  const timeoutMs = opts.timeoutMs == null ? 15000 : opts.timeoutMs;
  const staleMs = opts.staleMs == null ? 60000 : opts.staleMs;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, time: Date.now() })); } finally { fs.closeSync(fd); }
      return { token, release: makeRelease(lockFile, token) };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (tryTakeOverStaleLockSync(lockFile, staleMs)) continue;
    if (Date.now() >= deadline) {
      const err = new Error('获取写入锁超时：另一个 VS Code 窗口可能正在应用或还原补丁。');
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    sleepSync(40 + Math.floor(Math.random() * 50));
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function acquireLock(lockFile, opts = {}) {
  const timeoutMs = opts.timeoutMs == null ? 15000 : opts.timeoutMs;
  const staleMs = opts.staleMs == null ? 60000 : opts.staleMs;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, time: Date.now() })); } finally { fs.closeSync(fd); }
      return { token, release: makeRelease(lockFile, token) };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (tryTakeOverStaleLockSync(lockFile, staleMs)) continue;
    if (Date.now() >= deadline) {
      const err = new Error('获取写入锁超时：另一个 VS Code 窗口可能正在应用或还原补丁。');
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    await delay(40 + Math.floor(Math.random() * 50));
  }
}

function readTxnState(stateFile) {
  try {
    if (stateFile && fs.existsSync(stateFile)) {
      const obj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (obj && obj.outputs && typeof obj.outputs === 'object') return obj;
    }
  } catch { /* ignore */ }
  return { version: STATE_VERSION, outputs: {} };
}

function writeTxnState(stateFile, state) {
  if (!stateFile) return;
  atomicWriteSync(stateFile, JSON.stringify(state, null, 2) + '\n');
}

function readFileBufferOrNull(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}

/** 必须在已持有写锁时调用：纯同步核心，所有前置检查先于任何写盘 */
function runTransactionLocked(opts) {
  const { targets, baselineHashes = {}, allowUnknownHashes = false, onAfterWrite, stateFile } = opts;
  const state = readTxnState(stateFile);
  if (!state.outputs || typeof state.outputs !== 'object') state.outputs = {};

  const entries = targets.map((t) => {
    const rawBuf = readFileBufferOrNull(t.file);
    const desBuf = Buffer.isBuffer(t.content) ? t.content : Buffer.from(String(t.content), 'utf8');
    return {
      kind: t.kind,
      file: t.file,
      rawBuf,
      desBuf,
      curSha: rawBuf ? sha256(rawBuf) : null,
      desSha: sha256(desBuf),
    };
  });

  // 1. 前置校验：只改「当前与目标字节不一致」的文件；待改文件必须是基线或已知插件输出
  const pending = [];
  for (const e of entries) {
    if (e.rawBuf && e.rawBuf.equals(e.desBuf)) continue;
    if (!allowUnknownHashes) {
      const known = (state.outputs[e.kind] || []);
      const baseSha = baselineHashes[e.kind];
      const extra = (opts.extraAllowedHashes && opts.extraAllowedHashes[e.kind]) || [];
      const allowed = (e.curSha && (e.curSha === baseSha || e.curSha === e.desSha)) ||
        (e.curSha && known.includes(e.curSha)) ||
        (e.curSha && extra.includes(e.curSha));
      if (!allowed) {
        const err = new Error(
          `检测到 ${e.kind} 文件已被外部修改或来源不明，为保护现有内容已停止写入（未改动任何文件）。`
        );
        err.code = 'EXTERNAL_MODIFIED';
        err.kind = e.kind;
        err.file = e.file;
        err.currentSha256 = e.curSha;
        throw err;
      }
    }
    pending.push(e);
  }

  // 把本次全部目标文件的输出哈希记入已知集合（含「线上已经是目标字节、本次无需重写」的文件），
  // 否则旧版本已把线上写成相同字节时，后续还原/切换会误把该文件判为外部修改。
  const recordAllOutputHashes = () => {
    for (const e of entries) {
      const list = (state.outputs[e.kind] || []).filter((h) => h !== e.desSha);
      state.outputs[e.kind] = [e.desSha, ...list].slice(0, 128);
    }
    writeTxnState(stateFile, state);
  };

  if (pending.length === 0) {
    recordAllOutputHashes();
    return { changed: false, written: [], rolledBack: false };
  }

  // package.json 放最后写：尽量减少清单先于界面更新的不一致窗口
  pending.sort((a, b) => (a.kind === 'package' ? 1 : 0) - (b.kind === 'package' ? 1 : 0));

  const written = [];
  try {
    for (const e of pending) {
      if (typeof opts._writeFile === 'function') opts._writeFile(e.file, e.desBuf, written.length);
      else atomicWriteSync(e.file, e.desBuf);
      written.push(e);
    }

    if (typeof onAfterWrite === 'function') onAfterWrite(written.map((e) => ({ kind: e.kind, file: e.file })));

    // 全部写成功后才推进共享输出哈希记录（记录全部目标，含未重写的已匹配目标）
    recordAllOutputHashes();
    return { changed: true, written: written.map((e) => e.kind), rolledBack: false };
  } catch (error) {
    // 回滚所有已写文件到事务前字节
    let rollbackFailed = 0;
    for (const e of [...written].reverse()) {
      try {
        if (e.rawBuf) atomicWriteSync(e.file, e.rawBuf);
        else if (fs.existsSync(e.file)) fs.unlinkSync(e.file);
      } catch {
        rollbackFailed++;
      }
    }
    error.rolledBack = rollbackFailed === 0;
    error.rollbackFailed = rollbackFailed;
    throw error;
  }
}

async function transact(opts) {
  const lock = await acquireLock(opts.lockFile, opts.lockOpts);
  try {
    return runTransactionLocked(opts);
  } finally {
    lock.release();
  }
}

function transactSync(opts) {
  const lock = acquireLockSync(opts.lockFile, opts.lockOpts || { timeoutMs: 4000 });
  try {
    return runTransactionLocked(opts);
  } finally {
    lock.release();
  }
}

module.exports = {
  sha256,
  sleepSync,
  atomicWriteSync,
  acquireLock,
  acquireLockSync,
  readTxnState,
  writeTxnState,
  runTransactionLocked,
  transact,
  transactSync,
};
