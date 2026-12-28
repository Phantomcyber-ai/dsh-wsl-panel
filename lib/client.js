// DSH WSL Panel — client half of the persistent bundle.
//
// 壳内形态三件套（照 dsh-skill-manager / 官方 dsh-client-ui-cordis 的注册模式）：
//   1. sidebar.footer.action —— 侧栏底部「WSL」按钮（窄态图标 + 状态点）；
//   2. shell.overlay          —— 壳内面板（list 协议）：iframe 直连 WSL 内核 UI
//                                （这就是「壳里开的窗口」：真 Linux PTY 终端在内）；
//   3. settings.section       —— 设置页「WSL 托管」控制面板（启停/状态/日志/说明）。
// 全部动作经同源桥 POST /api/dsh-wsl-panel/call 到 host（桌面壳走 IPC bridge，
// 与 skill-manager 同通道）。
/** @type {any} */ (window).__ModuleLoader__.load({
  id: "dsh-wsl-panel",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var react = require("react");
    var h = react.createElement;
    var useEffect = react.useEffect;
    var useState = react.useState;
    var useSyncExternalStore = react.useSyncExternalStore;

    /* dsh-compat:client-helpers:begin generated from lib/client-helpers.js sha256=5147fe01c376ee91a18895f2470084fe7e4af6c2613e95f184009f5201d84bb7 — 请勿手改 */
/**
 * dsh-compat / lib/client-helpers.js — 客户端兼容片段（单一事实源）
 *
 * 这是**片段**，不是模块：`tools/vendor-local.mjs` 会把它原样内联进
 *   ① dsh-compat 自己的 lib/client.js（包在 __ModuleLoader__.load 注册里）
 *   ② 每个插件的 lib/client.js（插在 `dsh-compat:client-helpers` 标记之间）
 * 所以：**不要**在这里写 `import` / `export` / 顶层 await —— 浏览器按 classic script 执行。
 * 每个 combo 模块都有自己的函数作用域，同名函数在多份内联副本之间不冲突。
 *
 * 提供的降级链见 README「兼容矩阵」；一句话：新传输 (/api) → 老传输 (<channel>/body) → 裸 fetch，
 * 槽位主名 → 备选名 → 超时如实上报。
 */

function compatMakeRpcId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (e) { /* 退化 */ }
  return String(Date.now()) + '-' + String(Math.random()).slice(2);
}

function compatNote(plugin, surface, tier, detail) {
  try {
    if (typeof console !== 'undefined' && console.info) {
      console.info('[dsh-compat] ' + plugin + ' ' + surface + ' → ' + tier + (detail ? ' (' + detail + ')' : ''));
    }
  } catch (e) { /* 诊断不许抛 */ }
}

/**
 * 客户端 → 宿主调用，三级降级；记住赢家，后续直接命中（失败再退回全链）。
 *
 * @param {any} connection - 客户端 connection 服务（可为 null）
 * @param {{ plugin?: any, name?: any, channel?: any, path?: any, style?: any, base?: any, onTier?: any }} opts
 * @returns {Function} async call(method, args)
 */
function compatClientBridge(connection, opts) {
  var o = opts || {};
  var plugin = o.plugin || 'unknown-plugin';
  var name = String(o.name || '').replace(/^\//, '');
  var channel = o.channel || '/' + name;
  var path = o.path || (channel + '/body');
  var style = o.style || 'rpc';
  var base = o.base || '';
  var onTier = typeof o.onTier === 'function' ? o.onTier : function () {};
  var winner = null;

  function unwrap(res) {
    if (style !== 'json') return res;
    if (res && typeof res === 'object' && res.ok === true && Object.prototype.hasOwnProperty.call(res, 'value')) return res.value;
    return res;
  }

  function rpcCall(target, method, args) {
    if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
      return Promise.reject(new Error('connection.rpc.call unavailable'));
    }
    return Promise.resolve(connection.rpc.call(target, method, args));
  }

  var TIERS = [
    {
      id: 'connection.rpc.call(/api, ' + name + ')',
      run: function (method, args) {
        return rpcCall('/api', name, { method: method, args: args || {} }).then(unwrap);
      },
    },
    {
      id: 'connection.rpc.call(' + channel + ', body)',
      run: function (method, args) {
        return rpcCall(channel, 'body', { method: method, args: args || {} }).then(unwrap);
      },
    },
    {
      id: 'raw fetch ' + path,
      run: async function (method, args) {
        if (typeof fetch !== 'function') throw new Error('fetch unavailable');
        var urls = base ? [base + path] : [path];
        var lastError = null;
        for (var i = 0; i < urls.length; i++) {
          try {
            var response = await fetch(urls[i], {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ method: method, args: args || {} }),
            });
            var text = await response.text();
            if (!text) { lastError = new Error('empty response (HTTP ' + response.status + ')'); continue; }
            var parsed = JSON.parse(text);
            // 老前缀路由回的是官方信封 {type:'server-response',rpcId,result}，
            // 与 rpc.call 的返回口径对齐：只取 result。
            return parsed && parsed.result !== undefined ? parsed.result : parsed;
          } catch (err) { lastError = err; }
        }
        throw lastError || new Error('bridge unreachable');
      },
    },
  ];

  function order() {
    if (!winner) return TIERS;
    var hit = null;
    var rest = [];
    for (var i = 0; i < TIERS.length; i++) {
      if (TIERS[i].id === winner) hit = TIERS[i]; else rest.push(TIERS[i]);
    }
    return hit ? [hit].concat(rest) : TIERS;
  }

  return async function call(method, args) {
    var chain = order();
    var lastError = null;
    for (var i = 0; i < chain.length; i++) {
      try {
        var value = await chain[i].run(method, args);
        if (winner !== chain[i].id) {
          winner = chain[i].id;
          compatNote(plugin, 'client.transport', winner, 'method=' + String(method));
          onTier(winner);
        }
        return value;
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('dsh-compat: no usable client transport');
  };
}

/**
 * 槽位注册降级链：主名字 → 备选名字 → 超时如实上报（不误挂到错误位置）。
 *
 * @param {any} slots - ctx.slots
 * @param {{ plugin?: any, candidates?: any, timeoutMs?: any, options?: any, component?: any, onBound?: any }} plan
 * @returns {Function} dispose
 */
function compatRegisterSlotsSafe(slots, plan) {
  var p = plan || {};
  var plugin = p.plugin || 'unknown-plugin';
  var candidates = (p.candidates || []).filter(Boolean);
  var timeoutMs = p.timeoutMs === undefined ? 5000 : p.timeoutMs;
  var onBound = typeof p.onBound === 'function' ? p.onBound : function () {};
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    compatNote(plugin, 'client.slots', 'skipped', 'slots service unavailable');
    return function () {};
  }
  var bound = null;
  var timer = null;
  var disposed = false;

  // 按**下标**推进候选，不能用 candidates.indexOf(name)：候选名重复时 indexOf 永远命中第一个，
  // 失败会无限递归（栈溢出），且超时回落到同名备选也会原地打转。
  function attempt(name, index) {
    if (disposed || bound) return;
    try {
      slots.inject(name, function () {
        if (disposed || bound) return;
        try {
          var result = slots.register(
            p.options ? p.options(name) : { name: name },
            p.component ? p.component(name) : function () { return null; }
          );
          bound = name;
          if (timer) { clearTimeout(timer); timer = null; }
          compatNote(plugin, 'client.slots', name, candidates.length > 1 ? 'candidates=' + candidates.join(',') : 'primary');
          onBound(name, result);
        } catch (err) {
          compatNote(plugin, 'client.slots', name, 'register failed: ' + String((err && err.message) || err));
          var next = candidates[index + 1];
          if (next !== undefined) attempt(next, index + 1);
        }
      });
    } catch (err) {
      compatNote(plugin, 'client.slots', name, 'inject failed: ' + String((err && err.message) || err));
    }
  }

  attempt(candidates[0], 0);
  if (timeoutMs > 0) {
    timer = setTimeout(function () {
      if (bound) return;
      var next = candidates[1];
      if (next !== undefined) {
        compatNote(plugin, 'client.slots', candidates[0], 'not declared within ' + timeoutMs + 'ms, trying fallback');
        attempt(next, 1);
      } else {
        compatNote(plugin, 'client.slots', 'none', 'slot ' + JSON.stringify(candidates[0]) + ' never declared (' + timeoutMs + 'ms)');
      }
    }, timeoutMs);
  }

  return function () { disposed = true; if (timer) clearTimeout(timer); };
}

/** 幂等注入插件 CSS。 */
function compatInjectCssOnce(id, css, plugin) {
  try {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(id) + ']') !== null) return false;
    var tag = document.createElement('style');
    tag.dataset.plugin = plugin || id;
    tag.dataset.pluginCss = id;
    tag.textContent = css;
    document.head.appendChild(tag);
    return true;
  } catch (e) { return false; }
}

/**
 * 侧栏 footer 布局覆盖：2.0.13 起壳自带 `body [data-slot="sidebar.footer.action"]`
 * 竖排约束（专治插件抢布局）。这条用更高特异度 (0,1,2) 压回「换行横排」；
 * 壳没有该约束时它无害。两个插件都注同一条，任一被禁用布局仍成立。
 */
var COMPAT_FOOTER_LAYOUT_CSS = "body div[data-slot='sidebar.footer.action']{flex-direction:row !important;flex-wrap:wrap !important}";
/* dsh-compat:client-helpers:end */

        var CSS_ID = "dsh-wsl-panel/ui.css";
    var CSS =
      ".wslp-root{display:flex;flex-direction:column;gap:10px;min-width:0}" +
      ".wslp-toolbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}" +
      ".wslp-btn{font:inherit;cursor:pointer;border-radius:6px;padding:4px 10px;font-size:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);transition:background-color .13s,border-color .13s}" +
      ".wslp-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}" +
      ".wslp-btn:disabled{opacity:.5;cursor:default}" +
      ".wslp-btn-primary{border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-primary))}" +
      ".wslp-btn-danger{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:transparent}" +
      ".wslp-status{color:var(--dsw-alias-label-secondary);font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0}" +
      ".wslp-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:6px}" +
      ".wslp-name{color:var(--dsw-alias-label-primary);font-weight:600;font-size:13px}" +
      ".wslp-error{color:var(--dsw-alias-state-error-primary);font-size:12px;margin:0}" +
      ".wslp-log{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:6px 8px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0}" +
      // 进度条（0.3.3）：原地更新的瞬态，不进日志流（listr2 task.output / cli-progress 同款模型）
      ".wslp-progress{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:6px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);margin:0}" +
      ".wslp-progress-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".wslp-progress-track{height:4px;border-radius:2px;background:rgba(128,128,140,.18);margin-top:4px;overflow:hidden}" +
      ".wslp-progress-fill{height:100%;border-radius:2px;background:var(--dsw-alias-brand-primary,#5b8cff);transition:width .4s linear}" +
      ".wslp-badge{background:rgba(80,200,120,.12);color:#7ddb9c;border:1px solid rgba(80,200,120,.25);border-radius:999px;padding:0 6px;font-size:11px;white-space:nowrap}" +
      ".wslp-badge-off{background:rgba(160,160,170,.12);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 6px;font-size:11px;white-space:nowrap}" +
      ".wslp-badge-err{background:rgba(224,90,90,.14);color:#ef8f8f;border:1px solid rgba(224,90,90,.38);border-radius:999px;padding:0 6px;font-size:11px;white-space:nowrap}" +
      // 侧栏按钮（照 dsh-mnemon 记忆系统入口的风格：无边框、透明、32px、左对齐、图标+文字、窄态只留图标）
      // 侧栏按钮（照 dsh-mnemon 入口风格：无边框、透明、左对齐、图标+文字、窄态只留图标；
      // 宿主 footerActions 是 flex 容器且可能有居中继承——text-align 显式左对齐、dot 绝对定位贴右）
      ".wslp-sb-button{container-type:inline-size;display:inline-flex;align-items:center;gap:8px;width:calc(50% - 4px);min-width:0;height:32px;margin:2px 0;vertical-align:top;overflow:hidden;font:inherit;font-size:13px;text-align:left;cursor:pointer;border:none;background:0 0;color:var(--dsw-alias-label-secondary);border-radius:8px;padding:0 12px;white-space:nowrap;position:relative;transition:background-color .13s,color .13s}" +
      ".wslp-sb-button:hover{background:rgba(128,128,140,.12);color:var(--dsw-alias-label-primary)}" +
      ".wslp-sb-button:disabled{opacity:.5;cursor:default}" +
      ".wslp-sb-narrow{flex:0 0 auto;width:auto;padding:0 12px}" +
      ".wslp-sb-label{flex:0 1 auto;min-width:0;text-overflow:ellipsis;overflow:hidden;text-align:left}" +
      ".wslp-sb-label{display:none}" +
      "@container (min-width: 96px){.wslp-sb-label{display:inline}}" +
      // 2.0.13 桌包裹适配：官方壳把 footer.action 的 data-slot 锚点竖排
      //（flex-direction:column !important，body 前缀专治插件抢布局），WSL/token
      // 半宽按钮被各占一行且居中。用更高特异度 body div[data-slot=…]
      //（0,1,2 > 壳的 0,1,1）+ !important 改回换行横排，恢复「WSL/token 并列
      // 一行 + 市场整行」（2026-09-12 用户拍板布局；与 token 侧同款规则）。
      //（替换 2.0.7 时代的 [data-cordis-badge]{display:flex;width:100%}：
      //   2.0.13 市场启动器已改类名 .dshMarketLauncher 且原生整行，该属性
      //   选择器现误中官方 cordis 面板徽章、抹掉其原生 2px 出血。）
      COMPAT_FOOTER_LAYOUT_CSS +
      ".wslp-sb-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;line-height:0}" +
      ".wslp-dot{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.45;flex:none}" +
      ".wslp-dot-on{background:#4cd47c;opacity:1;box-shadow:0 0 4px rgba(76,212,124,.55)}" +
      ".wslp-dot-err{background:#ef8f8f;opacity:1}" +
      // 壳内面板（shell.overlay）
      // 壳内面板（shell.overlay）。⚠️ top 必须避开官方 Windows 自定义标题栏：
      // 官方壳 0.1.7-rc.2 preload 在 html 上注入 --dsh-windows-titlebar-height:40px，
      // 标题栏是 frame:before 伪元素（-webkit-app-region:drag，inset:0 0 auto）——面板
      // inset:0 会让标题/按钮顶进 drag 区：与官方菜单文字重叠 + 点击全被窗口拖拽吞掉
      // （2026-09-25 真机实证「面板最上面重叠、按钮失效」）。社区壳/web 无该变量 → 回落 0px。
      ".wslp-panel{position:fixed;inset:var(--dsh-windows-titlebar-height,0px) 0 0 0;z-index:40;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}" +
      ".wslp-panel-head{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:none}" +
      ".wslp-panel-title{font-size:13px;font-weight:600;flex:none}" +
      ".wslp-panel-url{font-size:11px;color:var(--dsw-alias-label-secondary);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".wslp-panel-frame{flex:1;min-height:0;border:0;width:100%;background:#fff}" +
      ".wslp-panel-head .wslp-btn{border:none;background:0 0;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:3px 8px}" +
      ".wslp-panel-head .wslp-btn:hover{background:rgba(128,128,140,.14);color:var(--dsw-alias-label-primary)}" +
      ".wslp-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;margin:0}";

    compatInjectCssOnce(CSS_ID, CSS, "dsh-wsl-panel");

    // ---- 桥（2.0.7 / 0.1.5-rc.1 起优先走官方 connection.rpc.call）----
    // 官方传输层（dsh-client-connection/lib/client.js createWebConnectionRpc）：
    //   connection.rpc.call('/dsh-wsl-panel', 'body', payload)
    //   → POST <base>/dsh-wsl-panel/body，信封 { type:'client-request', rpcId, method:'body', payload }
    //   与旧裸 fetch 同 URL 同信封，但 base 由官方 resolveBase() 决定（web 载体同源带
    //   鉴权 cookie；桌面壳载体进程内直派），绕开 isTrustedApiRequest 对跨源 fetch 的
    //   403 栅栏（裸 fetch 403 无 CORS 头 → 浏览器报 "Failed to fetch"）。
    // 旧裸 fetch 保留为兜底（connection 未注入时，如旧版 dsh）。
    // 官方 RPC 结果信封（0.1.5-rc.x）：{ ok:true, value:{…} } / { ok:false, error:{code,message,details} }。
    // 旧内核/旧路由直接返回 { ok:true, state } / { ok:false, error:"文本" }。这里统一摊平成下游
    // 沿用的扁平形态（res.ok / res.state / res.url / res.message / res.error），官方传输与裸 fetch
    // 两条路径共用。⚠️ 只认「ok===true 且带 value」才摊平，否则原样透传（旧内核零行为变更）。
    function normalizeRpcResult(res) {
      if (res && typeof res === "object" && res.ok === true && res.value && typeof res.value === "object") {
        var flat = {};
        for (var k in res.value) flat[k] = res.value[k];
        flat.ok = true;
        return flat;
      }
      if (res && typeof res === "object" && res.ok === false && res.error && typeof res.error === "object") {
        // 失败信封：把 {code,message,details} 摊成一句可直接展示的话（旧形态就是字符串）
        // P1：code/retryable/hint 一并摊平——UI 据此决定「重试」还是「给一条命令」
        var det = (res.error.details && typeof res.error.details === "object") ? res.error.details : {};
        return {
          ok: false,
          error: res.error.message || res.error.code || "未知错误",
          code: res.error.code || null,
          retryable: !!det.retryable,
          hint: det.hint || null,
        };
      }
      return res;
    }
    var clientConnection = null;
    var BASE = "http://127.0.0.1:43120";
    // 传输由兼容层选档：① rpc.call('/api','dsh-wsl-panel') 新接口（宿主 fetch.register 挂的 exact 路由）
    //                    ② rpc.call('/dsh-wsl-panel','body') 老接口（前缀 RPC 通道）
    //                    ③ 裸 fetch('/dsh-wsl-panel/body') legacy
    // 每级失败自动试下一级，成功后记住赢家；档位切换打一条 compat 日志。
    var bridge = null;
    async function bridgeCall(method, args) {
      if (!bridge) {
        bridge = compatClientBridge(clientConnection, {
          plugin: "dsh-wsl-panel",
          name: "dsh-wsl-panel",
          channel: "/dsh-wsl-panel",
          path: "/dsh-wsl-panel/body",
          base: BASE,
        });
      }
      return normalizeRpcResult(await bridge(method, args));
    }

    // ---- 共享状态（module 级 store + useSyncExternalStore）----
    var store = { url: null, running: false, error: null, busy: false, version: null, log: [], stage: null, stageLabel: null, sinceMs: 0, lastError: null, lastSync: null, failHint: null, progress: null };
    var listeners = new Set();
    function emit() { for (var fn of listeners) fn(); }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
    function getSnapshot() { return store; }
    // ⚠️ useSyncExternalStore 用 Object.is(prev, next) 判断快照是否变化：
    //    原地改 store 再 emit 不会触发 React 重渲染（v0.3.0 的日志停在同步结束才刷新就是这个 bug）。
    //    所有更新必须换成新对象引用（updateStore({patch})），不要直接改 store.xxx。
    function updateStore(patch) {
      store = Object.assign({}, store, patch);
      emit();
    }

    async function refreshStatus() {
      var patch = null;
      try {
        var res = await bridgeCall("status", {});
        if (res && res.ok && res.state) {
          // P0：直接读状态机，不再靠布尔拼"现在在干什么"
          var m = res.state.machine || {};
          patch = {
            url: res.state.url,
            running: !!res.state.running,
            error: res.state.error || null,
            version: res.state.agentVersion || null,
            log: (res.state.log || []).slice(-40),
            stage: m.stage || null,
            stageLabel: m.stageLabel || null,
            sinceMs: m.sinceMs || 0,
            lastError: m.lastError || null,
            lastSync: res.state.lastSync || null,
            progress: res.state.progress || null,
          };
        }
      } catch (e) { patch = { error: String(e && e.message || e) }; }
      if (patch) updateStore(patch);
    }

    async function startPanel() {
      updateStore({ busy: true, error: null, failHint: null });
      try {
        var res = await bridgeCall("start", {});
        if (res && res.ok) updateStore({ url: res.url, running: true, error: null });
        else {
          updateStore({
            error: (res && res.error) || "启动失败",
            failHint: (res && res.hint) || null,
            failRetryable: !!(res && res.retryable),
          });
        }
      } catch (e) { updateStore({ error: String(e && e.message || e) }); }
      updateStore({ busy: false });
      await refreshStatus();
    }

    async function stopPanel() {
      updateStore({ busy: true });
      try { await bridgeCall("stop", {}); }
      catch (e) { updateStore({ error: String(e && e.message || e) }); }
      updateStore({ busy: false, url: null, running: false });
      await refreshStatus();
    }

    // ---- ① 侧栏按钮 ----
    function WslButton(props) {
      var s = useSyncExternalStore(subscribe, getSnapshot);
      var wide = props && props.wide;
      var label = wide ? (s.running ? "WSL 内核" : "WSL") : "WSL";
      var onClick = async function () {
        if (s.busy) return;
        if (s.running && s.url) { openPanel(); return; }
        if (s.running) { await startPanel(); return; }
        await startPanel();
        if (store.url) openPanel();
      };
      return h(
        "button",
        {
          className: "wslp-sb-button" + (wide ? "" : " wslp-sb-narrow"),
          style: { display: "inline-flex", width: "calc(50% - 4px)", height: "32px", margin: "2px 0", verticalAlign: "top", overflow: "hidden", minWidth: "0" },
          title: s.running ? "WSL 内核运行中：" + (s.url || "") + "（点击打开面板）" : (s.error ? "上次失败: " + s.error + "（点击重试）" : "启动 WSL 内核并打开壳内面板"),
          onClick: onClick,
          disabled: s.busy,
        },
        h("span", { className: "wslp-sb-icon" },
          h("svg", { viewBox: "0 0 16 16", width: "18", height: "18", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
            h("path", { d: "M2.5 5.5h4" }),
            h("path", { d: "M2.5 8.5h2.4" }),
            h("path", { d: "M8.4 5.5l2.5 2.3L8.4 9.6" }),
            h("path", { d: "M11.4 10.6h2" })
          )),
        h("span", { className: "wslp-sb-label" }, label),
        h("span", { className: "wslp-dot" + (s.error ? " wslp-dot-err" : s.running ? " wslp-dot-on" : "") }),
        s.busy ? h("span", { className: "wslp-sb-label" }, "…") : null
      );
    }

    // ---- ② 壳内面板（shell.overlay list）----
    var panelOpen = false;
    var panelListeners = new Set();
    function subscribePanel(fn) { panelListeners.add(fn); return function () { panelListeners.delete(fn); }; }
    function getPanelSnapshot() { return panelOpen; }
    function openPanel() { panelOpen = true; for (var fn of panelListeners) fn(); }
    function closePanel() { panelOpen = false; for (var fn of panelListeners) fn(); }

    function WslPanel(props) {
      var open = useSyncExternalStore(subscribePanel, getPanelSnapshot);
      var s = useSyncExternalStore(subscribe, getSnapshot);
      var frameUrl = (s.url || "").replace(/\/$/, "");
      if (!open || !frameUrl) return null;
      return h(
        "div",
        { className: "wslp-panel" },
        h(
          "div",
          { className: "wslp-panel-head" },
          h("span", { className: "wslp-panel-title" }, "WSL 内核"),
          h("span", { className: "wslp-panel-url" }, frameUrl),
          h(
            "a",
            { className: "wslp-btn", href: frameUrl, target: "_blank", rel: "noreferrer" },
            "外部浏览器"
          ),
          h("button", { className: "wslp-btn", onClick: function () { var f = panelFrame; if (f) { try { f.contentWindow.location.reload(); } catch (e) {} } }, disabled: s.busy }, "刷新"),
          h("button", { className: "wslp-btn", onClick: stopPanel, disabled: s.busy }, "停止"),
          h("button", { className: "wslp-btn", onClick: closePanel }, "关闭"),
          h("span", { className: "wslp-badge" + (s.error ? " wslp-badge-err" : s.running ? "" : " wslp-badge-off") }, s.running ? "运行中" : s.error ? "错误" : "已停止")
        ),
        h("iframe", { className: "wslp-panel-frame", src: frameUrl, ref: function (el) { panelFrame = el; } })
      );
    }
    var panelFrame = null;

    // ---- ③ 设置页面板 ----
    // 进度行（0.3.3，原地更新）：label + done/total(可选) + MB(可选) + 已用时；有 total 才画进度条。
    // 进度不进日志流——日志只留开始/完成事件与步骤，40 行窗口不再被进度刷掉。
    function fmtDur(ms) {
      var s = Math.max(0, Math.round((ms || 0) / 1000));
      if (s < 60) return s + "s";
      return Math.floor(s / 60) + "m" + ("0" + (s % 60)).slice(-2) + "s";
    }
    function WslProgress(props) {
      var p = props && props.p;
      if (!p) return null;
      var pct = p.total ? Math.min(100, Math.round(((p.done || 0) / p.total) * 100)) : null;
      var parts = ["⏳ " + (p.label || "同步进行中")];
      if (pct != null) parts.push((p.done || 0) + "/" + p.total + "（" + pct + "%）");
      else if (p.done != null) parts.push((p.done || 0) + " 个文件");
      if (p.bytes != null) parts.push((p.bytes / 1048576).toFixed(1) + "MB");
      if (p.elapsedMs) parts.push("已用时 " + fmtDur(p.elapsedMs));
      return h("div", { className: "wslp-progress" },
        h("div", { className: "wslp-progress-label" }, parts.join(" · ")),
        pct != null ? h("div", { className: "wslp-progress-track" },
          h("div", { className: "wslp-progress-fill", style: { width: pct + "%" } })) : null
      );
    }
    function WslPage(props) {
      var s = useSyncExternalStore(subscribe, getSnapshot);
      var [syncMsg, setSyncMsg] = useState(null);
      var [syncing, setSyncing] = useState(false);
      // v0.3.1：2s 轮询（原 5s）+ store 不可变更新 → 同步/清理期间日志与计时能持续刷新
      useEffect(function () { refreshStatus(); var t = setInterval(refreshStatus, 2000); return function () { clearInterval(t); }; }, []);
      var syncModelsFn = async function () {
        setSyncing(true); setSyncMsg(null);
        try {
          var res = await bridgeCall("sync-models", {});
          setSyncMsg(res && res.ok ? { ok: true, text: res.message } : { ok: false, text: (res && res.error) || "同步失败" });
        } catch (e) {
          setSyncMsg({ ok: false, text: String(e && e.message || e) });
        }
        setSyncing(false);
      };
      var syncKernelFn = async function () {
        setSyncing(true); setSyncMsg(null);
        try {
          var res = await bridgeCall("sync-kernel", {});
          setSyncMsg(res && res.ok ? { ok: true, text: res.message } : { ok: false, text: ((res && res.error) || "内核同步失败") + ((res && res.hint) ? "（" + res.hint + "）" : "") });
        } catch (e) {
          setSyncMsg({ ok: false, text: String(e && e.message || e) });
        }
        setSyncing(false);
      };
      // P1：一键诊断包（版本三元组/状态机/账本摘要/WSL 探针/日志；不含密钥）
      var diagFn = async function () {
        setSyncing(true); setSyncMsg(null);
        try {
          var res = await bridgeCall("diag-bundle", {});
          setSyncMsg(res && res.ok ? { ok: true, text: "诊断包已生成: " + (res.path || res.dir || "") } : { ok: false, text: (res && res.error) || "诊断包生成失败" });
        } catch (e) {
          setSyncMsg({ ok: false, text: String(e && e.message || e) });
        }
        setSyncing(false);
      };
      return h(
        "div",
        { className: "wslp-root" },
        h(
          "div",
          { className: "wslp-toolbar" },
          h("button", { className: "wslp-btn wslp-btn-primary", onClick: startPanel, disabled: s.busy }, s.running ? "重启" : "启动"),
          h("button", { className: "wslp-btn wslp-btn-danger", onClick: stopPanel, disabled: s.busy || !s.running }, "停止"),
          h("button", { className: "wslp-btn", onClick: refreshStatus, disabled: s.busy }, "刷新状态"),
          h("span", { className: "wslp-badge" + (s.error ? " wslp-badge-err" : s.running ? "" : " wslp-badge-off") }, s.running ? ("运行中 · " + (s.url || "")) : s.error ? "错误" : "已停止"),
          s.version ? h("span", { className: "wslp-badge" }, "agent " + s.version) : null
        ),
        s.stage ? h("p", { className: "wslp-status", style: { color: "#9aa0b4", fontSize: "12px", margin: "2px 0 6px" } },
          "阶段: " + (s.stageLabel || s.stage)
          + (s.sinceMs ? "（" + Math.round(s.sinceMs / 1000) + "s）" : "")
          + (s.lastError ? " · 上次失败 [" + s.lastError.code + "]" + (s.lastError.retryable ? " 可重试" : " 不可重试") : "")
          + (s.lastSync ? " · 上次同步 " + s.lastSync.mode + " " + s.lastSync.version : "")
        ) : null,
        s.error ? h("p", { className: "wslp-error" }, s.error) : null,
        s.failHint ? h("p", { className: "wslp-hint" }, "排查方向: " + s.failHint) : null,
        h(
          "div",
          { className: "wslp-card" },
          h("p", { className: "wslp-name" }, "WSL 托管（极简模式验证）"),
          h("div", { className: "wslp-toolbar" }, [
            s.url
              ? h("button", { className: "wslp-btn", onClick: function () { openPanel(); } }, "壳内打开面板")
              : null,
            h("button", { className: "wslp-btn", onClick: syncKernelFn, disabled: syncing }, syncing ? "同步中…" : "内核同步"),
            h("button", { className: "wslp-btn", onClick: syncModelsFn, disabled: syncing }, syncing ? "同步中…" : "同步模型 API"),
            h("button", { className: "wslp-btn", onClick: diagFn, disabled: syncing }, "诊断包"),
            (s.lastError && s.lastError.retryable && !s.running)
              ? h("button", { className: "wslp-btn", onClick: startPanel, disabled: s.busy }, "重试启动")
              : null,
          ]),
          syncMsg
            ? h("p", { className: syncMsg.ok ? "wslp-status" : "wslp-error", style: syncMsg.ok ? { color: "#7ddb9c" } : null }, syncMsg.text)
            : null,
          h(
            "p",
            { className: "wslp-hint" },
            "内核运行在 WSL（Debian）内：终端是真实 Linux PTY，不经过 Windows ConPTY×受限令牌；" +
            "WSL 侧自带官方内置「极简模式」预设，新会话直接可选。首次启动自动安装 @deepseek-ai/dsh（2–30 分钟，已装秒过）。" +
            "「内核同步」把 Windows 桌面包自带的内核（resources/app*/node_modules，桌面即权威构建产物）增量同步进 WSL——rc 内核未发布到 npm，" +
            "桌面即权威构建产物：staging 装 linux native → 整树拷入（每 2s 报进度）→ 校验 → 原子切换。" +
            "校验通过后自动清理旧版本备份（C 盘旧内核镜像/work 旧账本 + WSL agent-prev），只保留当前版本；需要旧版本时重新用对应桌面安装包同步生成。" +
            "「同步模型 API」把 Windows 侧的 llm-pi-ai 模型配置与凭据复制进 WSL 内核（重启内核生效）。" +
            "停止=pid 文件 kill，绝不 wsl --terminate。断链提示：WSL 内核里 skillshare/Mnemon/Edge CDP 等 Windows 生态不可用。"
          )
        ),
        h(WslProgress, { p: s.progress }),
        h("pre", { className: "wslp-log" }, (s.log.length ? s.log.join("\n") : "（暂无日志）"))
      );
    }

    // ---- 注册 ----
    var inject = ["slots", "connection"];

    function apply(ctx) {
      // client 侧 connection（官方传输层载体，见 bridgeCall 注释）
      clientConnection = ctx.connection || null;
      // 布局探针：采集按钮与页脚容器的真实几何信息回传 host 诊断文件
      setTimeout(function () {
        try {
          var btn = /** @type {HTMLElement|null} */ (document.querySelector(".wslp-sb-button"));
          var cs = btn ? getComputedStyle(btn) : null;
          var chain = [];
          var node = btn;
          for (var d = 0; node && d < 6; d++) {
            chain.push({ tag: node.tagName, cls: String(node.className || "").slice(0, 80), w: node.offsetWidth, h: node.offsetHeight });
            node = node.parentElement;
          }
          var cssTags = [];
          var all = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("style[data-plugin-css]"));
          for (var i2 = 0; i2 < all.length; i2++) cssTags.push({ id: all[i2].dataset.pluginCss, len: all[i2].textContent.length, hasInline: all[i2].textContent.indexOf("inline-flex") >= 0 });
          var own = document.querySelector('style[data-plugin-css="dsh-wsl-panel/ui.css"]');
          bridgeCall("diag", {
            found: !!btn,
            cssTags: cssTags,
            ownTag: own ? { len: own.textContent.length, hasInlineFlex: own.textContent.indexOf("inline-flex") >= 0, hasContainer: own.textContent.indexOf("container-type") >= 0 } : null,
            ownCssIdUsed: CSS_ID,
            rect: btn ? { w: btn.offsetWidth, h: btn.offsetHeight } : null,
            style: cs ? { display: cs.display, width: cs.width, position: cs.position } : null,
            chain: chain,
            dpr: (typeof devicePixelRatio !== "undefined") ? devicePixelRatio : null,
            innerWidth: (typeof innerWidth !== "undefined") ? innerWidth : null
          });
        } catch (e) {}
      }, 4000);
      // 槽位注册走兼容层：主名 → 备选名 → 超时如实上报（壳改名不会静默消失，也不误挂位置）
      compatRegisterSlotsSafe(ctx.slots, {
        plugin: "dsh-wsl-panel",
        candidates: ["sidebar.footer.action"],
        options: function (name) { return { name: name, id: "wsl-panel-button", order: -10 }; },
        component: function () { return WslButton; },
      });
      compatRegisterSlotsSafe(ctx.slots, {
        plugin: "dsh-wsl-panel",
        candidates: ["shell.overlay"],
        options: function (name) { return { name: name, id: "wsl-panel-view" }; },
        component: function () { return WslPanel; },
      });
      compatRegisterSlotsSafe(ctx.slots, {
        plugin: "dsh-wsl-panel",
        candidates: ["settings.section"],
        options: function (name) { return { name: name, id: "dsh-wsl-panel", order: 66, label: "WSL 托管" }; },
        component: function () { return WslPage; },
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});