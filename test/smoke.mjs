// dsh-wsl-panel smoke：host 模块加载 + client 工厂加载（不触发 apply）
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);

// 1) host 入口（真实 Node/electron 环境，同官方壳 main）
const host = require(fileURLToPath(new URL('../lib/index.js', import.meta.url)));
console.log('[host] name =', host.name);
console.log('[host] apply typeof =', typeof host.apply);
if (host.name !== 'dsh-wsl-panel' || typeof host.apply !== 'function') { console.log('[host] FAIL'); process.exit(1); }

// 2) wsl-backend vendored 副本可加载（CJS require，含 ./scripts/lib/versions）
const wsl = require(fileURLToPath(new URL('../lib/wsl-backend.js', import.meta.url)));
const api = ['configureAsync', 'ensureInstalled', 'spawnServer', 'stop', 'activeVersionAsync', 'distroName', 'installDirLinux', 'uncHome'];
const missing = api.filter((k) => typeof wsl[k] !== 'function');
console.log('[wsl-backend] exports:', Object.keys(wsl).filter((k) => typeof wsl[k] === 'function').join(', '));
if (missing.length) { console.log('[wsl-backend] MISSING:', missing.join(', ')); process.exit(1); }
console.log('[wsl-backend] OK');

// 2.5) sync-models host 模块可加载（含块提取/合并纯函数自检）
const sync = require(fileURLToPath(new URL('../lib/sync-models.js', import.meta.url)));
const sample = 'a: 1\nllm-pi-ai:\n  providers:\n    x:\n      apiKeyEnv: K\nb: 2\n';
const block = sync.extractTopBlock(sample, 'llm-pi-ai');
if (!block || !block.includes('apiKeyEnv')) { console.log('[sync-models] extract FAIL'); process.exit(1); }
const merged = sync.mergeTopBlock('a: 1\nb: 2\n', block);
if (!merged.includes('llm-pi-ai') || !merged.includes('a: 1')) { console.log('[sync-models] merge FAIL'); process.exit(1); }
const merged2 = sync.mergeTopBlock('a: 1\nllm-pi-ai:\n  old: true\nb: 2\n', block);
if (merged2.includes('old: true') || !merged2.includes('apiKeyEnv')) { console.log('[sync-models] replace FAIL'); process.exit(1); }
console.log('[sync-models] OK');

// 3) client 工厂（window/document/__ModuleLoader__ 桩，照 skill-manager client-render 技巧）
const code = require('node:fs').readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
const react = { createElement: () => ({}), useState: () => [], useEffect: () => {}, useSyncExternalStore: () => ({}) };
let loaded;
const windowStub = { __ModuleLoader__: { load: (o) => { loaded = o; } } };
const documentStub = { querySelector: () => null, createElement: () => ({ dataset: {}, appendChild: () => {} }), head: { appendChild: () => {} } };
const factory = new Function('window', 'document', 'require', 'React', code + '\n;return window.__ModuleLoader__;');
const loader = factory(windowStub, documentStub, (name) => (name === 'react' ? react : { default: { createElement: () => ({}) } }), react);
if (!loaded) { console.log('[client] FAIL: loader not called'); process.exit(1); }
const mod = loaded.factory((name) => (name === 'react' ? react : {}));
console.log('[client] apply typeof =', typeof mod.apply, '| inject =', JSON.stringify(mod.inject));
if (typeof mod.apply !== 'function') { console.log('[client] FAIL'); process.exit(1); }
console.log('[client] OK');

// 4) v0.2.6 回归 A：内核源探测必须自适应「未打包 resources/app」形态（不再只认 app.asar.unpacked）
//    断言分两层，避免把环境限制误报成回归失败：
//      a) 候选**形态**（纯字符串推导，任何环境都必须过）——必须同时含 resources/app 与
//         app.asar/dsh 两种直连形态；
//      b) 真实**解析**（只在能读到桌面内核树的宿主上跑）——官方桌面 2.0.13+ 的 JS 内核树在
//         app.asar 的 dsh/ 子树里，只有 Electron 打过补丁的 fs 能读；用 WSL/普通 node 跑
//         smoke 时 `D:\…` 与 asar 虚拟路径都不可达，此时明示 SKIP 并继续跑后续用例。
const I = host._internals;
if (!I) { console.log('[kernel-source] FAIL: host 未导出 _internals'); process.exit(1); }
const cands = I.desktopNodeModulesCandidates();
const hasShape = (re) => cands.some((c) => re.test(String(c)));
for (const [re, name] of [
  [/[\\/]app[\\/]node_modules$/, 'resources/app/node_modules'],
  [/[\\/]app\.asar[\\/]dsh[\\/]node_modules$/, 'app.asar/dsh/node_modules'],
]) {
  if (!hasShape(re)) { console.log('[kernel-source] FAIL: 候选缺少', name, '形态 →', JSON.stringify(cands)); process.exit(1); }
}
const root = I.desktopNodeModulesRoot();
const deskVer = root ? I.desktopKernelVersion() : null;
console.log('[kernel-source] candidates =', cands.length, '| root =', root, '| dsh =', deskVer);
if (!root) {
  console.log('[kernel-source] SKIP: 桌面内核树不可达（非 Electron 宿主 / 在 WSL 内用 node 跑）；候选形态校验已通过');
} else {
  if (!/node_modules[\\/]?$/.test(root)) { console.log('[kernel-source] FAIL: 未探测到内核源'); process.exit(1); }
  if (!/^\d+\.\d+\.\d+/.test(String(deskVer))) { console.log('[kernel-source] FAIL: 桌面 dsh 版本读不到'); process.exit(1); }
  const nat = I.desktopNativeVersion('koffi');
  if (!nat) { console.log('[kernel-source] FAIL: native 版本读不到'); process.exit(1); }
  console.log('[kernel-source] OK (koffi@' + nat + ')');
}

// 4.5) 同步源文件系统解析（纯函数）：findmnt -no FSTYPE 输出取末行非空；空输出 → unknown
//      （virtiofs 已启用时应为 virtiofs；仍是 9p 说明机器没开 [wsl2] virtiofs=true）
for (const [inp, want] of [['virtiofs\n', 'virtiofs'], ['9p\r\n', '9p'], ['', 'unknown'],
  ['\n\n', 'unknown'], ['/dev/sda1 ext4\nvirtiofs\n', 'virtiofs']]) {
  const got = I.pickFsType(inp);
  if (got !== want) { console.log('[fs-type] FAIL:', JSON.stringify(inp), '→', got, '≠', want); process.exit(1); }
}
console.log('[fs-type] OK: findmnt 解析（含空输出兜底）');

// 5) v0.2.6 回归 B：RPC 结果信封必须满足官方契约
//    成功 { ok:true, value:<record> }；失败 { ok:false, error:{ code, message, details } }
//    （旧实现 { ok:false, error:'文本' } 会被客户端判为 "connection: invalid server-response result"）
const isRec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const okEnv = I.okResult(await I.dispatch('status'));
if (okEnv.ok !== true || !('value' in okEnv) || !isRec(okEnv.value) || !isRec(okEnv.value.state)) {
  console.log('[envelope] FAIL(ok):', JSON.stringify(okEnv).slice(0, 200)); process.exit(1);
}
const errEnv = I.errorResult(new Error('boom'));
if (errEnv.ok !== false || !isRec(errEnv.error) || typeof errEnv.error.code !== 'string'
    || typeof errEnv.error.message !== 'string' || !isRec(errEnv.error.details) || errEnv.error.message !== 'boom') {
  console.log('[envelope] FAIL(err):', JSON.stringify(errEnv)); process.exit(1);
}
let threw = false;
try { await I.dispatch('no-such-action'); } catch { threw = true; }
if (!threw) { console.log('[envelope] FAIL: 未知方法应抛错（由 RPC 边界转失败信封）'); process.exit(1); }
console.log('[envelope] OK');

// 6) vendored 原件完整性钉子（纪律：原件只增不改）
//    lib/wsl-backend.js 是 dsh_desktop（MIT）的 vendored 副本，必须逐字节不变；
//    所有纠错/适配一律落在插件侧（lib/wsl-preflight.js、lib/index.js）。
//    改了原件 = 直接 FAIL：请改纠错层，而不是改原件。
const crypto = require('node:crypto');
const fsx = require('node:fs');
// 开源发布版为脱敏副本（与本机安装副本的原件哈希不同），钉子对齐 OSS 版逐字节内容
const VENDORED_SHA = { 'lib/wsl-backend.js': '0386ca2eea71b949cb6fe4b83aa1929c8e661baeba46ab48827ba7bdb9f84d15' };
for (const [rel, want] of Object.entries(VENDORED_SHA)) {
  const got = crypto.createHash('sha256')
    .update(fsx.readFileSync(fileURLToPath(new URL('../' + rel, import.meta.url)))).digest('hex');
  if (got !== want) {
    console.log('[vendored] FAIL: ' + rel + ' 被改动了 (' + got + ' ≠ ' + want + ') —— 请改插件侧纠错层');
    process.exit(1);
  }
}
console.log('[vendored] OK: 原件 sha256 未变');

// 7) wsl-preflight 纯函数：受限令牌下 wsl.exe 的真实输出必须判为 access-denied
const pf = require(fileURLToPath(new URL('../lib/wsl-preflight.js', import.meta.url)));
const deniedCn = '拒绝访问。 \n错误代码： Wsl/E_ACCESSDENIED\n'
  + '如果此错误是意外错误，请考虑搜索现有问题或在 https://github.com/microsoft/WSL/issues 提交新问题。';
const fail = (tag, extra) => { console.log('[preflight] FAIL(' + tag + '):', extra); process.exit(1); };
const f1 = pf.classifyWslFailure(deniedCn);
if (!f1 || f1.kind !== 'access-denied' || f1.code !== 'Wsl/E_ACCESSDENIED') fail('cn-denied', JSON.stringify(f1));
const f2 = pf.classifyWslFailure('Access is denied.\r\nError code: Wsl/E_ACCESSDENIED\r\n');
if (!f2 || f2.kind !== 'access-denied') fail('en-denied', JSON.stringify(f2));
const f3 = pf.classifyWslFailure('WSL2 未能启动\n错误代码： Wsl/Service/CreateInstance/MountDisk/HCS/E_ACCESSDENIED');
if (!f3 || f3.kind !== 'access-denied' || !/HCS\/E_ACCESSDENIED/.test(f3.code)) fail('svc-denied', JSON.stringify(f3));
// 健康输出与「真没装发行版」的用法提示都不得误判（否则会把正常场景也拦下）
if (pf.classifyWslFailure('Debian\n') !== null) fail('healthy', '正常清单被误判');
if (pf.classifyWslFailure('Usage: wsl.exe [Argument] ...\nCopyright (c) Microsoft Corporation.') !== null) fail('usage', '用法提示被误判');
// 人话化：①带标记 ②明确否定「没装 WSL」 ③幂等 ④不认识的问题不改写
const swallowed = '未检测到 WSL 发行版。请确认已安装 WSL（wsl --install），或通过设置 wslDistro 指定发行版名。\n' + deniedCn;
const human = pf.decorateMessage(swallowed);
if (!human.includes(pf.MARK)) fail('mark', human.slice(0, 120));
if (!human.includes('不是「没装 WSL」')) fail('negate', human.slice(0, 200));
if (pf.decorateMessage(human) !== human) fail('idempotent', '二次加工未幂等');
const plain = '未检测到 WSL 发行版。请确认已安装 WSL（wsl --install）。';
if (pf.decorateMessage(plain) !== plain) fail('untouched', '无指纹文本被改写');
console.log('[preflight] 分类/人话化 OK');

// 8) 探针桩测：UTF-16LE 无 BOM 的 stdout + 退出码 -1（真机形态）必须产出人话错误
const { EventEmitter } = require('node:events');
function fakeChild({ stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), code = 0 }) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    if (stdout.length) child.stdout.emit('data', stdout);
    if (stderr.length) child.stderr.emit('data', stderr);
    child.emit('exit', code);
  });
  return child;
}
const utf16Denied = Buffer.from(deniedCn + '\n', 'utf16le'); // 无 BOM，与真机一致
const rDenied = await pf.probeWslAccess({ spawn: () => fakeChild({ stdout: utf16Denied, code: -1 }), decode: wsl.decodeWslText });
if (rDenied.ok || !String(rDenied.message || '').includes(pf.MARK)) fail('probe-denied', JSON.stringify(rDenied).slice(0, 200));
if (String(rDenied.message).includes('请确认已安装 WSL')) fail('probe-swallow', '仍带误导性文案');
const rOk = await pf.probeWslAccess({ spawn: () => fakeChild({ stdout: Buffer.from('Debian\n'), code: 0 }), decode: wsl.decodeWslText });
if (!rOk.ok) fail('probe-ok', JSON.stringify(rOk));
const rUsage = await pf.probeWslAccess({ spawn: () => fakeChild({ stdout: Buffer.from('用法: wsl.exe ...\n'), code: 0 }), decode: wsl.decodeWslText });
if (!rUsage.ok) fail('probe-usage', JSON.stringify(rUsage));
console.log('[preflight] 探针桩测 OK');

// 9) 真机现场（2026-10-05 抄录）：受限令牌（DSH 沙箱 workspace-write 的 Low 完整性会话）下
//    wsl.exe 的真实输出为「拒绝访问。/ 错误代码： Wsl/E_ACCESSDENIED / …」，退出码 -1、写在
//    stdout、UTF-16LE 无 BOM —— 上面的样例即按该现场逐字抄录（字节固件未随会话保留，故为抄录文本）。
// 潜在误判钉住：同一段文本若以「退出码 0」形态到达 vendored 解析器，会被当成发行版名
//    （parseWslDistroList 只防 Usage:/用法: 特征）→ 这正是纠错层必须存在的理由。
const bogus = wsl.parseWslDistroList(deniedCn);
if (!Array.isArray(bogus) || bogus.length < 1) fail('latent-swap', '未复现「错误文本当发行版名」风险');
if (!bogus.some((s) => /Wsl\/E_ACCESSDENIED/.test(s))) fail('latent-swap-code', JSON.stringify(bogus));
if (pf.classifyWslFailure(bogus.join('\n')) === null) fail('latent-swap-guard', '纠错层未能识别该文本');
console.log('[preflight] 潜在误判已钉住：错误文本会被解析成 ' + bogus.length + ' 个假发行版名，纠错层可识别');

// 10) 真机现场：受限令牌会话下探针必须命中服务级失败（把 bug 现场钉进回归）
const live = await pf.probeWslAccess({ spawn: require('node:child_process').spawn, decode: wsl.decodeWslText });

// 11) 真机端到端：只有在探针已判定失败时才跑 start（服务可见时 start 会真的拉起内核，不在测试里做）
if (!live.ok) {
  console.log('[preflight-live] 命中服务级失败：' + String(live.message).split('\n')[0]);
  const st = await I.dispatch('start').then(() => null).catch((e) => String((e && e.message) || e));
  if (st === null) fail('start-live', '探针判失败但 start 成功了（状态不一致）');
  if (!st.includes(pf.MARK)) fail('start-live-swallow', 'start 失败原因未被识别: ' + st.split('\n')[0]);
  if (!/未检测到 WSL 发行版/.test(st)) {
    console.log('[start-live] OK: start 报出人话原因 → ' + st.split('\n')[0]);
  } else {
    console.log('[start-live] OK: start 报出人话原因（原文被替换）→ ' + st.split('\n')[0]);
  }
} else {
  console.log('[preflight-live] 本会话 wsl.exe 服务可见（code=' + live.code + '）——跳过 start 端到端');
}

// 12) v0.3.0 工程化回归（P0/P1）：状态机 / 错误码 / 锁 / 账本 / 同步脚本 / 诊断包
//     全部纯逻辑：不碰 WSL、不触发真实同步，现场只在临时目录里造。
const osx = require('node:os');
const pathx = require('node:path');
const fsx2 = require('node:fs');
const tmpDir = (p) => fsx2.mkdtempSync(pathx.join(osx.tmpdir(), p));
const E = require(fileURLToPath(new URL('../lib/errors.js', import.meta.url)));
const ST = require(fileURLToPath(new URL('../lib/state.js', import.meta.url)));
const LK = require(fileURLToPath(new URL('../lib/locks.js', import.meta.url)));
const MAN = require(fileURLToPath(new URL('../lib/kernel-manifest.js', import.meta.url)));
const PLAN = require(fileURLToPath(new URL('../lib/sync-plan.js', import.meta.url)));
const DIAG = require(fileURLToPath(new URL('../lib/diag-bundle.js', import.meta.url)));
const hard = (tag, extra) => { console.log('[v0.3.0] FAIL(' + tag + '):', extra); process.exit(1); };

// 12.1 错误码：受限令牌 → WSL_ACCESS_DENIED 且不可重试（UI 不该给"重试"按钮）
const cf = E.classifyError(new Error(deniedCn));
if (cf.code !== 'WSL_ACCESS_DENIED' || cf.retryable !== false || !cf.details.hint) hard('errors', JSON.stringify(cf));

// 12.2 状态机：非法迁移只记录不抛错；失败态留住 code
const sm = new ST.PanelState({ now: () => 5000 });
sm.enter('preflight', 't'); sm.enter('starting', 't'); sm.enter('ready', 't');
if (sm.enter('preflight', 'illegal') !== false) hard('state-invalid', 'ready→preflight 应记 invalid');
sm.fail({ code: 'SYNC_FAILED', message: 'x', retryable: true });
if (sm.stage !== 'failed' || !sm.lastError || sm.lastError.code !== 'SYNC_FAILED') hard('state-fail', JSON.stringify(sm.snapshot()));

// 12.3 文件锁：原子创建 + 竞争失败 + 释放后可再取
const lockRoot = tmpDir('wslp-smoke-lock-');
const l1 = LK.acquire('t', { root: lockRoot });
const l2 = LK.acquire('t', { root: lockRoot });
if (!l1.ok || l2.ok) hard('locks', JSON.stringify({ l1: l1.ok, l2: l2.ok }));
LK.release(l1.handle);
if (!LK.acquire('t', { root: lockRoot }).ok) hard('locks-reacquire', '释放后应可再取');
fsx2.rmSync(lockRoot, { recursive: true, force: true });

// 12.4 账本：排除 win32 平台变体（否则增量永远算不准）
const manRoot = tmpDir('wslp-smoke-man-');
fsx2.mkdirSync(pathx.join(manRoot, '@deepseek-ai', 'dsh'), { recursive: true });
fsx2.mkdirSync(pathx.join(manRoot, '@koromix', 'koffi-win32-x64'), { recursive: true });
fsx2.writeFileSync(pathx.join(manRoot, '@deepseek-ai', 'dsh', 'a.js'), 'a');
fsx2.writeFileSync(pathx.join(manRoot, '@koromix', 'koffi-win32-x64', 'k.node'), 'k');
const mm = MAN.build(manRoot, { version: '1.0.0', natives: {} });
if (mm.fileCount !== 1 || !/^sha256:[0-9a-f]{64}$/.test(mm.digest)) hard('manifest', JSON.stringify({ n: mm.fileCount, d: mm.digest }));
fsx2.rmSync(manRoot, { recursive: true, force: true });

// 12.5 同步脚本：增量必须硬链接克隆且**不许** npm（否则等于又回全量）
const ds = PLAN.deltaSyncScript({ dir: '/d', src: '/s', version: '1', natives: { koffi: '1' }, changed: ['x'], deltaMount: '/m', manifestMount: '/n' });
if (!ds.includes('cp -al') || ds.includes('npm install')) hard('plan-delta', ds.slice(0, 160));

// 12.6 诊断包：落盘 + 脱敏（payload 里出现明文密钥即失败）
const diagRoot = tmpDir('wslp-smoke-diag-');
const db = DIAG.buildDiagBundle({ root: diagRoot, payload: { s: DIAG.redactShape({ k: 'SECRET' }) }, logFiles: [], useZip: false });
if (!fsx2.existsSync(db.file) || fsx2.readFileSync(db.file, 'utf8').includes('SECRET')) hard('diag', db.file);
fsx2.rmSync(diagRoot, { recursive: true, force: true });

// 12.7 host 侧接线：status 必须带状态机；P0/P1 入口已导出
const st2 = I.snapshot();
if (!st2.machine || typeof st2.machine.stage !== 'string') hard('snapshot-machine', JSON.stringify(st2).slice(0, 200));
if (typeof I.exportDiagBundle !== 'function' || typeof I.gcKernelMirror !== 'function') hard('internals-export', '缺 P0/P1 入口');
if (typeof I.precheckKernelSource !== 'function' || typeof I.readAgentManifest !== 'function') hard('internals-sync', '缺同步新增入口');
console.log('[v0.3.0] 工程化回归 OK：状态机/错误码/锁/账本/同步脚本/诊断包');

// 13) v0.3.1 回归：更新后自动清理旧版本备份 + 同步期间日志持续刷新
// 13.1 进度标记格式化（COPY_PROGRESS / COPY_DONE / DELTA_* → 人话）
{
  const f1 = I.formatSyncProgress('COPY_PROGRESS files=1234 bytes=104857600');
  if (!f1.includes('1234') || !f1.includes('100.0MB')) hard('progress-copy', f1);
  const f2 = I.formatSyncProgress('COPY_DONE bytes=524288000');
  if (!f2.includes('500.0MB') || !f2.includes('拷入完成')) hard('progress-done', f2);
  const f3 = I.formatSyncProgress('DELTA_PROGRESS copied=100 total=250');
  if (!f3.includes('100/250')) hard('progress-delta', f3);
  if (!I.formatSyncProgress('MODE=full').includes('MODE=full')) hard('progress-default', '普通行应原样保留');
  if (typeof I.formatDuration !== 'function' || I.formatDuration(65000) !== '1m05s' || I.formatDuration(12000) !== '12s') hard('duration', 'formatDuration');
}

// 13.2 gcKernelMirror：默认只保留 currentVersion；旧镜像 + 旧 work 清单/delta 自动清；当前版本永不删
{
  if (I.paths.GC_KEEP_VERSIONS !== 1) hard('gc-keep-default', String(I.paths.GC_KEEP_VERSIONS));
  const gcRoot = tmpDir('wslp-smoke-gc-');
  const mirrorRoot = pathx.join(gcRoot, 'kernel-mirror');
  const workRoot = pathx.join(gcRoot, 'work');
  fsx2.mkdirSync(mirrorRoot, { recursive: true });
  fsx2.mkdirSync(workRoot, { recursive: true });
  for (const d of ['dsh-1.0.0', 'dsh-2.0.0', 'dsh-3.0.0']) {
    fsx2.mkdirSync(pathx.join(mirrorRoot, d), { recursive: true });
    fsx2.writeFileSync(pathx.join(mirrorRoot, d, 'index.js'), d);
  }
  for (const f of ['manifest-1.0.0.json', 'manifest-3.0.0.json', 'delta-2.0.0.tsv', 'keep.txt']) {
    fsx2.writeFileSync(pathx.join(workRoot, f), 'x');
  }
  const removed = I.gcKernelMirror('3.0.0', { root: mirrorRoot, workDir: workRoot });
  if (removed.slice().sort().join(',') !== 'dsh-1.0.0,dsh-2.0.0') hard('gc-removed', JSON.stringify(removed));
  if (fsx2.readdirSync(mirrorRoot).join(',') !== 'dsh-3.0.0') hard('gc-only-current', fsx2.readdirSync(mirrorRoot).join(','));
  const wl = fsx2.readdirSync(workRoot).sort().join(',');
  if (wl !== 'keep.txt,manifest-3.0.0.json') hard('gc-work', wl);
  // 当前版本在桌面镜像里不存在（真实目录源形态）时，旧镜像也不能被当成"最新"留下
  const removed2 = I.gcKernelMirror('9.9.9', { root: mirrorRoot, workDir: workRoot });
  if (removed2.join(',') !== 'dsh-3.0.0' || fsx2.readdirSync(mirrorRoot).length !== 0) hard('gc-no-current', JSON.stringify({ removed2, left: fsx2.readdirSync(mirrorRoot) }));
  fsx2.rmSync(gcRoot, { recursive: true, force: true });
}

// 13.3 runWslAsync：跨 chunk 的半行不拆成两条、尾部无换行也交付、stderr 逐行、静默期触发心跳
{
  const { EventEmitter: EE } = require('node:events');
  const calls = { lines: [], errs: [], beats: [] };
  const fake = new EE();
  fake.stdout = new EE();
  fake.stderr = new EE();
  fake.kill = () => {};
  const spawnImpl = () => {
    setImmediate(() => fake.stdout.emit('data', Buffer.from('开头\n跨块')));
    setTimeout(() => fake.stdout.emit('data', Buffer.from('前半\n\nSYNC_OK\n')), 15);
    setTimeout(() => {
      fake.stdout.emit('data', Buffer.from('尾行无换行'));
      fake.stderr.emit('data', Buffer.from('warn-line\n'));
    }, 30);
    setTimeout(() => fake.emit('close', 0), 140);
    return fake;
  };
  const res = await I.runWslAsync('ignored', {
    spawnImpl, distro: 'test',
    onLine: (l) => calls.lines.push(l),
    onStderr: (l) => calls.errs.push(l),
    heartbeatMs: 25,
    onHeartbeat: (ms) => calls.beats.push(ms),
  });
  if (calls.lines.join('|') !== '开头|跨块前半|SYNC_OK|尾行无换行') hard('stream-lines', JSON.stringify(calls.lines));
  if (calls.errs.join('|') !== 'warn-line') hard('stream-stderr', JSON.stringify(calls.errs));
  if (!calls.beats.length || !calls.beats.every((n) => n > 0)) hard('stream-heartbeat', JSON.stringify(calls.beats));
  if (!res.ok || res.code !== 0 || !res.stdout.includes('跨块前半\n') || !res.stdout.includes('尾行无换行')) hard('stream-result', JSON.stringify(res).slice(0, 240));
}

// 13.4 client store 必须不可变更新（否则 useSyncExternalStore 认为快照没变，同步期间日志不重渲染）
{
  const clientSrc = fsx2.readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  if (!clientSrc.includes('function updateStore(patch)')) hard('client-update-store', '缺少 updateStore');
  if (/\bstore\.[A-Za-z_][A-Za-z0-9_]*\s*=[^=]/.test(clientSrc)) hard('client-store-mutation', '仍有原地改 store.xxx 的写法');
  if (!clientSrc.includes('setInterval(refreshStatus, 2000)')) hard('client-poll-fast', '轮询未改为 2s');
}
console.log('[v0.3.1] 自动清理旧备份 + 同步进度/日志刷新回归 OK');

// 14) v0.3.3 回归：进度脱离日志流（原地瞬态）+ 重活 async 化不阻塞事件循环
{
  // 14.1 buildAsync 产物与 build 逐字段一致（digest 相同）、quickVerifyAsync 与 quickVerify 同判
  const treeA = tmpDir('wslp-smoke-basync-');
  fsx2.mkdirSync(pathx.join(treeA, 'pkg', 'node_modules', 'inner'), { recursive: true });
  fsx2.writeFileSync(pathx.join(treeA, 'a.json'), '{"v":1}');
  fsx2.writeFileSync(pathx.join(treeA, 'pkg', 'b.js'), 'module.exports=1;');
  fsx2.writeFileSync(pathx.join(treeA, 'pkg', 'node_modules', 'inner', 'c.txt'), 'x'.repeat(1024));
  const mSync = MAN.build(treeA, { version: '0.3.3', natives: { koffi: '1.0.0' } });
  const mAsync = await MAN.buildAsync(treeA, { version: '0.3.3', natives: { koffi: '1.0.0' } });
  if (mAsync.digest !== mSync.digest || mAsync.fileCount !== mSync.fileCount || mAsync.totalBytes !== mSync.totalBytes) {
    hard('manifest/build-async-parity', JSON.stringify({ sync: mSync.digest, async: mAsync.digest }));
  }
  const qvA = await MAN.quickVerifyAsync(treeA, mAsync);
  if (qvA.ok !== true) hard('manifest/quickVerify-async', JSON.stringify(qvA));
  fsx2.rmSync(treeA, { recursive: true, force: true });

  // 14.2 copyTreeAsync：拷贝正确 + 同大小幂等跳过（不报错）
  const srcT = tmpDir('wslp-smoke-ctsrc-');
  const dstT = tmpDir('wslp-smoke-ctdst-');
  fsx2.mkdirSync(pathx.join(srcT, 'sub'), { recursive: true });
  fsx2.writeFileSync(pathx.join(srcT, 'f1.js'), 'a');
  fsx2.writeFileSync(pathx.join(srcT, 'sub', 'f2.bin'), 'b'.repeat(4096));
  const r1 = await I.copyTreeAsync(srcT, pathx.join(dstT, 'mirror'));
  if (r1.done !== 2 || r1.bytes !== 1 + 4096) hard('copytree-counts', JSON.stringify(r1));
  if (fsx2.readFileSync(pathx.join(dstT, 'mirror', 'sub', 'f2.bin'), 'utf8') !== 'b'.repeat(4096)) hard('copytree-content', 'f2');
  const r2 = await I.copyTreeAsync(srcT, pathx.join(dstT, 'mirror'));
  if (r2.done !== 2 || r2.bytes !== 1 + 4096) hard('copytree-resume', JSON.stringify(r2));
  fsx2.rmSync(srcT, { recursive: true, force: true });
  fsx2.rmSync(dstT, { recursive: true, force: true });

  // 14.2b copyTreeAsync 进度累计（0.4.2）：跨多层子目录 done/bytes 必须全局单调递增，
  //  不得把每层子目录的局部计数当全局进度上报（旧实现会反复归零/乱跳）
  {
    const srcP = tmpDir('wslp-smoke-ctprog-src-');
    const dstP = tmpDir('wslp-smoke-ctprog-dst-');
    const dirs = ['a', 'a/b', 'a/b/c', 'x', 'x/y'];
    let wantFiles = 0, wantBytes = 0;
    for (const d of dirs) {
      fsx2.mkdirSync(pathx.join(srcP, d), { recursive: true });
      for (let i = 0; i < 210; i++) {
        const sz = 10 + (i % 17);
        fsx2.writeFileSync(pathx.join(srcP, d, 'f' + i + '.bin'), 'z'.repeat(sz));
        wantFiles += 1; wantBytes += sz;
      }
    }
    const prog = [];
    const rP = await I.copyTreeAsync(srcP, pathx.join(dstP, 'mirror'), { onProgress: (p) => prog.push(p) });
    if (rP.done !== wantFiles || rP.bytes !== wantBytes) hard('copytree-progress-total', JSON.stringify({ rP, wantFiles, wantBytes }));
    if (prog.length < 2) hard('copytree-progress-emitted', '进度回调不足: ' + prog.length);
    let prevDone = 0, prevBytes = 0;
    for (const p of prog) {
      if (p.done < prevDone || p.bytes < prevBytes) hard('copytree-progress-monotonic', JSON.stringify({ p, prevDone, prevBytes }));
      prevDone = p.done; prevBytes = p.bytes;
    }
    const last = prog[prog.length - 1];
    if (last.done !== wantFiles || last.bytes !== wantBytes) hard('copytree-progress-final', JSON.stringify({ last, wantFiles, wantBytes }));
    fsx2.rmSync(srcP, { recursive: true, force: true });
    fsx2.rmSync(dstP, { recursive: true, force: true });
  }

  // 14.3 进度 = 原地瞬态：state.progress 更新但**不进** state.log；NDJSON 节流（label 变化才落）
  const logLenBefore = I.snapshot().log.length;
  I.setProgress({ label: '拷入', done: 1, total: 2, bytes: 10 });
  if (!I.snapshot().progress || I.snapshot().progress.label !== '拷入' || I.snapshot().progress.done !== 1) {
    hard('progress-set', JSON.stringify(I.snapshot().progress));
  }
  if (I.snapshot().log.length !== logLenBefore) hard('progress-in-log', '进度不得进 UI 日志流');
  I.setProgress({ done: 2, elapsedMs: 5000 }); // 同 label + <10s → NDJSON 节流，state.progress 仍更新
  if (I.snapshot().progress.done !== 2 || I.snapshot().progress.elapsedMs !== 5000) hard('progress-merge', JSON.stringify(I.snapshot().progress));
  if (I.snapshot().log.length !== logLenBefore) hard('progress-in-log-2', '进度不得进 UI 日志流');
  I.clearProgress();
  if (I.snapshot().progress !== null) hard('progress-clear', JSON.stringify(I.snapshot().progress));

  // 14.4 NDJSON 节流判定（纯函数）：label 变化 / ≥10s / final 落盘；同 label <10s 节流
  const due = I.progressNdjsonDue('拷入', { done: 2 }, 1000, 2000);
  if (due.due !== false) hard('progress-throttle', JSON.stringify(due));
  const due2 = I.progressNdjsonDue('拷入', { label: '建账本' }, 1000, 2000);
  if (due2.due !== true || due2.why !== 'label-change') hard('progress-label-change', JSON.stringify(due2));
  const due3 = I.progressNdjsonDue('拷入', { done: 3 }, 1000, 12000);
  if (due3.due !== true || due3.why !== 'interval') hard('progress-interval', JSON.stringify(due3));
  const due4 = I.progressNdjsonDue('拷入', { final: true }, 1000, 2000);
  if (due4.due !== true || due4.why !== 'final') hard('progress-final', JSON.stringify(due4));

  // 14.5 同步流接线：COPY_PROGRESS/DELTA_PROGRESS 路由到 setProgress，不再 logTail（源码级断言，同 13.4 技巧）
  const indexSrc = fsx2.readFileSync(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8');
  if (!indexSrc.includes("setProgress({ label: '拷入'")) hard('sync-progress-route', 'COPY_PROGRESS 未接进度通道');
  if (!indexSrc.includes("setProgress({ label: '增量拷入'")) hard('sync-delta-route', 'DELTA_PROGRESS 未接进度通道');
  if (!indexSrc.includes('await ensureRealSyncSourceAsync(')) hard('sync-async-source', '同步源准备未 async 化');
  if (indexSrc.includes('copyTreeSync(')) hard('sync-blocking-remnant', 'copyTreeSync 同步拷贝残留');
  if (indexSrc.includes("logTail('③")) hard('sync-hardcoded-step', '硬编码步骤序号残留');

  // 14.6 client：进度条组件接线（wslp-progress / WslProgress），进度仍由 2s 轮询取
  const clientSrc = fsx2.readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8');
  if (!clientSrc.includes('function WslProgress')) hard('client-progress-comp', '缺进度组件');
  if (!clientSrc.includes('wslp-progress-track')) hard('client-progress-bar', '缺进度条样式');
  if (!clientSrc.includes('progress: res.state.progress || null')) hard('client-progress-poll', '轮询未取 progress');
}
console.log('[v0.3.3] 进度脱离日志流 + 重活 async 化回归 OK');

// 15) v0.4.0 回归：writer 宿主接线（二进制解析 / 脚本接线 / 行路由）
{
  if (typeof I.resolveWriterBinary !== 'function') hard('writer-resolve-missing', '缺 resolveWriterBinary');
  const wb = I.resolveWriterBinary();
  // bin/ 为构建产物不入库：干净 clone 未构建 writer 时跳过二进制检查，脚本接线仍照常验证
  if (!wb || !(wb.includes('bin') && wb.includes('wslp-writer-x64'))) {
    console.log('[v0.4.0] writer 二进制未构建 —— SKIP 二进制解析/存在性检查');
  } else if (!fsx2.existsSync(wb)) {
    hard('writer-binary-missing', wb);
  }

  const fullW = PLAN.fullSyncScript({ dir: '/d', src: '/s', version: '9.9.9', natives: {}, nativeSpecs: ['koffi@1.0.0'], manifestMount: '/m', writer: '/mnt/w', workers: 16 });
  if (!fullW.includes('"$WRITER" --src "$SRC"')) hard('writer-wiring-script', '脚本未调用 writer');
  if (fullW.includes('cp -r "$SRC/."')) hard('writer-wiring-fallback-leak', 'writer 路径不得混入 cp 兜底');
  const fullNoW = PLAN.fullSyncScript({ dir: '/d', src: '/s', version: '9.9.9', natives: {}, nativeSpecs: ['koffi@1.0.0'], manifestMount: '/m' });
  if (!fullNoW.includes('cp -r "$SRC/." node_modules/')) hard('writer-fallback-kept', 'writer 缺位应回落 bash cp');

  const r = PLAN.routeSyncLine('{"event":"progress","done":5,"total":10,"bytes":100}');
  if (r.kind !== 'writer-progress' || r.done !== 5 || r.total !== 10 || r.bytes !== 100) hard('writer-route-progress', JSON.stringify(r));
  if (PLAN.routeSyncLine('{oops').kind !== 'text') hard('writer-route-malformed', '非法 JSON 必须原样进日志');
}
console.log('[v0.4.0] writer 宿主接线回归 OK');

console.log('ALL SMOKE PASS');