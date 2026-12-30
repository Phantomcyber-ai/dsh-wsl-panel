// dsh-wsl-panel 契约测试（P1）：纯逻辑，不需要 WSL / Electron，`node test/contract.mjs` 直接跑。
//
// 覆盖 2026-12-06 那轮工程化改造的全部新增面：
//   · errors   错误码表 / 归类 / 失败信封
//   · state    显式状态机（迁移、计时、失败态）
//   · locks    跨进程锁（原子创建 / 陈旧接管 / token 释放）
//   · manifest 内核账本（建清单、digest 顺序无关、差异、便宜校验）
//   · plan     同步脚本（全量/增量各自的必备与禁用项）
//   · diag     诊断包（脱敏结构、YAML 取键、落盘）
//   · plog     NDJSON 日志（写入/尾部/按天轮转）
//
// 断言失败不中断：全部跑完再汇总（便于一次看到所有问题），退出码 1 表示有 FAIL。
// 结果同时写 test/last-contract.json（沙箱里拿不到 stdout 时读它）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.join(here, '..', 'lib');
const load = (name) => import(pathToFileURL(path.join(libDir, name)).href);

const errors = (await load('errors.js')).default ?? (await load('errors.js'));
// 上面这种写法对 CJS 模块会拿到 { default: exports }，统一摊平：
const cjs = (mod) => (mod && mod.default && typeof mod.default === 'object' ? mod.default : mod);
const E = cjs(await load('errors.js'));
const S = cjs(await load('state.js'));
const L = cjs(await load('locks.js'));
const M = cjs(await load('kernel-manifest.js'));
const P = cjs(await load('sync-plan.js'));
const D = cjs(await load('diag-bundle.js'));
const G = cjs(await load('plog.js'));

const results = [];
function ok(name, cond, detail) {
  if (cond) results.push({ name, pass: true });
  else results.push({ name, pass: false, detail: detail === undefined ? '' : String(detail).slice(0, 400) });
}
function eq(name, got, want) {
  ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'wslp-'));
}

// ---------- 1. errors ----------
{
  const deniedCn = '拒绝访问。 \n错误代码： Wsl/E_ACCESSDENIED\n如果此错误是意外错误，请考虑搜索现有问题…';
  const c1 = E.classifyError(new Error(deniedCn));
  eq('errors/access-denied-code', c1.code, 'WSL_ACCESS_DENIED');
  eq('errors/access-denied-retryable', c1.retryable, false);
  ok('errors/access-denied-hint', /受限令牌|danger-full-access/.test(c1.details.hint), c1.details.hint);

  const c2 = E.classifyError(E.panelError('NATIVE_MISSING', '缺 native 包 koffi'));
  eq('errors/explicit-code-kept', c2.code, 'NATIVE_MISSING');
  eq('errors/explicit-code-retryable', c2.retryable, false);

  const c3 = E.classifyError(new Error('某个完全没见过的错误'));
  eq('errors/unknown-is-internal', c3.code, 'INTERNAL');

  const env = E.envelopeError(new Error('boom'));
  eq('errors/envelope-ok', env.ok, false);
  eq('errors/envelope-code', env.error.code, 'INTERNAL');
  eq('errors/envelope-message', env.error.message, 'boom');
  ok('errors/envelope-details-record', env.error.details && typeof env.error.details === 'object' && !Array.isArray(env.error.details));
  ok('errors/every-code-has-hint', Object.keys(E.CODES).every((k) => typeof E.CODES[k].hint === 'string' && E.CODES[k].hint.length > 0));
}

// ---------- 2. state ----------
{
  let now = 1000;
  const st = new S.PanelState({ now: () => now });
  eq('state/init', st.stage, 'idle');
  ok('state/enter-preflight', st.enter('preflight', '启动') === true);
  now += 250;
  eq('state/sinceMs', st.snapshot().sinceMs, 250);
  now += 250;
  ok('state/enter-starting', st.enter('starting', 'spawn') === true);
  eq('state/duration-preflight', st.snapshot().durations.preflight, 500);
  ok('state/enter-ready', st.enter('ready', 'ok') === true);
  eq('state/invalid-transition-flagged', st.enter('preflight', 'x'), false);
  let bogusThrew = false;
  try { st.enter('bogus'); } catch { bogusThrew = true; }
  ok('state/unknown-stage-throws', bogusThrew);
  const st2 = new S.PanelState({ now: () => now });
  st2.enter('preflight');
  st2.fail({ code: 'SYNC_FAILED', message: '坏了', retryable: true });
  eq('state/fail-stage', st2.stage, 'failed');
  eq('state/fail-code', st2.lastError.code, 'SYNC_FAILED');
  ok('state/snapshot-has-history', Array.isArray(st2.snapshot().history) && st2.snapshot().history.length >= 2);
}

// ---------- 3. locks ----------
{
  const root = tmp('wslp-locks-');
  const a = L.acquire('kernel-sync', { root });
  ok('locks/acquire', a.ok === true, JSON.stringify(a));
  const b = L.acquire('kernel-sync', { root });
  eq('locks/contend-fails', b.ok, false);
  eq('locks/contend-holder-pid', b.holder && b.holder.pid, process.pid);
  eq('locks/release', L.release(a.handle), true);
  const c = L.acquire('kernel-sync', { root });
  ok('locks/reacquire-after-release', c.ok === true);

  // 陈旧接管：伪造一个死 pid 的锁
  const file = L.lockFile(root, 'stale');
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, token: 'dead', startedAt: 0, host: os.hostname(), name: 'stale' }));
  const d = L.acquire('stale', { root });
  ok('locks/stale-takeover', d.ok === true, JSON.stringify(d));
  // token 不匹配不删别人的锁
  const before = fs.readFileSync(L.lockFile(root, 'stale'), 'utf8');
  eq('locks/token-guard', L.release({ file: L.lockFile(root, 'stale'), token: 'someone-else' }), false);
  eq('locks/token-guard-kept', fs.readFileSync(L.lockFile(root, 'stale'), 'utf8'), before);
  L.release(d.handle);
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 4. manifest ----------
{
  const root = tmp('wslp-man-');
  const tree = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(tree, '@deepseek-ai', 'dsh'), { recursive: true });
  fs.mkdirSync(path.join(tree, '@koromix', 'koffi-win32-x64'), { recursive: true });
  fs.mkdirSync(path.join(tree, 'node-pty', 'prebuilds', 'win32-x64'), { recursive: true });
  fs.writeFileSync(path.join(tree, '@deepseek-ai', 'dsh', 'package.json'), '{"version":"9.9.9"}');
  fs.writeFileSync(path.join(tree, '@deepseek-ai', 'dsh', 'index.js'), 'console.log(1)');
  fs.writeFileSync(path.join(tree, '@koromix', 'koffi-win32-x64', 'koffi.node'), 'win');
  fs.writeFileSync(path.join(tree, 'node-pty', 'prebuilds', 'win32-x64', 'pty.node'), 'win');

  ok('manifest/excludes-win32', M.isExcluded('@koromix/koffi-win32-x64/koffi.node'));
  ok('manifest/keeps-posix', !M.isExcluded('@deepseek-ai/dsh/index.js'));

  const m = M.build(tree, { version: '9.9.9', natives: { koffi: '1.0.0' } });
  eq('manifest/fileCount-excludes-platform', m.fileCount, 2);
  ok('manifest/digest-prefix', /^sha256:[0-9a-f]{64}$/.test(m.digest), m.digest);
  ok('manifest/totalBytes', m.totalBytes > 0);

  // 顺序无关：同样内容换写入顺序，digest 必须一致
  const tree2 = path.join(root, 'node_modules2');
  fs.mkdirSync(path.join(tree2, '@deepseek-ai', 'dsh'), { recursive: true });
  fs.writeFileSync(path.join(tree2, '@deepseek-ai', 'dsh', 'index.js'), 'console.log(1)');
  fs.writeFileSync(path.join(tree2, '@deepseek-ai', 'dsh', 'package.json'), '{"version":"9.9.9"}');
  const m2 = M.build(tree2, { version: '9.9.9', natives: { koffi: '1.0.0' } });
  eq('manifest/digest-order-independent', m2.digest, m.digest);

  // 差异
  fs.writeFileSync(path.join(tree, '@deepseek-ai', 'dsh', 'index.js'), 'console.log(2)');
  fs.writeFileSync(path.join(tree, '@deepseek-ai', 'dsh', 'extra.js'), 'x');
  const m3 = M.build(tree, { version: '9.9.9', natives: { koffi: '1.0.0' } });
  const d = M.diff(m, m3);
  eq('manifest/diff-changed', d.changed.length, 1);
  eq('manifest/diff-added', d.added.length, 1);
  eq('manifest/diff-removed', d.removed.length, 0);
  eq('manifest/diff-same', d.same, 1);

  // 便宜校验
  const q = M.quickVerify(tree, m3);
  ok('manifest/quickVerify-ok', q.ok === true, JSON.stringify(q));
  const bad = M.quickVerify(tree, m);
  ok('manifest/quickVerify-detects-drift', bad.ok === false);

  // 写读往返 + 复用判据
  const mf = M.manifestPathFor(path.join(root, 'mirror', 'dsh-9.9.9'));
  M.writeManifest(mf, m3);
  const back = M.readManifest(mf);
  eq('manifest/read-write-roundtrip', back && back.digest, m3.digest);
  eq('manifest/reusable-ok', M.reusable(m3, { version: '9.9.9', natives: { koffi: '1.0.0' } }).ok, true);
  eq('manifest/reusable-version-differs', M.reusable(m3, { version: '1.1.1', natives: { koffi: '1.0.0' } }).why, 'version-differs');
  eq('manifest/reusable-natives-differ', M.reusable(m3, { version: '9.9.9', natives: { koffi: '2.0.0' } }).why, 'natives-differ');
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 5. sync-plan ----------
{
  const full = P.fullSyncScript({
    dir: '/home/u/.dsh-desktop', src: '/mnt/c/x/node_modules', version: '0.2.2-rc.5',
    natives: { koffi: '1.0.0' }, nativeSpecs: ['koffi@1.0.0', 'sharp@2.0.0'],
    manifestMount: '/mnt/c/x/work/manifest.json',
  });
  ok('plan/full-has-npm', /npm install .*koffi@1\.0\.0/.test(full));
  ok('plan/full-has-cp', full.includes('cp -r "$SRC/."'));
  ok('plan/full-slims-win32', full.includes('rm -rf node_modules/@koromix/koffi-win32-*'));
  ok('plan/full-verifies-version', full.includes('test "$V" = \'0.2.2-rc.5\''));
  ok('plan/full-atomic-switch', full.includes('mv agent-staging agent') && full.includes('mv agent agent-prev'));
  ok('plan/full-drops-manifest', full.includes('cp -f "$MAN" "$D/agent/.panel-manifest.json"'));
  ok('plan/full-keeps-guard', full.includes("@deepseek-ai/node-addon") === false); // 不误伤 linux 变体
  // v0.3.1：全量 cp 期间必须持续输出进度（否则 5 分钟零日志，面板看似卡死）
  ok('plan/full-copy-progress', full.includes('echo "COPY_BEGIN"') && full.includes('echo "COPY_PROGRESS files=${N:-0} bytes=${B:-0}"')
    && full.includes('echo "COPY_DONE bytes=') && full.includes('if [ ! -f "$CP_STATUS" ]'));
  ok('plan/full-copy-waits-and-checks', full.includes('wait "$CP_PID" || true') && full.includes('COPY_FAILED rc=$CP_RC'));
  ok('plan/full-copy-clears-status', full.includes('trap \'if [ -n "${CP_STATUS:-}" ]; then rm -f "$CP_STATUS"; fi; rm -rf "$D/agent-staging"\' EXIT'));

  // v0.4.0：writer 接线——提供 writer 时整树拷入段由 wslp-writer 并行完成，缺位回落 bash cp
  const fullW = P.fullSyncScript({
    dir: '/d', src: '/mnt/c/x/node_modules', version: '0.2.2-rc.5',
    natives: { koffi: '1.0.0' }, nativeSpecs: ['koffi@1.0.0'],
    manifestMount: '/mnt/c/x/work/manifest.json', writer: '/mnt/w/wslp-writer-x64', workers: 16,
  });
  ok('plan/full-writer-invoked', fullW.includes('WRITER=\'/mnt/w/wslp-writer-x64\'')
    && fullW.includes('"$WRITER" --src "$SRC" --dst "$D/agent-staging/node_modules" --manifest "$MAN" --workers 16'));
  ok('plan/full-writer-failclosed', fullW.includes('WRITER_FAILED rc=$WRC') && fullW.includes('exit 45'));
  ok('plan/full-writer-no-cp', !fullW.includes('cp -r "$SRC/."') && !fullW.includes('CP_STATUS=/tmp/dsh-cp-status'));
  ok('plan/full-writer-keeps-markers', fullW.includes('echo "COPY_BEGIN"') && fullW.includes('echo "COPY_DONE bytes=') && fullW.includes('echo SYNC_OK'));
  ok('plan/full-writer-keeps-version-check', fullW.includes('test "$V" = \'0.2.2-rc.5\''));
  ok('plan/full-writer-slims-win32', fullW.includes('rm -rf node_modules/@koromix/koffi-win32-*'));
  const fullCp = P.fullSyncScript({
    dir: '/d', src: '/mnt/c/x/node_modules', version: '0.2.2-rc.5',
    natives: { koffi: '1.0.0' }, nativeSpecs: ['koffi@1.0.0'], manifestMount: '/mnt/c/x/work/manifest.json',
  });
  ok('plan/full-cp-fallback-when-writer-absent', fullCp.includes('cp -r "$SRC/." node_modules/') && !fullCp.includes('"$WRITER" --src'));

  // v0.4.0：同步行路由（routeSyncLine 纯函数）——writer NDJSON / 文本标记 / 原样透传
  const wp = P.routeSyncLine('{"event":"progress","done":10,"total":20,"bytes":512}');
  ok('route/writer-progress', wp.kind === 'writer-progress' && wp.done === 10 && wp.total === 20 && wp.bytes === 512);
  eq('route/writer-start-silent', P.routeSyncLine('{"event":"start"}').kind, 'writer-start');
  const wv = P.routeSyncLine('{"event":"verify","digestOk":true,"observedDigest":"sha256:abc"}');
  ok('route/writer-verify', wv.kind === 'writer-verify' && wv.digestOk === true && wv.digest === 'sha256:abc');
  ok('route/writer-error', P.routeSyncLine('{"event":"error","message":"x"}').kind === 'writer-error');
  const wd = P.routeSyncLine('{"event":"done","files":22367,"bytes":473675402,"elapsedMs":9538}');
  ok('route/writer-done', wd.kind === 'writer-done' && wd.files === 22367 && wd.bytes === 473675402 && wd.elapsedMs === 9538);
  ok('route/writer-unknown-event-text', P.routeSyncLine('{"event":"whatever"}').kind === 'text');
  ok('route/malformed-json-text', P.routeSyncLine('{bad json').kind === 'text' && P.routeSyncLine('{}').kind === 'text');
  const cpM = P.routeSyncLine('COPY_PROGRESS files=100 bytes=2048');
  ok('route/copy-progress', cpM.kind === 'copy-progress' && cpM.files === 100 && cpM.bytes === 2048);
  const dpM = P.routeSyncLine('DELTA_PROGRESS copied=7 total=9');
  ok('route/delta-progress', dpM.kind === 'delta-progress' && dpM.copied === 7 && dpM.total === 9);
  ok('route/text-passthrough', P.routeSyncLine('MODE=full').kind === 'text' && P.routeSyncLine('MODE=full').line === 'MODE=full');
  ok('route/null-safe', P.routeSyncLine(null).kind === 'text');

  const delta = P.deltaSyncScript({
    dir: '/d', src: '/mnt/c/x/node_modules', version: '0.2.2-rc.5', natives: { koffi: '1.0.0' },
    changed: ['a/b.js', 'c/d.js'], deltaMount: '/mnt/c/x/work/delta.tsv', manifestMount: '/mnt/c/x/work/manifest.json',
  });
  ok('plan/delta-hardlink-clone', delta.includes('cp -al "$D/agent" "$D/agent-staging"'));
  ok('plan/delta-no-npm', !delta.includes('npm install'));
  ok('plan/delta-rm-before-cp', /rm -f "\$d"\n  cp -p "\$s" "\$d"/.test(delta));
  ok('plan/delta-requires-old-tree', delta.includes('NO_AGENT_FOR_DELTA'));
  // native 校验脚本是 base64 注入的，断言要解码后再看（也顺带钉住"不许明文引号地狱"）
  const b64 = /echo ([A-Za-z0-9+/=]+) \| base64 -d > \/tmp\/dsh-native-check\.cjs/.exec(delta);
  const decoded = b64 ? Buffer.from(b64[1], 'base64').toString('utf8') : '';
  ok('plan/delta-native-assert', !!b64 && decoded.includes('NATIVE_BAD') && decoded.includes('node_modules'), decoded.slice(0, 120));
  ok('plan/delta-manifest', delta.includes('cp -f "$MAN"'));
  ok('plan/delta-counts', delta.includes('DELTA_CHANGED=$N'));
  ok('plan/delta-progress', delta.includes('echo "DELTA_BEGIN total=2"') && delta.includes('echo "DELTA_PROGRESS copied=$N total=2"'));
  ok('plan/delta-nonempty-guard', (() => { try { P.deltaSyncScript({ dir: '/d', src: '/s', version: '1', changed: [] }); return false; } catch { return true; } })());

  // v0.4.1：delta writer 接线 + changed 落点修复
  // （旧落点 agent-staging/$rel 与 full 布局 staging/node_modules 不一致 → 版本校验必败、恒被「降级全量」掩盖）
  const deltaW = P.deltaSyncScript({
    dir: '/d', src: '/mnt/c/x/node_modules', version: '0.2.2-rc.5', natives: { koffi: '1.0.0' },
    changed: ['a/b.js', 'c/d.js'], deltaMount: '/mnt/c/x/work/delta.tsv', manifestMount: '/mnt/c/x/work/manifest.json',
    writer: '/mnt/w/wslp-writer-x64', workers: 16,
  });
  ok('plan/delta-writer-invoked', deltaW.includes('"$WRITER" --src "$SRC" --dst "$D/agent-staging/node_modules" --manifest "$MAN" --files "$DELTA" --workers 16'));
  ok('plan/delta-writer-failclosed', deltaW.includes('WRITER_FAILED rc=$WRC') && deltaW.includes('exit 45'));
  ok('plan/delta-writer-no-cp-loop', !deltaW.includes('cp -p "$s" "$d"'));
  ok('plan/delta-writer-keeps-native-assert', deltaW.includes('dsh-native-check.cjs'));
  ok('plan/delta-fallback-node-modules-path', delta.includes('d="$D/agent-staging/node_modules/$rel"') && !delta.includes('d="$D/agent-staging/$rel"'));
  ok('plan/full-writer-dst-node-modules', fullW.includes('--dst "$D/agent-staging/node_modules"'));
  eq('plan/shq', P.shq("a'b"), "'a'\\''b'");
  ok('plan/read-agent-manifest', P.readAgentManifestScript('/home/u/.dsh-desktop').includes('.panel-manifest.json'));
  ok('plan/summarize', /文件/.test(P.summarize(M.build ? { version: '1.0.0', fileCount: 3, totalBytes: 1048576, digest: 'sha256:abcdef1234' } : null)));

  // v0.3.1：同步校验通过后的旧版本备份清理脚本——只删 agent-prev / staging，绝不动 agent
  const cleanup = P.cleanupOldBackupsScript('/home/u/.dsh-desktop');
  ok('plan/cleanup-targets', cleanup.includes('rm -rf "$D/agent-prev"') && cleanup.includes('rm -rf "$D/agent-staging"'));
  ok('plan/cleanup-never-current', !/rm -rf[^\n]*"\$D\/agent"/.test(cleanup) && !cleanup.includes('rm -rf "$D/agent"'));
  ok('plan/cleanup-verifies', cleanup.includes('CLEANUP_FAILED') && cleanup.includes('exit 1') && cleanup.includes('CLEANUP_OK freed_kb='));
  ok('plan/cleanup-quotes-dir', P.cleanupOldBackupsScript("/home/a'b").includes("'\\''"));
}

// ---------- 6. diag ----------
{
  const root = tmp('wslp-diag-');
  const logDir = tmp('wslp-diaglog-');
  fs.writeFileSync(path.join(logDir, 'panel-2026-12-06.ndjson'), '{"ts":"x","msg":"y"}\n');
  const b = D.buildDiagBundle({
    root,
    payload: { demo: true, settings: D.redactShape({ llm: { apiKey: 'SECRET', model: 'm' } }) },
    logFiles: [path.join(logDir, 'panel-2026-12-06.ndjson')],
    useZip: false,
  });
  ok('diag/dir-created', fs.existsSync(b.dir));
  ok('diag/payload-written', fs.existsSync(b.file));
  ok('diag/readme-written', fs.existsSync(path.join(b.dir, 'README.md')));
  ok('diag/log-copied', fs.existsSync(path.join(b.dir, 'panel-2026-12-06.ndjson')));
  const payload = JSON.parse(fs.readFileSync(b.file, 'utf8'));
  ok('diag/redacts-values', !JSON.stringify(payload).includes('SECRET'), JSON.stringify(payload).slice(0, 200));
  ok('diag/keeps-shape', payload.settings && payload.settings.llm && Object.prototype.hasOwnProperty.call(payload.settings.llm, 'apiKey'));
  const y = D.yamlTopKeys('llm-pi-ai:\n  providers:\n    x:\n      apiKeyEnv: K\nb: 2\n');
  ok('diag/yaml-top-keys', Object.prototype.hasOwnProperty.call(y, 'llm-pi-ai') && Object.prototype.hasOwnProperty.call(y, 'b'), JSON.stringify(y));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(logDir, { recursive: true, force: true });
}

// ---------- 7. plog ----------
{
  const dir = tmp('wslp-log-');
  const lg = new G.NdjsonLogger({ dir, now: () => Date.UTC(2026, 11, 6, 12, 0, 0) });
  lg.line('sync', 'hello');
  lg.line('sync', { event: 'done', ms: 5 });
  const lines = lg.tail(10);
  eq('plog/two-lines', lines.length, 2);
  const row = JSON.parse(lines[0]);
  eq('plog/row-tag', row.tag, 'sync');
  eq('plog/row-msg', row.msg, 'hello');
  ok('plog/structured-row', JSON.parse(lines[1]).event === 'done');
  // 轮转：塞一个 10 天前的文件，重建 logger 后应被删
  const old = path.join(dir, 'panel-2026-11-26.ndjson');
  fs.writeFileSync(old, '{}\n');
  // eslint-disable-next-line no-new
  new G.NdjsonLogger({ dir, now: () => Date.UTC(2026, 11, 6, 12, 0, 0) });
  ok('plog/rotate-drops-old', !fs.existsSync(old));
  // 注入与写入时相同的假时钟：否则真实时钟超过 7 天会先被 rotate 删掉，测试随日期变红
  ok('plog/files-lists', G.NdjsonLogger ? new G.NdjsonLogger({ dir, now: () => Date.UTC(2026, 11, 6, 12, 0, 0) }).files().length >= 1 : false);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------- 8. writer 进度字节实时累加（0.4.2 回归） ----------
{
  const src = fs.readFileSync(path.join(here, '..', 'writer', 'src', 'main.rs'), 'utf8');
  ok('writer/progress-bytes-per-file',
    src.includes('bytes.fetch_add(observed.0, Ordering::Relaxed);') && !src.includes('local_bytes'),
    'writer 必须在每文件完成后累加全局 bytes，不得延迟到 worker 末尾');
}

// ---------- 汇总 ----------
const failed = results.filter((r) => !r.pass);
for (const r of results) {
  console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name + (r.pass ? '' : '  ← ' + r.detail));
}
console.log('---');
console.log(results.length + ' checks, ' + failed.length + ' failed');
try {
  fs.writeFileSync(path.join(here, 'last-contract.json'), JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 1));
} catch { /* 结果文件写不了不影响结论 */ }
process.exit(failed.length ? 1 : 0);
