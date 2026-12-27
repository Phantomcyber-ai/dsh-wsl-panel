// dsh-wsl-panel —— 同步脚本生成器（P0/P1 工程化，纯函数）
//
// 同步曾经是一段内联字符串，只有"全量"一种形态。这里把它抽成可单测的纯函数，
// 并新增**增量形态**：
//
//   full  ：npm 装 linux native → 整树 cp → 剔非 linux 变体 → 校验版本 → 原子切换 → 落清单
//   delta ：cp -al 硬链接克隆旧 agent（同盘秒级）→ 只对"新增/变化"文件
//           `rm -f` + `cp -p`（必须先 rm：硬链接下直接 cp 会写穿到旧树！）
//           → 校验 native 精确版本 → 校验 dsh 版本 → 原子切换 → 落清单
//
// ⚠️ 两条硬约束（都来自 WSL/命令行的真实限制）：
//   ① 清单与差异表**走 /mnt 文件**，不塞 argv——manifest 有 1MB+，远超 wsl.exe 的 32K 命令行上限；
//   ② delta 绝不删除"清单里没有"的旧包：linux native 由 npm 装入、不在桌面清单里，
//      按 missing 删除会把 koffi/sharp 的 linux 变体删掉（2026-08 踩过同类）。

'use strict';

/** bash 单引号安全引用。 */
function shq(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "'\\''") + "'";
}

/** 平台瘦身：删非 linux 二进制变体（与 kernel-manifest 的 EXCLUDES 对齐）。 */
const SLIM_CMDS = [
  'rm -rf node_modules/@koromix/koffi-win32-* node_modules/@img/sharp-win32-*',
  'rm -rf node_modules/node-addon-require-builtin-win32-* node_modules/@vscode/ripgrep-win32-*',
  'rm -rf node_modules/node-pty/prebuilds/win32-* node_modules/node-pty/prebuilds/darwin-*',
];

/**
 * native 精确版本校验（delta 路径不重装，只验；缺失/版本不符 → exit 43，让上层降级全量）。
 * 以 base64 注入一个小 CJS，避免 argv 引号地狱（沿用 DEPCHECK 的既有做法）。
 */
function nativeAssertSnippet(natives) {
  const cjs = [
    'const fs=require("fs"),path=require("path");',
    'const root=process.argv[2];const exp=JSON.parse(process.argv[3]);',
    'const bad=[];',
    'for(const n of Object.keys(exp)){',
    '  try{const j=JSON.parse(fs.readFileSync(path.join(root,"node_modules",n,"package.json"),"utf8"));',
    '    if(String(j.version)!==String(exp[n]))bad.push(n+"@"+j.version+"≠"+exp[n]);}',
    '  catch(e){bad.push(n+"@missing");}}',
    'if(bad.length){console.log("NATIVE_BAD "+bad.join(" "));process.exit(43)}',
    'console.log("NATIVE_OK");',
  ].join('');
  const b64 = Buffer.from(cjs, 'utf8').toString('base64');
  return [
    'echo ' + b64 + ' | base64 -d > /tmp/dsh-native-check.cjs',
    'node /tmp/dsh-native-check.cjs "$D/agent-staging" ' + shq(JSON.stringify(natives || {})),
    'rm -f /tmp/dsh-native-check.cjs',
  ];
}

/**
 * 全量同步脚本。
 * @param {{dir:string, src:string, version:string, natives:object, nativeSpecs:string[], manifestMount:string,
 *          writer?:string, workers?:number, tag?:string}} o
 *   manifestMount = 清单在 WSL 里的 /mnt 路径（由调用方把清单写到 Windows 侧后转换而来）
 *   writer        = wslp-writer 二进制在 WSL 里的路径（可选）。提供且可执行时，「整树拷入+校验」
 *                   段由 writer 并行完成（NDJSON 事件流经 stdout 由宿主 onLine 路由）；缺位/不可执行
 *                   → 自动回落 bash cp 兜底路径（compat 层惯例：新接口优先、老接口兜底）
 */
function fullSyncScript(o) {
  const natives = o.natives || {};
  const specs = Array.isArray(o.nativeSpecs) ? o.nativeSpecs : [];
  if (!o.dir || !o.src) throw new TypeError('fullSyncScript 需要 dir 与 src');
  if (!specs.length) throw new TypeError('fullSyncScript 需要 nativeSpecs');
  const writer = o.writer ? shq(o.writer) : '';
  const workers = Number(o.workers) > 0 ? Number(o.workers) : 16;
  // 两路径共用的拷入段（COPY_BEGIN/COPY_DONE 标记契约不变，宿主/契约测试都认这两个锚点）
  const copyPhase = writer
    ? [
        // writer 路径：并行 copy+hash 单趟（合并语义：只覆盖/新增 manifest 文件，npm natives 保留）
        'WRC=0',
        '"$WRITER" --src "$SRC" --dst "$D/agent-staging/node_modules" --manifest "$MAN" --workers ' + workers + ' || WRC=$?',
        'if [ "$WRC" != "0" ]; then echo "WRITER_FAILED rc=$WRC"; exit 45; fi',
      ]
    : [
        // v0.3.1：整树 cp 是最长的一段（本机实测约 5 分钟），期间脚本原本零输出 → 面板日志看似卡死。
        // cp 放后台写状态文件，前台每 2s echo 已落盘文件数/字节；cp 结束（成功或失败）即退出循环并回收子进程。
        'CP_STATUS=/tmp/dsh-cp-status.$$',
        'rm -f "$CP_STATUS"',
        '( if cp -r "$SRC/." node_modules/; then echo 0 > "$CP_STATUS"; else echo $? > "$CP_STATUS"; fi ) &',
        'CP_PID=$!',
        'while [ ! -f "$CP_STATUS" ]; do',
        '  sleep 2',
        '  if [ ! -f "$CP_STATUS" ]; then',
        '    N=$(find node_modules -type f 2>/dev/null | wc -l | tr -d " ")',
        '    B=$(du -sb node_modules 2>/dev/null | cut -f1)',
        '    echo "COPY_PROGRESS files=${N:-0} bytes=${B:-0}"',
        '  fi',
        'done',
        'wait "$CP_PID" || true',
        'CP_RC=$(cat "$CP_STATUS" 2>/dev/null || echo 1)',
        'rm -f "$CP_STATUS"',
        'CP_STATUS=',
        'if [ "$CP_RC" != "0" ]; then echo "COPY_FAILED rc=$CP_RC"; exit 1; fi',
      ];
  return [
    'set -eu',
    'D=' + shq(o.dir),
    'SRC=' + shq(o.src),
    'MAN=' + shq(o.manifestMount || ''),
    'WRITER=' + writer,
    // 退出即清 staging 现场与拷入状态文件：成功时已被 mv 走，失败时清掉半截树（旧 agent 原样未动）
    'trap \'if [ -n "${CP_STATUS:-}" ]; then rm -f "$CP_STATUS"; fi; rm -rf "$D/agent-staging"\' EXIT',
    'rm -rf /tmp/dsh-depfix',
    'rm -rf "$D/agent-staging"',
    'mkdir -p "$D/agent-staging"',
    'cd "$D/agent-staging"',
    'echo \'{"name":"dsh-agent-staging","private":true}\' > package.json',
    'export NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false',
    'npm install --no-audit --no-fund --no-update-notifier --package-lock=false --save-exact ' + specs.join(' '),
    'echo "COPY_BEGIN"',
    ...copyPhase,
    'echo "COPY_DONE bytes=$(du -sb node_modules 2>/dev/null | cut -f1 || echo 0)"',
    ...SLIM_CMDS,
    'V=$(node -p "require(\'./node_modules/@deepseek-ai/dsh/package.json\').version")',
    'echo "STAGING_VERSION=$V"',
    'test "$V" = ' + shq(o.version),
    'echo "COPY_BYTES=$(du -sb node_modules 2>/dev/null | cut -f1 || echo 0)"',
    'cd "$D"',
    'if [ -d agent ]; then rm -rf agent-prev; mv agent agent-prev; fi',
    'mv agent-staging agent',
    'if [ -n "$MAN" ]; then cp -f "$MAN" "$D/agent/.panel-manifest.json"; fi',
    'echo "MODE=full"',
    'echo SYNC_OK',
  ].join('\n');
}

/**
 * 增量同步脚本。
 * @param {{dir:string, src:string, version:string, natives:object, changed:string[],
 *          deltaMount:string, manifestMount:string, writer?:string, workers?:number}} o
 *   writer 就位时「changed 文件拷入+校验」段由 writer 完成（--files 子集模式，
 *   逐文件 unlink→copy→hash，硬链接安全）；缺位回落 bash 逐文件 cp。
 *   ⚠️ 0.4.1 修复：changed 落点从 agent-staging/$rel 改为 agent-staging/node_modules/$rel——
 *   旧落点与 full 布局不一致，delta 版本校验必败、恒被「降级全量」兜底掩盖。
 */
function deltaSyncScript(o) {
  const natives = o.natives || {};
  const changed = Array.isArray(o.changed) ? o.changed : [];
  if (!o.dir || !o.src) throw new TypeError('deltaSyncScript 需要 dir 与 src');
  if (!changed.length) throw new TypeError('deltaSyncScript 需要非空 changed');
  if (!o.deltaMount) throw new TypeError('deltaSyncScript 需要 deltaMount（差异表在 /mnt 的路径）');
  const writer = o.writer ? shq(o.writer) : '';
  const workers = Number(o.workers) > 0 ? Number(o.workers) : 16;
  const deltaPhase = writer
    ? [
        // writer 路径：--files 子集模式，逐文件 unlink→copy→hash（硬链接安全）+ 对 manifest 校验
        'WRC=0',
        '"$WRITER" --src "$SRC" --dst "$D/agent-staging/node_modules" --manifest "$MAN" --files "$DELTA" --workers ' + workers + ' || WRC=$?',
        'if [ "$WRC" != "0" ]; then echo "WRITER_FAILED rc=$WRC"; exit 45; fi',
      ]
    : [
        'N=0',
        'while IFS= read -r rel; do',
        '  case "$rel" in "") continue;; esac',
        '  s="$SRC/$rel"; d="$D/agent-staging/node_modules/$rel"',
        '  [ -f "$s" ] || { echo "DELTA_SRC_MISSING $rel"; exit 42; }',
        '  mkdir -p "$(dirname "$d")"',
        // ⚠️ 必须先 rm：agent-staging 与 agent 共用 inode，直接 cp 会写穿旧树
        '  rm -f "$d"',
        '  cp -p "$s" "$d"',
        '  N=$((N+1))',
        '  if [ $((N % 100)) -eq 0 ]; then echo "DELTA_PROGRESS copied=$N total=' + changed.length + '"; fi',
        'done < "$DELTA"',
      ];
  return [
    'set -eu',
    'D=' + shq(o.dir),
    'SRC=' + shq(o.src),
    'MAN=' + shq(o.manifestMount || ''),
    'DELTA=' + shq(o.deltaMount),
    'WRITER=' + writer,
    'trap \'rm -rf "$D/agent-staging"\' EXIT',
    'test -d "$D/agent" || { echo "NO_AGENT_FOR_DELTA"; exit 41; }',
    'rm -rf "$D/agent-staging"',
    // 硬链接克隆：同盘、12410 文件约 1s（对比整树 cp 的 68s）
    'cp -al "$D/agent" "$D/agent-staging"',
    'echo "DELTA_BEGIN total=' + changed.length + '"',
    ...deltaPhase,
    'cd "$D/agent-staging"',
    ...SLIM_CMDS,
    ...nativeAssertSnippet(natives),
    'V=$(node -p "require(\'./node_modules/@deepseek-ai/dsh/package.json\').version")',
    'echo "STAGING_VERSION=$V"',
    'test "$V" = ' + shq(o.version),
    'cd "$D"',
    'if [ -d agent ]; then rm -rf agent-prev; mv agent agent-prev; fi',
    'mv agent-staging agent',
    'if [ -n "$MAN" ]; then cp -f "$MAN" "$D/agent/.panel-manifest.json"; fi',
    'echo "MODE=delta"',
    'echo "DELTA_CHANGED=$N"',
    'echo SYNC_OK',
  ].join('\n');
}

/** 从 agent 读清单（不塞 argv；失败静默返回 null，调用方降级全量）。 */
function readAgentManifestScript(dir) {
  return [
    'D=' + shq(dir),
    'f="$D/agent/.panel-manifest.json"',
    'if [ -f "$f" ]; then cat "$f"; else echo "__NO_MANIFEST__"; fi',
  ].join('\n');
}

/**
 * v0.3.1：同步校验通过后清理 WSL 内「上一版本备份」与残留 staging。
 * 只删 agent-prev / agent-staging，绝不动当前 agent；删完复核目录不存在，否则 exit 1。
 * 输出 CLEANUP_OK freed_kb=<n>（host 解析用于日志）；失败输出 CLEANUP_FAILED。
 */
function cleanupOldBackupsScript(dir) {
  if (!dir) throw new TypeError('cleanupOldBackupsScript 需要 dir');
  return [
    'D=' + shq(dir),
    'FREED=0',
    'if [ -d "$D/agent-prev" ]; then',
    '  FREED=$(du -sk "$D/agent-prev" 2>/dev/null | cut -f1)',
    '  rm -rf "$D/agent-prev"',
    'fi',
    'rm -rf "$D/agent-staging"',
    'if [ -e "$D/agent-prev" ] || [ -e "$D/agent-staging" ]; then echo "CLEANUP_FAILED freed_kb=${FREED:-0}"; exit 1; fi',
    'echo "CLEANUP_OK freed_kb=${FREED:-0}"',
  ].join('\n');
}

/** 版本 → 用于日志/UI 的一行摘要。 */
function summarize(manifest) {
  if (!manifest) return '（无清单）';
  return 'v' + manifest.version + ' · ' + manifest.fileCount + ' 文件 · '
    + (manifest.totalBytes / (1024 * 1024)).toFixed(1) + 'MB · ' + String(manifest.digest || '').slice(7, 19);
}

/**
 * 同步行路由（纯函数，0.4.0）：把同步脚本的一行 stdout 分成宿主可行动的类别。
 *   writer-progress   —— wslp-writer NDJSON 进度（{event:"progress",done,total,bytes}）
 *   writer-start      —— writer 启动事件（静默：进度条已接管）
 *   writer-verify     —— writer 落地校验摘要（digestOk/observedDigest）
 *   writer-error      —— writer 错误事件
 *   writer-done       —— writer 完成事件（files/bytes/elapsedMs）
 *   copy-progress     —— bash 兜底路径的 COPY_PROGRESS files=N bytes=B 文本标记
 *   delta-progress    —— bash 增量路径的 DELTA_PROGRESS copied=N total=M 文本标记
 *   text              —— 其余原样（宿主按 formatSyncProgress 人话化后进日志）
 * 严格区分：JSON 解析失败原样归 text，绝不把解析失败的行当进度吞掉。
 */
function routeSyncLine(raw) {
  const l = String(raw == null ? '' : raw).trim();
  if (l.startsWith('{')) {
    let ev = null;
    try { ev = JSON.parse(l); } catch { ev = null; }
    if (ev && typeof ev === 'object' && typeof ev.event === 'string') {
      switch (ev.event) {
        case 'progress':
          return { kind: 'writer-progress', done: Number(ev.done) || 0, total: Number(ev.total) || 0, bytes: Number(ev.bytes) || 0 };
        case 'start':
          return { kind: 'writer-start' };
        case 'verify':
          return { kind: 'writer-verify', digestOk: ev.digestOk === true, digest: String(ev.observedDigest || '') };
        case 'error':
          return { kind: 'writer-error', message: String(ev.message || '') };
        case 'done':
          return { kind: 'writer-done', files: Number(ev.files) || 0, bytes: Number(ev.bytes) || 0, elapsedMs: Number(ev.elapsedMs) || 0 };
        default:
          return { kind: 'text', line: l };
      }
    }
    return { kind: 'text', line: l };
  }
  let m = /^COPY_PROGRESS files=(\d+) bytes=(\d+)$/.exec(l);
  if (m) return { kind: 'copy-progress', files: Number(m[1]), bytes: Number(m[2]) };
  m = /^DELTA_PROGRESS copied=(\d+) total=(\d+)$/.exec(l);
  if (m) return { kind: 'delta-progress', copied: Number(m[1]), total: Number(m[2]) };
  return { kind: 'text', line: l };
}

module.exports = {
  shq,
  SLIM_CMDS,
  nativeAssertSnippet,
  fullSyncScript,
  deltaSyncScript,
  routeSyncLine,
  readAgentManifestScript,
  cleanupOldBackupsScript,
  summarize,
};
