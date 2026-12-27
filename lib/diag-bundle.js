// dsh-wsl-panel —— 诊断包（P1 工程化）
//
// 旧实现把诊断散在 `~/dsh-wsl-panel-diag.json` 与内存日志里，出问题只能让用户截图/口述。
// 这里一键收集成**一个可附件的包**：
//   ~/.dsh-wsl-panel/diag/<ts>/   →  payload.json / panel-*.ndjson / README.md
//   ~/.dsh-wsl-panel/diag/<ts>.zip → 上述目录的 zip（用 Windows 自带 tar.exe -a）
//
// 纪律：**绝不打包密钥**。settings 只导键名结构；credentials 一律不读。

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function tsStamp(now) {
  const d = new Date(now || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function defaultRoot() {
  return path.join(os.homedir(), '.dsh-wsl-panel', 'diag');
}

const README = [
  '# dsh-wsl-panel 诊断包',
  '',
  '这个包用于定位「WSL 内核托管」问题，内容：',
  '',
  '- `payload.json` —— 版本三元组、状态机快照、最近一次错误（含 code/retryable）、',
  '  内核镜像与清单摘要、WSL 发行版/运行时、同步源文件系统类型、插件诊断条目、环境。',
  '- `panel-*.ndjson` —— 结构化日志（每行一个 JSON，可用 jq/grep 过滤）。',
  '- `README.md` —— 本说明。',
  '',
  '**不含任何密钥**：settings 只导键名结构，`.credentials.yaml` 一律不读不打包。',
  '复现问题时请附：本包 + 点「启动/内核同步」的时间点 + 面板日志最后 20 行。',
].join('\n');

/** 只保留结构（键名），值一律省略——settings 里可能有端点/模型名，也可能混入密钥。 */
function redactShape(value, depth = 0) {
  if (depth > 4) return '…';
  if (Array.isArray(value)) return value.slice(0, 3).map((v) => redactShape(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = redactShape(value[k], depth + 1);
    return out;
  }
  return typeof value;
}

/** 极简 YAML 顶层结构提取（不引依赖）：只取顶层键与前两层的键名。 */
function yamlTopKeys(text) {
  const out = {};
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(raw);
    if (m) { current = m[1]; out[current] = out[current] || {}; continue; }
    const sub = /^\s{2,}([A-Za-z0-9_.-]+)\s*:/.exec(raw);
    if (sub && current) out[current][sub[1]] = typeof out[current][sub[1]];
  }
  return out;
}

/**
 * 写诊断包。
 * @param {{payload:object, logFiles:string[], root?:string, now?:number, useZip?:boolean}} o
 * @returns {{dir:string, file:string, zip:string|null, bytes:number}}
 */
function buildDiagBundle(o) {
  const root = o.root || defaultRoot();
  const now = Number(o.now) || Date.now();
  const stamp = tsStamp(now);
  const dir = path.join(root, stamp);
  fs.mkdirSync(dir, { recursive: true });

  const file = path.join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(Object.assign({ generatedAt: new Date(now).toISOString(), host: os.hostname(), platform: process.platform, node: process.version }, o.payload || {}), null, 2));
  fs.writeFileSync(path.join(dir, 'README.md'), README);

  const logs = Array.isArray(o.logFiles) ? o.logFiles.slice(0, 8) : [];
  for (const f of logs) {
    try { fs.copyFileSync(f, path.join(dir, path.basename(f))); } catch { /* 单日日志拷不动不阻塞 */ }
  }

  let zip = null;
  if (o.useZip !== false && process.platform === 'win32') {
    const target = path.join(root, 'diag-' + stamp + '.zip');
    const r = spawnSync('tar.exe', ['-a', '-cf', target, '-C', dir, '.'], { windowsHide: true, timeout: 60000 });
    if (!r.error && r.status === 0 && fs.existsSync(target)) zip = target;
  }

  let bytes = 0;
  try {
    for (const e of fs.readdirSync(dir)) bytes += fs.statSync(path.join(dir, e)).size;
  } catch { /* ignore */ }

  return { dir, file, zip, bytes };
}

module.exports = {
  defaultRoot,
  tsStamp,
  redactShape,
  yamlTopKeys,
  buildDiagBundle,
  README,
};
