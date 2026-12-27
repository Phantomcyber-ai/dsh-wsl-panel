// DSH WSL Panel — 模型 API 配置共用到 WSL 内核（host 侧模块，CJS）
//
// 把 Windows 侧权威配置（DSH_HOME/settings.yaml 的 llm-pi-ai: 块 + .credentials.yaml）
// 合并/复制到 WSL 内核的 DSH_HOME（~/.dsh-desktop），让两边共用同一套模型
// provider / models / apiKey 环境引用。只合并目标块，不覆盖 WSL 侧其它配置；
// 不打印、不返回任何密钥。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function wsl(args, timeoutMs) {
  const r = spawnSync('wsl.exe', args, { encoding: 'utf8', timeout: timeoutMs || 90000 });
  return r.status === 0 ? r.stdout : '';
}

function distroList() {
  // wsl -l -q 输出为 UTF-16LE（无 BOM 时每隔一字节 NUL），剥 NUL 即得
  return wsl(['-l', '-q'])
    .replace(/\0/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 提取 YAML 顶层块（startKey 到下一个无缩进键为止）
function extractTopBlock(yaml, startKey) {
  const lines = yaml.split(/\r?\n/);
  const idx = lines.findIndex((l) => l === startKey + ':');
  if (idx < 0) return null;
  const picked = [lines[idx]];
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.length === 0 || l.startsWith(' ') || l.startsWith('\t')) { picked.push(l); continue; }
    break;
  }
  return picked.join('\n');
}

// 合并：目标已有同键顶层块则替换，否则追加
function mergeTopBlock(target, block) {
  const key = block.split(':', 1)[0];
  const lines = target.split(/\r?\n/);
  const idx = lines.findIndex((l) => l === key + ':');
  if (idx >= 0) {
    let end = idx + 1;
    while (end < lines.length) {
      const l = lines[end];
      if (l.length === 0 || l.startsWith(' ') || l.startsWith('\t')) end++; else break;
    }
    return [...lines.slice(0, idx), ...block.split('\n'), ...lines.slice(end)].join('\n');
  }
  return target.replace(/\s+$/, '') + '\n' + block + '\n';
}

function syncModels(options) {
  options = options || {};
  const distro = options.distro || distroList()[0];
  if (!distro) throw new Error('未发现 WSL 发行版（wsl -l -q 为空）');
  const wsHome = options.windowsHome || process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh');
  // 官方壳 2.0.13 把 DSH_HOME/settings.yaml 导入自家配置库后改名为 settings.yaml.imported
  // （2026-09-23 实证；.credentials.yaml 仍留在 DSH_HOME）。读序：settings.yaml（手工放回
  // 即最高优先，可覆盖官方壳配置）→ settings.yaml.imported（官方壳导入存档）。
  let settingsSrc = path.join(wsHome, 'settings.yaml');
  if (!fs.existsSync(settingsSrc)) {
    const importedSrc = settingsSrc + '.imported';
    if (!fs.existsSync(importedSrc)) throw new Error('缺失 Windows 侧 ' + settingsSrc + '（导入存档 ' + importedSrc + ' 也不存在）');
    settingsSrc = importedSrc;
  }
  const credsSrc = path.join(wsHome, '.credentials.yaml');
  if (!fs.existsSync(credsSrc)) throw new Error('缺失 Windows 侧 ' + credsSrc);
  const block = extractTopBlock(fs.readFileSync(settingsSrc, 'utf8'), 'llm-pi-ai');
  if (!block) throw new Error(path.basename(settingsSrc) + ' 中未找到 llm-pi-ai 块');
  const creds = fs.readFileSync(credsSrc);

  const home = wsl(['-d', distro, '-e', 'sh', '-lc', 'printf %s "$HOME"']);
  if (!home) throw new Error('取不到发行版 ' + distro + ' 的 $HOME');
  const rel = home.replace(/^\/+/, '') + '/.dsh-desktop';
  let uncBase = '\\\\wsl.localhost\\' + distro + '\\' + rel.split('/').join('\\');
  if (!fs.existsSync(uncBase)) {
    uncBase = '\\\\wsl$\\' + distro + '\\' + rel.split('/').join('\\');
    if (!fs.existsSync(uncBase)) throw new Error('UNC 目录不可达：' + uncBase);
  }

  const targetFile = path.join(uncBase, 'settings.yaml');
  const existing = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : '';
  const merged = mergeTopBlock(existing, block);
  fs.writeFileSync(targetFile, merged, { flag: 'w' });
  fs.writeFileSync(path.join(uncBase, '.credentials.yaml'), creds, { flag: 'w' });

  wsl(['-d', distro, '-e', 'sh', '-lc',
    'chmod 600 ~/.dsh-desktop/settings.yaml ~/.dsh-desktop/.credentials.yaml']);
  return '已同步（源: ' + path.basename(settingsSrc) + '）：llm-pi-ai ' + block.split('\n').length + ' 行 + credentials ' + creds.length +
    'B → ' + uncBase + '（重启 WSL 内核生效）';
}

module.exports = { syncModels, extractTopBlock, mergeTopBlock, distroList };