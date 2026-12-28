// dsh-wsl-panel —— 内核镜像账本（P0/P1 工程化）
//
// 为什么需要：旧实现同步是"无账本全量 cp"——不知道同步了什么、有没有同步完、能不能复用、
// 并发会不会互踩。这里引入 manifest（清单）作为**单一事实源**：
//   · `~/.dsh-wsl-panel/kernel-mirror/dsh-<ver>/manifest.json`（Windows 侧，权威）
//   · `$INSTALL_DIR/agent/.panel-manifest.json`（WSL 侧，随同步脚本拷入）
// 两侧一致 ⇒ 信任现状、跳过同步；不一致 ⇒ 走全量；同版本但文件有差 ⇒ 只拷差异（P1 增量）。
//
// 设计要点：
//   · **excludes 在清单里就生效**：manifest 描述的是"期望树"（已剔除非 linux 平台变体），
//     与实际脚本 `rm -rf win32-*` 对齐，否则增量永远算不准；
//   · digest = 对 `rel\0size\0sha\n` 求 sha256 ⇒ 两侧只比一个字符串即可判定等价；
//   · 便宜校验（quickVerify）= 只 walk 不 hash（文件数+总字节）；哈希只在建清单时算一次；
//   · 纯函数 + 目录注入 ⇒ 单测在临时目录里跑。

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = 1;
const MANIFEST_NAME = 'manifest.json';
const AGENT_MANIFEST_NAME = '.panel-manifest.json';

/** 非 linux 平台二进制变体（与同步脚本的 rm 列表一一对应，顺序无关）。 */
const EXCLUDES = [
  /^@koromix\/koffi-win32-/,
  /^@img\/sharp-win32-/,
  /^node-addon-require-builtin-win32-/,
  /^@vscode\/ripgrep-win32-/,
  /^node-pty\/prebuilds\/(win32|darwin)-/,
];

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** rel 是否属于"不上 WSL 平台"的排除项。 */
function isExcluded(relPosix) {
  const rel = toPosix(relPosix);
  return EXCLUDES.some((re) => re.test(rel));
}

function sha256File(abs) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

// ---- async 变体（0.3.3）：重活不阻塞事件循环 ----
// 背景：syncKernelLocked 在首个 await 前同步跑 copyTreeSync(433MB) + build(万级 sha256)，
// 事件循环被占住 ⇒ 2s 轮询得不到响应 ⇒ UI「点同步后约 1 分钟无日志」（2026-12-27 实证）。
// 节流模型与 cli-progress/listr2 同款：进度是原地更新的瞬态，让路后由轮询取走。
const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

async function sha256FileAsync(abs) {
  const h = crypto.createHash('sha256');
  const fh = await fs.promises.open(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = (await fh.read(buf, 0, buf.length, null)).bytesRead) > 0) h.update(buf.subarray(0, n));
  } finally {
    await fh.close().catch(() => {});
  }
  return h.digest('hex');
}

/** walk 的 async 形态：语义与 walk() 逐字一致（excludes / 不跟随目录符号链接 / 排序），
 *  每 500 项让路一次事件循环。 */
async function walkAsync(root, opts = {}) {
  const out = [];
  const excludes = opts.excludes !== false;
  const stack = [''];
  let sinceYield = 0;
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    let ents;
    try { ents = await fs.promises.readdir(absDir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const rel = relDir ? relDir + '/' + e.name : e.name;
      const abs = path.join(root, rel);
      if (e.isDirectory()) {
        stack.push(rel);
        continue;
      }
      let st;
      try { st = await fs.promises.stat(abs); } catch { continue; }
      if (!st.isFile()) continue;
      if (excludes && isExcluded(rel)) continue;
      out.push({ rel, abs, size: st.size, mode: st.mode & 0o777 });
      if (++sinceYield >= 500) { sinceYield = 0; await yieldLoop(); }
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/** build 的 async 形态：产物与 build() 逐字段一致（digest 相同），每 200 个文件让路一次。 */
async function buildAsync(root, opts = {}) {
  const entries = await walkAsync(root, { excludes: opts.excludes !== false });
  const files = [];
  let done = 0;
  for (const e of entries) {
    let sha;
    try { sha = await sha256FileAsync(e.abs); } catch { continue; } // 读不动（被锁）→ 不进清单，交给依赖检查兜底
    files.push([e.rel, e.size, sha]);
    done += 1;
    if (done % 200 === 0) await yieldLoop();
    if (typeof opts.onProgress === 'function' && done % 2000 === 0) {
      try { opts.onProgress({ done, total: entries.length }); } catch { /* 进度回调不许影响构建 */ }
    }
  }
  const totalBytes = files.reduce((s, f) => s + f[1], 0);
  const manifest = {
    schema: SCHEMA,
    plugin: 'dsh-wsl-panel',
    version: String(opts.version || ''),
    createdAt: new Date().toISOString(),
    sourceRoot: String(opts.sourceRoot || root),
    natives: opts.natives && typeof opts.natives === 'object' ? opts.natives : {},
    fileCount: files.length,
    totalBytes,
    excludePatterns: EXCLUDES.map(String),
    files,
  };
  manifest.digest = digestOf(files.map(([rel, size, sha]) => ({ rel, size, sha })));
  return manifest;
}

/** quickVerify 的 async 形态（walkAsync，不 hash）。 */
async function quickVerifyAsync(root, manifest) {
  const reasons = [];
  const entries = await walkAsync(root, { excludes: true });
  const fileCount = entries.length;
  const totalBytes = entries.reduce((s, e) => s + e.size, 0);
  if (manifest.fileCount !== fileCount) reasons.push('fileCount ' + fileCount + ' ≠ ' + manifest.fileCount);
  if (manifest.totalBytes !== totalBytes) reasons.push('totalBytes ' + totalBytes + ' ≠ ' + manifest.totalBytes);
  return { ok: reasons.length === 0, fileCount, totalBytes, reasons };
}

/**
 * 遍历目录，产出 [{rel, abs, size, mode}]（rel 为 posix 相对路径）。
 * 不跟随目录符号链接（避免环）；文件符号链接按文件处理（cp 已把它们解成实体）。
 */
function walk(root, opts = {}) {
  const out = [];
  const excludes = opts.excludes !== false;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    let ents;
    try { ents = fs.readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const rel = relDir ? relDir + '/' + e.name : e.name;
      const abs = path.join(root, rel);
      if (e.isDirectory()) {
        stack.push(rel);
        continue;
      }
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      if (!st.isFile()) continue;
      if (excludes && isExcluded(rel)) continue;
      out.push({ rel, abs, size: st.size, mode: st.mode & 0o777 });
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/** 清单 digest：对 `rel\0size\0sha\n` 求 sha256（与文件顺序无关，sort 后计算）。 */
function digestOf(files) {
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(f.rel + '\u0000' + f.size + '\u0000' + f.sha + '\n');
  return 'sha256:' + h.digest('hex');
}

/**
 * 建清单。
 * @param {string} root 内核树根（node_modules 目录）
 * @param {{version?:string, natives?:object, sourceRoot?:string, excludes?:boolean, onProgress?:Function}} [opts]
 */
function build(root, opts = {}) {
  const entries = walk(root, { excludes: opts.excludes !== false });
  const files = [];
  let done = 0;
  for (const e of entries) {
    let sha;
    try { sha = sha256File(e.abs); } catch { continue; } // 读不动（被锁）→ 不进清单，交给依赖检查兜底
    files.push([e.rel, e.size, sha]);
    done += 1;
    if (typeof opts.onProgress === 'function' && done % 2000 === 0) {
      try { opts.onProgress({ done, total: entries.length }); } catch { /* 进度回调不许影响构建 */ }
    }
  }
  const totalBytes = files.reduce((s, f) => s + f[1], 0);
  const manifest = {
    schema: SCHEMA,
    plugin: 'dsh-wsl-panel',
    version: String(opts.version || ''),
    createdAt: new Date().toISOString(),
    sourceRoot: String(opts.sourceRoot || root),
    natives: opts.natives && typeof opts.natives === 'object' ? opts.natives : {},
    fileCount: files.length,
    totalBytes,
    excludePatterns: EXCLUDES.map(String),
    files,
  };
  manifest.digest = digestOf(files.map(([rel, size, sha]) => ({ rel, size, sha })));
  return manifest;
}

function readManifest(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!m || m.schema !== SCHEMA || !Array.isArray(m.files)) return null;
    return m;
  } catch {
    return null;
  }
}

/** 原子写（tmp + rename）：中断不会留下半截清单。 */
function writeManifest(file, manifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(manifest));
  fs.renameSync(tmp, file);
  return file;
}

/** 两个清单的差异（只列需要动的文件；removed 默认不用——见 sync-plan 注释）。 */
function diff(prev, next) {
  const a = new Map((prev && prev.files ? prev.files : []).map(([rel, size, sha]) => [rel, { size, sha }]));
  const b = new Map((next && next.files ? next.files : []).map(([rel, size, sha]) => [rel, { size, sha }]));
  const added = [];
  const changed = [];
  const removed = [];
  let same = 0;
  for (const [rel, v] of b) {
    const old = a.get(rel);
    if (!old) added.push(rel);
    else if (old.sha !== v.sha || old.size !== v.size) changed.push(rel);
    else same += 1;
  }
  for (const rel of a.keys()) if (!b.has(rel)) removed.push(rel);
  return { added, changed, removed, same };
}

/**
 * 便宜校验：只比对文件数/总字节（walk 一遍不 hash）。用于"清单可信吗"的日常判断。
 * @returns {{ok:boolean, fileCount:number, totalBytes:number, reasons:string[]}}
 */
function quickVerify(root, manifest) {
  const reasons = [];
  const entries = walk(root, { excludes: true });
  const fileCount = entries.length;
  const totalBytes = entries.reduce((s, e) => s + e.size, 0);
  if (manifest.fileCount !== fileCount) reasons.push('fileCount ' + fileCount + ' ≠ ' + manifest.fileCount);
  if (manifest.totalBytes !== totalBytes) reasons.push('totalBytes ' + totalBytes + ' ≠ ' + manifest.totalBytes);
  return { ok: reasons.length === 0, fileCount, totalBytes, reasons };
}

/**
 * 同版本清单复用判据（避免每次同步都重算 12k 个 sha256）。
 * @param {any} manifest
 * @param {{ version?: any, natives?: any }} [opts]
 */
function reusable(manifest, { version, natives } = {}) {
  if (!manifest) return { ok: false, why: 'no-manifest' };
  if (String(manifest.version) !== String(version)) return { ok: false, why: 'version-differs' };
  const want = JSON.stringify(natives || {});
  const have = JSON.stringify(manifest.natives || {});
  if (want !== have) return { ok: false, why: 'natives-differ' };
  return { ok: true, why: 'ok' };
}

function manifestPathFor(mirrorVersionDir) {
  return path.join(mirrorVersionDir, MANIFEST_NAME);
}

module.exports = {
  SCHEMA,
  MANIFEST_NAME,
  AGENT_MANIFEST_NAME,
  EXCLUDES,
  isExcluded,
  toPosix,
  sha256File,
  sha256FileAsync,
  walk,
  walkAsync,
  digestOf,
  build,
  buildAsync,
  readManifest,
  writeManifest,
  diff,
  quickVerify,
  quickVerifyAsync,
  reusable,
  manifestPathFor,
};
