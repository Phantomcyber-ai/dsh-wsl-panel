// DSH WSL Panel — host half of the persistent bundle (CJS, follows wsl-backend.js).
//
// 在官方壳内把 dsh web 内核托管进 WSL（极简模式药效验证的「壳内化」形态）：
//   · 复用 dsh_desktop（MIT）的 wsl-backend.js（本插件自带 vendored 副本），
//     在宿主（Electron main 进程）直接 require —— 与 minimal-wsl.mjs 同环境同链路；
//   · HTTP bridge POST /api/dsh-wsl-panel/call（loopback，同源门）供 client 调用
//     { method: 'status' | 'start' | 'stop' }；
//   · 插件卸载时若内核由本插件拉起则优雅停止（幂等；绝不 wsl --terminate）。
//
// 状态持久化：pid 文件在 WSL 内 <installDir>/dsh.pid（wsl-backend 语义）；
// 本模块内存态 state.* 仅做 UI 展示缓存，进程退出后靠 pid 文件自愈/回收。

'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const wsl = require('./wsl-backend.js');
const { compareVersions } = require('./scripts/lib/versions');
const { syncModels } = require('./sync-models.js');
// 纠错层：识别 wsl.exe 的「服务级失败」（如受限令牌下的 Wsl/E_ACCESSDENIED），
// 避免 vendored 后端把它吞成「未检测到 WSL 发行版」。见 lib/wsl-preflight.js 头部注释。
const wslPreflight = require('./wsl-preflight.js');
// dsh-compat vendored 副本（单一事实源 dsh-compat/lib/local.cjs）：
// RPC 通道走「新接口 → 老接口 → 自建前缀路由」三级降级，不再硬编码 connection.rpc.handle。
const localCompat = require('./compat.cjs');
// ---- P0/P1 工程化基建（2026-12-06）----
// errors: 可编程错误码 + 是否可重试 + 排查方向；state: 显式状态机；
// locks: 跨进程文件锁（同步互斥）；plog: NDJSON 结构化日志；
// kernel-manifest: 内核镜像账本（清单/digest/增量差异）；sync-plan: 同步脚本（纯函数）；
// diag-bundle: 一键诊断包。
const errors = require('./errors.js');
const { PanelState } = require('./state.js');
const locks = require('./locks.js');
const { NdjsonLogger } = require('./plog.js');
const kman = require('./kernel-manifest.js');
const syncPlan = require('./sync-plan.js');
const diagBundle = require('./diag-bundle.js');

/**
 * 取兼容层：优先共享实例（dsh-compat 宿主插件提供的 cordis 服务 `compat`，
 * 会把降级事实汇总进 %TEMP%\dsh-compat-report.json），拿不到就用本包 vendored 副本。
 */
function resolveCompat(ctx) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const shared = ctx.get('compat');
      if (shared && typeof shared.ensureRpcChannel === 'function') return shared;
    }
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const shared = ctx.reflect.get('compat');
      if (shared && typeof shared.ensureRpcChannel === 'function') return shared;
    }
  } catch { /* 回落本包副本 */ }
  return localCompat;
}

const STARTUP_TIMEOUT = 120000;
const PORT_PROBE_TIMEOUT = 10000;

// ---- 插件根目录（运行时产物，全部可安全删除）----
//   kernel-mirror/  桌面内核镜像 + 每版本 manifest.json（账本）
//   work/           传给 WSL 的清单/差异表（走 /mnt，避开 32K 命令行上限）
//   logs/           NDJSON 日志（按天，保留 7 天）
//   locks/          跨进程锁
//   diag/           诊断包
const OS = require('node:os');
const PANEL_ROOT = path.join(OS.homedir(), '.dsh-wsl-panel');
const MIRROR_ROOT = path.join(PANEL_ROOT, 'kernel-mirror');
const WORK_DIR = path.join(PANEL_ROOT, 'work');
// v0.3.1：更新校验通过后只保留当前版本（旧镜像 + work 旧账本 + WSL agent-prev 自动清理）。
const GC_KEEP_VERSIONS = 1;

// ---- 内存态 + 显式状态机 + 结构化日志 ----
const state = {
  running: false, url: null, error: null, agentVersion: null, startedAt: null,
  distro: null, installDir: null, log: [], lastSync: null,
  // 进度是原地更新的瞬态（0.3.3）：不进 UI 日志流，由 2s 轮询经 status RPC 取走渲染
  progress: null,
};
let child = null;
const machine = new PanelState();
const logger = new NdjsonLogger({ dir: path.join(PANEL_ROOT, 'logs') });
let startInFlight = null; // 单飞：并发 start 共用一个 promise（否则可能双启内核）
let syncInFlight = null;  // 单飞：并发 sync-kernel 共用一个 promise

function logTail(line) {
  const text = String(line == null ? '' : line);
  state.log.push(text);
  if (state.log.length > 80) state.log.splice(0, state.log.length - 80);
  logger.line('panel', text);
}
/** 带 tag 的结构化事件（进 NDJSON，不一定进 UI 环形日志，避免噪音）。 */
function logEvent(tag, msg, extra) {
  logger.line(tag, msg, extra);
}

// ---- 步骤序号在发射时动态分配（listr2 / Docker "Step N/M" 同款原则）----
// 序号写死在文案里，步骤一旦重排必然烂序号（0.3.2 前实证：内核同步流显示 ③①②④⑤⑥）。
// 约定：主步骤占号；缩进的 detail 行（'   …'）不占号。每次 makeStepLogger() 独立从 ① 计。
const STEP_MARKS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];
function makeStepLogger() {
  let n = 0;
  return (text) => {
    const mark = n < STEP_MARKS.length ? STEP_MARKS[n] : '[' + (n + 1) + ']';
    n += 1;
    logTail(mark + ' ' + text);
  };
}

// ---- 进度通道（0.3.3，listr2 task.output / cli-progress 同款模型）----
// 进度 = 原地更新的瞬态（state.progress 单对象），日志 = 追加的事件流；两者分开。
// 之前五处进度回调全走 logTail：9p 下 451s 拷贝 ≈225 行进度把步骤/差异/版本比对全顶出 40 行窗口
// （2026-12-27 用户实证「把上方的信息全挡住」）。现在：进度原地更新，开始/完成事件仍进日志。
let progressNdjsonLastAt = 0;
/** NDJSON 节流判定（纯函数，单测入口）：label 变化 / 距上次 ≥10s / 收尾，才落一条进度事件。 */
function progressNdjsonDue(prevLabel, patch, lastAtMs, nowMs) {
  if (patch && patch.final) return { due: true, why: 'final' };
  if (patch && patch.label !== undefined && patch.label !== prevLabel) return { due: true, why: 'label-change' };
  if (nowMs - lastAtMs >= 10000) return { due: true, why: 'interval' };
  return { due: false, why: 'throttled' };
}
function setProgress(patch) {
  const prev = state.progress || {};
  const next = Object.assign({}, prev, patch, { at: new Date().toISOString() });
  if (!next.label) next.label = '同步进行中';
  state.progress = next;
  const now = Date.now();
  const due = progressNdjsonDue(prev.label, patch, progressNdjsonLastAt, now);
  if (due.due) {
    progressNdjsonLastAt = now;
    logEvent('progress', Object.assign({ event: 'progress' }, next));
  }
}
function clearProgress(finalNote) {
  if (state.progress) {
    logEvent('progress', Object.assign({ event: 'progress-done', label: state.progress.label }, finalNote || {}));
  }
  progressNdjsonLastAt = 0;
  state.progress = null;
}

/** v0.4：wslp-writer 二进制解析（plugin bin/ 优先）。构建产物不入库（gitignore），
 *  由部署环节从 writer/target 同步到 bin/；缺位返回 null → bash cp 兜底。 */
function resolveWriterBinary() {
  try {
    const p = path.join(__dirname, '..', 'bin', 'wslp-writer-x64');
    if (fs.existsSync(p) && fs.statSync(p).size > 100000) return p;
  } catch { /* ignore */ }
  return null;
}
function listMirrors() {
  try {
    return fs.readdirSync(MIRROR_ROOT)
      .filter((n) => /^dsh-\d/.test(n))
      .map((n) => {
        let sizeMB = null;
        try {
          sizeMB = Math.round(fs.statSync(path.join(MIRROR_ROOT, n)).mtimeMs / 1000);
        } catch { /* ignore */ }
        return { dir: n, version: n.slice(4), mtimeSec: sizeMB };
      });
  } catch {
    return [];
  }
}
function snapshot() {
  return {
    running: state.running,
    url: state.url,
    error: state.error,
    agentVersion: state.agentVersion,
    startedAt: state.startedAt,
    distro: state.distro,
    installDir: state.installDir,
    log: state.log.slice(),
    // P0：UI 不再靠布尔拼状态，直接读状态机
    machine: machine.snapshot(),
    lastSync: state.lastSync,
    mirror: listMirrors(),
    progress: state.progress,
  };
}

function urlFromLine(line) {
  // 0.1.2-alpha.1 起就绪 URL 带一次性 launch token（?token=…，BrowserAuth 鉴权）：
  // 必须保留完整 URL（端口 + query），否则 401 白屏「reopen the URL printed by dsh web」。
  const m = /https?:\/\/127\.0\.0\.1:\d+[^\s]*/.exec(line);
  return m ? m[0] : null;
}
function httpProbe(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    setTimeout(() => { try { req.destroy(); } catch {} resolve(null); }, timeoutMs);
  });
}
function waitReady(proc, timeoutMs) {
  return new Promise((resolve) => {
    let url = null;
    const timer = setTimeout(done, timeoutMs);
    function done() { clearTimeout(timer); resolve(url); }
    proc.stdout.on('data', (c) => {
      const text = c.toString();
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        logTail('web| ' + line.trim());
        const u = urlFromLine(line);
        if (u && !url) { url = u; done(); }
      }
    });
    proc.stderr.on('data', (c) => { for (const l of c.toString().split(/\r?\n/)) if (l.trim()) logTail('web-err| ' + l.trim()); });
    proc.on('error', (e) => { logTail('wsl.exe spawn 错误: ' + String(e && e.message || e)); done(); });
    proc.on('exit', (code) => { if (!url) { logTail('内核过早退出 code=' + code); done(); } });
  });
}

// ---- 本地认证代理（0.1.7-rc.2 BrowserAuth × 跨站 iframe 的兼容层，纯内置 http/net）----
// 内核「浏览器认证与请求信任」（dsh-client-connection README.zh §浏览器认证）把官方壳
// (dsh-app:// origin) 里的 iframe 三层封死：① launch token 一次性（仅 GET / 接受）；
// ② cookie HttpOnly+SameSite=Strict 绑 authority；③ sec-fetch-site: cross-site 一律拒绝，
// 且无 Authorization header 通道。→ host 侧代理替浏览器做 token→cookie 交换（node 客户端
// 不带 sec-fetch-*/Origin，信任检查天然通过），转发时剥离跨站标记、Host 重写为内核
// authority —— iframe 与外部浏览器统一加载代理 URL，浏览器侧无需任何 cookie。
const proxyState = { server: null, port: 0, cookie: false };

function stopAuthProxy() {
  if (proxyState.server) { try { proxyState.server.close(); } catch {} proxyState.server = null; proxyState.port = 0; proxyState.cookie = false; }
}

async function startAuthProxy(kernelUrl) {
  let u;
  try { u = new URL(kernelUrl); } catch { return null; }
  const up = { host: u.hostname || '127.0.0.1', port: u.port || 80 };
  // ① token→cookie 交换（带重试）：就绪行打印 ≠ Windows 侧 wslrelay 转发已就绪，
  //    空窗约 1–3s，立刻连会 ECONNREFUSED（2026-09-25 实证：探活「未响应」+ 交换失败同因）
  let cookie = null;
  for (let i = 1; i <= 12; i++) {
    const r = await new Promise((done) => {
      const ex = http.get(kernelUrl, (res) => {
        res.resume();
        const sc = res.headers['set-cookie'];
        done({ status: res.statusCode, cookie: sc && sc[0] ? sc[0].split(';')[0] : null });
      });
      ex.on('error', () => done(null));
    });
    if (r) { cookie = r.cookie; break; } // 有响应即止（401=token 已失效，重试无意义）
    await new Promise((r2) => setTimeout(r2, 1000));
  }
  // ② 转发头清理：内核只信 loopback Host、拒绝 sec-fetch-site: cross-site、
  //    Origin 若存在必须等于 Host —— 统一剥掉，cookie 用代理代持的
  const clean = (h) => {
    const c = Object.assign({}, h);
    for (const k of Object.keys(c)) if (/^sec-fetch-|^origin$|^cookie$/i.test(k)) delete c[k];
    c.host = up.host + ':' + up.port;
    if (cookie) c.cookie = cookie;
    return c;
  };
  return await new Promise((resolve) => {
    const fail = () => resolve(null);
    const server = http.createServer((req, res) => {
      const ur = http.request({ host: up.host, port: up.port, path: req.url, method: req.method, headers: clean(req.headers) }, (r2) => {
        res.writeHead(r2.statusCode || 502, r2.headers);
        r2.pipe(res);
      });
      ur.on('error', () => { try { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('dsh-wsl-panel 代理：内核不可达（可能已退出）'); } catch {} });
      req.pipe(ur);
    });
    // WebSocket（/api/remote.mux）：重写升级请求头后原始 TCP 双向转发
    server.on('upgrade', (req, socket, head) => {
      const hs = clean(req.headers);
      let raw = 'GET ' + req.url + ' HTTP/1.1\r\n';
      for (const [k, v] of Object.entries(hs)) raw += k + ': ' + v + '\r\n';
      raw += '\r\n';
      const conn = net.connect(up.port, up.host, () => {
        conn.write(raw);
        if (head && head.length) conn.write(head);
        socket.pipe(conn); conn.pipe(socket);
      });
      conn.on('error', () => { try { socket.destroy(); } catch {} });
      socket.on('error', () => { try { conn.destroy(); } catch {} });
    });
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      proxyState.server = server; proxyState.port = /** @type {any} */ (server.address()).port; proxyState.cookie = !!cookie;
      resolve({ port: proxyState.port, cookieOk: !!cookie });
    });
  });
}

async function stopWsl() {
  machine.enter('stopping', '停止');
  // 1) 本进程持有的 wsl.exe 包装进程
  if (child) {
    try { child.kill(); } catch {}
    child = null;
    await new Promise((r) => setTimeout(r, 1500));
  }
  // 2) pid 文件 kill（WSL 内），幂等
  const distro = state.distro || wsl.distroName();
  const installDir = state.installDir || wsl.installDirLinux();
  if (distro && installDir) {
    const script = 'p=' + installDir + '/dsh.pid; if [ -f "$p" ]; then kill $(cat "$p") 2>/dev/null || true; fi; rm -f ' + installDir + '/dsh.pid';
    try {
      spawnSync('wsl.exe', ['-d', distro, '-e', 'sh', '-lc', script], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
    } catch (e) {
      logTail('停止命令执行失败: ' + String(e && e.message || e));
    }
  }
  state.running = false;
  state.url = null;
  stopAuthProxy();
  logTail('已请求终止 WSL 内 dsh web');
  // 失败态不被"停止"抹掉（catch 里会先 fail 再 stop，错的现场要留住）
  if (machine.stage !== 'failed') machine.enter('idle', '已停止');
}

/**
 * 启动（单飞 + 显式状态机）。并发调用合并到同一个 promise：
 * 旧实现两条 RPC 同时 start 会各拉一个内核（端口/pid 文件互相踩），这是最容易复现的事故。
 */
async function startWsl() {
  if (state.running && state.url) return { ok: true, url: state.url, message: '已在运行' };
  if (startInFlight) {
    logTail('启动请求合并（已有启动在进行）');
    return startInFlight;
  }
  startInFlight = doStartWsl().finally(() => { startInFlight = null; });
  return startInFlight;
}

async function doStartWsl() {
  if (state.running && state.url) return { ok: true, url: state.url, message: '已在运行' };
  state.error = null;
  state.log = [];
  state.progress = null;
  progressNdjsonLastAt = 0;
  const startedAt = Date.now();
  machine.clearError();
  machine.enter('preflight', '启动');
  logEvent('start', { event: 'begin' });
  const step = makeStepLogger();
  try {
    step('探测 WSL…（服务可见性 → 发行版/安装目录/node）');
    // 先问一次「wsl.exe 的服务对我们可见吗」：受限令牌下这里就会命中
    // Wsl/E_ACCESSDENIED，直接给人话错误，而不是让 vendored 后端把它吞成
    // 「未检测到 WSL 发行版」（2026-10-05 实证，退出码 -1 且错误文本在 stdout）。
    const pre = await wslPreflight.probeWslAccess({ spawn, decode: wsl.decodeWslText });
    if (!pre.ok) {
      logTail('   ✗ 服务探针：' + pre.message.split('\n')[0]);
      throw new Error(pre.message);
    }
    if (pre.skipped) logTail('   ⚠ 前置探针跳过（' + pre.skipped + '），继续走 vendored 检测');
    await wsl.configureAsync({});
    state.distro = wsl.distroName();
    state.installDir = wsl.installDirLinux();
    logTail('   发行版=' + state.distro + ' 安装目录=' + state.installDir);
    const status = await wsl.statusAsync().catch(() => null);
    if (status) logTail('   WSL 运行时: node ' + (status.nodeVersion || '?') + ' / npm ' + (status.npmVersion || '?'));

    step('检查/安装 WSL 内 dsh agent…（首次安装随网络 2–30 分钟，自动重试 3 轮）');
    let installed = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        installed = await wsl.ensureInstalled();
        break;
      } catch (e) {
        const msg = String(e && e.message || e);
        if (attempt < 3) { logTail('   安装失败（第 ' + attempt + ' 次: ' + msg + '），npm 缓存已保留，自动重试…'); continue; }
        throw new Error('WSL 内安装/检查 dsh 连续 3 次失败: ' + msg);
      }
    }
    logTail(installed ? '   agent 安装完成' : '   agent 已就位（版本比对通过）');
    state.agentVersion = await wsl.activeVersionAsync().catch(() => null);
    logTail('   dsh 版本: ' + (state.agentVersion || '未知'));

    // 依赖完整性 smoke：版本一致 ≠ 树完整（官方壳 WSL 集成自装树缺 ajv/js-yaml/
    // resolve.exports，2026-09-25 实证启动即 ERR_MODULE_NOT_FOUND）。发现缺失自动修复同步。
    logTail('   检查内核依赖完整性…');
    const dc = await wslDepCheck();
    if (dc && dc.missing && dc.missing.length) {
      logTail('   ⚠ 内核缺依赖 ' + dc.missing.length + ' 个（' + dc.missing.slice(0, 6).join(' ') + (dc.missing.length > 6 ? ' …' : '') + '），自动修复同步…');
      const sr = await syncKernelFromDesktop();
      logTail('   修复同步: ' + ((sr && sr.message) || '完成'));
    } else if (dc && dc.raw) {
      logTail('   ⚠ 依赖检查异常（不阻塞启动）: ' + dc.raw);
    } else if (dc && dc.ok) {
      logTail('   依赖完整性 OK');
    }

    step('启动 WSL 内 dsh web（--port 0，就绪行解析实际端口）…');
    machine.enter('starting', 'spawnServer');
    const proc = wsl.spawnServer();
    child = proc;
    const url = await waitReady(proc, STARTUP_TIMEOUT);
    if (!url) throw new Error('未就绪：无 URL（WSL 内 npm/内核输出见日志）');
    logTail('   就绪: ' + url);
    // ⚠️ 探活必须剥掉 ?token=：0.1.2-alpha.1+ 的 launch token 是一次性（BrowserAuth），
    // 探活 GET 把 token 消费掉后，面板 iframe 再加载就 401 白屏「reopen the URL printed by dsh web」
    // （2026-09-25 官方壳 0.1.7-rc.2 真机实证：探活 303 → iframe 401）。
    // 裸根路径返回 401/403 同样证明 web server 已在监听，端口连通即就绪。
    // 探活带重试：就绪行打印后 wslrelay 转发有 1–3s 空窗，立刻连 = ECONNREFUSED「未响应」
    let status2 = null;
    for (let i = 0; i < 4 && status2 == null; i++) {
      if (i) await new Promise((r) => setTimeout(r, 900));
      status2 = await httpProbe(url.split('?')[0], PORT_PROBE_TIMEOUT);
    }
    logTail('   HTTP 探活(无 token): ' + (status2 == null
      ? '未响应'
      : String(status2) + (status2 === 401 || status2 === 403 ? '（鉴权拒绝=服务在，正常）' : status2 === 200 || status2 === 303 ? '（OK）' : '')));

    // 本地认证代理：官方壳 iframe（dsh-app://）被内核 BrowserAuth 三层拒绝
    // （cross-site 拒收 / SameSite=Strict cookie / 无 header 通道）→ host 代持 cookie，
    // 面板 iframe 与外部浏览器统一走代理 URL（浏览器无需任何 cookie）。
    stopAuthProxy();
    logTail('   启动本地认证代理（host 代持 cookie，绕开跨站 iframe 封锁）…');
    const ap = await startAuthProxy(url);
    if (ap && ap.port) {
      logTail('   代理就绪: http://127.0.0.1:' + ap.port + (ap.cookieOk ? '（cookie 代持 OK）' : '（⚠ 未取得 cookie，后续转发将 401）'));
      state.url = 'http://127.0.0.1:' + ap.port + '/';
    } else {
      logTail('   ⚠ 代理启动失败，回退内核直连 URL（官方壳内 iframe 可能仍白屏）');
      state.url = url;
    }
    state.running = true;
    state.startedAt = new Date(startedAt).toISOString();
    state.error = null;
    machine.clearError();
    machine.enter('ready', '就绪 ' + state.url);
    logEvent('start', { event: 'ready', url: state.url, elapsedMs: Date.now() - startedAt });
    proc.on('exit', (code) => { state.running = false; state.url = null; child = null; stopAuthProxy(); logTail('内核已退出 code=' + code); });
    return { ok: true, url: state.url, message: '已启动' };
  } catch (e) {
    // 幂等人话化：受限令牌 / 服务级错误在这里补齐原因（含 distro 已固定、不经过清单探测的路径）
    const msg = wslPreflight.decorateMessage(String((e && e.message) || e));
    state.error = msg;
    const classified = errors.classifyError(e);
    logTail('启动失败: ' + msg);
    logEvent('start', { event: 'failed', code: classified.code, retryable: classified.retryable, elapsedMs: Date.now() - startedAt, message: msg.slice(0, 400) });
    machine.fail(classified);
    await stopWsl().catch(() => {});
    return { ok: false, error: msg };
  }
}

// ---- 桌面内核源（Windows 侧桌面自带内核）----
// 文件源 = 桌面 resources 下的内核 node_modules（真实目录、扁平布局、无 symlink，WSL /mnt 可直读）。
// ⚠️ 打包形态已变过四次，**探测必须自适应**，否则「内核同步」一进去就报「未找到内核源」：
//   · ≤2.0.6：resources/app.asar.unpacked/node_modules（asar 只解包 native 变体）；
//   · 2.0.7 ：JS 全树进 app.asar，unpacked 里没有 @deepseek-ai → 须外部脚本
//              asar_extract_nm.js 先提取（见 dsh-static-plugin-bundle 技能）；
//   · ≥2.0.8（社区壳 2026-09-17 实测 0.1.5-rc.2）：resources/app 本身就是未打包目录。
//   · 官方桌面端 2.0.13+（2026-09-24 实测）：resources/app.asar 内 dsh/node_modules 子树
//     （asar 虚拟路径——宿主 Electron fs 可直读，但 **WSL /mnt 看不见**）→ 同步前自动解包镜像到
//      resources/app.asar.unpacked/dsh/node_modules（同 2.0.7 时代的 workaround），cp 源指向镜像。
// 探测 = resourcesPath + 固定兜底目录 → 各自的 app*/node_modules 与 app.asar/dsh/node_modules → 取 dsh 版本最高者。
let DESK_NODE_MODULES = null;
let DESK_CANDIDATES = [];
function desktopResourcesDirs() {
  const dirs = [];
  if (typeof process !== 'undefined' && /** @type {any} */ (process).resourcesPath) dirs.push(/** @type {any} */ (process).resourcesPath);
  if (process.env.DSH_DESKTOP_ROOT) dirs.push(path.join(process.env.DSH_DESKTOP_ROOT, 'resources'));
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DSH Desktop', 'resources'));
  return dirs;
}
function readPackageVersion(pkgJson) {
  try { return JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version || null; } catch { return null; }
}
/** 全部候选内核源（保序去重；导出供诊断/单测）。 */
function desktopNodeModulesCandidates() {
  const out = [];
  for (const res of desktopResourcesDirs()) {
    const direct = [
      path.join(res, 'app', 'node_modules'),
      path.join(res, 'app.asar.unpacked', 'node_modules'),
      // 官方桌面 2.0.13+：JS 内核树在 app.asar 的 dsh/ 子树（虚拟路径，宿主 fs 可读）
      path.join(res, 'app.asar', 'dsh', 'node_modules'),
    ];
    try {
      // 目录枚举兜底：resources 下任何 app* 条目都试一遍（未来形态再变也能自适应；
      // app.asar 是文件，path.join 出来的候选自然不存在，无害）。
      for (const entry of fs.readdirSync(res)) if (/^app(\..+)?$/.test(entry)) {
        direct.push(path.join(res, entry, 'node_modules'));
        direct.push(path.join(res, entry, 'dsh', 'node_modules'));
      }
    } catch {}
    for (const c of direct) if (!out.includes(c)) out.push(c);
  }
  return out;
}
/** 内核源树（node_modules 目录）dependencies 完整性扫描：递归收集全部包名（含 nested），
 *  逐包核对 dependencies（不含 optional/peer）是否在场。返回 bash 可用的补装列表
 *  （'pkg@range'，单引号包裹）。@deepseek-ai/* 内部包剔除——alpha/rc 未发布 npm，
 *  真缺了只能说明桌面打包有问题，npm 也装不到。 */
function scanMissingDepsAsync(nmDir) {
  const present = new Set();
  const pkgs = [];
  let sinceYield = 0;
  async function collect(dir) {
    let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.name.startsWith('@') && e.isDirectory()) {
        let subs; try { subs = await fs.promises.readdir(p, { withFileTypes: true }); } catch { continue; }
        for (const s of subs) {
          if (!s.isDirectory()) continue;
          present.add(e.name + '/' + s.name); pkgs.push(path.join(p, s.name));
          await collect(path.join(p, s.name, 'node_modules'));
        }
      } else if (e.isDirectory()) {
        present.add(e.name); pkgs.push(p);
        await collect(path.join(p, 'node_modules'));
      }
      if (++sinceYield >= 300) { sinceYield = 0; await new Promise((r) => setImmediate(r)); }
    }
  }
  return collect(nmDir).then(async () => {
    const missing = new Map();
    for (const dir of pkgs) {
      let j; try { j = JSON.parse(await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8')); } catch { continue; }
      for (const [d, r] of Object.entries(j.dependencies || {})) {
        if (present.has(d) || missing.has(d)) continue;
        missing.set(d, r || '*');
      }
    }
    return [...missing]
      .filter(([d]) => !d.startsWith('@deepseek-ai/'))
      .map(([d, r]) => "'" + d + '@' + r + "'");
  });
}

/** WSL 内核树依赖完整性检查：depcheck 脚本 base64 注入（规避 bash 引号地狱），
 *  在 WSL 本地 fs 上扫 agent/node_modules。输出 DEPS_OK / NO_AGENT / MISSING <pkg@range …>。
 *  背景：版本一致 ≠ 树完整——官方壳 WSL 集成自装的 0.1.7-rc.2 树缺 ajv/js-yaml/
 *  resolve.exports（2026-09-25 实证启动即 ERR_MODULE_NOT_FOUND），而「版本一致即跳过」
 *  的两条路（sync 短路 + ensureInstalled）都会放行坏树。 */
const DEPCHECK_CJS = [
  'const fs=require("fs"),path=require("path");',
  'const root=process.argv[2];',
  'if(!fs.existsSync(root)){console.log("NO_AGENT");process.exit(0)}',
  'const present=new Set(),pkgs=[];',
  '(function collect(dir){let es;try{es=fs.readdirSync(dir,{withFileTypes:true})}catch(e){return}',
  'for(const e of es){if(e.name.startsWith("."))continue;const p=path.join(dir,e.name);',
  'if(e.name.startsWith("@")&&e.isDirectory()){let ss;try{ss=fs.readdirSync(p,{withFileTypes:true})}catch(e){continue}',
  'for(const s of ss){if(!s.isDirectory())continue;const sp=path.join(p,s.name);present.add(e.name+"/"+s.name);pkgs.push(sp);collect(path.join(sp,"node_modules"))}}',
  'else if(e.isDirectory()){present.add(e.name);pkgs.push(p);collect(path.join(p,"node_modules"))}}})(root);',
  'const miss=new Map();',
  'for(const d of pkgs){let j;try{j=JSON.parse(fs.readFileSync(path.join(d,"package.json"),"utf8"))}catch(e){continue}',
  'for(const[k,r]of Object.entries(j.dependencies||{})){if(!present.has(k))miss.set(k,r||"*")}}',
  'if(miss.size===0){console.log("DEPS_OK")}',
  'else{console.log("MISSING "+[...miss].map(([k,r])=>k+"@"+r).join(" "))}',
].join('\n');
async function wslDepCheck() {
  const b64 = Buffer.from(DEPCHECK_CJS, 'utf8').toString('base64');
  const script = [
    'set -e',
    'echo ' + b64 + ' | base64 -d > /tmp/dsh-depcheck.cjs',
    'node /tmp/dsh-depcheck.cjs "' + state.installDir + '/agent/node_modules"',
  ].join('\n');
  const res = await runWslAsync(script, { timeoutMs: 2 * 60 * 1000 })
    .catch((e) => ({ ok: false, stdout: '', stderr: String(e && e.message || e) }));
  const out = String(res.stdout || '');
  if (out.includes('DEPS_OK')) return { ok: true, missing: [] };
  if (out.includes('NO_AGENT')) return { ok: true, missing: [], noAgent: true };
  const m = out.match(/MISSING (.+)/);
  if (m) return { ok: false, missing: m[1].trim().split(/\s+/).filter(Boolean) };
  return { ok: false, missing: null, raw: String(res.stderr || out).trim().slice(-300) };
}
/** asar 虚拟树 → 真实镜像目录（WSL /mnt 才能 cp）；幂等：镜像内 dsh 版本一致即复用。
 *  ⚠️ 镜像必须放中立目录（~/.dsh-wsl-panel/kernel-mirror），**不能**放官方壳
 *  resources/app.asar.unpacked——那里有运行中壳进程已加载并锁定的 native 二进制
 *  （2026-09-25 真机实证：整树覆盖 koffi.node 报 EBUSY: resource busy or locked，
 *  同步半途而废），且污染官方壳运行时目录。 */
async function ensureRealSyncSourceAsync(deskRoot, deskVersion, natives) {
  const mirrorVersionDir = path.join(MIRROR_ROOT, 'dsh-' + deskVersion);
  const mirror = path.join(mirrorVersionDir, 'node_modules');
  // resources/app 形态：本身就是真实目录，无需镜像（清单仍会建，走 work/ 但不落 mirror）
  if (!/[\\/]app\.asar[\\/]/.test(deskRoot)) {
    return { nodeModules: deskRoot, mirrorVersionDir, manifest: null, fromAsar: false };
  }
  // 复用条件 = 版本一致 **且** 依赖完整 **且** 账本可校验：上次解包可能半途中断留下半截树
  // （2026-09-25 实证：12318 文件的半截镜像被复用，拷进 WSL 的树缺 51 包）。
  if (readPackageVersion(path.join(mirror, '@deepseek-ai', 'dsh', 'package.json')) === deskVersion) {
    const miss = await scanMissingDepsAsync(mirror);
    if (miss.length === 0) {
      const cached = kman.readManifest(kman.manifestPathFor(mirrorVersionDir));
      const reuse = kman.reusable(cached, { version: deskVersion, natives });
      if (reuse.ok && (await kman.quickVerifyAsync(mirror, cached)).ok) {
        logTail('   复用已有镜像（dsh ' + deskVersion + '，账本校验通过）：' + mirror);
        return { nodeModules: mirror, mirrorVersionDir, manifest: cached, fromAsar: true };
      }
      // 树在、依赖全，只是账本缺失/过期 → 只重建清单，不重拷 433MB
      logTail('   镜像在、依赖完整，但账本缺失/过期（' + (reuse.ok ? '清单与实物不符' : reuse.why) + '）→ 只重建清单');
      return { nodeModules: mirror, mirrorVersionDir, manifest: await buildMirrorManifestAsync(mirror, deskVersion, natives), fromAsar: true };
    }
    logTail('   镜像存在但依赖不全（' + miss.length + ' 个，上次解包可能中断），删除重建…');
    fs.rmSync(mirror, { recursive: true, force: true });
    try { fs.unlinkSync(kman.manifestPathFor(mirrorVersionDir)); } catch { /* 无清单也无害 */ }
  }
  logTail('   内核树在 app.asar 内，解包镜像 → ' + mirror + '（WSL /mnt 才能直读）…');
  await copyTreeAsync(deskRoot, mirror, {
    onProgress: (p) => setProgress({ label: '解包镜像', done: p.done, bytes: p.bytes }),
  });
  clearProgress({ note: '镜像解包完成' });
  return { nodeModules: mirror, mirrorVersionDir, manifest: await buildMirrorManifestAsync(mirror, deskVersion, natives), fromAsar: true };
}

/** 建/写镜像账本（sha256 只在这里算一次；之后靠 quickVerify 便宜短路）。
 *  0.3.3 起走 buildAsync（每 200 文件让路事件循环），进度进 state.progress。 */
async function buildMirrorManifestAsync(nodeModulesDir, deskVersion, natives) {
  const t0 = Date.now();
  const m = await kman.buildAsync(nodeModulesDir, {
    version: deskVersion,
    natives,
    sourceRoot: nodeModulesDir,
    onProgress: (p) => setProgress({ label: '建账本', done: p.done, total: p.total }),
  });
  kman.writeManifest(kman.manifestPathFor(path.dirname(nodeModulesDir)), m);
  clearProgress({ note: '账本完成' });
  logTail('   镜像账本: ' + syncPlan.summarize(m) + '（' + (Date.now() - t0) + 'ms）');
  logEvent('manifest', { event: 'built', version: deskVersion, fileCount: m.fileCount, totalBytes: m.totalBytes, digest: m.digest, ms: Date.now() - t0 });
  return m;
}

/** P0：同步前校验桌面内核源（缺 native 就 1s 内失败，不白花 68s 拷贝）。 */
async function precheckKernelSource(nodeModulesDir) {
  const lacking = DESK_NATIVES.filter((n) => !fs.existsSync(path.join(nodeModulesDir, n, 'package.json')));
  if (lacking.length) {
    throw errors.panelError('NATIVE_MISSING', '桌面内核源缺 native 包: ' + lacking.join(', ') + '（源=' + nodeModulesDir + '）');
  }
  const miss = await scanMissingDepsAsync(nodeModulesDir);
  if (miss.length) {
    logTail('   ⚠ 源树缺依赖 ' + miss.length + ' 个（' + miss.slice(0, 6).join(' ') + '）——WSL 侧依赖检查会兜底');
  }
  return { lacking, miss };
}

/** 读 WSL 内 agent 的账本（失败返回 null → 上层降级全量）。 */
async function readAgentManifest(installDir) {
  const res = await runWslAsync(syncPlan.readAgentManifestScript(installDir), { timeoutMs: 60000 }).catch(() => null);
  const out = String((res && res.stdout) || '');
  if (!out || out.includes('__NO_MANIFEST__')) return null;
  const start = out.indexOf('{');
  if (start < 0) return null;
  try {
    const m = JSON.parse(out.slice(start));
    return m && Array.isArray(m.files) && m.digest ? m : null;
  } catch {
    return null;
  }
}

/** 清理 Windows 侧旧版本产物：镜像目录 dsh-<old> 与 work/ 下旧版 manifest/delta。
 *  P0 原本保留「当前 + 上一版」；v0.3.1 起更新校验通过后只保留当前版本
 *  （用户要求自动清理旧版本备份；旧版本不再留 500MB 级镜像/回退档）。
 *  - 仅删 MIRROR_ROOT 下匹配 dsh-<版本> 的目录与 WORK_DIR 下匹配 manifest-/delta- 的文件；
 *  - 当前版本（currentVersion）永不删；没有 currentVersion 时保守保留最新 keep 个；
 *  - 被占用删除失败只记日志，不抛错、不影响同步结果（下次同步/手动 gc-mirror 再试）。 */
function gcKernelMirror(currentVersion, opts = {}) {
  const root = opts.root || MIRROR_ROOT;
  const workDir = opts.workDir || WORK_DIR;
  const keep = Number(opts.keep) > 0 ? Number(opts.keep) : GC_KEEP_VERSIONS;
  const removed = [];
  const workRemoved = [];
  const failed = [];
  const keepNames = new Set();
  if (currentVersion) keepNames.add('dsh-' + currentVersion);
  try {
    const dirs = fs.readdirSync(root)
      .filter((n) => /^dsh-\d/.test(n))
      .map((n) => ({ name: n, mtime: fs.statSync(path.join(root, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    // 有 currentVersion 时默认只留它；opts.keep>1（兼容旧调用/测试）才按 mtime 补足。
    if (!currentVersion || keep > 1) {
      for (const d of dirs) {
        if (keepNames.size >= keep) break;
        keepNames.add(d.name);
      }
    }
    for (const d of dirs) {
      if (keepNames.has(d.name)) continue;
      try {
        fs.rmSync(path.join(root, d.name), { recursive: true, force: true });
        removed.push(d.name);
      } catch (e) {
        failed.push(d.name + ': ' + String((e && e.code) || e));
      }
    }
  } catch { /* 目录不存在/被占用：不影响同步 */ }
  if (currentVersion) {
    try {
      for (const n of fs.readdirSync(workDir)) {
        const m = /^(manifest|delta)-(.+)\.(json|tsv)$/.exec(n);
        if (!m || m[2] === currentVersion) continue;
        try {
          fs.unlinkSync(path.join(workDir, n));
          workRemoved.push(n);
        } catch (e) {
          failed.push(n + ': ' + String((e && e.code) || e));
        }
      }
    } catch { /* work 目录不存在：无旧账本可清 */ }
  }
  if (removed.length || workRemoved.length) {
    const parts = [];
    if (removed.length) parts.push('旧镜像 ' + removed.length + ' 个（' + removed.join(', ') + '）');
    if (workRemoved.length) parts.push('旧 work 文件 ' + workRemoved.length + ' 个（' + workRemoved.join(', ') + '）');
    logTail('   镜像 GC: 已删除 ' + parts.join('、') + '；只保留当前版本 dsh-' + currentVersion);
    logEvent('mirror', { event: 'gc', removed, workRemoved, keep, current: currentVersion });
  }
  if (failed.length) {
    logTail('   ⚠ 镜像 GC 有 ' + failed.length + ' 项未删掉（不影响同步，稍后重试）: ' + failed.slice(0, 4).join(' | '));
    logEvent('mirror', { event: 'gc-partial', failed, current: currentVersion });
  }
  return removed;
}

/** copyTree 的 async 形态（0.3.3）：逐文件 await + 每 50 项让路事件循环，
 *  期间 2s 轮询可正常响应（修「点同步后约 1 分钟无日志」）；onProgress 每累计 200 文件回调。
 *  0.4.2 修复：递归全程共享进度计数（原实现每层目录各用局部 done/bytes 上报，
 *  导致解包镜像时进度与 MB 反复归零/乱跳）；顶层返回值语义不变。 */
async function copyTreeAsync(src, dest, opts = {}) {
  const root = !opts._progress;
  const st = opts._progress || (opts._progress = { done: 0, bytes: 0, lastEmit: 0 });
  await fs.promises.mkdir(dest, { recursive: true });
  const ents = await fs.promises.readdir(src, { withFileTypes: true });
  let sinceYield = 0;
  for (const e of ents) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      await copyTreeAsync(s, d, opts);
    } else if (e.isFile()) {
      const data = await fs.promises.readFile(s); // 读走 asar 感知 fs
      try {
        // 目标已存在且同大小 → 视为同内容跳过（中断重试时大幅提速；同源覆盖场景足够）
        let same = false;
        try { same = (await fs.promises.stat(d)).size === data.length; } catch {}
        if (!same) await fs.promises.writeFile(d, data); // 写真实盘
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
          throw new Error('镜像写入被占用（' + err.code + '）: ' + d
            + ' —— 该文件正被其他进程锁定；若镜像目录被安全软件/其他进程占用，请关闭相关程序后重试');
        }
        throw err;
      }
      st.done += 1; st.bytes += data.length;
    }
    if (++sinceYield >= 50) { sinceYield = 0; await new Promise((r) => setImmediate(r)); }
    if (typeof opts.onProgress === 'function' && st.done - st.lastEmit >= 200) {
      st.lastEmit = st.done;
      try { opts.onProgress({ done: st.done, bytes: st.bytes }); } catch { /* 进度回调不许影响拷贝 */ }
    }
  }
  // 顶层收尾补发终值：剩余不足 200 个文件时也要让进度落到真实总量
  if (root && typeof opts.onProgress === 'function' && st.done > st.lastEmit) {
    st.lastEmit = st.done;
    try { opts.onProgress({ done: st.done, bytes: st.bytes }); } catch { /* 同上 */ }
  }
  return { done: st.done, bytes: st.bytes };
}
function desktopNodeModulesRoot() {
  if (DESK_NODE_MODULES) return DESK_NODE_MODULES;
  DESK_CANDIDATES = desktopNodeModulesCandidates();
  let best = null;
  for (const c of DESK_CANDIDATES) {
    const v = readPackageVersion(path.join(c, '@deepseek-ai', 'dsh', 'package.json'));
    if (!v) continue;
    if (!best || compareVersions(v, best.version) > 0) best = { root: c, version: v };
  }
  if (best) DESK_NODE_MODULES = best.root;
  return DESK_NODE_MODULES;
}

/** 桌面内核的 native 依赖（JS 壳进树，linux 变体由 npm 装）。
 *  桌面打包只带 win32 变体；漏装任一 linux 变体都会导致该能力在 WSL 失效
 *  （2026-08-29 实证：缺 landlock-run → 沙箱 probe unusable → 极简/工作区模式
 *  bash 拒跑 → 模型只能猜路径报 FS_NOT_FOUND）。 */
const DESK_NATIVES = ['koffi', 'sharp', 'node-addon-require-builtin', '@deepseek-ai/node-addon-system'];
// 2.0.7（0.1.5-rc.1）：landlock-run 并入 @deepseek-ai/node-addon-system（exports ./landlock-run），
// linux-x64 变体在 npm 有发布（optionalDependencies 声明）。

function desktopNativeVersion(name) {
  try {
    const p = path.join(desktopNodeModulesRoot(), name, 'package.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version;
  } catch (e) {
    throw new Error('读取桌面包 ' + name + ' 版本失败: ' + (e && e.message || e));
  }
}

function desktopKernelVersion() {
  try {
    const p = path.join(desktopNodeModulesRoot(), '@deepseek-ai', 'dsh', 'package.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version;
  } catch (e) {
    throw new Error('读取桌面包 dsh 版本失败: ' + (e && e.message || e));
  }
}

/** Windows 路径 → WSL /mnt 路径（同步复制的源定位用）。 */
function winToWslPath(winPath) {
  const m = /^([A-Za-z]):\\(.*)$/.exec(winPath.replace(/\//g, '\\'));
  if (!m) return null;
  return '/mnt/' + m[1].toLowerCase() + '/' + m[2].replace(/\\/g, '/');
}

/** 毫秒 → 日志里用的短时长（12s / 3m05s）。 */
function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (total < 60) return total + 's';
  return Math.floor(total / 60) + 'm' + String(total % 60).padStart(2, '0') + 's';
}

/** 按完整行切分流式输出：跨 chunk 的半行缓存到下次，结束时 flush 剩余半行。 */
function createLinePump(onLine) {
  let rest = '';
  const deliver = (line) => {
    const text = line.replace(/\r$/, '');
    if (!text.trim()) return;
    try { onLine(text.trim()); } catch { /* 回调异常不影响输出收集 */ }
  };
  return {
    push(text) {
      rest += text;
      let idx;
      while ((idx = rest.indexOf('\n')) >= 0) {
        deliver(rest.slice(0, idx));
        rest = rest.slice(idx + 1);
      }
    },
    flush() {
      if (rest) { deliver(rest); rest = ''; }
    },
  };
}

/** 把同步脚本的进度标记（COPY_PROGRESS / COPY_DONE / DELTA_PROGRESS …）格式化成面板日志人话。 */
function formatSyncProgress(line) {
  const l = String(line == null ? '' : line).trim();
  let m = /^COPY_PROGRESS files=(\d+) bytes=(\d+)$/.exec(l);
  if (m) return '   拷入中: ' + m[1] + ' 个文件 · ' + (Number(m[2]) / 1048576).toFixed(1) + 'MB';
  m = /^COPY_DONE bytes=(\d+)$/.exec(l);
  if (m) return '   拷入完成 · ' + (Number(m[1]) / 1048576).toFixed(1) + 'MB（开始剔除非 linux 变体并校验）';
  m = /^DELTA_PROGRESS copied=(\d+) total=(\d+)$/.exec(l);
  if (m) return '   增量拷入中: ' + m[1] + '/' + m[2] + ' 个变化文件';
  m = /^DELTA_BEGIN total=(\d+)$/.exec(l);
  if (m) return '   WSL 内开始增量拷入（共 ' + m[1] + ' 个变化文件）…';
  if (l === 'COPY_BEGIN') return '   WSL 内开始整树拷入（桌面镜像 → agent-staging）…';
  return '   ' + l;
}

/**
 * 异步执行一条 WSL 命令（多行脚本），逐行推日志；绝不阻塞主进程。
 * v0.3.1：完整行缓冲（跨 chunk 不丢不截断）+ stderr 可逐行上报 + 静默心跳
 * （heartbeatMs 内没有任何输出才回调 onHeartbeat(elapsedMs)，让长 cp 期间日志仍在刷新）。
 * @param {string} script
 * @param {{ timeoutMs?: number, onLine?: Function, onStderr?: Function, heartbeatMs?: number, onHeartbeat?: Function, spawnImpl?: Function, distro?: string }} [opts]
 */
function runWslAsync(script, {
  timeoutMs = 30 * 60 * 1000, onLine, onStderr, heartbeatMs = 0, onHeartbeat,
  spawnImpl = spawn, distro,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl('wsl.exe', ['-d', distro || wsl.distroName(), '-e', 'sh', '-lc', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, code: -1, timedOut: false, stdout: '', stderr: String((e && e.message) || e) });
      return;
    }
    let out = '';
    let err = '';
    let killed = false;
    let settled = false;
    let timer = null;
    let hbTimer = null;
    let lastActivity = Date.now();
    const startedAt = lastActivity;
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    const outLines = createLinePump((l) => { if (onLine) onLine(l); });
    const errLines = createLinePump((l) => { if (onStderr) onStderr(l); });
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hbTimer) clearInterval(hbTimer);
      resolve(r);
    };
    timer = setTimeout(() => { killed = true; try { child.kill(); } catch {} }, timeoutMs);
    if (heartbeatMs > 0 && typeof onHeartbeat === 'function') {
      hbTimer = setInterval(() => {
        if (settled) return;
        const now = Date.now();
        if (now - lastActivity >= heartbeatMs) {
          lastActivity = now;
          try { onHeartbeat(now - startedAt); } catch { /* 心跳回调异常不影响命令 */ }
        }
      }, Math.max(20, Math.floor(heartbeatMs / 2)));
      if (hbTimer && typeof hbTimer.unref === 'function') hbTimer.unref();
    }
    child.stdout.on('data', (c) => {
      lastActivity = Date.now();
      const text = outDec.write(c);
      out += text;
      outLines.push(text);
    });
    child.stderr.on('data', (c) => {
      lastActivity = Date.now();
      const text = errDec.write(c);
      err += text;
      errLines.push(text);
    });
    child.on('error', (e) => {
      finish({ ok: false, code: -1, timedOut: false, stdout: out, stderr: err + String((e && e.message) || e) });
    });
    child.on('close', (code) => {
      const tailOut = outDec.end();
      if (tailOut) { out += tailOut; outLines.push(tailOut); }
      const tailErr = errDec.end();
      if (tailErr) { err += tailErr; errLines.push(tailErr); }
      outLines.flush();
      errLines.flush();
      finish({ ok: !killed && code === 0, code, timedOut: killed, stdout: out, stderr: err });
    });
  });
}

/**
 * 同步校验通过后的「旧版本备份」清理：删 WSL 侧 agent-prev（上一版回退档）与残留 staging。
 * Windows 侧镜像/work 由 gcKernelMirror 清。尽力而为：失败只记日志，不回滚已成功的同步；
 * 下次同步（哪怕 skip）或手动 gc-mirror 会再次尝试。只在校验 digest 一致之后调用。
 */
async function cleanupOldVersionBackups(currentVersion) {
  const summary = { mirrors: [], wsl: null, ok: true, warnings: [] };
  try {
    summary.mirrors = gcKernelMirror(currentVersion);
  } catch (e) {
    const why = String((e && e.message) || e);
    summary.warnings.push('镜像: ' + why);
    summary.ok = false;
  }
  try {
    const script = syncPlan.cleanupOldBackupsScript(state.installDir);
    const res = await runWslAsync(script, {
      timeoutMs: 5 * 60 * 1000,
      heartbeatMs: 3000,
      onHeartbeat: (ms) => setProgress({ label: '清理 WSL 旧版本备份', elapsedMs: ms }),
    });
    const out = String(res.stdout || '');
    const m = /CLEANUP_OK\s+freed_kb=(\d+)/.exec(out);
    if (res.ok && m) {
      const freedKb = Number(m[1]) || 0;
      summary.wsl = { ok: true, freedKb };
      logTail(freedKb > 0
        ? '   已删除 WSL 旧版本备份 agent-prev（释放 ' + (freedKb / 1024).toFixed(1) + 'MB）'
        : '   WSL 侧无旧版本备份需要清理');
      logEvent('cleanup', { event: 'wsl-prev', ok: true, freedKb, version: currentVersion });
    } else {
      const why = ((res.stderr || '') + ' ' + out).trim().replace(/\s+/g, ' ').slice(-240)
        || ('exit=' + res.code + (res.timedOut ? ' timeout' : ''));
      summary.wsl = { ok: false, why };
      summary.ok = false;
      summary.warnings.push('WSL: ' + why);
      logTail('   ⚠ WSL 旧版本备份未清理干净（不影响已完成的同步）: ' + why);
      logEvent('cleanup', { event: 'wsl-prev', ok: false, why, version: currentVersion });
    }
  } catch (e) {
    const why = String((e && e.message) || e);
    summary.wsl = { ok: false, why };
    summary.ok = false;
    summary.warnings.push('WSL: ' + why);
    logTail('   ⚠ WSL 旧版本备份未清理干净（不影响已完成的同步）: ' + why);
    logEvent('cleanup', { event: 'wsl-prev', ok: false, why, version: currentVersion });
  }
  return summary;
}

/**
 * 内核同步：把 Windows 桌面包自带的 dsh 内核（resources/app…/node_modules，见
 * desktopNodeModulesRoot 的三代布局注释）增量同步进 WSL，替代「npm 全量下载」——
 * alpha/rc 内核未发布到 npm，且桌面即权威构建产物。
 *
 * 流程（全部实测通过 2026-08-29）：
 *   1. 版本比对：桌面 dsh 版本 vs WSL agent 版本，不一致才同步；
 *   2. agent-staging 内 npm 安装 3 个 native 的 linux 变体（锁桌面包精确版本）；
 *   3. 桌面 node_modules 整树拷入合并（cp 不删 npm 刚装的 linux 变体；win32 变体无害）；
 *   4. 校验 staging 内 dsh 版本 = 桌面版本；
 *   5. 原子切换：agent → agent-prev（临时留档），staging → agent；
 *   6. 落地校验通过后（v0.3.1）：自动清理旧版本备份——C 盘旧镜像/work 旧账本 + WSL agent-prev；
 *      清理失败只记日志不回滚同步；任何一步失败保留旧 agent 原样，绝不破坏现状。
 */
/** 从 `findmnt -no FSTYPE` 输出里取文件系统类型（取最后一行非空；纯函数，便于单测）。 */
function pickFsType(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : 'unknown';
}

/** 同步源（/mnt 侧）的文件系统类型：9p 与 virtiofs 的整树 cp 差一个数量级
 *  （2026-10-05 实测 366MB/12410 文件：9p 冷拷 451s；virtiofs 见 README 基准表）。
 *  这里**只观测**——是否开 `[wsl2] virtiofs=true` 由用户在 %UserProfile%\.wslconfig 决定，
 *  插件不擅自改机器级配置。 */
async function probeSourceFs(wslSrc) {
  const res = await runWslAsync('findmnt -no FSTYPE -T "' + wslSrc + '" 2>/dev/null || echo unknown', { timeoutMs: 15000 })
    .catch(() => null);
  return pickFsType(res && res.stdout);
}

/**
 * 内核同步（P0/P1 重构）：不再"无账本全量 cp"，而是
 *   账本比对 → 同版本同账本直接跳过 → 只按差异增量（cp -al 硬链接 + 只拷变化文件）
 *   → 落账本 → 清理旧版本备份（v0.3.1：只保留当前版本）。全量形态保留为兜底（首次/版本变化/增量失败）。
 *   同步期间：全量每 2s 报拷入进度、增量每 100 个报进度、3s 静默由 runWslAsync 心跳补日志。
 *
 * 互斥与并发：进程内单飞（同一时刻只跑一个同步）+ 跨进程文件锁（多窗口、自动修复与手动同步撞车）。
 */
async function syncKernelFromDesktop() {
  if (syncInFlight) {
    logTail('同步请求合并（已有同步在进行）');
    return syncInFlight;
  }
  syncInFlight = locks.withLock('kernel-sync', () => doSyncKernel()).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

async function doSyncKernel() {
  machine.enter('syncing', '内核同步');
  clearProgress(); // 上一次残留的进度对象清掉，UI 进度条从零开始
  const t0 = Date.now();
  try {
    const r = await syncKernelLocked();
    machine.enter(state.running ? 'ready' : 'idle', '同步完成（' + (r && r.mode) + '）');
    logEvent('sync', { event: 'done', elapsedMs: Date.now() - t0, mode: r && r.mode, version: r && r.version, fileCount: r && r.fileCount });
    return r;
  } catch (e) {
    machine.fail(errors.classifyError(e));
    logEvent('sync', { event: 'failed', elapsedMs: Date.now() - t0, message: String((e && e.message) || e).slice(0, 500) });
    throw e;
  } finally {
    clearProgress({ final: true, note: '同步结束' });
  }
}

async function syncKernelLocked() {
  const step = makeStepLogger();
  const deskRoot = desktopNodeModulesRoot();
  if (!deskRoot) {
    // 失败信息必须自带证据：列出全部探测过的候选，下一次打包形态变化可直接照单加探测。
    throw errors.panelError('DESKTOP_SOURCE_MISSING',
      '未找到桌面包内核源（期望 resources/app*/node_modules/@deepseek-ai/dsh）。已探测：\n  '
      + (DESK_CANDIDATES.join('\n  ') || '（无候选）'));
  }
  const deskVersion = desktopKernelVersion();
  const natives = {};
  for (const n of DESK_NATIVES) natives[n] = desktopNativeVersion(n);
  const nativeSpecs = DESK_NATIVES.map((n) => n + '@' + natives[n]);
  step('native 精确版本（linux 变体）：' + nativeSpecs.join(', '));

  // asar 虚拟树对 WSL /mnt 不可见 → 先落到真实镜像（账本在这里建/复用）
  const src = await ensureRealSyncSourceAsync(deskRoot, deskVersion, natives);
  await precheckKernelSource(src.nodeModules); // 缺 native → 1s 内失败，不白拷 68s
  const wslSrc = winToWslPath(src.nodeModules);
  if (!wslSrc) throw errors.panelError('DESKTOP_SOURCE_MISSING', '无法把桌面包路径转为 /mnt 路径: ' + src.nodeModules);

  step('探测 WSL…（发行版/安装目录/node）');
  await wsl.configureAsync({});
  state.distro = wsl.distroName();
  state.installDir = wsl.installDirLinux();
  logTail('   发行版=' + state.distro + ' 安装目录=' + state.installDir);

  const srcFs = await probeSourceFs(wslSrc);
  logTail('   同步源文件系统: ' + srcFs
    + (srcFs === '9p' ? '（9p；在 %UserProfile%\\.wslconfig 加 [wsl2] virtiofs=true 后整树 cp 快一个数量级，见 README）' : ''));

  const current = await wsl.activeVersionAsync().catch(() => null);
  step('版本比对：桌面包=' + deskVersion + ' | WSL agent=' + (current || '（无）'));

  const manifest = src.manifest || (await buildMirrorManifestAsync(src.nodeModules, deskVersion, natives));
  const agentMan = await readAgentManifest(state.installDir);
  logTail('   账本: 期望 ' + syncPlan.summarize(manifest) + ' | WSL ' + syncPlan.summarize(agentMan));

  const sameVersion = current === deskVersion;

  // 依赖完整性：同版本时必查（约 1s）。**异常时禁止走增量**——增量只覆盖"账本里有的文件"，
  // 修不了"树里缺包"，硬走增量会把坏树原样克隆下去。
  let depsOk = true;
  let depNote = '';
  if (sameVersion) {
    const dc = await wslDepCheck();
    if (dc.ok) {
      if (agentMan && agentMan.digest === manifest.digest) {
        logTail('   版本与账本一致、依赖完整 → 跳过同步（不白拷 ' + manifest.fileCount + ' 文件）');
        step('已是最新，清理历史旧版本备份（C 盘旧镜像/work + WSL agent-prev）…');
        const cleanup = await cleanupOldVersionBackups(deskVersion);
        return {
          message: '已是最新（' + deskVersion + '，' + manifest.fileCount + ' 文件）'
            + (cleanup.ok ? '；旧版本备份已清理' : '；旧版本备份未完全清理（详见日志）'),
          srcFs, mode: 'skip', version: deskVersion, fileCount: manifest.fileCount, cleanup,
        };
      }
    } else {
      depsOk = false;
      depNote = dc.missing ? dc.missing.length + ' 个缺包' : String(dc.raw || '未知');
      logTail('   ⚠ 依赖检查异常（' + depNote + '）→ 本次强制全量（增量修不了缺包）');
    }
  }

  // 增量可行性：同版本 + 两侧都有账本 + 依赖 OK + 差异占比 < 40%
  let mode = 'full';
  let changed = [];
  if (sameVersion && depsOk && agentMan) {
    const d = kman.diff(agentMan, manifest);
    changed = d.added.concat(d.changed);
    const ratio = changed.length / Math.max(1, manifest.fileCount);
    logTail('   差异: 新增 ' + d.added.length + ' / 变更 ' + d.changed.length + ' / 减少 ' + d.removed.length
      + '（' + (ratio * 100).toFixed(1) + '%；减少项不删——linux native 不在桌面账本里）');
    if (changed.length > 0 && ratio < 0.4) mode = 'delta';
    if (changed.length === 0) mode = 'full'; // 账本一致但依赖坏：全量重装 native 更稳
  }

  // 账本/差异表走 /mnt 文件（manifest 1MB+，远超 wsl.exe 32K 命令行上限）
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const workManifest = path.join(WORK_DIR, 'manifest-' + deskVersion + '.json');
  kman.writeManifest(workManifest, manifest);
  const manifestMount = winToWslPath(workManifest);
  let deltaMount = null;
  if (mode === 'delta') {
    const deltaFile = path.join(WORK_DIR, 'delta-' + deskVersion + '.tsv');
    fs.writeFileSync(deltaFile, changed.join('\n') + '\n');
    deltaMount = winToWslPath(deltaFile);
  }

  // 写入端解析（0.4.0）：bin/wslp-writer-x64 就位 → 全量走并行 copy+hash（NDJSON 事件流）；
  // 缺位 → bash cp 兜底（compat 层惯例：新接口优先、老接口兜底）。delta 模式暂不走 writer（MVP 全量）。
  const writerBin = resolveWriterBinary();
  const writerMount = writerBin ? winToWslPath(writerBin) : null;
  logTail('   写入端: ' + (writerMount
    ? 'wslp-writer 并行（' + writerBin.split(/[\\/]/).pop() + '）'
    : 'bash cp 兜底（writer 未就位，bin/wslp-writer-x64 缺失）'));

  async function runSync(kind) {
    const progressLabel = kind === 'delta' ? '增量拷入' : '拷入';
    const script = kind === 'delta'
      ? syncPlan.deltaSyncScript({ dir: state.installDir, src: wslSrc, version: deskVersion, natives, changed, deltaMount, manifestMount, writer: writerMount, workers: 16 })
      : syncPlan.fullSyncScript({ dir: state.installDir, src: wslSrc, version: deskVersion, natives, nativeSpecs, manifestMount, writer: writerMount, workers: 16 });
    step('执行' + (kind === 'delta' ? '增量同步（' + changed.length + ' 个变化文件）' : '全量同步（native 补装 + 整树拷贝' + (writerMount ? ' · writer' : '') + '）') + '…');
    const res = await runWslAsync(script, {
      // 行路由（sync-plan.routeSyncLine 纯函数）：writer NDJSON → 进度/事件；文本标记 → 进度；其余 → 日志
      onLine: (l) => {
        const r = syncPlan.routeSyncLine(l);
        if (r.kind === 'writer-progress') { setProgress({ label: progressLabel, done: r.done, total: r.total, bytes: r.bytes }); return; }
        if (r.kind === 'copy-progress') { setProgress({ label: '拷入', done: r.files, total: manifest.fileCount, bytes: r.bytes }); return; }
        if (r.kind === 'delta-progress') { setProgress({ label: '增量拷入', done: r.copied, total: r.total }); return; }
        if (r.kind === 'writer-start') return; // 进度条已接管，start 事件静默
        if (r.kind === 'writer-verify') { logTail('   writer 校验: digest ' + (r.digestOk ? '一致 ✓' : '不一致 ✗') + '（' + String(r.digest || '').slice(7, 19) + '）'); return; }
        if (r.kind === 'writer-error') { logTail('   ⚠ writer: ' + r.message); return; }
        if (r.kind === 'writer-done') { logTail('   writer 完成: ' + r.files + ' 文件 · ' + (r.bytes / 1048576).toFixed(1) + 'MB · ' + (r.elapsedMs / 1000).toFixed(1) + 's'); return; }
        logTail(formatSyncProgress(r.line));
      },
      onStderr: (l) => logTail('   stderr| ' + l),
      heartbeatMs: 3000,
      onHeartbeat: (ms) => setProgress({ elapsedMs: ms }),
    });
    const out = String(res.stdout || '');
    return { res, out, ok: res.ok && out.includes('SYNC_OK') };
  }

  let attempt = await runSync(mode);
  if (!attempt.ok && mode === 'delta') {
    // 增量失败（旧树缺失 / native 版本不符 / 源文件缺失）→ 降级全量，一次即可
    const why = (attempt.res.stderr || attempt.out || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    logTail('   ⚠ 增量失败（' + why + '），降级为全量同步…');
    logEvent('sync', { event: 'delta-fallback', why: String(why).slice(0, 300) });
    mode = 'full';
    attempt = await runSync('full');
  }
  if (!attempt.ok) {
    const tail = (attempt.res.stderr || attempt.out || '').split(/\r?\n/).slice(-15).join('\n');
    throw errors.panelError('SYNC_FAILED', '内核同步失败（exit=' + attempt.res.code + (attempt.res.timedOut ? '，超时' : '') + '）:\n' + tail);
  }

  // 落地校验：WSL 侧账本必须与期望 digest 一致，否则宁可报错也不假装成功
  const after = await readAgentManifest(state.installDir);
  if (!after || after.digest !== manifest.digest) {
    throw errors.panelError('MANIFEST_MISMATCH',
      '同步后 WSL 账本不一致（' + ((after && after.digest) || '无') + ' ≠ ' + manifest.digest + '）');
  }
  wsl.invalidateVersionCache();
  state.agentVersion = deskVersion;
  step('同步完成；agent=' + deskVersion + '（' + mode + '）');
  step('清理上一版本备份（C 盘旧镜像/work + WSL agent-prev）…');
  const cleanup = await cleanupOldVersionBackups(deskVersion);
  state.lastSync = {
    at: new Date().toISOString(), mode, version: deskVersion, fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes, digest: manifest.digest,
    changed: mode === 'delta' ? changed.length : null, srcFs,
    cleanup: { ok: cleanup.ok, mirrors: cleanup.mirrors, wsl: cleanup.wsl },
  };
  return {
    message: '内核已同步：' + (current || '无') + ' → ' + deskVersion + '（' + mode
      + (mode === 'delta' ? '，' + changed.length + ' 个变化文件' : '') + '）'
      + (cleanup.ok ? '；旧版本备份已清理' : '；旧版本备份未完全清理（详见日志）'),
    srcFs, mode, version: deskVersion, fileCount: manifest.fileCount, digest: manifest.digest, cleanup,
  };
}

// ---- 官方 RPC 结果信封（0.1.5-rc.x 契约，实证见 @deepseek-ai/dsh-client-connection）----
//   host 侧 handler 的返回值被**原样**塞进 { type:'server-response', rpcId, result }（不包装），
//   而客户端 parseConnectionResponse 要求 result 恰好是：
//     成功 { ok:true, value:<record> }；失败 { ok:false, error:{ code, message, details } }。
//   ⚠️ 旧实现返回 { ok:true, state } / { ok:false, error:'<文本>' }：后者的**字符串 error** 正好
//   踩中契约 —— 客户端抛 TypeError("connection: invalid server-response result")，
//   于是任何失败（含内核同步的真实原因）都被改写成这句看不懂的话（2026-09-17 用户实证）。
//   ⇒ dispatch() 只返回/抛出**纯数据**，信封统一由下面两个函数在 RPC 边界构造。
function okResult(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : { message: value === undefined || value === null ? '' : String(value) };
  return { ok: true, value: v };
}
function errorResult(e, code) {
  // P1：失败信封带可编程 code + retryable + hint（UI 据此决定「重试」还是「给一条命令」）。
  const env = errors.envelopeError(e);
  if (code && typeof code === 'string') env.error.code = code;
  env.error.message = env.error.message || String((e && e.message) || e || '未知错误');
  return env;
}

/** 业务分发：成功返回纯数据（会被 okResult 包成 value），失败**抛错**（由 RPC 边界转成失败信封）。 */
async function dispatch(method, args) {
  switch (method) {
    case 'diag':
      diag('client-probe', 'layout', args || {});
      return { message: 'ok' };
    case 'status':
      return { state: snapshot() };
    case 'start': {
      const r = await startWsl();
      if (!r.ok) throw new Error(r.error || '启动失败');
      return { url: r.url, message: r.message || '已启动' };
    }
    case 'stop':
      await stopWsl();
      return { message: '已停止' };
    case 'sync-kernel':
      return await syncKernelFromDesktop();
    case 'diag-bundle':
      return await exportDiagBundle(args || {});
    case 'gc-mirror': {
      const cur = state.agentVersion || (await wsl.activeVersionAsync().catch(() => null));
      const removed = gcKernelMirror(cur);
      return { message: removed.length ? '已清理 ' + removed.length + ' 个旧镜像（只保留当前版本）' : '镜像已只保留当前版本（无旧镜像可清理）', removed };
    }
    case 'sync-models':
      return { message: syncModels() };
    default:
      throw new Error('unknown action: ' + method);
  }
}

// ---- 应用级诊断（console 不进壳日志，写文件最稳）----
let DIAG_PATH = null;
function diag(pathName, key, value) {
  try {
    const fs = require('node:fs');
    if (DIAG_PATH === null) {
      const os = require('node:os');
      const p = require('node:path');
      DIAG_PATH = p.join(os.homedir(), 'dsh-wsl-panel-diag.json');
    }
    let state = {};
    try { state = JSON.parse(fs.readFileSync(DIAG_PATH, 'utf8')); } catch {}
    const arr = state[key] || [];
    arr.push({ at: new Date().toISOString(), value });
    state[key] = arr.slice(-30);
    fs.writeFileSync(DIAG_PATH, JSON.stringify(state, null, 1));
  } catch {}
}

const name = 'dsh-wsl-panel';

/** 插件自身版本（诊断包/日志用；读不到返回空串，不影响功能）。 */
function pluginVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}
function readDiagFile() {
  try { return JSON.parse(fs.readFileSync(DIAG_PATH || path.join(OS.homedir(), 'dsh-wsl-panel-diag.json'), 'utf8')); } catch { return null; }
}

/**
 * P1：一键诊断包。收：版本三元组、状态机快照、最近错误（code/retryable）、账本摘要、
 * 镜像列表、WSL 探针结果、settings 结构（**只键名，不含值**）、日志文件、布局诊断条目。
 * 绝不打包 .credentials.yaml。
 */
async function exportDiagBundle(args) {
  const pre = await wslPreflight.probeWslAccess({ spawn, decode: wsl.decodeWslText })
    .catch((e) => ({ ok: false, skipped: String((e && e.message) || e) }));
  let settingsShape = null;
  try {
    settingsShape = diagBundle.yamlTopKeys(fs.readFileSync(path.join(OS.homedir(), '.dsh', 'settings.yaml'), 'utf8'));
  } catch { /* 没有 settings 不影响诊断 */ }
  const payload = {
    plugin: { name, version: pluginVersion() },
    desktop: {
      kernelVersion: (() => { try { return desktopKernelVersion(); } catch { return null; } })(),
      resolvedRoot: DESK_NODE_MODULES,
      candidates: DESK_CANDIDATES,
    },
    machine: machine.snapshot(),
    state: {
      running: state.running, url: state.url, distro: state.distro, installDir: state.installDir,
      agentVersion: state.agentVersion, lastSync: state.lastSync, mirror: listMirrors(),
    },
    preflight: { ok: !!pre.ok, code: /** @type {any} */ (pre).code || null, skipped: /** @type {any} */ (pre).skipped || null, message: /** @type {any} */ (pre).message ? String(/** @type {any} */ (pre).message).slice(0, 400) : null },
    settingsShape,
    diagFile: readDiagFile(),
    args: args && typeof args === 'object' ? { note: String(args.note || '') } : {},
  };
  const b = diagBundle.buildDiagBundle({ payload, logFiles: logger.files() });
  logTail('诊断包已生成: ' + (b.zip || b.dir));
  logEvent('diag', { event: 'bundle', dir: b.dir, zip: b.zip, bytes: b.bytes });
  return { message: '诊断包已生成', path: b.zip || b.dir, dir: b.dir, bytes: b.bytes };
}

function apply(ctx) {
  // 官方 client-connection RPC 通道（service 名 "connection"；与 dsh-mnemon 同款）：
  //   必须在 ctx.inject 回调里取 —— connection 服务在 apply 阶段尚未挂载，
  //   ctx.get('connection') 会得到 undefined（v0.4 诊断实证），inject 回调在服务就绪后触发。
  //   client POST /dsh-wsl-panel/body → rpc handler → 返回 result（fullResponse 信封）
  diag('apply', 'hooks', { hasInject: typeof ctx.inject === 'function' });
  let mounted = false;

  function mount(webContext, via) {
    if (mounted) return;
    const connection = webContext && webContext.connection;
    if (!connection || (!connection.rpc && !connection.fetch)) {
      diag(via, 'connection-unavailable', { hasWebContext: !!webContext });
      return;
    }
    const recover = async (endpoint, payload) => {
      const method = String((payload && payload.method) || '');
      try {
        return okResult(await dispatch(method, payload && payload.args));
      } catch (e) {
        // 真实失败原因必须同时进：①面板日志（status 拉取可见）②失败信封（UI 直接展示）
        const human = wslPreflight.decorateMessage(String((e && e.message) || e));
        logTail('RPC 失败(' + method + '): ' + human);
        diag('rpc', 'error', { method, error: String((e && e.stack) || e) });
        return errorResult(wslPreflight.decorateError(e));
      }
    };
    try {
      const compat = resolveCompat(ctx);
      const descriptor = (compat && typeof compat.ensureRpcChannel === 'function')
        ? compat.ensureRpcChannel(webContext, connection, {
            plugin: 'dsh-wsl-panel',
            name: 'dsh-wsl-panel',
            channel: '/dsh-wsl-panel',
            handler: recover,
            options: { authority: 'loopback' },
            logger: (m) => diag('compat', 'note', m),
          })
        : null;
      if (!descriptor || descriptor.tier === 'none') {
        // 兼容层不可用或三级全失败：如实上报，不假装挂上了
        diag(via, 'rpc-mount-failed', descriptor ? JSON.stringify(descriptor.attempts || []) : 'compat unavailable');
        return;
      }
      mounted = true;
      diag(via, 'rpc-mounted', { endpoint: '/dsh-wsl-panel', tier: descriptor.tier, transports: descriptor.transports });
      // 把「本插件走了哪一档」写进统一报告（dsh-compat 的服务在时由它聚合）。
      // 注意：mount 被 ctx.inject 回调调用，**必须保持返回 undefined** —— cordis 把 inject 回调当 effect，
      // 返回非 disposer 会抛 TypeError: Invalid effect（2026-09-22 skill-manager 真机踩过）。
      try { compat.writeReport({ plugin: 'dsh-wsl-panel', records: compat.records() }); } catch { /* 报告失败不影响挂载 */ }
    } catch (e) {
      diag(via, 'error', String(e && e.stack || e));
    }
  }

  // ⚠️ 回调体显式包块、不返回值：inject 回调被 cordis 视作 effect（返回非 disposer = TypeError: Invalid effect）
  ctx.inject(['connection'], (webContext) => { mount(webContext, 'inject'); });

  // dsh 0.1.5-rc.1 兜底：部分第三方插件的 inject(['connection']) 回调根本不触发
  // （connection 服务对本 fiber 不可见），通道不注册 → 面板按钮 POST 得到 405。
  // v0.6：改为 0.5s × 60 次轮询直到挂载成功（一次性 setTimeout 在热重载时
  // 可能被丢弃，2026-09-10 实证），同时 ctx.get / reflect.get 双通道取服务。
  let polls = 0;
  const timer = setInterval(() => {
    polls += 1;
    if (mounted || polls > 60) {
      if (!mounted) diag('fallback', 'gave-up', { polls });
      clearInterval(timer);
      return;
    }
    try {
      const c = (typeof ctx.get === 'function' ? ctx.get('connection') : undefined)
        || (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('connection') : undefined);
      if (!c) {
        if (polls === 1 || polls === 30) diag('fallback', 'no-connection', { polls });
        return;
      }
      mount({ connection: c }, 'fallback');
      if (mounted) clearInterval(timer);
    } catch (e) {
      diag('fallback', 'error', String((e && e.stack) || e));
      clearInterval(timer);
    }
  }, 500);
  if (timer && typeof timer.unref === 'function') timer.unref();

  diag('apply', 'result', { mounted });
  return () => { clearTimeout(timer); machine.enter('idle', 'dispose'); stopWsl().catch(() => {}); };
}

module.exports = {
  name,
  apply,
  // 单测/诊断入口（同 wsl-backend 的 _internals 约定）：不触发 apply 也能实证内核源探测与信封形状。
  _internals: {
    desktopNodeModulesRoot,
    desktopNodeModulesCandidates,
    desktopKernelVersion,
    desktopNativeVersion,
    winToWslPath,
    pickFsType,
    dispatch,
    okResult,
    errorResult,
    snapshot,
    // 纠错层（wsl.exe 服务级失败识别）——单测与现场诊断入口
    wslPreflight,
    // ---- P0/P1 工程化基建（2026-12-06）----
    errors,
    machine,
    locks,
    kman,
    syncPlan,
    diagBundle,
    logger,
    pluginVersion,
    syncKernelFromDesktop,
    cleanupOldVersionBackups,
    runWslAsync,
    formatDuration,
    formatSyncProgress,
    ensureRealSyncSourceAsync,
    buildMirrorManifestAsync,
    precheckKernelSource,
    copyTreeAsync,
    scanMissingDepsAsync,
    setProgress,
    clearProgress,
    progressNdjsonDue,
    resolveWriterBinary,
    gcKernelMirror,
    readAgentManifest,
    exportDiagBundle,
    listMirrors,
    paths: { PANEL_ROOT, MIRROR_ROOT, WORK_DIR, GC_KEEP_VERSIONS },
  },
};
