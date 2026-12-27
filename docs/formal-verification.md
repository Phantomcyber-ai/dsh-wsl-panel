# 形式化验证报告：dsh-wsl-panel 0.3.1（2026-12-23）

- 对象：`lib/state.js`、`lib/locks.js`、`lib/kernel-manifest.js`、`lib/errors.js`、`lib/wsl-preflight.js`、`lib/sync-plan.js`、`lib/diag-bundle.js`、`lib/plog.js`、`lib/sync-models.js`、`lib/index.js` 中的纯判断/状态机；`proofs/*.rs`；`test/formal-exhaustive.mjs`
- 工具：Verus `0.2026.12.20.7c69201`（`verus`，toolchain `1.100.1-x86_64-pc-windows-msvc`，单文件验证）+ Node `v22.23.4` 有界穷举
- 结论：**Verus 4 个文件 69 项验证 0 错**（无限域归纳定理，整数/状态机抽象）；**有界穷举 20,871 项不变量检查全过**（直接调用真实 JS 导出函数）；**验证驱动发现并修掉 1 个真实缺陷**（§4）；原有 85 项契约测试与 `test/smoke.mjs` 全回归通过。

## 1. 分工：哪部分「证明」、哪部分「检」

| 层次 | 手段 | 覆盖 | 强度 |
|---|---|---|---|
| 状态机迁移 / 锁陈旧判定 / 账本 diff 分区 / 同步模式决策 / GC 保留当前版本 | Verus 归纳证明（`proofs/state.rs`, `locks.rs`, `sync.rs`） | 任意整数/布尔/序列输入（无限域） | 定理成立（模型语义） |
| 脱敏不泄露 / 行缓冲有界 / RPC 信封互斥 / 人话化幂等 | Verus 证明（`proofs/safety.rs`） | 任意深度/输入序列 | 定理成立（模型语义） |
| 实际 JS 实现的行为性质 | 有界穷举（`test/formal-exhaustive.mjs`，20,871 项） | 系统枚举的迁移表 × 锁组合 × 清单子集 × 脚本形态 × 流式切块 × GC 版本矩阵，直接调用真实导出函数 | 该域内无反例，与实现绑定 |
| WSL/Electron 真机、bash/sh 执行语义、sha256 抗碰撞、vendored 原件、并发真竞争 | 未证明，**待真机核实** | 见 §6 局限 | — |

「无穷域证明」与「实现绑定」是两件事：Verus 证的是与 JS 逐行同构的整数/状态机抽象（每份 proof 注释标明镜像的 JS 函数与条件顺序）；JS 实现由有界穷举验证，两者合起来才构成可信链。

## 2. Verus 定理清单

### `proofs/state.rs`（13 verified, 0 errors）— `PanelState` 显式状态机
- 7 个 stage 编码为 `0..6`，`allowed` 与 `ALLOWED` 表逐项一致，`ok_transition = from==to || allowed`。
- `self_transition_ok` / `idle_accepts_all` / `fail_never_invalid` / `ready_only_from_starting_or_idle` / `failed_cannot_enter_ready`。
- `history_len_bounded` / `invalid_len_bounded`：任意有限迁移序列下 history ≤ `historyMax`、invalid ≤ 10（归纳不变量，镜像 `splice(0, len - max)`）。
- `self_transition_preserves_entered_at` / `change_transition_updates_entered_at`：自迁移不改计时，跨阶段才记 `durations[from]`。

### `proofs/locks.rs`（12 verified, 0 errors）— 跨进程文件锁
- `is_stale` 精确镜像 `isStale()` 的分支顺序：`unreadable` → `foreign-host`（仅超 TTL）→ `dead-pid` → `ttl-expired`。
- `stale_when_unreadable` / `stale_when_dead_pid` / `stale_when_ttl_expired` / `fresh_when_alive_and_recent` / `foreign_host_protected_before_ttl` / `stale_monotone_in_now`。
- `token_guard_blocks` / `token_guard_allows` / `release_requires_existing_lock`：镜像 `release()` 的 token 校验，防止误删接管者的新锁。
- `acquire_outcome_bounded` / `live_holder_never_stolen` / `takeover_requires_second_wx`：`acquire()` 最多 2 次 `wx`，陈旧接管必须赢第二次原子创建。

### `proofs/sync.rs`（20 verified, 0 errors）— 账本 / 同步决策 / GC
- `cls` 精确镜像 `kernel-manifest.diff()` 的 Map 分支；`cls_of_b` / `cls_of_a` / `cls_added_removed` / `cls_changed_same` 证明每个 rel 恰属一类且互斥。
- `digest_swap_invariant`：任意相邻条目交换不改变摘要（`entry_hash` 加法抽象，镜像 `digestOf` 对排序流的顺序无关性）。
- `mode_of` 镜像 `syncKernelLocked()` 的 skip/delta/full 判据（`ratio < 0.4` 精确写成 `5*changed < 2*max(1,fileCount)`）：`skip_implies_all_checks` / `delta_implies_ratio` / `bad_deps_force_full` / `version_mismatch_forces_full` / `ratio_strict_boundary`（恰 40% 不进 delta）。
- `gc_keeps_current` / `work_gc_keeps_current`：GC 永不删当前版本镜像及当前版本 `manifest-*` / `delta-*`；`cleanup_requires_digest_match`：digest 比对一致后才允许清理。

### `proofs/safety.rs`（24 verified, 0 errors）— 脱敏 / 行缓冲 / RPC 信封
- `redact_one_never_emits_raw` / `redact_depth_cap` / `redact_scalar_replaced` / `redact_object_keeps_keys` / `redact_children_safe`：原始标量（编码 ≥100）永不出现在输出中，深度 >4 恒为省略号。
- `count_nl_append` / `tail_after_nl_free` / `push_properties` / `flush_properties` / `push_empty_chunk`：完整行缓冲不丢不重、flush 幂等且最多补一行尾部残行。
- `envelope_disjoint` / `access_denied_not_retryable`：成功与失败信封互斥、失败 error 为记录、`WSL_ACCESS_DENIED` 恒不可重试。
- `decorate_idempotent` / `decorate_marked_verbatim` / `decorate_fresh`：人话化幂等（正是 §4 缺陷对应的定理）。

## 3. 有界穷举（`test/formal-exhaustive.mjs`，20,871 项，0 失败）

| 章节 | 覆盖 |
|---|---|
| state | `STAGES` 全 7×7=49 迁移逐条对独立 oracle（含 invalid 记录与自迁移计时）+ 64 条伪随机 40 步序列（history/invalid 上界、snapshot 字段） |
| locks | `isStale` 6 种锁信息 × 5 个时钟 × 2 个 TTL 全表 + 真实 `acquire/release` 竞争、陈旧接管、异宿主保护、token 守卫、7 种恶意 name 消毒 |
| manifest | `M.diff` 16×16×3=768 组清单子集与内容变化的四分区守恒 + 独立 Map oracle + `M.digestOf` 4! 排列 + `M.walk` 排序与 digest 往返 + `reusable` 全分支 + `EXCLUDES`/`SLIM_CMDS` 对齐 |
| sync-plan | `shq` 7 组注入样本 bash 单引号解析往返 + 3×2×2 组 full/delta/cleanup 脚本形态（必备/禁用项、`rm -f` 先于 `cp -p`、绝不删 `$D/agent`、base64 native 校验）+ 2⁴×7=112 组模式决策与浮点/整数 ratio 边界比对 |
| errors & preflight | 14 个错误码的 hint/重试性/信封形状 + 节点错误码映射 + 8 组 WSL 错误文本的 `classifyWslFailure`/`decorateMessage`/`decorateError` 幂等 |
| diag & sync-models | `redactShape` 深层嵌套与数组截断不泄密 + `yamlTopKeys` 只取键名 + `extractTopBlock`/`mergeTopBlock` 4 组目标块往返 |
| plog & 行缓冲 | 日志写入/tail/按天轮转 + 通过 `runWslAsync` 注入假 child 对 2,701 种三分块切法逐字符核对跨 chunk 行守恒 + 边界字符 + `formatSyncProgress`/`pickFsType`/`formatDuration` |
| gc & RPC | `gcKernelMirror` 真实调用 4 个当前版本 × 4 版本目录/work 账本矩阵 + `okResult`/`errorResult` 信封形状 |

## 4. 验证驱动的修复（1 处真缺陷）

| # | 由谁发现 | 缺陷 | 修复 |
|---|---|---|---|
| 1 | `proofs/safety.rs` 幂等定理 ↔ 真实 `decorateMessage` 对照（穷举 `preflight/decorate-idempotent`） | `wsl-preflight.decorateMessage` 只把访问被拒标记 `［WSL 访问被拒］` 当幂等标记；服务级错误走 `［WSL 服务错误］`，二次调用会重复套壳。RPC recover（`lib/index.js:1238-1241`）与 `errors.classifyError` 都会调用它，导致服务级错误信封出现嵌套人话文案 | `lib/wsl-preflight.js` 新增 `SERVICE_MARK = '［WSL 服务错误］'` 并导出；`decorateMessage` 同时识别两个标记，命中即原样返回。**不动原有文案与访问被拒标记语义** |

**负向对照**：从 `HEAD` 取出旧 `lib/wsl-preflight.js` 单独跑同一输入 `'错误代码： Wsl/Service/Mount/HRESULT 0x80070005'` → `decorateMessage` 一次 203 字符、二次 474 字符（不幂等）；修复后二次调用返回原串。

**回归**：`node test/contract.mjs` 85/0；`node test/smoke.mjs` ALL SMOKE PASS（含 `[vendored]` 原件 sha256 钉子）；`node test/formal-exhaustive.mjs` 20,871/0；Verus 4 文件 69/0。

**发现但未改（如实记录）**：
- `M.digestOf(files)` 本身按传入顺序哈希，顺序无关依赖调用方先排序（`build()` 经 `walk()` 已保证）。若以后有人直接对未排序数组调用 `digestOf`，digest 会不同；建议在函数注释处显式标注「入参须按 rel 排序」。
- `locks.release()` 中 `handle.token` 为空时跳过 token 校验（`cur && handle.token && cur.token !== handle.token`），正常 `acquire()` 必填随机 token；仅手工构造无 token handle 时可误删。
- delta 脚本按设计不删除「清单里没有」的旧文件（linux native 由 npm 装入、不在桌面账本里），因此被排除的旧版本残余文件只能靠全量同步/GC 清理。

## 5. 局限（必须如实标注）

1. **证明/穷举对象**是 `lib/*` 的纯函数、状态机与脚本生成逻辑，不是 WSL、bash/sh、Electron 主进程、vendored `wsl-backend.js`（逐字节未改，sha256 由 `[vendored]` 钉住）或 DSH 内核。
2. **Verus 模型**用整数算术与序列/Map 抽象；JS 用 IEEE-754 双精度与 sha256。实际 `ratio < 0.4` 与 `5*changed < 2*den` 在穷举域（fileCount ≤ 10）一致，任意大整数下的浮点舍入差异未证明；哈希抗碰撞与逐位等价未证明。
3. **有界穷举是有界的**：清单子集 ≤4 个 rel、模式决策 fileCount ≤10、流式切块为 3 段、GC 版本矩阵 4 个；不是任意规模证明。多进程真实 `wx` 竞争与死 pid 判定用注入桩/伪造锁文件覆盖，未做真机并发压力测试。
4. `createLinePump` 未从 `_internals` 导出，流式验证通过公开 `runWslAsync` 注入假 child 完成（覆盖 stdout/stderr 与 `close` 后 flush 的真实调用路径）。
5. 同步脚本里的 `cp -al`、`rm -f`、`trap`、native 断言 CJS、清理脚本的 shell 语义只做文本形态检查，未在真实 WSL 内执行验证；`syncKernelLocked` 的决策条件以独立 oracle 镜像核对，未做 IO 级端到端验证。

## 6. 复跑

```bash
cd <repo-root>
verus proofs/state.rs    # expect: 13 verified, 0 errors
verus proofs/locks.rs    # expect: 12 verified, 0 errors
verus proofs/sync.rs     # expect: 20 verified, 0 errors
verus proofs/safety.rs   # expect: 24 verified, 0 errors
node test/formal-exhaustive.mjs               # expect: 20871 invariant checks, 0 failed
node test/contract.mjs                        # expect: 85 checks, 0 failed
node test/smoke.mjs                           # expect: ALL SMOKE PASS
```
