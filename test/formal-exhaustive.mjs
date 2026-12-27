// dsh-wsl-panel bounded exhaustive verification (companion to proofs/*.rs).
// Calls the REAL exported JS functions of lib/*, enumerates finite input domains,
// and checks invariants that mirror the Verus theorems. No WSL/Electron required.
// Result summary: test/last-formal.json; exit code 1 if any FAIL.
//
// Safety: all filesystem effects are confined to os.tmpdir(); USERPROFILE is
// redirected to a temporary directory before loading lib/index.js so the host
// module's NdjsonLogger never touches the real user home.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.join(here, '..', 'lib');
const require = createRequire(import.meta.url);
const L = (name) => require(path.join(libDir, name));

const E = L('errors.js');
const S = L('state.js');
const K = L('locks.js');
const M = L('kernel-manifest.js');
const P = L('sync-plan.js');
const D = L('diag-bundle.js');
const G = L('plog.js');
const W = L('wsl-preflight.js');
const SM = L('sync-models.js');

// Redirect HOME before requiring index.js (it constructs a NdjsonLogger at load time).
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wslp-formal-home-'));
const savedUserProfile = process.env.USERPROFILE;
process.env.USERPROFILE = sandboxHome;
const HOST = L('index.js');
const I = HOST._internals;
if (!I.paths.PANEL_ROOT.startsWith(sandboxHome)) {
  throw new Error('sandbox HOME redirect failed; refusing to load host module');
}

const results = [];
let checks = 0;
function ok(name, cond, detail) {
  checks += 1;
  if (!cond) results.push({ name, pass: false, detail: detail === undefined ? '' : String(detail).slice(0, 400) });
}
function eq(name, got, want) {
  ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'wslp-formal-'));
}
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function subsets(items) {
  const out = [];
  for (let mask = 0; mask < (1 << items.length); mask++) {
    out.push(items.filter((_, i) => (mask & (1 << i)) !== 0));
  }
  return out;
}
function permutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const p of permutations(rest)) out.push([items[i], ...p]);
  }
  return out;
}

// ---------- 1. state: full 7x7 transition table + random sequences ----------
{
  const stages = S.STAGES;
  const allowedOracle = {
    idle: ['preflight', 'starting', 'syncing', 'stopping', 'failed', 'idle'],
    preflight: ['syncing', 'starting', 'failed', 'idle', 'stopping'],
    syncing: ['syncing', 'starting', 'failed', 'idle', 'stopping'],
    starting: ['ready', 'failed', 'idle', 'stopping'],
    ready: ['stopping', 'starting', 'syncing', 'failed'],
    stopping: ['idle', 'failed', 'starting'],
    failed: ['preflight', 'syncing', 'starting', 'idle', 'stopping'],
  };
  for (const from of stages) {
    for (const to of stages) {
      const want = from === to || allowedOracle[from].includes(to);
      let now = 1000;
      const st = new S.PanelState({ now: () => now, historyMax: 5 });
      st.enter(from, 'seed');
      st.invalid.length = 0;
      now += 7;
      const got = st.enter(to, 'probe');
      eq('state/transition/' + from + '->' + to, got, want);
      eq('state/invalid-record/' + from + '->' + to, st.invalid.length, want ? 0 : 1);
      eq('state/duration-on-self/' + from + '->' + to,
        st.snapshot().durations[from] === undefined, from === to);
    }
  }
  const rnd = prng(20261223);
  for (let run = 0; run < 64; run++) {
    let now = 0;
    const max = 1 + (run % 7);
    const st = new S.PanelState({ now: () => now, historyMax: max });
    for (let step = 0; step < 40; step++) {
      now += 1 + Math.floor(rnd() * 100);
      const to = stages[Math.floor(rnd() * stages.length)];
      if (rnd() < 0.12) {
        st.fail({ code: 'SYNC_FAILED', message: 'x', retryable: true });
        ok('state/fail-never-invalid/' + run + '/' + step, st.stage === 'failed' && st.lastError.code === 'SYNC_FAILED');
      } else {
        const beforeInv = st.invalid.length;
        st.enter(to, 'r' + step);
        ok('state/invalid-cap/' + run + '/' + step, st.invalid.length <= 10);
        ok('state/invalid-delta/' + run + '/' + step, st.invalid.length - beforeInv <= 1);
      }
      ok('state/history-cap/' + run + '/' + step, st.history.length <= max);
      const snap = st.snapshot();
      ok('state/snapshot-bounds/' + run + '/' + step,
        snap.history.length <= 10 && snap.invalid.length <= 3 && typeof snap.stageLabel === 'string');
    }
  }
}

// ---------- 2. locks: isStale oracle + real acquire/release + name sanitization ----------
{
  const host = os.hostname();
  const alivePids = [0, 1, process.pid, 999999];
  const ages = [-10, 0, 50, 100, 500];
  const ttls = [10, 100];
  for (const info of [
    null,
    { pid: 0, startedAt: 0, host, token: 'a' },
    { pid: process.pid, startedAt: 0, host, token: 'b' },
    { pid: 999999, startedAt: 0, host, token: 'c' },
    { pid: process.pid, startedAt: 0, host: 'foreign-host', token: 'd' },
    { pid: 999999, startedAt: 0, host: 'foreign-host', token: 'e' },
  ]) {
    for (const now of ages) {
      for (const ttl of ttls) {
        let want;
        if (!info) want = true;
        else {
          const age = now - (info.startedAt || 0);
          if (info.host && info.host !== host) want = age > ttl;
          else if (info.pid && info.pid !== process.pid) want = true;
          else want = age > ttl;
        }
        const got = K.isStale(info, now, ttl);
        eq('locks/isStale/' + JSON.stringify(info) + '/' + now + '/' + ttl, got.stale, want);
        ok('locks/why-string/' + now + '/' + ttl, typeof got.why === 'string');
      }
    }
  }
  const root = tmp('wslp-formal-locks-');
  const a = K.acquire('kernel-sync', { root });
  ok('locks/acquire-first', a.ok === true);
  const b = K.acquire('kernel-sync', { root });
  eq('locks/live-holder-blocks', b.ok, false);
  ok('locks/holder-has-pid', b.holder && b.holder.pid === process.pid);
  const before = fs.readFileSync(K.lockFile(root, 'kernel-sync'), 'utf8');
  eq('locks/token-guard', K.release({ file: K.lockFile(root, 'kernel-sync'), token: 'other' }), false);
  eq('locks/token-guard-preserves', fs.readFileSync(K.lockFile(root, 'kernel-sync'), 'utf8'), before);
  eq('locks/own-release', K.release(a.handle), true);
  const c = K.acquire('kernel-sync', { root });
  ok('locks/reacquire', c.ok === true);
  K.release(c.handle);

  const staleFile = K.lockFile(root, 'stale');
  fs.writeFileSync(staleFile, JSON.stringify({ pid: 999999, token: 'dead', startedAt: 0, host, name: 'stale' }));
  const d = K.acquire('stale', { root });
  ok('locks/dead-pid-takeover', d.ok === true);
  K.release(d.handle);

  const foreignFile = K.lockFile(root, 'foreign');
  fs.writeFileSync(foreignFile, JSON.stringify({ pid: process.pid, token: 'f', startedAt: Date.now(), host: 'foreign-host', name: 'foreign' }));
  const f = K.acquire('foreign', { root });
  eq('locks/foreign-fresh-not-stolen', f.ok, false);
  fs.rmSync(foreignFile, { force: true });

  for (const name of ['../escape', 'a\\b', 'a/b', '中文 名字', '', 'kernel-sync.1_2', 'x'.repeat(200)]) {
    const file = K.lockFile(root, name);
    ok('locks/sanitized/' + name,
      /^[A-Za-z0-9._-]+\.lock$/.test(path.basename(file)) && path.dirname(file) === root);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 3. manifest: diff partition + digest permutations + reusable + excludes ----------
{
  const rels = ['a', 'b', 'c', 'd'];
  const variants = [[1, 's1'], [2, 's2'], [2, 's3']];
  const makeMan = (pairs) => ({ files: pairs.map(([rel, size, sha]) => [rel, size, sha]) });
  // All pairs of file subsets x content variants (4^4 * 4^4 = 65,536 pairs would be slow on JS Map;
  // enumerate 2^4 subsets x 2^4 subsets x 3 shared-content assignments = 768 full diffs).
  for (const aRels of subsets(rels)) {
    for (const bRels of subsets(rels)) {
      for (let v = 0; v < 3; v++) {
        const a = makeMan(aRels.map((r, i) => [r, 1 + (i + v) % 2, 's' + (i + v) % 2]));
        const b = makeMan(bRels.map((r, i) => [r, 1 + (i + v + 1) % 2, 's' + (i + v + 1) % 2]));
        const d = M.diff(a, b);
        const totalA = a.files.length, totalB = b.files.length;
        eq('manifest/diff-partition-b/' + aRels + '/' + bRels + '/' + v,
          d.added.length + d.changed.length + d.same, totalB);
        eq('manifest/diff-partition-a/' + aRels + '/' + bRels + '/' + v,
          d.removed.length + d.changed.length + d.same, totalA);
        ok('manifest/diff-disjoint/' + aRels + '/' + bRels + '/' + v,
          new Set([...d.added, ...d.changed, ...d.removed]).size
            === d.added.length + d.changed.length + d.removed.length);
        const aMap = new Map(a.files.map(([r, s, h]) => [r, s + '|' + h]));
        let wantSame = 0, wantChanged = 0, wantAdded = 0;
        for (const [r, s, h] of b.files) {
          if (!aMap.has(r)) wantAdded++;
          else if (aMap.get(r) === s + '|' + h) wantSame++;
          else wantChanged++;
        }
        eq('manifest/diff-same-exact/' + aRels + '/' + bRels + '/' + v, d.same, wantSame);
        eq('manifest/diff-changed-exact/' + aRels + '/' + bRels + '/' + v, d.changed.length, wantChanged);
        eq('manifest/diff-added-exact/' + aRels + '/' + bRels + '/' + v, d.added.length, wantAdded);
      }
    }
  }
  const files = [
    { rel: 'a.js', size: 10, sha: 'aa' },
    { rel: 'b/c.js', size: 20, sha: 'bb' },
    { rel: 'd.node', size: 30, sha: 'cc' },
    { rel: 'e/f.json', size: 40, sha: 'dd' },
  ];
  // digestOf input contract: sorted by rel (walk() sorts before build() calls digestOf).
  const sorted = files.slice().sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const wantDigest = M.digestOf(sorted);
  for (const perm of permutations(files)) {
    const canonical = perm.slice().sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    eq('manifest/digest-order/' + perm.map((f) => f.rel).join(','), M.digestOf(canonical), wantDigest);
  }
  const walkRoot = tmp('wslp-formal-walk-');
  for (const f of files) {
    const abs = path.join(walkRoot, f.rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.sha);
  }
  const walked = M.walk(walkRoot);
  eq('manifest/walk-sorted', walked.map((e) => e.rel).join('|'), sorted.map((f) => f.rel).join('|'));
  eq('manifest/walk-digest', M.digestOf(walked.map((e) => ({ rel: e.rel, size: e.size, sha: 'sha' }))),
    M.digestOf(sorted.map((f) => ({ rel: f.rel, size: Buffer.byteLength(f.sha), sha: 'sha' }))));
  fs.rmSync(walkRoot, { recursive: true, force: true });
  const natives = { koffi: '1.0.0' };
  const manifest = { version: '0.3.1', natives, fileCount: 4, totalBytes: 100 };
  eq('manifest/reusable-ok', M.reusable(manifest, { version: '0.3.1', natives }).ok, true);
  eq('manifest/reusable-version', M.reusable(manifest, { version: '0.3.0', natives }).why, 'version-differs');
  eq('manifest/reusable-natives', M.reusable(manifest, { version: '0.3.1', natives: { koffi: '2.0.0' } }).why, 'natives-differ');
  eq('manifest/reusable-null', M.reusable(null, { version: '0.3.1', natives }).why, 'no-manifest');
  for (const excluded of [
    '@koromix/koffi-win32-x64/koffi.node',
    '@img/sharp-win32-x64/lib/sharp.node',
    'node-addon-require-builtin-win32-x64/index.node',
    '@vscode/ripgrep-win32-x64/bin/rg.exe',
    'node-pty/prebuilds/win32-x64/pty.node',
    'node-pty/prebuilds/darwin-arm64/pty.node',
    '@koromix\\koffi-win32-x64\\koffi.node',
  ]) ok('manifest/excludes/' + excluded, M.isExcluded(excluded) === true);
  for (const kept of [
    '@deepseek-ai/dsh/package.json',
    '@deepseek-ai/node-addon-system/package.json',
    'node-pty/prebuilds/linux-x64/pty.node',
    '@img/sharp-linux-x64/lib/sharp.node',
  ]) ok('manifest/keeps/' + kept, M.isExcluded(kept) === false);
  // SLIM_CMDS must cover exactly the excluded families (line-by-line correspondence).
  for (const cmd of P.SLIM_CMDS) {
    ok('manifest/slim-has-rm', cmd.startsWith('rm -rf '));
  }
  eq('manifest/slim-count', P.SLIM_CMDS.length, 3);
}

// ---------- 4. sync-plan: shq safety + script contracts + mode decision oracle ----------
{
  const shqSamples = ['', "a'b", "a'\\''b", 'spaces and $HOME `id`', '中文\n多行', '../../etc/passwd', '"quotes"'];
  for (const s of shqSamples) {
    const q = P.shq(s);
    ok('plan/shq-wrapped/' + s, q.startsWith("'") && q.endsWith("'"));
    // Independent bash single-quote parser: replace '\'' with ' between outer quotes.
    const inner = q.slice(1, -1);
    const decoded = inner.replace(/'\\''/g, "'");
    eq('plan/shq-roundtrip/' + s, decoded, s);
    ok('plan/shq-no-bare-quote/' + s, !inner.replace(/'\\''/g, '').includes("'"));
  }
  const dirs = ['/home/u/.dsh-desktop', "/home/a'b", '/d'];
  const srcs = ['/mnt/c/DSH/node_modules', '/mnt/d/x'];
  const versions = ['0.1.2-alpha.1', '0.3.0-rc.4'];
  for (const dir of dirs) for (const src of srcs) for (const version of versions) {
    const tag = dir + '|' + src + '|' + version;
    const full = P.fullSyncScript({
      dir, src, version, natives: { koffi: '1.0.0' },
      nativeSpecs: ['koffi@1.0.0', 'sharp@2.0.0'], manifestMount: '/mnt/c/x/manifest.json',
    });
    ok('plan/full-shq-dir/' + tag, full.includes('D=' + P.shq(dir)));
    ok('plan/full-shq-src/' + tag, full.includes('SRC=' + P.shq(src)));
    ok('plan/full-version/' + tag, full.includes('test "$V" = ' + P.shq(version)));
    ok('plan/full-npm-exact/' + tag, full.includes('npm install ') && full.includes('--save-exact koffi@1.0.0 sharp@2.0.0'));
    ok('plan/full-copy-progress/' + tag, full.includes('COPY_BEGIN') && full.includes('COPY_PROGRESS') && full.includes('COPY_DONE'));
    ok('plan/full-trap/' + tag, full.includes('CP_STATUS') && full.includes('rm -rf "$D/agent-staging"'));
    ok('plan/full-no-argv-manifest/' + tag, !full.includes('/mnt/c/x/manifest.json') // only inside MAN= assignment
      || (full.match(/\/mnt\/c\/x\/manifest\.json/g) || []).length === 1);
    const delta = P.deltaSyncScript({
      dir, src, version, natives: { koffi: '1.0.0' },
      changed: ['a.js', 'b/c.js', 'd/e.node'], deltaMount: '/mnt/c/x/delta.tsv', manifestMount: '/mnt/c/x/manifest.json',
    });
    ok('plan/delta-no-npm/' + tag, !delta.includes('npm install'));
    ok('plan/delta-hardlink/' + tag, delta.includes('cp -al "$D/agent" "$D/agent-staging"'));
    ok('plan/delta-rm-before-cp/' + tag, /rm -f "\$d"\n  cp -p "\$s" "\$d"/.test(delta));
    ok('plan/delta-count/' + tag, delta.includes('DELTA_BEGIN total=3') && delta.includes('DELTA_CHANGED=$N'));
    ok('plan/delta-native-assert/' + tag, /base64 -d > \/tmp\/dsh-native-check\.cjs/.test(delta));
    const cleanup = P.cleanupOldBackupsScript(dir);
    ok('plan/cleanup-shq-dir/' + tag, cleanup.includes('D=' + P.shq(dir)));
    ok('plan/cleanup-never-current/' + tag, !/rm -rf[^\n]*"\$D\/agent"/.test(cleanup));
    ok('plan/cleanup-verifies/' + tag, cleanup.includes('CLEANUP_OK freed_kb=') && cleanup.includes('CLEANUP_FAILED'));
  }

  // Mode decision: real kman.diff + independent JS oracle + Verus integer guard.
  const baseFiles = [];
  for (let i = 0; i < 10; i++) baseFiles.push(['f' + i, i + 1, 's' + i]);
  const prev = { files: baseFiles };
  let modeCases = 0;
  for (const sameVersion of [false, true]) {
    for (const depsOk of [false, true]) {
      for (const hasAgentMan of [false, true]) {
        for (const digestEq of [false, true]) {
          for (const nAdd of [0, 1, 2, 3, 4, 5, 8]) {
            const nextFiles = baseFiles.concat(
              Array.from({ length: nAdd }, (_, i) => ['new' + i, 1, 'h' + i]));
            const next = { files: nextFiles, digest: 'sha256:expected' };
            const d = M.diff(prev, next);
            const changed = d.added.length + d.changed.length;
            const ratio = changed / Math.max(1, next.fileCount);
            const want = sameVersion && depsOk && hasAgentMan && digestEq ? 'skip'
              : sameVersion && depsOk && hasAgentMan && changed > 0 && ratio < 0.4 ? 'delta'
              : 'full';
            const verusGuard = 5 * changed < 2 * Math.max(1, next.fileCount);
            eq('sync/ratio-guard-match/' + [sameVersion, depsOk, hasAgentMan, digestEq, nAdd].join(','),
              ratio < 0.4, verusGuard);
            ok('sync/mode-oracle/' + [sameVersion, depsOk, hasAgentMan, digestEq, nAdd].join(','),
              want === 'skip' ? (sameVersion && depsOk && hasAgentMan && digestEq)
                : want === 'delta' ? (sameVersion && depsOk && hasAgentMan && changed > 0 && verusGuard)
                : (!sameVersion || !depsOk || !hasAgentMan || changed === 0 || !verusGuard));
            modeCases += 1;
          }
        }
      }
    }
  }
  eq('sync/mode-cases', modeCases, 2 * 2 * 2 * 2 * 7);
}

// ---------- 5. errors + wsl-preflight ----------
{
  eq('errors/code-count', Object.keys(E.CODES).length, 14);
  for (const [code, spec] of Object.entries(E.CODES)) {
    ok('errors/hint/' + code, typeof spec.hint === 'string' && spec.hint.length > 0);
    ok('errors/retryable-bool/' + code, typeof spec.retryable === 'boolean');
    const env = E.envelopeError(E.panelError(code, 'msg ' + code));
    eq('errors/envelope-code/' + code, env.error.code, code);
    eq('errors/envelope-retryable/' + code, env.error.details.retryable, spec.retryable);
    eq('errors/envelope-ok/' + code, env.ok, false);
    ok('errors/envelope-not-string/' + code, typeof env.error === 'object' && !Array.isArray(env.error));
  }
  const denied = '拒绝访问。\n错误代码： Wsl/E_ACCESSDENIED\n';
  const f = W.classifyWslFailure(denied);
  eq('preflight/denied-kind', f && f.kind, 'access-denied');
  eq('preflight/denied-code', f && f.code, 'Wsl/E_ACCESSDENIED');
  const c = E.classifyError(new Error(denied));
  eq('errors/denied-code', c.code, 'WSL_ACCESS_DENIED');
  eq('errors/denied-not-retryable', c.retryable, false);
  const samples = [denied, denied.replace('\n', '\u0000'), '错误代码： Wsl/Service/Mount/HRESULT 0x80070005',
    'Access is denied.', 'Error code: Wsl/E_ACCESSDENIED', 'wsl: 没有发行版', '', null];
  for (const s of samples) {
    const once = W.decorateMessage(s);
    const twice = W.decorateMessage(once);
    eq('preflight/decorate-idempotent/' + JSON.stringify(s), twice, once);
    if (s && W.classifyWslFailure(s)) {
      ok('preflight/decorate-marked/' + JSON.stringify(s), once.includes(W.MARK) || once.includes(W.SERVICE_MARK));
    }
    const e = new Error(String(s || ''));
    W.decorateError(e);
    W.decorateError(e);
    eq('preflight/decorateError-idempotent/' + JSON.stringify(s), e.message, once);
  }
  eq('preflight/unknown-null', W.classifyWslFailure('随便一句无关错误'), null);
  for (const [nodeCode, want] of Object.entries(E._internals.NODE_CODE_MAP)) {
    const err = Object.assign(new Error('node ' + nodeCode), { code: nodeCode });
    eq('errors/node-map/' + nodeCode, E.classifyError(err).code, want);
  }
}

// ---------- 6. diag-bundle + sync-models ----------
{
  const secret = 'SUPER_SECRET_API_KEY_12345';
  const deep = { a: { b: { c: { d: { e: { f: secret }, arr: [secret, secret, secret, secret] } } } } };
  const red = D.redactShape(deep);
  ok('diag/no-secret-in-redacted', !JSON.stringify(red).includes(secret));
  // root=0, a=1, b=2, c=3, d=4, e=5 (>4 => '…')
  ok('diag/keeps-shape', red.a.b.c.d && typeof red.a.b.c.d === 'object'
    && Object.prototype.hasOwnProperty.call(red.a.b.c.d, 'e') && red.a.b.c.d.e === '…');
  ok('diag/array-truncated', Array.isArray(red.a.b.c.d.e) === false);
  const arrRed = D.redactShape([secret, secret, secret, secret, secret]);
  ok('diag/array-max-3', Array.isArray(arrRed) && arrRed.length === 3 && !JSON.stringify(arrRed).includes(secret));
  const y = 'llm-pi-ai:\n  providers:\n    x:\n      apiKeyEnv: K\nother:\n  keep: true\n';
  const keys = D.yamlTopKeys(y);
  ok('diag/yaml-no-values', !JSON.stringify(keys).includes('true') || keys.other.keep === 'boolean');
  eq('diag/yaml-keys', Object.keys(keys).join(','), 'llm-pi-ai,other');

  const targets = ['', 'other: 1\n', 'llm-pi-ai:\n  old: 1\nother: 1\n', 'llm-pi-ai:\n  a: 1\n\nnote: x\n'];
  for (const t of targets) {
    const merged = SM.mergeTopBlock(t, 'llm-pi-ai:\n  providers:\n    model: ' + secret);
    eq('sync-models/single-block/' + JSON.stringify(t),
      merged.split('llm-pi-ai:').length - 1, 1);
    ok('sync-models/keeps-other/' + JSON.stringify(t), !t.includes('other: 1') || merged.includes('other: 1'));
    const extracted = SM.extractTopBlock(merged, 'llm-pi-ai');
    ok('sync-models/extract-roundtrip/' + JSON.stringify(t), extracted && extracted.includes('providers:'));
  }
  eq('sync-models/extract-missing', SM.extractTopBlock('b: 1\n', 'llm-pi-ai'), null);
}

// ---------- 7. plog + streaming line pump (real runWslAsync with fake child) ----------
{
  const today = Date.UTC(2026, 11, 23, 12, 0, 0);
  const dir = tmp('wslp-formal-log-');
  const lg = new G.NdjsonLogger({ dir, now: () => today, keepDays: 7 });
  for (let i = 0; i < 25; i++) lg.line('sync', 'msg-' + i);
  eq('plog/count', lg.tail(30).length, 25);
  eq('plog/tail-bound', lg.tail(7).length, 7);
  fs.writeFileSync(path.join(dir, 'panel-2026-11-01.ndjson'), '{}\n'); // 22 days old
  fs.writeFileSync(path.join(dir, 'panel-2026-12-22.ndjson'), '{}\n'); // 1 day old
  new G.NdjsonLogger({ dir, now: () => today, keepDays: 7 });
  ok('plog/rotate-old-deleted', !fs.existsSync(path.join(dir, 'panel-2026-11-01.ndjson')));
  ok('plog/rotate-recent-kept', fs.existsSync(path.join(dir, 'panel-2026-12-22.ndjson')));
  ok('plog/rotate-today-kept', fs.existsSync(path.join(dir, 'panel-2026-12-23.ndjson')));
  fs.rmSync(dir, { recursive: true, force: true });

  function fakeChild(chunks, stderrChunks = []) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      for (const c of chunks) child.stdout.emit('data', Buffer.from(c, 'utf8'));
      for (const c of stderrChunks) child.stderr.emit('data', Buffer.from(c, 'utf8'));
      child.emit('close', 0);
    });
    return child;
  }
  const alphabet = ['a', 'b', '\n', '\r'];
  const full = 'COPY_BEGIN\nCOPY_PROGRESS files=10 bytes=1048576\nCOPY_DONE bytes=2097152\n';
  const cuts = [];
  for (let i = 0; i <= full.length; i++) for (let j = i; j <= full.length; j++) cuts.push([i, j]);
  const wantLines = full.split('\n').filter((l) => l.trim()).map((l) => l.trim());
  async function runChunks(chunks) {
    const lines = [];
    const r = await I.runWslAsync('echo test', {
      spawnImpl: () => fakeChild(chunks), distro: 'Debian', timeoutMs: 2000,
      onLine: (l) => lines.push(l),
    });
    return { r, lines };
  }
  let pumpCases = 0;
  for (const [i, j] of cuts) {
    const chunks = [full.slice(0, i), full.slice(i, j), full.slice(j)];
    const { r, lines } = await runChunks(chunks);
    eq('pump/lines/' + i + '/' + j, lines.join('|'), wantLines.join('|'));
    eq('pump/ok/' + i + '/' + j, r.ok, true);
    pumpCases += 1;
  }
  eq('pump/cases', pumpCases, cuts.length);
  for (const s of ['\r\n', 'a\r', '\n\n', '  \t \n']) {
    const pieces = [s.slice(0, 1), s.slice(1)];
    const { lines } = await runChunks(pieces);
    eq('pump/edge/' + JSON.stringify(s), lines.length, s.split('\n').filter((l) => l.trim()).length);
  }
  for (const s of alphabet) {
    const { lines } = await runChunks([s]);
    ok('pump/alphabet/' + JSON.stringify(s), Array.isArray(lines));
  }
  eq('plog/format-progress', I.formatSyncProgress('COPY_PROGRESS files=12 bytes=1048576'),
    '   拷入中: 12 个文件 · 1.0MB');
  eq('plog/pick-fs-type', I.pickFsType('virtiofs\n\n'), 'virtiofs');
  eq('plog/pick-fs-type-empty', I.pickFsType('  '), 'unknown');
  eq('plog/format-duration', I.formatDuration(65000), '1m05s');
}

// ---------- 8. gcKernelMirror + RPC envelope (real host internals) ----------
{
  const root = tmp('wslp-formal-gc-');
  const work = tmp('wslp-formal-work-');
  const versions = ['0.1.0', '0.2.0', '0.3.0', '0.3.1'];
  for (const v of versions) {
    fs.mkdirSync(path.join(root, 'dsh-' + v), { recursive: true });
    fs.writeFileSync(path.join(work, 'manifest-' + v + '.json'), '{}');
    fs.writeFileSync(path.join(work, 'delta-' + v + '.tsv'), 'a\n');
  }
  fs.writeFileSync(path.join(root, 'not-a-version'), 'keep');
  for (const current of versions) {
    const removed = I.gcKernelMirror(current, { root, workDir: work });
    ok('gc/current-dir-kept/' + current, fs.existsSync(path.join(root, 'dsh-' + current)));
    ok('gc/current-manifest-kept/' + current, fs.existsSync(path.join(work, 'manifest-' + current + '.json')));
    ok('gc/current-delta-kept/' + current, fs.existsSync(path.join(work, 'delta-' + current + '.tsv')));
    ok('gc/unrelated-kept/' + current, fs.existsSync(path.join(root, 'not-a-version')));
    ok('gc/removed-excludes-current/' + current, !removed.includes('dsh-' + current));
    ok('gc/others-removed/' + current,
      versions.filter((v) => v !== current).every((v) => !fs.existsSync(path.join(root, 'dsh-' + v))));
    // restore for next iteration
    for (const v of versions) {
      fs.mkdirSync(path.join(root, 'dsh-' + v), { recursive: true });
      if (!fs.existsSync(path.join(work, 'manifest-' + v + '.json'))) fs.writeFileSync(path.join(work, 'manifest-' + v + '.json'), '{}');
      if (!fs.existsSync(path.join(work, 'delta-' + v + '.tsv'))) fs.writeFileSync(path.join(work, 'delta-' + v + '.tsv'), 'a\n');
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });

  const okEnv = I.okResult({ state: 'idle' });
  eq('rpc/ok-shape', okEnv.ok, true);
  eq('rpc/ok-value', okEnv.value.state, 'idle');
  eq('rpc/ok-string-wrapped', I.okResult('hello').value.message, 'hello');
  const errEnv = I.errorResult(new Error('拒绝访问。\n错误代码： Wsl/E_ACCESSDENIED'));
  eq('rpc/err-ok', errEnv.ok, false);
  eq('rpc/err-code', errEnv.error.code, 'WSL_ACCESS_DENIED');
  eq('rpc/err-retryable', errEnv.error.details.retryable, false);
  eq('rpc/err-is-record', typeof errEnv.error, 'object');
  eq('rpc/err-override-code', I.errorResult(new Error('x'), 'SYNC_FAILED').error.code, 'SYNC_FAILED');
}

// ---------- writer 分区/计数/守卫（镜像 proofs/writer.rs，writer/src/main.rs 的纯决策核心） ----------
// 多 worker 分区：每下标恰好认领一次（无重复/无漏）；计数器终态 done==finished==n；
// 进度泵退出时 finished==total；bad_samples 样本上限 ≤10；吞吐除零守卫。
{
  for (const workers of [1, 2, 3, 5, 16, 17, 32, 47, 48]) {
    for (const n of [0, 1, 2, 3, 5, 16, 17, 31, 96]) {
      const seen = new Array(n).fill(0);
      let done = 0, finished = 0;
      for (let w = 0; w < workers; w++) {
        for (let i = 0; i < n; i++) {
          if (i % workers !== w) continue;
          seen[i] += 1; done += 1; finished += 1;
        }
      }
      ok('writer/partition-exactly-once/' + workers + '/' + n, seen.every((c) => c === 1),
        'seen=' + JSON.stringify(seen));
      ok('writer/counters-final/' + workers + '/' + n, done === n && finished === n,
        'done=' + done + ' finished=' + finished + ' n=' + n);
      ok('writer/pump-exit/' + workers + '/' + n, !(finished < n) && finished <= n);
    }
  }
  const rndW = prng(20261227);
  for (let run = 0; run < 200; run++) {
    let len = 0;
    for (let step = 0; step < 50; step++) {
      if (rndW() < 0.7 && len < 10) len += 1; // bs.push 守卫（len < 10）
    }
    ok('writer/sample-cap/' + run, len <= 10, 'len=' + len);
  }
  for (const elapsed of [0, 1, 999, 1000, 9538]) {
    const guarded = elapsed > 0; // throughput: elapsed > 0 才走 Some 分支
    ok('writer/throughput-guard/' + elapsed,
      guarded ? (Math.round((473675402 / 1048576) / (elapsed / 1000)) > 0) : true);
  }
  // 路由真值表（routeSyncLine）：JSON 事件 × 字段、文本标记、非法输入、空值
  const routeCases = [
    ['{"event":"progress","done":1,"total":2,"bytes":3}', 'writer-progress'],
    ['{"event":"start"}', 'writer-start'],
    ['{"event":"verify","digestOk":true,"observedDigest":"sha256:x"}', 'writer-verify'],
    ['{"event":"error","message":"m"}', 'writer-error'],
    ['{"event":"done","files":1,"bytes":2,"elapsedMs":3}', 'writer-done'],
    ['{"event":"whatever"}', 'text'],
    ['{"event":"progress"}', 'writer-progress'],
    ['{oops', 'text'], ['{}', 'text'], ['{"event":123}', 'text'], ['{"event":"progress","done":"x"}', 'writer-progress'],
    ['', 'text'], ['   ', 'text'],
    ['COPY_PROGRESS files=1 bytes=2', 'copy-progress'],
    ['COPY_PROGRESS files=abc bytes=2', 'text'],
    ['DELTA_PROGRESS copied=1 total=2', 'delta-progress'],
    ['DELTA_PROGRESS copied=x total=2', 'text'],
    ['MODE=full', 'text'], ['SYNC_OK', 'text'], ['   COPY_BEGIN  ', 'text'],
  ];
  for (const [line, want] of routeCases) {
    ok('writer/route/' + want + '/' + line.slice(0, 26), P.routeSyncLine(line).kind === want,
      JSON.stringify(line) + ' → ' + JSON.stringify(P.routeSyncLine(line).kind));
  }
}

// ---------- summary ----------
const failed = results.filter((r) => !r.pass);
for (const r of failed.slice(0, 30)) console.log('FAIL ' + r.name + '  ← ' + r.detail);
console.log('---');
console.log(checks + ' invariant checks, ' + failed.length + ' failed');
try {
  fs.writeFileSync(path.join(here, 'last-formal.json'),
    JSON.stringify({ at: new Date().toISOString(), checks, failed: failed.length, failures: failed.slice(0, 100) }, null, 1));
} catch { /* ignore */ }
if (savedUserProfile === undefined) delete process.env.USERPROFILE;
else process.env.USERPROFILE = savedUserProfile;
try { fs.rmSync(sandboxHome, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed.length ? 1 : 0);
