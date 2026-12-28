// dsh-wsl-panel —— 跨进程文件锁（P0 工程化）
//
// 为什么需要：内核同步会同时写两处共享状态——Windows 侧 kernel-mirror 镜像、WSL 侧
// agent/agent-staging。旧实现没有任何互斥：两个窗口同时点「内核同步」、或启动自动修复
// 与手动同步撞车，就会互相踩 staging（一次 mv 掉对方正在写的树）。
//
// 语义（刻意做得很小）：
//   · **原子创建**：`wx` 打开锁文件，成功即持有；
//   · **陈旧接管**：持锁进程已死（process.kill(pid,0) 抛非 EPERM）或超 TTL 视为陈旧；
//   · **token 释放**：只删自己写的锁（防止接管者误删新一代锁）；
//   · 退出时由调用方 finally 释放；进程崩溃留下的锁靠上面的陈旧判定自愈。
//
// 纯 Node、目录可注入 ⇒ 单测在临时目录里跑，不碰真机状态。

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 30 * 60 * 1000; // 同步最坏情况（全量 68s~451s）留足余量

function defaultRoot() {
  return path.join(os.homedir(), '.dsh-wsl-panel', 'locks');
}

function lockFile(root, name) {
  const safe = String(name || 'default').replace(/[^A-Za-z0-9._-]+/g, '_');
  return path.join(root, safe + '.lock');
}

function readLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object') return null;
    return {
      pid: Number(json.pid) || 0,
      token: String(json.token || ''),
      startedAt: Number(json.startedAt) || 0,
      host: String(json.host || ''),
      name: String(json.name || ''),
    };
  } catch {
    return null;
  }
}

/** pid 是否还活着（EPERM 视为活着：进程在但无权探测）。 */
function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

/**
 * 判定锁是否陈旧。
 * @param {{startedAt?: any, host?: any, pid?: any, sinceMs?: any, why?: any}|null} info readLock 结果
 * @param {number} now
 * @param {number} ttlMs
 * @returns {{stale:boolean, why:string}}
 */
function isStale(info, now, ttlMs) {
  if (!info) return { stale: true, why: 'unreadable' }; // 半截/损坏的锁文件 → 可接管
  const age = now - (info.startedAt || 0);
  if (info.host && info.host !== os.hostname()) return { stale: age > ttlMs, why: 'foreign-host' };
  if (info.pid && !pidAlive(info.pid)) return { stale: true, why: 'dead-pid' };
  if (age > ttlMs) return { stale: true, why: 'ttl-expired' };
  return { stale: false, why: '' };
}

/**
 * 取锁。返回 { ok:true, handle } 或 { ok:false, holder }。
 * @param {{root?:string, ttlMs?:number, now?:number}} [opts]
 */
function acquire(name, opts = {}) {
  const root = opts.root || defaultRoot();
  const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
  const now = Number(opts.now) || Date.now();
  fs.mkdirSync(root, { recursive: true });
  const file = lockFile(root, name);
  const payload = {
    pid: process.pid,
    token: crypto.randomBytes(8).toString('hex'),
    startedAt: now,
    host: os.hostname(),
    name: String(name || ''),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify(payload));
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, handle: { file, token: payload.token, name: String(name || ''), root } };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const holder = readLock(file);
      const st = isStale(holder, now, ttlMs);
      if (!st.stale) {
        return {
          ok: false,
          holder: holder
            ? { pid: holder.pid, startedAt: new Date(holder.startedAt).toISOString(), host: holder.host, why: st.why }
            : { why: st.why },
        };
      }
      // 陈旧：接管前先删（第二次循环重新 wx 创建，天然处理"别人同时接管"的竞争）
      try { fs.unlinkSync(file); } catch { /* 别人先删了也无害 */ }
    }
  }
  return { ok: false, holder: { why: 'contended' } };
}

/** 释放：只删 token 匹配的锁，避免误删接管者的锁。返回是否真的删了。 */
function release(handle) {
  if (!handle || !handle.file) return false;
  try {
    const cur = readLock(handle.file);
    if (cur && handle.token && cur.token !== handle.token) return false;
    fs.unlinkSync(handle.file);
    return true;
  } catch {
    return false;
  }
}

/** 在锁内执行（同步函数也可包；释放总在 finally）。 */
async function withLock(name, fn, opts = {}) {
  const r = acquire(name, opts);
  if (!r.ok) {
    const h = /** @type {any} */ (r.holder || {});
    const e = /** @type {Error & { code?: string, details?: any }} */ (new Error('已有同步/启动在进行（pid=' + (h.pid || '?') + (h.sinceMs ? '' : '') + ', ' + (h.why || 'held') + '）'));
    e.code = 'LOCK_BUSY';
    e.details = { holder: h };
    throw e;
  }
  try {
    return await fn();
  } finally {
    release(r.handle);
  }
}

/** 诊断/自愈用：强制清掉某个锁（仅在确认无进程在跑时）。 */
function forceRelease(name, opts = {}) {
  const root = opts.root || defaultRoot();
  try { fs.unlinkSync(lockFile(root, name)); return true; } catch { return false; }
}

module.exports = {
  DEFAULT_TTL_MS,
  defaultRoot,
  lockFile,
  readLock,
  pidAlive,
  isStale,
  acquire,
  release,
  withLock,
  forceRelease,
};
