// dsh-wsl-panel —— 结构化日志（P1 工程化）
//
// 为什么需要：旧实现只有内存环形数组（80 行），壳重启即失，出问题时用户能给的只有截图。
// 这里把同样的行同时落到 NDJSON：`~/.dsh-wsl-panel/logs/panel-YYYY-MM-DD.ndjson`，
// 诊断包直接打包它，日志可被 grep/jq 处理。
//
// 设计取舍：
//   · **同步 append**（日志量极小，崩溃前最后一行必须在盘上；异步流会丢尾部）；
//   · **按天分文件 + 保留 N 天**（默认 7），不做轮转压缩；
//   · 单行失败**绝不影响业务**（try/catch 吞掉，日志不能成为故障源）；
//   · 目录/时钟可注入 ⇒ 单测在临时目录里跑。

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_KEEP_DAYS = 7;

function defaultDir() {
  return path.join(os.homedir(), '.dsh-wsl-panel', 'logs');
}

function dayStamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

class NdjsonLogger {
  /**
   * @param {{dir?:string, keepDays?:number, now?:()=>number, maxBytes?:number}} [opts]
   */
  constructor(opts = {}) {
    this.dir = opts.dir || defaultDir();
    this.keepDays = Number(opts.keepDays) > 0 ? Number(opts.keepDays) : DEFAULT_KEEP_DAYS;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 20 * 1024 * 1024;
    this.failed = false;
    this.rotate();
  }

  file(ts) {
    return path.join(this.dir, 'panel-' + dayStamp(ts == null ? this.now() : ts) + '.ndjson');
  }

  /** 删掉超过 keepDays 的日文件（启动时一次，失败静默）。 */
  rotate() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const cutoff = this.now() - this.keepDays * 24 * 3600 * 1000;
      for (const name of fs.readdirSync(this.dir)) {
        const m = /^panel-(\d{4})-(\d{2})-(\d{2})\.ndjson$/.exec(name);
        if (!m) continue;
        const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        if (t < cutoff) {
          try { fs.unlinkSync(path.join(this.dir, name)); } catch { /* 被占用就留着 */ }
        }
      }
    } catch { /* 目录不可写：日志降级为内存态，不影响业务 */ }
  }

  /**
   * 写一行。
   * @param {string} tag 事件标签（panel/preflight/sync/rpc/…）
   * @param {string|object} msg 文本或结构化对象
   * @param {object} [extra] 附加字段（合并进行）
   */
  line(tag, msg, extra) {
    if (this.failed) return;
    const ts = this.now();
    const row = Object.assign(
      { ts: new Date(ts).toISOString(), tag: String(tag || 'panel') },
      typeof msg === 'object' && msg !== null ? msg : { msg: String(msg == null ? '' : msg) },
      extra && typeof extra === 'object' ? extra : {},
    );
    try {
      const file = this.file(ts);
      fs.appendFileSync(file, JSON.stringify(row) + '\n');
      try {
        if (fs.statSync(file).size > this.maxBytes) this.failed = false; // 不主动截断，交给 rotate
      } catch { /* ignore */ }
    } catch {
      this.failed = true; // 只降级一次，避免每行都付出异常开销
    }
  }

  /** 读最后 n 行（诊断包/UI 尾部）。文件不存在返回 []。 */
  tail(n = 200, ts) {
    const lim = Number(n) > 0 ? Number(n) : 200;
    try {
      const text = fs.readFileSync(this.file(ts), 'utf8');
      const lines = text.split('\n').filter(Boolean);
      return lines.slice(-lim);
    } catch {
      return [];
    }
  }

  /** 最近若干天的文件（诊断包打包用，新→旧）。 */
  files() {
    try {
      return fs.readdirSync(this.dir)
        .filter((n) => /^panel-\d{4}-\d{2}-\d{2}\.ndjson$/.test(n))
        .sort()
        .reverse()
        .map((n) => path.join(this.dir, n));
    } catch {
      return [];
    }
  }
}

module.exports = { NdjsonLogger, defaultDir, dayStamp, DEFAULT_KEEP_DAYS };
