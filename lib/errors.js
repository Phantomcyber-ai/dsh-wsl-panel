// dsh-wsl-panel —— 统一错误码表（P1 工程化）
//
// 为什么需要：v0.2.11 之前失败只给"人话文案"（字符串），客户端拿到后无法程序化分支——
// 该重试的、该改配置的、该找用户的，全都只能由人读文字判断。这里把失败分成
// **可编程的 code + 是否可重试 + 一句排查方向**，供三处共用：
//   ① RPC 失败信封 { ok:false, error:{ code, message, details:{retryable,hint} } }
//   ② 面板 UI（按 retryable 决定显示"重试"还是"给你一条命令"）
//   ③ 结构化日志 / 诊断包
//
// 与 wsl-preflight 的分工：wsl.exe 的「服务级失败」指纹识别仍归 wsl-preflight（已有回归钉住），
// 本模块只负责**归类 + 补充人话 + 给出 code**，不改写指纹判定逻辑。

'use strict';

const wslPreflight = require('./wsl-preflight.js');

/** code → { retryable, hint }。新增 code 必须同时补 hint（诊断包会原样导出）。 */
const CODES = {
  WSL_ACCESS_DENIED: {
    retryable: false,
    hint: '在 DSH Desktop 正常宿主（danger-full-access）或普通权限终端里操作——受限令牌下 wsl.exe 拒绝一切服务调用。',
  },
  WSL_SERVICE_ERROR: {
    retryable: true,
    hint: '先手工跑 `wsl --status` 复核 wsl.exe/wslservice 状态，再重试。',
  },
  WSL_SPAWN_FAILED: {
    retryable: false,
    hint: '确认 PATH 上能找到 wsl.exe（`where wsl`），以及 WSL 功能已启用。',
  },
  DESKTOP_SOURCE_MISSING: {
    retryable: false,
    hint: '确认 DSH Desktop 已安装：resources/app*/node_modules 或 resources/app.asar/dsh/node_modules 存在。',
  },
  NATIVE_MISSING: {
    retryable: false,
    hint: '桌面内核源缺 native 包（koffi/sharp/node-addon-*）——重装或升级 DSH Desktop 后重试。',
  },
  MANIFEST_MISMATCH: {
    retryable: true,
    hint: 'WSL 内 agent 树与 manifest 不一致（可能被手工改动/上次中断），重跑同步会自动走全量。',
  },
  VERSION_MISMATCH: {
    retryable: true,
    hint: '同步后 WSL 内 dsh 版本与桌面不一致——检查桌面内核源与 native 精确版本。',
  },
  SYNC_FAILED: {
    retryable: true,
    hint: '看面板日志尾部；失败时旧 agent 原样保留，没有被破坏。',
  },
  LOCK_BUSY: {
    retryable: true,
    hint: '另一个同步/启动正在进行。等它结束；若确认无进程在跑，删掉 ~/.dsh-wsl-panel/locks 下的陈旧锁。',
  },
  READY_TIMEOUT: {
    retryable: true,
    hint: '内核已拉起但未打印就绪 URL——看日志里 node/npm 的输出行。',
  },
  PROXY_FAILED: {
    retryable: true,
    hint: '本地认证代理起不来（端口耗尽/回环被封），重试一次；仍失败则导出诊断包。',
  },
  DEPCHECK_FAILED: {
    retryable: true,
    hint: '依赖完整性检查本身失败（不阻塞启动）；可在设置页重跑「内核同步」修复。',
  },
  DIAG_FAILED: {
    retryable: true,
    hint: '诊断包写入失败（磁盘/权限）；可直接看面板日志尾部。',
  },
  INTERNAL: {
    retryable: true,
    hint: '未归类的内部错误——请导出诊断包。',
  },
};

/** 已经是 code 的错误（我们主动 throw 的那些）→ 保留，不降级成 INTERNAL。 */
function isKnownCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(CODES, code);
}

/**
 * 构造带 code 的错误（调用方 throw 用）。
 * @param {string} code 见 CODES
 * @param {string} message 人话（可被 wsl-preflight 二次加工）
 * @param {object} [details] 附加信息（进信封 details）
 */
function panelError(code, message, details) {
  const e = /** @type {Error & { code?: string, details?: any }} */ (new Error(String(message == null ? '' : message)));
  e.code = code;
  if (details && typeof details === 'object') e.details = details;
  return e;
}

// spawn/fs 层常见的 node 错误码 → 本插件语义码
const NODE_CODE_MAP = {
  ENOENT: 'WSL_SPAWN_FAILED',
  EACCES: 'WSL_ACCESS_DENIED',
  EPERM: 'WSL_ACCESS_DENIED',
  ETIMEDOUT: 'READY_TIMEOUT',
  EADDRINUSE: 'PROXY_FAILED',
  ENOSPC: 'DIAG_FAILED',
};

/**
 * 归类任意错误 → { code, retryable, message, details }
 * 顺序：① 显式 code ② wsl.exe 指纹 ③ message 关键字 ④ INTERNAL。
 * message 会经 wsl-preflight.decorateMessage（幂等），保证文案与旧版一致。
 * @param {any} err
 * @returns {{code:string, retryable:boolean, message:string, details:object}}
 */
function classifyError(err) {
  const raw = String((err && err.message) || err || '').trim();
  const message = wslPreflight.decorateMessage(raw) || '未知错误';

  let code = null;
  if (err && isKnownCode(err.code)) code = err.code;
  if (!code) {
    const f = wslPreflight.classifyWslFailure(raw);
    if (f) code = f.kind === 'access-denied' ? 'WSL_ACCESS_DENIED' : 'WSL_SERVICE_ERROR';
  }
  if (!code && err && NODE_CODE_MAP[err.code]) code = NODE_CODE_MAP[err.code];
  if (!code) {
    if (/未找到桌面包内核源|内核源/.test(raw)) code = 'DESKTOP_SOURCE_MISSING';
    else if (/缺 native|native 变体/.test(raw)) code = 'NATIVE_MISSING';
    else if (/内核同步失败|同步失败/.test(raw)) code = 'SYNC_FAILED';
    else if (/未就绪|no URL|超时/.test(raw)) code = 'READY_TIMEOUT';
    else if (/锁|lock/i.test(raw)) code = 'LOCK_BUSY';
  }
  if (!code) code = 'INTERNAL';

  const spec = CODES[code] || CODES.INTERNAL;
  const details = Object.assign(
    { retryable: !!spec.retryable, hint: spec.hint, at: new Date().toISOString() },
    (err && err.details && typeof err.details === 'object') ? err.details : {},
  );
  return { code, retryable: !!spec.retryable, message, details };
}

/** 官方 RPC 失败信封（0.1.5-rc.x 契约）：{ ok:false, error:{ code, message, details } }。 */
function envelopeError(err) {
  const f = classifyError(err);
  return { ok: false, error: { code: f.code, message: f.message, details: f.details } };
}

module.exports = {
  CODES,
  isKnownCode,
  panelError,
  classifyError,
  envelopeError,
  _internals: { NODE_CODE_MAP },
};
