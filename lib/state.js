// dsh-wsl-panel —— 显式状态机（P0 工程化）
//
// 为什么需要：旧实现把运行态摊成 `state = { running, url, error, agentVersion, … }`
// 一堆扁平布尔，UI 只能靠组合推断"现在到底在干什么"，同步/启动并发时还会自相矛盾。
// 这里改成**单一 stage + 迁移历史 + 计时**，三处受益：
//   ① status RPC 直接给出 stage/sinceMs/lastError（UI 不再猜）
//   ② 日志与诊断包有了统一的时间线
//   ③ 非法迁移不再"静默发生"——记一条 invalid 事件（不抛错，避免把 UI 弄崩）
//
// 纯内存、无 IO、时钟可注入 ⇒ 单测不需要 WSL/Electron。

'use strict';

const STAGES = ['idle', 'preflight', 'syncing', 'starting', 'ready', 'stopping', 'failed'];

/** 许可迁移表（宽松：只把真正荒谬的迁移记成 invalid，不做硬拒绝）。 */
const ALLOWED = {
  idle: ['preflight', 'starting', 'syncing', 'stopping', 'failed', 'idle'],
  preflight: ['syncing', 'starting', 'failed', 'idle', 'stopping'],
  syncing: ['syncing', 'starting', 'failed', 'idle', 'stopping'],
  starting: ['ready', 'failed', 'idle', 'stopping'],
  ready: ['stopping', 'starting', 'syncing', 'failed'],
  stopping: ['idle', 'failed', 'starting'],
  failed: ['preflight', 'syncing', 'starting', 'idle', 'stopping'],
};

/** stage → 中文短标签（UI/日志共用，避免两处各写一套） */
const LABELS = {
  idle: '空闲',
  preflight: '前置检查',
  syncing: '同步内核',
  starting: '启动内核',
  ready: '运行中',
  stopping: '停止中',
  failed: '失败',
};

class PanelState {
  /**
   * @param {{now?:()=>number, historyMax?:number}} [opts] now 可注入（单测用假时钟）
   */
  constructor(opts = {}) {
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.historyMax = Number(opts.historyMax) > 0 ? Number(opts.historyMax) : 30;
    this.timings = {}; // stage → 最近一次进入该 stage 的毫秒时间戳
    this.durations = {}; // stage → 最近一次在该 stage 停留的毫秒数
    this.stage = 'idle';
    this.enteredAt = this.now();
    this.reason = null;
    this.lastError = null;
    this.history = [{ stage: 'idle', at: new Date(this.enteredAt).toISOString(), reason: 'init' }];
    this.invalid = [];
  }

  /** 进入 stage；返回是否合法迁移（不合法也会进入，但会记一条 invalid）。 */
  enter(stage, reason) {
    if (!STAGES.includes(stage)) throw new TypeError('unknown stage: ' + stage);
    const from = this.stage;
    const at = this.now();
    const ok = from === stage || (ALLOWED[from] || []).includes(stage);
    if (!ok) {
      this.invalid.push({ from, to: stage, at: new Date(at).toISOString(), reason: reason == null ? null : String(reason) });
      if (this.invalid.length > 10) this.invalid.shift();
    }
    if (from !== stage) {
      this.durations[from] = at - this.enteredAt;
      this.timings[stage] = at;
      this.stage = stage;
      this.enteredAt = at;
    }
    this.reason = reason == null ? null : String(reason);
    this.history.push({
      stage,
      at: new Date(at).toISOString(),
      from,
      reason: this.reason,
      invalid: !ok,
    });
    if (this.history.length > this.historyMax) this.history.splice(0, this.history.length - this.historyMax);
    return ok;
  }

  /** 记失败：进入 failed 并保留归一化后的错误（由 errors.classifyError 产出）。 */
  fail(classified) {
    this.lastError = classified && typeof classified === 'object'
      ? { code: classified.code, message: classified.message, retryable: !!classified.retryable, at: new Date(this.now()).toISOString() }
      : null;
    this.enter('failed', classified && classified.code ? classified.code : 'failed');
  }

  clearError() {
    this.lastError = null;
  }

  /** UI/诊断包共用快照。 */
  snapshot() {
    return {
      stage: this.stage,
      stageLabel: LABELS[this.stage] || this.stage,
      enteredAt: new Date(this.enteredAt).toISOString(),
      sinceMs: this.now() - this.enteredAt,
      reason: this.reason,
      lastError: this.lastError,
      durations: Object.assign({}, this.durations),
      history: this.history.slice(-10),
      invalid: this.invalid.slice(-3),
    };
  }
}

module.exports = { STAGES, ALLOWED, LABELS, PanelState };
