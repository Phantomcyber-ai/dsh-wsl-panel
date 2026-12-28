/*
 * dsh-compat vendored copy — 由 dsh-compat/tools/vendor-local.mjs 生成，请勿手改。
 * source: lib/local.cjs  sha256: 606866bf5c739b8d7765428b7cd9e87faa8b6947e1fc65d97588a557618faf09
 * 改兼容逻辑请改 dsh-compat/lib/local.cjs，然后 `node tools/vendor-local.mjs --vendor --deploy`。
 */
/**
 * dsh-compat / lib/local.cjs — 兼容层核心（单一事实源，零依赖，可被 vendored 复制）
 *
 * 目的：DSH 内核破坏性更新时，插件「能走新接口就走新接口，新接口不在就自动回落老接口」，
 * 任何一条路径炸掉都不许把插件本身炸没。
 *
 * 设计铁律
 *   1. 每条脆弱面都是**有序降级链**：逐级 try → 记录实际启用的 tier → 全失败才放弃（并如实报错）。
 *   2. 只做**能力探测**（typeof / try-catch / 注册成功即视为可用），不靠版本号猜。
 *      版本号只用于报告与预检，不参与分支。
 *   3. 所有探测与降级都必须**可观测**：note() 收集 (plugin, surface, tier, detail)，
 *      由宿主半段汇总进 %TEMP%\dsh-compat-report.json，预检闸门用同一张表对账。
 *   4. 本文件是 CommonJS（.cjs），因为 ESM 插件可以 `import compat from './compat.cjs'`，
 *      CJS 插件可以 `require('./compat.cjs')` —— 一份代码两种加载方式都能用。
 *
 * 复制说明：本文件由 `tools/vendor-local.mjs` 原样复制到各插件的 `lib/compat.cjs`
 * （带 generated 头 + 源 sha256）。**不要直接改副本**，改这里再跑 vendor。
 */

'use strict';

const COMPAT_VERSION = '0.1.0';

/* ------------------------------------------------------------------ *
 * 0a. 内核客户端文件解析（不许把 lib/client.js 写死）
 * ------------------------------------------------------------------ */

/**
 * 解析某个内核包的**客户端入口**（相对包根的路径）。
 *
 * 为什么要它（2026-10-15 实测，内核 0.2.1-alpha.4）：`dsh-client-connection` 的
 * `exports["./client"]` 从单一 `lib/client.js` 变成**条件映射**
 * （`node` → `lib/client.node.js`，`browser`/`default` → `lib/client.browser.js`），
 * 于是任何写死 `lib/client.js` 的取证/对拍都会在 alpha 上假 FAIL（"契约可能已漂移"），
 * 而实际契约（`async call(channel, endpoint, payload, signal)`、`{ok:true,value}` 信封）逐字未变。
 *
 * 优先级：exports["./client"] 按 node→default→browser→import→require 展开（含嵌套条件对象）
 * → 回落 `lib/client.js` → `lib/client.browser.js` / `lib/client.node.js`。
 * 只返回**真实存在**的文件；都不存在返回 null（调用方按缺文件处理，不伪装成通过）。
 *
 * @param {string} jsRoot - 内核 `@deepseek-ai` 包目录
 * @param {string} pkg - 包名（如 `dsh-client-connection`）
 * @param {any} [fsImpl] - 可选 fs（默认 node:fs），便于测试注入
 * @returns {string|null} 相对包根的入口路径
 */
function resolveClientEntry(jsRoot, pkg, fsImpl) {
  if (!jsRoot || !pkg) return null;
  const fs = fsImpl || require('node:fs');
  const path = require('node:path');
  const pkgRoot = path.join(jsRoot, pkg);
  const candidates = [];
  const push = (v) => { if (typeof v === 'string' && v) candidates.push(v); };
  const CONDITION_ORDER = ['node', 'default', 'browser', 'import', 'require'];
  const expand = (value, depth) => {
    if (depth > 2) return;
    if (typeof value === 'string') { push(value); return; }
    if (value && typeof value === 'object') for (const k of CONDITION_ORDER) expand(value[k], depth + 1);
  };
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
    expand(manifest && manifest.exports && manifest.exports['./client'], 0);
  } catch { /* 没有 package.json / 没有 exports → 直接走回落表 */ }
  candidates.push('lib/client.js', 'lib/client.browser.js', 'lib/client.node.js');
  for (const rel of candidates) {
    const clean = String(rel).replace(/^\.\//, '');
    try { if (fs.existsSync(path.join(pkgRoot, clean))) return clean; } catch { /* ignore */ }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 0. 脆弱面登记表（预检闸门与运行时共用同一份定义 = 单一事实源）
 *
 * kernel[].client = true 表示「这是该包的客户端入口」：取证前先过 resolveClientEntry，
 * 不要写死 lib/client.js（file 只作解析失败时的最后回落与报告显示）。
 * ------------------------------------------------------------------ */

/**
 * 每条脆弱面：id / 受影响的插件 / 新接口 / 老接口 / 内核里的取证位置。
 * kernel[].probe: 在内核 JS 里必须能找到的正则（找不到 = 该契约漂移）。
 */
const SURFACES = [
  {
    id: 'host.rpc-channel',
    label: '宿主 RPC 通道注册',
    plugins: ['dsh-token-budget', 'dsh-wsl-panel', 'dsh-skill-manager', 'dsh-rpc-fix'],
    tiers: ['connection.fetch.register', 'connection.rpc.handle', 'webServer.register(自有前缀路由)'],
    kernel: [
      { pkg: 'dsh-client-connection', file: 'lib/index.js', probe: 'get fetch\\(\\)', why: '新接口 connection.fetch.register 是否存在' },
      { pkg: 'dsh-client-connection', file: 'lib/index.js', probe: 'handle: \\(channel, handler\\)', why: '老接口 connection.rpc.handle 是否还在' },
      { pkg: 'dsh-client-connection', file: 'lib/index.js', probe: 'owner\\.webServer\\.register\\(route\\)|owner\\.get\\("webServer"\\)', why: '0.1.5-rc.1 回归：register 读未声明服务（存在=老接口需要 rpc-fix 兜底；0.2.3-alpha 起改走 owner.get("webServer")，同一契约换写法）' },
      { pkg: 'dsh-client-connection', file: 'lib/index.js', probe: 'const API_PATH = "/api"', why: '新接口挂在共享 /api 通道上，缺了则新接口不可达' },
    ],
  },
  {
    id: 'host.rpc-envelope',
    label: 'RPC 结果信封契约',
    plugins: ['dsh-token-budget', 'dsh-wsl-panel', 'dsh-skill-manager'],
    tiers: ['handler 返回 {ok:true,value}/{ok:false,error:{...}}'],
    kernel: [
      { pkg: 'dsh-client-connection', file: 'lib/client.js', client: true, probe: 'invalid server-response result', why: '客户端要求 result 是 {ok:true,value} 或 {ok:false,error:{code,message,details}}' },
    ],
  },
  {
    id: 'host.web-route',
    label: '宿主 HTTP 路由（设置页桥）',
    plugins: ['dsh-skill-manager'],
    tiers: ['webServer.register(exact)', 'connection.fetch.register(/api/<name>)'],
    kernel: [
      { pkg: 'dsh-host-webserver', file: 'lib/index.js', probe: 'register\\(route\\)', why: 'webServer.register 契约（exact 路由查重也在这里）' },
    ],
  },
  {
    id: 'host.system-prompt',
    label: 'systemPrompt 注入契约',
    plugins: ['dsh-token-budget'],
    tiers: ['systemPrompt.context({name,order,text})', 'systemPrompt.section({name,order,text})', '跳过（不注入也不炸）'],
    kernel: [
      { pkg: 'dsh-system-prompt', file: 'lib/index.js', probe: 'order must be a finite number', why: 'order 必填校验' },
      { pkg: 'dsh-system-prompt', file: 'lib/index.js', probe: 'context\\(context\\)', why: 'context() 注册 API' },
      { pkg: 'dsh-system-prompt', file: 'lib/index.js', probe: 'section\\(section\\)', why: 'section() 回落 API' },
    ],
  },
  {
    id: 'host.tools',
    label: '工具注册契约',
    plugins: ['dsh-token-budget', 'dsh-skill-manager'],
    tiers: ['@deepseek-ai/dsh-tools defineTool', '本地 spec→JSON Schema 兜底（零依赖）'],
    kernel: [
      { pkg: 'dsh-tools', file: 'lib/index.js', probe: 'function defineTool', why: 'defineTool 是否还在' },
      { pkg: 'dsh-tools', file: 'lib/index.js', probe: 'assertSupportedJsonSchema\\((?:output\\.schema|schema)\\)', why: 'tools.register 的校验点（0.2.3-alpha 起参数名从 output.schema 改为 schema）' },
    ],
  },
  {
    id: 'host.session-write',
    label: '会话写入/恢复契约',
    plugins: ['dsh-token-budget'],
    tiers: ['写入前自校验消息形状（fail-closed 在落盘之前）'],
    kernel: [
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'assertMessageEventShape', why: '恢复期消息形状校验（缺 id/role 会让整份会话拒载）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'lacks an identified message', why: '形状校验的报错文本（0.1.5 事故同型：整份会话拒载）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'const SESSION_FORMAT_VERSION = (\\d+)', why: '会话格式世代' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'Object\\.hasOwn\\(op, "startSeq"\\)', why: 'surfaceOp 键集（0.1.5 事故）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'Object\\.hasOwn\\(op, "endSeq"\\)', why: 'surfaceOp 键集含 endSeq' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'SURFACE_EVENT_TYPES', why: 'surface 事件类型集合（我们写四种消息类型）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'assertSystemHeadRewrite|assertSystemSectionMetadata', why: 'surface 节点 0（系统提示词）保护（0.2.3-alpha 起 assertSystemHeadRewrite 改名 assertSystemSectionMetadata，函数体等价）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'assertProvenance|assertSourceEventReferences', why: 'sourceEventSeqs 覆盖校验（0.1.6 起改名 assertSourceEventReferences，函数体逐字相同）' },
      { pkg: 'dsh-session', file: 'lib/index.js', probe: 'eventAt\\(', why: 'session.eventAt(seq)（历史检索/翻篇定位都靠它；0.2.3-alpha 起弃用但仍保留，新调用应走 readEvents —— 见 alt）', alt: [{ pkg: 'dsh-session-data', file: 'lib/index.js' }] },
    ],
  },
  {
    id: 'client.slots',
    label: '客户端槽位注册',
    plugins: ['dsh-token-budget', 'dsh-wsl-panel', 'dsh-skill-manager'],
    tiers: ['主槽位名', '备选槽位名', '超时如实上报（不误挂到错误位置）'],
    kernel: [
      // 槽位名以**内核包**声明为准（预研 alpha 时只有 @deepseek-ai 包，没有桌包壳）
      { pkg: 'dsh-client-ui-sidebar', file: 'lib/client.js', client: true, probe: '"sidebar\\.footer\\.action"', why: '侧栏 footer 槽位名（dsh-client-ui-sidebar 声明）' },
      { pkg: 'dsh-client-ui-layout', file: 'lib/client.js', client: true, probe: '"shell\\.overlay"', why: '全局浮层槽位名（dsh-client-ui-layout 声明）' },
      { pkg: 'dsh-client-ui-settings-general', file: 'lib/client.js', client: true, probe: '"settings\\.section"', why: '设置页分区槽位名（dsh-client-ui-settings-general 声明）' },
      // 桌包壳里的同名声明作为 soft 加分项：预研树里没有壳源码，不算缺口
      { pkg: null, file: 'lib/client.js', probe: '"sidebar\\.footer\\.action"', why: '桌包壳内也有 footer 槽位声明', soft: true },
    ],
  },
  {
    id: 'client.shell-css',
    label: '壳布局样式覆盖',
    plugins: ['dsh-token-budget', 'dsh-wsl-panel'],
    tiers: ['高特异度 body div[data-slot=…] 覆盖', '壳未加布局约束时无害'],
    kernel: [
      // 只在桌包壳里；预研 alpha 树没有壳，soft = 缺了只 WATCH 不 FAIL
      { pkg: null, file: 'lib/client.js', probe: 'body \\[data-slot="sidebar\\.footer\\.action"\\]', why: '2.0.13 起壳自带 footer 竖排约束（专治插件抢布局）', soft: true },
    ],
  },
  {
    id: 'client.transport',
    label: '客户端到宿主传输',
    plugins: ['dsh-token-budget', 'dsh-wsl-panel', 'dsh-skill-manager'],
    tiers: ['connection.rpc.call(/api, <name>)', 'connection.rpc.call(<channel>, body)', '裸 fetch（legacy）'],
    kernel: [
      { pkg: 'dsh-client-connection', file: 'lib/client.js', client: true, probe: 'async call\\(channel, endpoint, payload, signal\\)', why: '官方客户端传输层' },
    ],
  },
];

/* ------------------------------------------------------------------ *
 * 1. 内核版本 / 布局探测
 * ------------------------------------------------------------------ */

/** DSH Desktop 资源布局（新→旧，四代）。versionFile 存在时用它判定该布局成立。 */
const RESOURCE_LAYOUTS = [
  // 官方桌面端 2.0.13+：JS 内核树打包在 resources/app.asar 的 dsh/ 子树（asar 虚拟路径，
  // 宿主 Electron 的 asar 感知 fs 可直读；原生变体解包在 resources/app.asar.unpacked/dsh/node_modules）。
  { id: 'app.asar#dsh', label: 'resources/app.asar 内 dsh 树（官方桌面端 2.0.13+）', resources: 'resources/app.asar', jsRoot: 'resources/app.asar/dsh/node_modules/@deepseek-ai', versionFile: 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json' },
  { id: 'app', label: 'resources/app（未打包，0.1.5-rc.2+ / 社区壳 2.0.8+）', resources: 'resources/app', jsRoot: 'resources/app/node_modules/@deepseek-ai' },
  { id: 'app.asar.unpacked', label: 'resources/app.asar.unpacked（2.0.7 前）', resources: 'resources/app.asar.unpacked', jsRoot: 'resources/app.asar.unpacked/node_modules/@deepseek-ai' },
  { id: 'app.asar', label: 'resources/app.asar（更早）', resources: 'resources/app.asar', jsRoot: 'resources/app.asar.unpacked/node_modules/@deepseek-ai' },
];

function desktopRoots(env) {
  const e = env || (typeof process !== 'undefined' ? process.env : {}) || {};
  const roots = [];
  // ① 运行中宿主自己的安装根（最可靠；官方桌面端与社区壳都适用）
  try {
    if (typeof process !== 'undefined' && /** @type {any} */ (process).resourcesPath) {
      roots.push(require('node:path').dirname(String(/** @type {any} */ (process).resourcesPath)));
    }
  } catch { /* 非 Electron 环境忽略 */ }
  // ② 显式覆盖
  if (e.DSH_DESKTOP_ROOT) roots.push(String(e.DSH_DESKTOP_ROOT));
  // ③ 通用安装根候选（新→旧）
  if (e.LOCALAPPDATA) roots.push(e.LOCALAPPDATA + '\\Programs\\DSH Desktop');
  roots.push('C:\\Users\\' + (e.USERNAME || '') + '\\AppData\\Local\\Programs\\DSH Desktop');
  return roots.filter(Boolean);
}

/**
 * 探测当前内核：挑第一个真实存在的资源布局，读出包版本。
 * @param {any} [fsImpl] - 可选 fs（默认 node:fs），便于测试注入。
 * @returns {{found:boolean,desktopRoot?:string,layout?:string,resources?:string,jsRoot?:string,version?:string,error?:string}}
 */
function readKernelInfo(fsImpl) {
  let fs = fsImpl;
  if (!fs) { try { fs = require('node:fs'); } catch (e) { return { found: false, error: 'no fs' }; } }
  const path = require('node:path');
  for (const root of desktopRoots()) {
    for (const layout of RESOURCE_LAYOUTS) {
      const resources = path.join(root, layout.resources);
      try {
        // app.asar 是文件不是目录，两种都接受
        if (!fs.existsSync(resources)) continue;
        const pkgPath = layout.versionFile ? path.join(root, layout.versionFile) : path.join(resources, 'package.json');
        // 带 versionFile 的布局必须探测文件真实存在，避免 app.asar 同名路径误配到旧布局
        if (!fs.existsSync(pkgPath)) continue;
        let version;
        try { version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version; } catch (e) { version = undefined; }
        return {
          found: true,
          desktopRoot: root,
          layout: layout.id,
          resources,
          jsRoot: path.join(root, layout.jsRoot),
          version: version || 'unknown',
        };
      } catch (e) { /* 下一个候选 */ }
    }
  }
  return { found: false, error: 'no DSH Desktop resource root found' };
}

/* ------------------------------------------------------------------ *
 * 2. 运行时能力探测（只看能力，不看版本号）
 * ------------------------------------------------------------------ */

function safeGet(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(name);
      if (v !== undefined) return v;
    }
  } catch (e) { /* 读不到就是没有 */ }
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(name);
  } catch (e) { /* reflect 也读不到 */ }
  return undefined;
}

/** 宿主能力快照。 */
function probeHost(ctx, connection) {
  const conn = connection || safeGet(ctx, 'connection');
  const web = safeGet(ctx, 'webServer');
  const sp = safeGet(ctx, 'systemPrompt');
  const caps = {
    connection: !!conn,
    rpcHandle: !!(conn && conn.rpc && typeof conn.rpc.handle === 'function'),
    fetchRegister: !!(conn && conn.fetch && typeof conn.fetch.register === 'function'),
    requestRejection: !!(conn && typeof conn.requestRejection === 'function'),
    webServer: !!web,
    webServerRegister: !!(web && typeof web.register === 'function'),
    systemPrompt: !!sp,
    systemPromptContext: !!(sp && typeof sp.context === 'function'),
    systemPromptSection: !!(sp && typeof sp.section === 'function'),
  };
  return caps;
}

/** 客户端能力快照（在浏览器侧用）。 */
function probeClient(connection) {
  return {
    connection: !!connection,
    rpcCall: !!(connection && connection.rpc && typeof connection.rpc.call === 'function'),
    rpcOpen: !!(connection && connection.rpc && typeof connection.rpc.open === 'function'),
  };
}

/* ------------------------------------------------------------------ *
 * 3. 报告（运行时降级事实，交给宿主汇总 + 预检对账）
 * ------------------------------------------------------------------ */

const _records = [];

function note(plugin, surface, tier, detail) {
  const rec = { ts: new Date().toISOString(), plugin: String(plugin || '?'), surface: String(surface), tier: String(tier), detail: detail === undefined ? '' : String(detail) };
  _records.push(rec);
  return rec;
}

function records() { return _records.slice(); }
function clearRecords() { _records.length = 0; }

/* ------------------------------------------------------------------ *
 * 4. 宿主侧：RPC 通道 / HTTP 路由（三级降级）
 * ------------------------------------------------------------------ */

function messageOf(err) {
  if (err === null || err === undefined) return 'unknown';
  return err && err.message ? String(err.message) : String(err);
}

/**
 * 官方结果信封规范化：客户端 `parseConnectionResponse` 只接受
 * `{ok:true,value}` 或 `{ok:false,error:{code,message,details}}`，其余一律 TypeError。
 * 插件返回裸对象时按 value 包一层；error 是字符串时升级成对象。
 */
function normalizeResult(result) {
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
    if (result.ok === false) {
      const e = result.error;
      // 官方 parseConnectionResponse 要求 error 是 {code:string, message:string, details:object}。
      // 任何非该形状的 error（undefined / 字符串 / null / 数字 / 缺 code 或 details）都要补齐或升级，
      // 否则客户端直接 TypeError —— 规范化必须保证输出恒为合法信封。
      const shaped = e && typeof e === 'object' && typeof e.code === 'string' && e.code && typeof e.message === 'string';
      if (shaped) {
        return e.details && typeof e.details === 'object'
          ? result
          : { ok: false, error: { code: e.code, message: e.message, details: {} } };
      }
      const message = (e && typeof e === 'object' && typeof e.message === 'string')
        ? e.message
        : String(e === undefined ? 'unknown error' : e);
      return { ok: false, error: { code: 'plugin/error', message: message, details: {} } };
    }
    return result;
  }
  return { ok: true, value: result === undefined ? null : result };
}

function jsonResponse(value, status) {
  return new Response(JSON.stringify(value), { status: status || 200, headers: { 'content-type': 'application/json' } });
}

/**
 * 构造挂在共享 `/api` 通道上的 exact Fetch 路由。
 * 事件语义与官方 `connection.rpc.handle` 完全一致：handler(endpoint, payload, signal) → result，
 * 结果被包进官方 `{type:'server-response',rpcId,result}` 信封（result 先过 normalizeResult）。
 */
function rpcFetchRoute(name, handler) {
  return {
    requestBodyMode: function () { return 'buffered'; },
    fetch: async function (request) {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      let body;
      try { body = await request.json(); } catch (e) { return new Response('body is not JSON', { status: 400 }); }
      const rpcId = body && body.rpcId;
      if (!body || body.method !== name) {
        return jsonResponse({
          type: 'server-response',
          rpcId: rpcId,
          result: { ok: false, error: { code: 'gateway/bad-request', message: 'method ' + JSON.stringify(body && body.method) + ' does not match endpoint ' + JSON.stringify(name), details: { issues: [] } } },
        });
      }
      try {
        const result = await handler('body', body.payload, request.signal);
        return jsonResponse({ type: 'server-response', rpcId: rpcId, result: normalizeResult(result) });
      } catch (err) {
        return new Response('handler failure: ' + String(err), { status: 500 });
      }
    },
  };
}

/** 读 node 请求体 JSON（大小上限保护）。 */
function readNodeJson(req, maxBytes) {
  return new Promise(function (resolve) {
    const chunks = [];
    let size = 0;
    const limit = maxBytes || 8 * 1024 * 1024;
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { resolve(undefined); try { req.destroy(); } catch (e) {} return; }
      chunks.push(c);
    });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { resolve(undefined); }
    });
    req.on('error', function () { resolve(undefined); });
  });
}

/**
 * webserver/authorize（bail 事件，0.3.0 官方鉴权栅栏）咨询：同步派发，返回首个裁决。
 * 无人裁决（含事件未注册/派发异常）→ undefined = 放行，行为与无栅栏一致。
 * policy 传 'anonymous'：本桥是 loopback 插件桥，官方监听者可按需收紧。
 */
function consultAuthorize(ctx, req) {
  if (!ctx || typeof ctx.emit !== 'function') return undefined;
  let url;
  try { url = new URL(String((req && req.url) || '/'), 'http://127.0.0.1'); } catch { return undefined; }
  const request = {
    headers: (req && req.headers) || {},
    method: req && req.method,
    url: url,
    transport: 'http',
  };
  try {
    const admission = ctx.emit('webserver/authorize', request, 'anonymous');
    if (admission && admission.kind === 'deny') return admission;
    return undefined;
  } catch {
    return undefined; // 派发失败 = 无栅栏，不因栅栏本身弄死桥
  }
}

/** 等级 3：自建 webServer 前缀路由（官方 register 挂了时的最后一手，走 webserver/authorize 栅栏）。 */
function selfPrefixRoute(ctx, connection, channel, handler) {
  return {
    kind: 'prefix',
    path: channel,
    handler: async function (req, res) {
      const denial = consultAuthorize(ctx, req);
      if (denial !== undefined) {
        res.writeHead(denial.status);
        res.end(denial.status === 401 ? 'unauthorized' : 'forbidden');
        return;
      }
      const body = await readNodeJson(req);
      if (!body || typeof body.rpcId !== 'string') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('body is not a client-request envelope');
        return;
      }
      const endpoint = String(body.method || '');
      if (req.url && !String(req.url).startsWith(channel + '/')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      try {
        const result = await handler(endpoint, body.payload, undefined);
        const payload = JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: normalizeResult(result) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(payload);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('handler failure: ' + String(err));
      }
    },
  };
}

/** 等级 3（exact 变体）：插件自带 HTTP 路由的等价前缀路由。authorize 为 webserver/authorize 咨询函数。 */
function selfExactRoute(connection, path, dispatch, authorize) {
  return {
    kind: 'exact',
    path: path,
    handler: async function (req, res) {
      const denial = typeof authorize === 'function' ? authorize(req) : undefined;
      if (denial) { dispatch.respond(res, denial.status, { ok: false, error: 'denied by webserver/authorize' }); return; }
      if (typeof dispatch.guard === 'function') {
        const verdict = await dispatch.guard(req);
        if (verdict) { dispatch.respond(res, typeof verdict === 'object' ? verdict.status : 403, typeof verdict === 'object' ? verdict.body : { ok: false, error: 'forbidden' }); return; }
      }
      if (req.method !== 'POST') { dispatch.respond(res, 405, { ok: false, error: 'method not allowed: ' + String(req.method || '') }); return; }
      const body = await readNodeJson(req);
      if (!body || typeof body !== 'object' || typeof body.method !== 'string') { dispatch.respond(res, 400, { ok: false, error: 'malformed request' }); return; }
      try {
        const value = await dispatch.call(body.method, body.args && typeof body.args === 'object' ? body.args : {});
        dispatch.respond(res, 200, value === undefined ? { ok: true } : value);
      } catch (err) {
        dispatch.respond(res, 200, { ok: false, error: messageOf(err) });
      }
    },
  };
}

const _mounted = new Map();

/**
 * 注册插件 ↔ 客户端桥（宿主页）。
 *
 * 降级链（逐级 try，成功即停）：
 *   1. `connection.fetch.register({path:'/api/<name>'})`  ← 新接口：不依赖插件 ctx 声明 webServer，
 *      因此天然免疫 0.1.5-rc.1 那类「register 读未声明服务」的破坏性回归。
 *   2. `connection.rpc.handle(channel, handler)`          ← 老接口（0.1.5-rc.1 需 dsh-rpc-fix 兜底）。
 *   3. 自建 `webServer.register(前缀路由)`                 ← 官方注册整体不可用时的最后一手。
 *
 * @param {any} ctx - 插件 ctx
 * @param {any} connection - connection 服务
 * @param {{ plugin?: any, name?: any, channel?: any, handler?: any, maxBodyBytes?: any, logger?: any, options?: any, legacyMirrorRetryDelays?: any }} opts
 * @returns {{ surface?: any, tier?: any, name?: any, channel?: any, transports?: any, dispose?: any, attempts?: any }}
 */
function ensureRpcChannel(ctx, connection, opts) {
  const o = opts || {};
  const plugin = o.plugin || 'unknown-plugin';
  const name = String(o.name || '').replace(/^\//, '');
  const channel = o.channel || '/' + name;
  const handler = o.handler;
  const log = typeof o.logger === 'function' ? o.logger : function () {};
  const attempts = [];
  if (typeof handler !== 'function') throw new Error('dsh-compat: ensureRpcChannel requires a handler function');
  if (!/^[A-Za-z0-9._~-]+$/.test(name)) throw new Error('dsh-compat: channel name must be a single path segment: ' + JSON.stringify(name));

  const key = plugin + '|' + name;
  if (_mounted.has(key)) return _mounted.get(key);

  const finish = function (tier, dispose, transports) {
    const desc = { surface: 'host.rpc-channel', tier: tier, name: name, channel: channel, transports: transports || [], dispose: dispose, attempts: attempts };
    note(plugin, 'host.rpc-channel', tier, attempts.length ? 'attempts=' + JSON.stringify(attempts) : 'first-choice');
    log((tier === 'none' ? 'failed' : 'mounted') + ' via ' + tier);
    _mounted.set(key, desc);
    return desc;
  };

  // —— 等级 1：新接口（共享 /api 通道上的 exact Fetch 路由）——
  // 只要可用就注册；即便老接口也活着也一并注册（transports 双开）：
  // 老接口留着是为了「浏览器里还缓存着旧 client bundle」的现场 —— 客户端偏好新接口，
  // 但旧客户端打老 URL 也得有人应答。
  const disposers = [];
  const transports = [];
  if (connection && connection.fetch && typeof connection.fetch.register === 'function') {
    try {
      disposers.push(connection.fetch.register({
        path: '/api/' + name,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: rpcFetchRoute(name, handler).fetch,
      }));
      transports.push('fetch:/api/' + name);
    } catch (err) {
      attempts.push(['connection.fetch.register', messageOf(err)]);
    }
  } else {
    attempts.push(['connection.fetch.register', 'unavailable']);
  }

  // —— 等级 2：老接口（前缀 RPC 通道）——
  // 这是**冗余镜像**（等级 1 已是官方新接口，tier 只看等级 1/2 谁成功）：留给
  // 「浏览器里还缓存着旧 client bundle」的现场。它有个已知启动窗口：dsh-rpc-fix 的补丁
  // 在**模块求值期**才装上，而模块加载是并发的、bundle 顺序不保证求值顺序，
  // 更早加载的插件调 `rpc.handle` 会撞上内核读未声明的 `owner.webServer` 而抛
  // （2026-09-29 实测）。补丁就位后 wrapper 会注册或排队，所以这里做**有界重试**把镜像补回来。
  let legacyMirror = 'ok';
  if (connection && connection.rpc && typeof connection.rpc.handle === 'function') {
    try {
      disposers.push(connection.rpc.handle(channel, handler, o.options));
      transports.push('rpc:' + channel);
    } catch (err) {
      attempts.push(['connection.rpc.handle', messageOf(err)]);
      legacyMirror = 'retry';
    }
  } else {
    attempts.push(['connection.rpc.handle', 'unavailable']);
    legacyMirror = 'unavailable';
  }

  if (legacyMirror === 'retry') {
    scheduleLegacyMirrorRetry({
      plugin: plugin,
      channel: channel,
      handler: handler,
      options: o.options,
      connection: connection,
      disposers: disposers,
      transports: transports,
      log: log,
      delays: Array.isArray(o.legacyMirrorRetryDelays) && o.legacyMirrorRetryDelays.length
        ? o.legacyMirrorRetryDelays
        : LEGACY_MIRROR_RETRY_DELAYS,
    });
  }

  if (disposers.length) {
    const primary = transports.some((t) => t.startsWith('fetch:')) ? 'connection.fetch.register' : 'connection.rpc.handle';
    return finish(primary, () => { for (const d of disposers) { try { if (typeof d === 'function') d(); } catch (err) { /* ignore */ } } }, transports);
  }

  // —— 等级 3：自建前缀路由 ——
  const dispose3 = register3Route(ctx, connection, channel, handler, attempts);
  if (dispose3) return finish('webServer.register(自有前缀路由)', dispose3, ['rpc:' + channel, 'fetch:/api/' + name]);

  return finish('none', null, []);
}

/** 等级 3 的注册尝试（抽出来让 ensureRpcChannel 保持线性可读）。 */
function register3Route(ctx, connection, channel, handler, attempts) {
  let dispose = null;
  const tryRegister = function (webServer) {
    if (dispose || !webServer || typeof webServer.register !== 'function') return null;
    try {
      dispose = webServer.register(selfPrefixRoute(ctx, connection, channel, handler));
    } catch (err) {
      attempts.push(['webServer.register', messageOf(err)]);
    }
    return dispose;
  };
  const direct = tryRegister(safeGet(ctx, 'webServer'));
  if (direct) return direct;
  try {
    if (ctx && typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], function (scope) { tryRegister(scope && scope.webServer); });
    } else {
      attempts.push(['webServer.inject', 'ctx.inject unavailable']);
    }
  } catch (err) {
    attempts.push(['webServer.inject', messageOf(err)]);
  }
  return dispose;
}

/**
 * 「等级 2 老接口镜像」的有界重试间隔（毫秒）。可用
 * `ensureRpcChannel(..., { legacyMirrorRetryDelays: [...] })` 覆盖（测试用）。
 */
const LEGACY_MIRROR_RETRY_DELAYS = [400, 1200, 3000];

/**
 * 把等级 2 的老接口镜像在 dsh-rpc-fix 补丁就位后补回来。
 *
 * 只补镜像：**不参与 tier 判定、不影响等级 1**；失败只在报告里留一条 note，绝不抛。
 * 背景（2026-09-29 实测）：模块加载是并发的、bundle 顺序不保证模块求值顺序，所以
 * 最早加载的插件会撞在补丁装上之前的窗口里；补丁就位后 `rpc.handle` 的 wrapper
 * 要么直接注册（reflect proxy）要么排队，重试即可成功。
 *
 * @param {{ plugin?: any, channel?: any, handler?: any, options?: any, connection?: any, disposers?: any, transports?: any, log?: any, delays?: any }} o
 */
function scheduleLegacyMirrorRetry(o) {
  let index = 0;
  const attempt = function () {
    try {
      if (!(o.connection && o.connection.rpc && typeof o.connection.rpc.handle === 'function')) return;
      o.disposers.push(o.connection.rpc.handle(o.channel, o.handler, o.options));
      o.transports.push('rpc:' + o.channel);
      o.log('legacy mirror mounted after retry ' + (index + 1));
      note(o.plugin, 'host.rpc-channel', 'connection.rpc.handle(legacy mirror)', 'mounted after retry ' + (index + 1));
      return;
    } catch (err) {
      index += 1;
      if (index < o.delays.length) {
        const timer = setTimeout(attempt, o.delays[index]);
        if (typeof timer.unref === 'function') timer.unref();
        return;
      }
      note(o.plugin, 'host.rpc-channel', 'connection.rpc.handle(legacy mirror)', 'unavailable after ' + o.delays.length + ' attempt(s): ' + messageOf(err));
    }
  };
  const timer = setTimeout(attempt, o.delays[0]);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * 插件自带 HTTP 桥（设置页那种 `{method,args}` → JSON 的 exact 路由）的三级降级。
 *
 *   1. `webServer.register({kind:'exact', path})` ← 老接口，最先用（最贴近插件原语义，保留插件自带 loopback 栅栏）
 *   2. `connection.fetch.register({path:'/api/<name>'})` ← 新接口回落：客户端改走官方 RPC 信封
 *   3. 放弃并如实上报（客户端仍有裸 fetch 到 1 的路径，只是没人应答）
 *
 * @param {any} ctx
 * @param {any} connection
 * @param {{ plugin?: any, name?: any, channel?: any, path?: any, dispatch?: any, logger?: any, options?: any }} opts
 */
function ensureHttpBridge(ctx, connection, opts) {
  const o = opts || {};
  const plugin = o.plugin || 'unknown-plugin';
  const name = String(o.name || '').replace(/^\//, '');
  const channel = o.channel || '/' + name;
  const path = o.path || '/api/' + name + '/call';
  const dispatch = o.dispatch || {};
  const log = typeof o.logger === 'function' ? o.logger : function () {};
  const attempts = [];
  if (typeof dispatch.call !== 'function') throw new Error('dsh-compat: ensureHttpBridge requires dispatch.call');
  if (typeof dispatch.respond !== 'function') throw new Error('dsh-compat: ensureHttpBridge requires dispatch.respond');

  const key = plugin + '|http|' + path;
  if (_mounted.has(key)) return _mounted.get(key);

  const finish = function (tier, dispose, transports) {
    const desc = { surface: 'host.web-route', tier: tier, name: name, channel: channel, path: path, transports: transports || [], dispose: dispose, attempts: attempts };
    note(plugin, 'host.web-route', tier, attempts.length ? 'attempts=' + JSON.stringify(attempts) : 'first-choice');
    log('http bridge mounted via ' + tier);
    _mounted.set(key, desc);
    return desc;
  };

  // 等价入口：官方信封（{method,args} → {ok:true,value:<插件原生 JSON>}）
  const jsonHandler = async function (endpoint, payload) {
    const value = await dispatch.call(payload && payload.method, (payload && payload.args) || {});
    return { ok: true, value: value === undefined ? { ok: true } : value };
  };

  const disposers = [];
  const transports = [];

  // —— 等级 1：新接口（共享 /api 通道上的 exact Fetch 路由）——
  if (connection && connection.fetch && typeof connection.fetch.register === 'function') {
    try {
      disposers.push(connection.fetch.register({
        path: '/api/' + name,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: rpcFetchRoute(name, jsonHandler).fetch,
      }));
      transports.push('fetch:/api/' + name);
    } catch (err) { attempts.push(['connection.fetch.register', messageOf(err)]); }
  } else {
    attempts.push(['connection.fetch.register', 'unavailable']);
  }

  // —— 等级 2：老接口（前缀 RPC 通道，客户端 rpc.call(channel,'body') 可达）——
  if (connection && connection.rpc && typeof connection.rpc.handle === 'function') {
    try {
      disposers.push(connection.rpc.handle(channel, jsonHandler, o.options));
      transports.push('rpc:' + channel);
    } catch (err) { attempts.push(['connection.rpc.handle', messageOf(err)]); }
  } else {
    attempts.push(['connection.rpc.handle', 'unavailable']);
  }

  // webserver/authorize（bail 事件）官方栅栏：tier-3 路由在插件自带 loopback 栅栏之前先过它
  const authorize = function (req) { return consultAuthorize(ctx, req); };
  note(plugin, 'host.web-route', 'webserver/authorize', 'tier-3 routes consult the bail event before dispatch (policy=anonymous)');

  // —— 等级 3：插件原本的 webServer exact 路由（旧客户端/旧 URL 直达）——
  const register3 = function (webServer) {
    if (!webServer || typeof webServer.register !== 'function') return null;
    try {
      const dispose = webServer.register(selfExactRoute(connection, path, dispatch, authorize));
      transports.push('http:' + path);
      return dispose;
    } catch (err) {
      attempts.push(['webServer.register', messageOf(err)]);
      return null;
    }
  };
  let dispose3 = register3(safeGet(ctx, 'webServer'));
  if (!dispose3 && ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], function (scope) {
        if (!dispose3) dispose3 = register3(scope && scope.webServer);
      });
    } catch (err) { attempts.push(['webServer.inject', messageOf(err)]); }
  }
  if (dispose3) disposers.push(dispose3);

  if (!disposers.length) return finish('none', null, []);

  const primary = transports.some((t) => t.startsWith('fetch:'))
    ? 'connection.fetch.register'
    : transports.some((t) => t.startsWith('rpc:'))
      ? 'connection.rpc.handle'
      : 'webServer.register(exact)';
  return finish(primary, () => { for (const d of disposers) { try { if (typeof d === 'function') d(); } catch (err) { /* ignore */ } } }, transports);
}

/* ------------------------------------------------------------------ *
 * 5. 宿主侧：systemPrompt / defineTool / 会话写入
 * ------------------------------------------------------------------ */

/**
 * systemPrompt 注入降级链：context() → section() → 跳过。
 * @returns {'context'|'section'|'skipped'}
 */
function contextSafe(plugin, systemPrompt, spec, logger) {
  const log = typeof logger === 'function' ? logger : function () {};
  if (!systemPrompt) { note(plugin, 'host.system-prompt', 'skipped', 'systemPrompt service absent'); return 'skipped'; }
  if (typeof systemPrompt.context === 'function') {
    try {
      systemPrompt.context(spec);
      note(plugin, 'host.system-prompt', 'context()', spec && spec.name);
      return 'context';
    } catch (err) {
      log('systemPrompt.context failed: ' + messageOf(err));
    }
  }
  if (typeof systemPrompt.section === 'function') {
    try {
      systemPrompt.section(spec);
      note(plugin, 'host.system-prompt', 'section()', 'fallback after context(): ' + (spec && spec.name));
      return 'section';
    } catch (err) {
      log('systemPrompt.section failed: ' + messageOf(err));
    }
  }
  note(plugin, 'host.system-prompt', 'skipped', 'no usable injection API');
  log('systemPrompt injection skipped (contract drift)');
  return 'skipped';
}

/** 参数 spec（dsh 的隐式 property-map）→ JSON Schema 子集。零依赖兜底用。 */
function specToJsonSchema(parameters) {
  const props = {};
  const required = [];
  const src = parameters && typeof parameters === 'object' ? parameters : {};
  for (const key of Object.keys(src)) {
    const node = src[key] || {};
    const out = {};
    if (node.description !== undefined) out.description = String(node.description);
    if (Array.isArray(node.enum)) out.enum = node.enum.slice();
    switch (node.type) {
      case 'string': out.type = 'string'; break;
      case 'number': out.type = 'number'; break;
      case 'integer': out.type = 'integer'; break;
      case 'boolean': out.type = 'boolean'; break;
      case 'array':
        out.type = 'array';
        out.items = node.items ? specToJsonSchema({ _: node.items }).properties._ : { type: 'string' };
        break;
      case 'object':
        out.type = 'object';
        if (node.properties) {
          const compiled = specToJsonSchema(node.properties);
          out.properties = compiled.properties;
          if (compiled.required) out.required = compiled.required;
        }
        if (node.additionalProperties !== undefined) out.additionalProperties = node.additionalProperties;
        break;
      default:
        out.type = 'string';
        break;
    }
    if (node.default !== undefined) out.default = node.default;
    props[key] = out;
    if (node.required === true) required.push(key);
  }
  const schema = { type: 'object', properties: props };
  if (required.length) schema.required = required;
  return schema;
}

/** 极简参数校验（只在兜底 tier 使用；违规文本与官方风格保持一致）。 */
function validateArgs(schema, args, path) {
  const violations = [];
  const at = path || '';
  const value = args;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    violations.push(at + ': expected object');
    return violations;
  }
  const props = schema.properties || {};
  for (const key of schema.required || []) {
    if (value[key] === undefined) violations.push((at ? at + '.' : '') + key + ': required');
  }
  for (const key of Object.keys(value)) {
    const node = props[key];
    if (!node) continue;
    const v = value[key];
    if (v === undefined) continue;
    const where = (at ? at + '.' : '') + key;
    if (node.type === 'string' && typeof v !== 'string') violations.push(where + ': expected string');
    else if (node.type === 'number' && typeof v !== 'number') violations.push(where + ': expected number');
    else if (node.type === 'integer' && !Number.isInteger(v)) violations.push(where + ': expected integer');
    else if (node.type === 'boolean' && typeof v !== 'boolean') violations.push(where + ': expected boolean');
    else if (node.type === 'array' && !Array.isArray(v)) violations.push(where + ': expected array');
    else if (node.type === 'object' && (v === null || typeof v !== 'object')) violations.push(where + ': expected object');
    if (Array.isArray(node.enum) && node.enum.length && !node.enum.includes(v)) violations.push(where + ': expected one of ' + node.enum.join('|'));
  }
  return violations;
}

/**
 * 工具定义降级链：官方 `defineTool`（动态 import 拿到就用）→ 本地等价实现。
 * 注意：插件必须**动态**取 dsh-tools；静态 import 一旦内核改导出名，整个插件包不加载。
 *
 * @param {Function|null} defineTool - 官方 defineTool（拿不到传 null）
 * @param {{ name?: any, description?: any, parameters?: any, output?: any, execute?: any, timeoutMs?: any, presentCall?: any, presentResult?: any, isConcurrencySafe?: any }} options
 * @param {string} plugin
 * @returns {{ name?: any, description?: any, parameters?: any, output?: any, execute?: any, timeoutMs?: any, presentCall?: any, presentResult?: any, isConcurrencySafe?: any }}
 */
function defineToolSafe(plugin, defineTool, options, logger) {
  const log = typeof logger === 'function' ? logger : function () {};
  if (typeof defineTool === 'function') {
    try {
      const tool = defineTool(options);
      note(plugin, 'host.tools', '@deepseek-ai/dsh-tools defineTool', options && options.name);
      return tool;
    } catch (err) {
      log('official defineTool threw, falling back: ' + messageOf(err));
    }
  }
  const o = options || {};
  const parameters = specToJsonSchema(o.parameters);
  const outputSpec = (o.output && o.output.schema) || { type: 'object', additionalProperties: true };
  const render = (o.output && typeof o.output.render === 'function') ? o.output.render : function () { return []; };
  const userExecute = o.execute;
  const tool = {
    name: o.name,
    description: o.description,
    parameters: parameters,
    output: { schema: outputSpec, render: function (args, value) { return render(args, value); } },
    async execute(args, exec) {
      const violations = validateArgs(parameters, args, '');
      if (violations.length) {
        const err = /** @type {Error & { name: string, violations?: any[] }} */ (new Error('invalid arguments: ' + violations.join('; ')));
        err.name = 'ToolArgsError';
        err.violations = violations;
        throw err;
      }
      return userExecute(args, exec);
    },
  };
  if (o.timeoutMs !== undefined) tool.timeoutMs = o.timeoutMs;
  if (typeof o.presentCall === 'function') tool.presentCall = o.presentCall;
  if (typeof o.presentResult === 'function') tool.presentResult = o.presentResult;
  if (typeof o.isConcurrencySafe === 'function') tool.isConcurrencySafe = o.isConcurrencySafe;
  note(plugin, 'host.tools', '本地 spec→JSON Schema 兜底（零依赖）', o.name);
  log('using local defineTool fallback for ' + String(o.name));
  return tool;
}

/** 动态、可失败地取官方 dsh-tools。 */
async function loadDshTools() {
  const attempts = [];
  const pick = (mod) => {
    if (mod && typeof mod.defineTool === 'function') return mod.defineTool;
    if (mod && mod.default && typeof mod.default.defineTool === 'function') return mod.default.defineTool;
    return null;
  };
  try {
    const dt = pick(await import('@deepseek-ai/dsh-tools'));
    if (dt) return dt;
    attempts.push('bare specifier resolved but has no defineTool');
  } catch (err) {
    attempts.push('bare specifier: ' + messageOf(err));
  }
  // 兜底：bare specifier 解析不可用时，按内核资源树的绝对路径直接加载。
  // 拿到的是另一个模块实例，但 defineTool 是纯工厂（只按入参造工具对象），形状一致即可用。
  try {
    const info = readKernelInfo();
    if (info.found) {
      const nodePath = require('node:path');
      const { pathToFileURL } = require('node:url');
      const url = pathToFileURL(nodePath.join(info.jsRoot, 'dsh-tools', 'lib', 'index.js')).href;
      const dt = pick(await import(url));
      if (dt) return dt;
      attempts.push('kernel tree loaded but has no defineTool');
    } else {
      attempts.push('kernel tree not found');
    }
  } catch (err) {
    attempts.push('kernel tree: ' + messageOf(err));
  }
  note('dsh-compat', 'host.tools', '本地 spec→JSON Schema 兜底（官方 defineTool 取不到）', attempts.join('; '));
  return null;
}

/**
 * 会话消息写入前自校验（fail-closed 在落盘之前）。
 * 恢复期内核要求 user/message 的 data 自身带 { id, role, content, source }。
 * @returns {{ok:boolean, error?:string}}
 */
function assertUserMessageShape(data) {
  if (!data || typeof data !== 'object') return { ok: false, error: 'user/message data must be an object' };
  if (typeof data.id !== 'string' || !data.id) return { ok: false, error: 'user/message data.id must be a non-empty string' };
  if (data.role !== 'user') return { ok: false, error: 'user/message data.role must be "user"' };
  if (!Array.isArray(data.content)) return { ok: false, error: 'user/message data.content must be an array' };
  if (!data.source || typeof data.source !== 'object' || typeof data.source.kind !== 'string' || !data.source.kind) {
    return { ok: false, error: 'user/message data.source.kind must be a non-empty string' };
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * 6. 客户端侧：传输 / 槽位 / CSS
 * ------------------------------------------------------------------ */

function makeRpcId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (e) { /* 退化 */ }
  return String(Date.now()) + '-' + String(Math.random()).slice(2);
}

/**
 * 客户端 → 宿主调用，三级降级（每级失败自动试下一级，成功后记住赢家）：
 *   1. `connection.rpc.call('/api', <name>, payload)`  ← 新接口（宿主用 fetch.register 挂的 exact 路由）
 *   2. `connection.rpc.call(<channel>, 'body', payload)` ← 老接口（前缀 RPC 通道）
 *   3. 裸 fetch（legacy，桌面壳可能被 isTrustedApiRequest 栅栏拒）
 *
 * @param {any} connection - 客户端 connection 服务
 * @param {{ plugin?: any, name?: any, channel?: any, path?: any, style?: any, base?: any, onTier?: any }} opts
 * @returns {Function} async call(method, args)
 */
function clientBridge(connection, opts) {
  const o = opts || {};
  const plugin = o.plugin || 'unknown-plugin';
  const name = String(o.name || '').replace(/^\//, '');
  const channel = o.channel || '/' + name;
  const path = o.path || (channel + '/body');
  const style = o.style || 'rpc';
  const base = o.base || '';
  const onTier = typeof o.onTier === 'function' ? o.onTier : function () {};
  let winner = null;

  const unwrap = function (res) {
    if (style !== 'json') return res;
    if (res && typeof res === 'object' && res.ok === true && Object.prototype.hasOwnProperty.call(res, 'value')) return res.value;
    return res;
  };

  async function tier1(method, args) {
    if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') throw new Error('connection.rpc.call unavailable');
    const res = await connection.rpc.call('/api', name, { method: method, args: args || {} });
    return unwrap(res);
  }

  async function tier2(method, args) {
    if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') throw new Error('connection.rpc.call unavailable');
    const res = await connection.rpc.call(channel, 'body', { method: method, args: args || {} });
    return unwrap(res);
  }

  async function tier3(method, args) {
    if (typeof fetch !== 'function') throw new Error('fetch unavailable');
    const urls = base ? [base + path] : [path];
    let lastError = null;
    for (const url of urls) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method: method, args: args || {} }),
        });
        const text = await response.text();
        if (!text) { lastError = new Error('empty response (HTTP ' + response.status + ')'); continue; }
        const parsed = JSON.parse(text);
        // 老前缀路由回的是官方信封 {type:'server-response',rpcId,result}；与 rpc.call 口径对齐。
        return parsed && parsed.result !== undefined ? parsed.result : parsed;
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('bridge unreachable');
  }

  /** @type {Array<[string, (method: string, args: any) => Promise<any>]>} */
  const TIERS = [
    ['connection.rpc.call(/api, ' + name + ')', tier1],
    ['connection.rpc.call(' + channel + ', body)', tier2],
    ['raw fetch ' + path, tier3],
  ];

  return async function call(method, args) {
    const order = winner ? [TIERS.find(function (t) { return t[0] === winner; })].concat(TIERS.filter(function (t) { return t[0] !== winner; })) : TIERS;
    let lastError = null;
    for (const entry of order) {
      if (!entry) continue;
      try {
        const value = await entry[1](method, args);
        if (winner !== entry[0]) {
          winner = entry[0];
          note(plugin, 'client.transport', entry[0], 'method=' + String(method));
          onTier(entry[0]);
        }
        return value;
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('dsh-compat: no usable client transport');
  };
}

/**
 * 客户端槽位注册降级链：主名字 → 备选名字 → 超时如实上报。
 * 槽位改名（壳侧破坏性更新）时不会静默消失，也不会误挂到不相干的位置。
 *
 * @param {any} slots - ctx.slots
 * @param {{ plugin?: any, candidates?: any, timeoutMs?: any, options?: any, component?: any, onBound?: any }} plan
 */
function registerSlotsSafe(slots, plan) {
  const p = plan || {};
  const plugin = p.plugin || 'unknown-plugin';
  const candidates = (p.candidates || []).filter(Boolean);
  const timeoutMs = p.timeoutMs === undefined ? 5000 : p.timeoutMs;
  const onBound = typeof p.onBound === 'function' ? p.onBound : function () {};
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    note(plugin, 'client.slots', 'skipped', 'slots service unavailable');
    return function () {};
  }
  let bound = null;
  let timer = null;
  let disposed = false;

  // 按**下标**推进候选，不能用 candidates.indexOf(name)：候选名重复时 indexOf 永远命中第一个，
  // 失败会无限递归（栈溢出），且超时回落到同名备选也会原地打转。
  const attempt = function (name, index) {
    if (disposed || bound) return;
    try {
      slots.inject(name, function () {
        if (disposed || bound) return;
        try {
          const result = slots.register(p.options ? p.options(name) : { name: name }, p.component ? p.component(name) : function () { return null; });
          bound = name;
          if (timer) { clearTimeout(timer); timer = null; }
          note(plugin, 'client.slots', name, candidates.length > 1 ? 'candidates=' + candidates.join(',') : 'primary');
          onBound(name, result);
        } catch (err) {
          note(plugin, 'client.slots', name, 'register failed: ' + messageOf(err));
          const next = candidates[index + 1];
          if (next !== undefined) attempt(next, index + 1);
        }
      });
    } catch (err) {
      note(plugin, 'client.slots', name, 'inject failed: ' + messageOf(err));
    }
  };

  attempt(candidates[0], 0);
  if (timeoutMs > 0) {
    timer = setTimeout(function () {
      if (bound) return;
      const next = candidates[1];
      if (next !== undefined) {
        note(plugin, 'client.slots', candidates[0], 'not declared within ' + timeoutMs + 'ms, trying fallback');
        attempt(next, 1);
      } else {
        note(plugin, 'client.slots', 'none', 'slot ' + JSON.stringify(candidates[0]) + ' never declared (' + timeoutMs + 'ms) — 壳可能改名了');
      }
    }, timeoutMs);
  }

  return function () { disposed = true; if (timer) clearTimeout(timer); };
}

/** 幂等注入插件 CSS。 */
function injectCssOnce(id, css, plugin) {
  try {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(id) + ']') !== null) return false;
    const tag = document.createElement('style');
    tag.dataset.plugin = plugin || id;
    tag.dataset.pluginCss = id;
    tag.textContent = css;
    document.head.appendChild(tag);
    return true;
  } catch (err) { return false; }
}

/**
 * 侧栏 footer 布局覆盖 CSS（2.0.13 壳自带 body 前缀竖排约束）。
 * 壳不加约束时这条规则无害（插件按钮本来就是行内）。
 */
const FOOTER_LAYOUT_CSS = "body div[data-slot='sidebar.footer.action']{flex-direction:row !important;flex-wrap:wrap !important}";

/* ------------------------------------------------------------------ *
 * 7. 报告落盘（任一插件、含 vendored 副本，都能刷新同一份报告）
 * ------------------------------------------------------------------ */

/** 默认报告路径：%TEMP%\dsh-compat-report.json（与 dsh-rpc-fix 的诊断日志同区）。 */
function reportPath() {
  try {
    const os = require('node:os');
    const path = require('node:path');
    return path.join(os.tmpdir(), 'dsh-compat-report.json');
  } catch (e) { return null; }
}

/**
 * 合并式写报告：按 plugin 归并（同插件后写覆盖前写），带 kernel / compatVersion / updatedAt。
 * 失败一律吞掉——诊断代码不许影响主流程。
 * @returns {string|null} 写成功的路径
 */
function writeReport(entry) {
  const target = reportPath();
  if (!target) return null;
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const e = entry || {};
    let doc = { compatVersion: COMPAT_VERSION, updatedAt: null, kernel: null, plugins: {} };
    try {
      if (fs.existsSync(target)) {
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          doc = Object.assign(doc, parsed);
          doc.plugins = (parsed.plugins && typeof parsed.plugins === 'object') ? parsed.plugins : {};
        }
      }
    } catch (err) { /* 报告损坏就直接重建 */ }
    if (e.kernel) doc.kernel = e.kernel;
    doc.compatVersion = COMPAT_VERSION;
    doc.updatedAt = new Date().toISOString();
    // ⚠️ 按**记录自身**的 plugin 归并，不能整体挂到 flush 者名下：
    // 插件优先用共享实例（ctx.get('compat')）时 records() 返回的是**所有插件**的记录；
    // 若按调用方归并，skill-manager 的 host.web-route 记录会被写进 token-budget 名下（2026-09-22 真机踩到）。
    const incoming = Array.isArray(e.records) ? e.records : [];
    const byPlugin = new Map();
    for (const rec of incoming) {
      const owner = (rec && rec.plugin) ? String(rec.plugin) : (e.plugin ? String(e.plugin) : 'unknown-plugin');
      if (!byPlugin.has(owner)) byPlugin.set(owner, []);
      byPlugin.get(owner).push(rec);
    }
    if (e.plugin && !byPlugin.has(String(e.plugin))) byPlugin.set(String(e.plugin), []);
    for (const [ownerPlugin, ownerRecords] of byPlugin) {
      const previous = doc.plugins[ownerPlugin] || {};
      const self = ownerPlugin === String(e.plugin);
      doc.plugins[ownerPlugin] = {
        pluginVersion: self && e.pluginVersion !== undefined ? e.pluginVersion : (previous.pluginVersion || null),
        capabilities: self && e.capabilities ? e.capabilities : (previous.capabilities || null),
        updatedAt: doc.updatedAt,
        records: ownerRecords.length ? ownerRecords : (previous.records || []),
      };
    }
    const tmp = path.join(path.dirname(target), '.dsh-compat-report.' + process.pid + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return target;
  } catch (err) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 8. 导出
 * ------------------------------------------------------------------ */

const api = {
  COMPAT_VERSION: COMPAT_VERSION,
  SURFACES: SURFACES,
  RESOURCE_LAYOUTS: RESOURCE_LAYOUTS,
  FOOTER_LAYOUT_CSS: FOOTER_LAYOUT_CSS,
  // 探测
  desktopRoots: desktopRoots,
  readKernelInfo: readKernelInfo,
  resolveClientEntry: resolveClientEntry,
  safeGet: safeGet,
  probeHost: probeHost,
  probeClient: probeClient,
  // 报告
  note: note,
  records: records,
  clearRecords: clearRecords,
  reportPath: reportPath,
  writeReport: writeReport,
  // 宿主
  normalizeResult: normalizeResult,
  ensureRpcChannel: ensureRpcChannel,
  ensureHttpBridge: ensureHttpBridge,
  contextSafe: contextSafe,
  specToJsonSchema: specToJsonSchema,
  validateArgs: validateArgs,
  defineToolSafe: defineToolSafe,
  loadDshTools: loadDshTools,
  assertUserMessageShape: assertUserMessageShape,
  readNodeJson: readNodeJson,
  // 客户端
  clientBridge: clientBridge,
  registerSlotsSafe: registerSlotsSafe,
  injectCssOnce: injectCssOnce,
  makeRpcId: makeRpcId,
  // 工具
  messageOf: messageOf,
};

module.exports = api;
// 兼容 `import compat from './compat.cjs'` 的默认导入形态
module.exports.default = api;

