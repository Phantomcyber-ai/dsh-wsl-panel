// dsh-wsl-panel —— wsl.exe「服务级失败」探针与人话化（纠错层，**只读**）
//
// 为什么需要它（2026-10-05 真机实证，WSL 3.0.1.0）：
//   在 Low 完整性 / 受限令牌的会话里（正是本插件立项要绕开的「受限令牌」环境），
//   wsl.exe 的**一切服务操作**都以 `Wsl/E_ACCESSDENIED` 失败，形态有三个特征：
//     · 退出码 = **-1**（0xFFFFFFFF），不是 0，也不是 1；
//     · 错误文本是 **UTF-16LE 且写在 stdout**，stderr 为空；
//     · 只有 `wsl --version` / `wslc --version`（不碰服务）成功。
//   注（2026-12-05 实测，wslc 3.0.5.0）：`--version` 走客户端本地路径，不建会话、不建盘；
//   而 `wslc images` / `info` / `run` 等任何**服务侧**子命令都会即时创建
//   %LOCALAPPDATA%\wslc\sessions\wslc-cli-<user>\storage.vhdx（约 590MB 基线，
//   VHDX 动态盘不会自动回收）——诊断时优先只用 `--version`，免得凭空多出 600MB。
//   vendored `wsl-backend.js` 的 `wslListDistrosAsync` 只看退出码（非 0 → 返回空列表），
//   于是上层拿到空清单，报出误导性的「未检测到 WSL 发行版。请确认已安装 WSL（wsl --install）」
//   —— 真实原因被整条吞掉，正是本插件 README 明令禁止的失败方式。
//
// 策略：**不改 vendored 原件**（README 声明「MIT、未改动」，回归用 sha256 钉在 test/smoke.mjs），
// 而在插件侧补一层：① start 前主动探一次服务可见性，失败即给人话错误；
// ② RPC 边界把任何携带该指纹的错误文本补齐说明（幂等）。
//
// 本模块零依赖、可注入（spawn/decode 由调用方传），纯函数部分直接单测。

'use strict';

const WSL_ERR_CODE_RE = /(?:错误代码|Error code)\s*[:：]\s*([A-Za-z0-9_./\\-]+)/i;
const ACCESS_DENIED_RE = /E_ACCESSDENIED|拒绝访问|Access is denied/i;
/** 幂等标记：已人话化的文本不再重复加工（两类人话文案都要认，否则服务级错误会被二次包装）。 */
const MARK = '［WSL 访问被拒］';
const SERVICE_MARK = '［WSL 服务错误］';

function clean(text) {
  return String(text == null ? '' : text).replace(/\u0000/g, '').trim();
}

/**
 * 纯函数：判定一段 wsl.exe 输出是不是「服务级失败」。
 * 只认强特征（E_ACCESSDENIED / `错误代码： Wsl/xxx` / `Error code: Wsl/xxx`），
 * 其余情况（例如真没装发行版时打印的用法提示）返回 null —— 交给 vendored 后端的既有文案。
 * @param {string} text 已解码文本（stdout + stderr 合并）
 * @returns {{kind:'access-denied'|'service-error', code:string, detail:string}|null}
 */
function classifyWslFailure(text) {
  const t = clean(text);
  if (!t) return null;
  const m = WSL_ERR_CODE_RE.exec(t);
  const accessDenied = ACCESS_DENIED_RE.test(t) || (m ? ACCESS_DENIED_RE.test(m[1]) : false);
  const code = m ? m[1] : (accessDenied ? 'Wsl/E_ACCESSDENIED' : '');
  if (!code && !accessDenied) return null;
  // detail：首行 + 代码行（够定位，且不把整段帮助文本灌进 UI）
  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const head = lines.slice(0, 2).join(' ');
  return { kind: accessDenied ? 'access-denied' : 'service-error', code: code || 'Wsl/unknown', detail: head.slice(0, 300) };
}

/** 访问被拒的人话文案（含排查方向；明确否定「没装 WSL」这个误判）。 */
function accessDeniedMessage(f) {
  return MARK + 'wsl.exe 拒绝了本次调用（' + f.code + '）：当前会话的令牌不完整（低完整性 / 受限令牌），'
    + 'wsl.exe 无法访问发行版与容器运行时 —— `wsl -l`、`wsl --status`、`wsl -d <distro> …`、`wslc …` 会全部返回该错误，'
    + '只有 `wsl --version`/`wslc --version`（不访问服务）正常。\n'
    + '这不是「没装 WSL」，也不是发行版缺失：请在 DSH Desktop 正常宿主或普通权限终端里操作；受限令牌下本面板无法枚举/启动发行版。\n'
    + 'wsl.exe 原始输出：' + f.detail;
}

/** 其它服务级错误（`Wsl/<组件>/…`）的人话文案。 */
function serviceErrorMessage(f) {
  return '［WSL 服务错误］wsl.exe 返回 ' + f.code + '：' + f.detail
    + '\n（该错误来自 wsl.exe/wslservice 本身，不是插件状态；可先手工执行 `wsl --status` 复核。）';
}

/** 把分类结果转成展示文案。 */
function describeFailure(f) {
  if (!f) return '';
  return f.kind === 'access-denied' ? accessDeniedMessage(f) : serviceErrorMessage(f);
}

/**
 * 幂等：把含服务级失败指纹的文本换成人话说明（已人话化则原样返回）。
 * 用于 RPC 边界的失败信封与启动失败文案 —— 六条方法（status/start/stop/sync-kernel/sync-models/diag）
 * 全部经此，避免任何一条再吞掉真实原因。
 * @param {string} message
 * @returns {string}
 */
function decorateMessage(message) {
  const msg = String(message == null ? '' : message);
  if (!msg || msg.includes(MARK) || msg.includes(SERVICE_MARK)) return msg;
  const f = classifyWslFailure(msg);
  if (!f) return msg;
  return describeFailure(f) + '\n—— 原始错误：' + msg;
}

/** decorateMessage 的 Error 版（原地改 message 并返回该 err）。 */
function decorateError(err) {
  try { if (err && err.message) err.message = decorateMessage(err.message); } catch {}
  return err;
}

/**
 * 前置探针：跑一次 `wsl.exe -l -q`，只回答「服务可见吗 / 失败属于哪一类」。
 * 不解析发行版名 —— 那是 vendored 后端的职责，因此这里不复制它的逻辑。
 * 无法判定的失败（例如真没装发行版）返回 `{ok:true}`，让 vendored 后端按既有文案处理。
 * spawn/decode 由调用方注入（产品传真实 child_process.spawn + wsl.decodeWslText；单测传桩）。
 * @param {{spawn:Function, wslExe?:string, timeoutMs?:number, decode?:Function}} opts
 * @returns {Promise<{ok:boolean, code?:number, failure?:object, message?:string, raw?:string, skipped?:string}>}
 */
function probeWslAccess(opts = {}) {
  const spawnFn = opts.spawn;
  if (typeof spawnFn !== 'function') throw new TypeError('probeWslAccess 需要注入 spawn');
  const wslExe = opts.wslExe || 'wsl.exe';
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
  const decode = typeof opts.decode === 'function' ? opts.decode : (b) => Buffer.from(b).toString('utf8');
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawnFn(wslExe, ['-l', '-q'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return done({ ok: true, skipped: 'wsl.exe spawn 失败：' + String((e && e.message) || e) });
    }
    if (!child || !child.stdout || !child.stderr) return done({ ok: true, skipped: 'spawn 返回值不完整' });
    const out = [];
    const err = [];
    const timer = setTimeout(() => { try { child.kill(); } catch {} done({ ok: true, skipped: '探针超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => out.push(Buffer.from(c)));
    child.stderr.on('data', (c) => err.push(Buffer.from(c)));
    child.on('error', () => { clearTimeout(timer); done({ ok: true, skipped: 'wsl.exe 不可用' }); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const stdout = decode(Buffer.concat(out));
      const stderr = decode(Buffer.concat(err));
      const text = [stdout, stderr].filter((s) => String(s || '').trim()).join('\n');
      const failure = classifyWslFailure(text);
      if (failure) return done({ ok: false, code, failure, message: describeFailure(failure), raw: clean(text) });
      done({ ok: true, code });
    });
  });
}

module.exports = {
  classifyWslFailure,
  describeFailure,
  decorateMessage,
  decorateError,
  probeWslAccess,
  MARK,
  SERVICE_MARK,
  // 单测用（改写注入面时保持稳定）
  _patterns: { WSL_ERR_CODE_RE, ACCESS_DENIED_RE },
};
