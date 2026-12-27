# WSL 传输 Rust 化调研报告（wsl-panel v0.4 预研）

> 2026-12-27 · 调研问题：内核同步的「写入端」（镜像 → WSL agent 树）用 Rust 重构是否有据可依、怎么写、收益多大。
> 结论先行：**有据可依，方案收敛为「in-distro Rust writer（NDJSON 进度协议）+ bash 回落」**；预期把 9p 下 451s 的同步压到 1-2 分钟量级，68s（virtiofs）再降一档；Windows 侧建账本可另配一个小 exe 并行化（41s → ~10s）。

## 1. 现状与瓶颈定位

| 阶段 | 现状 | 耗时 | 瓶颈 |
| --- | --- | --- | --- |
| 建账本（Windows 侧 sha256 全树） | JS 串行 hash ~12318 文件 | ~41s | 单线程 + 同步循环（0.3.3 已让路但不提速） |
| 整树拷入（WSL 内 `cp` /mnt/mirror → staging） | bash `cp -r` 串行 | **451s（9p）/ 68s（virtiofs）** | 12k 小文件的**元数据往返延迟**，不是带宽 |
| 落地校验（WSL 内重新 walk+hash） | bash 再读一遍全树 | 未单独计时 | 第二趟全量 IO（copy+hash 分离的代价） |
| wsl.exe 启动开销 | 每次 spawn ~89ms | 每同步一次约 4-6 次 spawn | 可合并（见 dsh-ops#576 证据） |

关键量化锚点：
- 9p 对 `/mnt/c` 的吞吐上限约 **400 Mb/s**（microsoft/WSL#9125，经 wslkit/wsldrive#131 转引）→ 433MB 理论下限 ~9s，**实测 451s = 纯延迟瓶颈**（每文件 stat/open/read 的跨 VM 往返）。
- 同目录工作区场景实测（dsh-ops#576，2026-11）：9p 路径 grep 2000 文件 **28.5s**，发行版内执行同任务 **0.78s**（40×）——「在发行版内干活、别跨 9p 反复横跳」是社区共识的公理。
- wsl.exe 单次启动 ~89ms；4 次独立 spawn 合计 358ms、合并为 1 次 92ms（dsh-ops#576 实测）→ **进程合并有 40%+ 收益，但相对 451s 是零头**。
- 9p 支持请求流水线（多个在飞请求并发应答，wslkit/wsldrive#131 的设计前提）→ **并行读 /mnt 是有效杠杆**。

## 2. GitHub 证据与可复用组件

| 组件/证据 | 来源 | 对本项目的价值 |
| --- | --- | --- |
| **parcopy**（lucifer1004/parcopy，crates.io `parcopy`） | rayon 并行 + 原子写（tmp+rename）+ TOCTOU 防护 + 增量 + `progress` feature（indicatif） | **方案主参考**。其 NFS 优化说明与本场景同构：「many small files cause metadata storms → parallelize so multiple RPCs are in-flight」（`parallel(32)` 给慢 NFS 的配方） |
| **fuc / cpz**（SUPERCILEX/fuc） | 「maximizing performance」的 Rust cp，cpz CLI + fuc-engine 库形态 | 性能对标物；A/B 基准可拿它当对照组 |
| **indicatif**（console-rs/indicatif） | Rust 生态标准进度条；0.17+ 原子 position、50ms 限频、**非 TTY 自动静默** | writer 里**可选**：TTY 手动调试时画条；被宿主管道消费时静默、只走 NDJSON |
| **cargo-zigbuild**（rust-cross/cargo-zigbuild） | Windows 直出 Linux musl 静态二进制；scrios BUILD.md 给出完整配方：`rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl && cargo zigbuild --release --target …` | **构建管线**。x64 + ARM64 Windows（aarch64 WSL）双覆盖；ziglang 可 pip 安装 |
| **zlayer-wsl**（BlackLeafDigital/ZLayer） | 1.4K SLoC 完整 Rust WSL2 生命周期：detect / distro import / `wsl_exec` / vhdx compact / `windows_to_wsl` 路径翻译 | Windows 侧管理代码的参考实现（本项目暂不需要，留档） |
| **dsh-ops#576** | wsl.exe spawn 合并实测（4→2 次，-42~45%） | writer 方案天然合并：**一次 spawn 跑完整个写入流程** |
| **dsh-plugin-wsl-env PERFORMANCE.md** | ext4 常驻 agent vs 9p share 实测方法论（p50/p95、预算制） | 验收方法学参照：测比率不测绝对值 |
| `wsl --import`（官方文档） | tar 全量导入是 WSL 播种的官方通道 | 我们不走整盘 import（保留既有发行版），仅作背景 |

## 3. 方案：`wslp-writer`（发行版内 Rust writer）

### 3.1 形态与调用
```
宿主（JS）→ wsl.exe -d Debian --exec <writer 路径> --plan /mnt/.../plan.json --manifest /mnt/.../manifest.json
             └─ stdout：NDJSON 事件流（逐行 JSON）
```
- writer 静态 musl 二进制（x86_64 + aarch64 两份，各 ~2-4MB），**随镜像走**：宿主在 `ensureRealSyncSourceAsync` 建镜像时把 `bin/wslp-writer-<arch>` 一并放入 mirror（首次同步走老 bash 路径顺手带过去，天然解决鸡生蛋）。
- 执行方式优先 **exec-from-drvfs**（直接 `/mnt/.../wslp-writer`，零预装）；若实测 drvfs 不可执行，回落：先 `cp` 二进制进 WSL（2MB，秒级）再执行。**两种都在验证清单里。**
- 一次 spawn 跑完：拷贝 + 边拷边 hash + 原子切换 + 清单落地校验。

### 3.2 核心算法（相对 bash 的三处实质升级）
1. **并行读 /mnt**（parcopy NFS 配方）：rayon `parallel(16~32)`，把 12k 个小文件的元数据往返打满在飞——这是 451s → 分钟级的主要来源。
2. **单趟 copy+hash**：读 /mnt 一次，边写 staging 边算 sha256，与 manifest 逐文件比对；结束只比 digest——**省掉现在的第二趟全树校验 IO**。
3. **原子切换 + 权限/时间戳保留**：tmp+rename（parcopy 模式）；native 补装阶段（npm/apt）仍在 bash 前置脚本，writer 只管树。

### 3.3 NDJSON 进度协议（替换 COPY_PROGRESS 文本标记）
```jsonl
{"event":"phase","name":"copy","total":12318,"totalBytes":453905664}
{"event":"progress","done":6520,"bytes":54728333,"rate":12400000,"eta":34}
{"event":"verify","digest":"sha256:…","mismatch":0}
{"event":"done","mode":"full","version":"0.4.0-rc.1","elapsedMs":74000}
{"event":"error","code":"NATIVE_MISSING","message":"…"}
```
宿主侧 `runWslAsync` 的 onLine 已逐行回调（0.3.1 行缓冲修过跨 chunk 问题）→ 只需把「正则解析文本标记」换成「JSON.parse + setProgress」，UI 进度条/日志通道**零改动**。心跳（3s 静默）继续由宿主管，writer 不掺和。

### 3.4 回落策略（compat 层惯例：新接口优先、老接口兜底）
- writer 缺失 / exec 失败 / 版本不匹配 → 现有 bash 脚本原样兜底（一行 `if [ -x writer ]` 分叉）。
- writer 与插件版本解耦：manifest 里已有 `natives/version` 字段可挂 writer 版本；不匹配就回落，下次同步自动带上新 writer。

## 4. 可选第二刀：Windows 侧建账本并行化（`wslp-hash.exe`）
- 现状 41s 串行 hash（0.3.3 已让路但仍是串行）。rayon 8-16 线程并行 sha256 → 预期 **~8-12s**（NTFS 本地读，无 9p）。
- 形态：Windows MSVC 小 exe（~150 行），随插件分发；JS 侧 `kman.buildAsync` 探测到 exe 就委托、否则走 JS。同样遵循「探测→降级」惯例。
- 优先级低于 writer：41s 不挡 UI 了（0.3.3），收益是纯粹提速。

## 4b. C#（.NET NativeAOT）对比——结论：可行，构建链路是决定性短板

**关键官方事实**（learn.microsoft.com/dotnet/core/tools/rid-specific-tools，.NET 10 文档）：
> 本机 AOT 编译要求 **SDK RID 的操作系统与目标 RID 的操作系统匹配**。SDK 可以跨**体系结构**（x64→ARM64）编译，但**不能跨操作系统**（Windows→Linux）。
> Windows/macOS 上要为 Linux 交叉编译，须用容器：`mcr.microsoft.com/dotnet/sdk:10.0-noble-aot`，或用 CI 的 Linux runner。

（更正调研过程早期假设：NativeAOT 不存在「从 Windows 直出 Linux、sysroot 自动下载」的通道——官方明确排除。）

| 维度 | Rust（`wslp-writer`） | C#（NativeAOT） |
| --- | --- | --- |
| 产物 | musl **全静态**单文件 ~2-4MB，零 libc 外部依赖 | 自包含单文件 ~3-8MB，动态链目标 glibc（musl 静态仅限 alpine 系构建环境） |
| Windows 直出 Linux 双 target | ✅ zigbuild：pip 装 zig + `rustup target add x86_64/aarch64-unknown-linux-musl`，无容器无 CI | ❌ 需 Linux 容器（`sdk:10.0-noble-aot`）或 **WSL 内装 .NET SDK**（~300MB，global.json 锁版本）构建 |
| 与本机工作流契合 | 高——本地直编；仓库无 remote 无 CI 的现状不受影响 | 低——必须引入容器/WSL 构建环节（本机 docker 未证实存在，待核实） |
| 可抄设计 | **parcopy**（并行+原子+增量+progress feature，NFS 元数据风暴同构）、fuc/cpz 性能对标 | 无直接同类参考（NDJSON/IO/并行全走内建，写得快但每步自己造） |
| 并行与协议 | rayon；NDJSON 手写（serde_json） | TPL/Parallel.ForEach 等价；System.Text.Json 需 source-gen（`JsonSerializerContext`，AOT 无反射） |
| 启动/性能 | 原生 ~1ms | AOT 原生 ~2-5ms；本场景 IO 密集，**性能无实际差异** |
| 验证习惯 | Verus 可抽纯函数证明（skillshare-guard 先例） | 无对应物 |
| 12/12 C# 选型规则契合 | — | ❌ 那条规则的场景=「分发 **Windows** exe 给非技术同事、数据结构固定」；本工具=Linux musl 二进制 + 性能敏感 IO + 随内核版本演进，不在该规则覆盖内 |
| 代码量 | ~400-600 行 | ~300-500 行（内建多） |
| 工具链现状 | 本机已具备（rustup 1.100.1 + MSVC link.exe，Verus 同链） | 本机 .NET SDK 未知（待核实）；WSL Debian 侧无 SDK |

**裁定**：C# 是**合理的 B 选项**——写得更快、内建多、性能等价；但跨 OS AOT 被官方排除后，C# 路线必须引入「WSL 内装 SDK / 容器构建」这个新环节，与本机零 CI、零容器的现状冲突，且产物动态链 glibc（换发行版/升 glibc 有兼容面）。Rust 路线的 zigbuild 双 musl 静态直出 + parcopy 现成设计 + Verus 习惯，综合更优。**维持 Rust 为主**；若启动时明确接受「构建环节放 WSL 内」，C# 不构成否决项，届时按写代码速度定。

引用：https://learn.microsoft.com/dotnet/core/tools/rid-specific-tools（跨 OS 限制与容器方案）· https://learn.microsoft.com/dotnet/core/deploying/native-aot（平台限制）

## 5. 风险与验证清单
| 风险 | 验证方法 |
| --- | --- |
| drvfs 上执行 ELF 的权限（noexec/metadata 挂载差异） | 手动 `wsl -d Debian --exec /mnt/.../wslp-writer --version`；失败走「先 cp 再跑」回落 |
| 9p 并发读上限（并发太高反而劣化/触发 throttling） | writer 做 `--parallel` 参数，A/B 扫 8/16/32/64 |
| aarch64 WSL（Windows on ARM） | zigbuild 双 target 已覆盖；真机无 ARM 时 CI qemu 功能性验证即可 |
| musl malloc 性能（高负载场景弱于 glibc） | 本场景 IO 密集、分配少，无关痛痒；必要时换 `*-gnu.2.28` 目标（zigbuild 支持指定 glibc 下限） |
| NDJSON 与 bash 心跳/进度共存窗口 | 回落路径保持旧标记，宿主双解析兼容一个版本 |
| Verus 验证习惯 | 拷贝调度核心（去重/计数/下标推进）可抽纯函数走 Verus（skillshare-guard 先例） |

## 6. 工作量与验收
- **writer**：Rust ~400-600 行（clap+serde_json+sha2+rayon；indicatif 可选），zigbuild 管线 + CI 双 target；宿主 JS 改动 ~100 行（探测/调用/NDJSON 解析/回落）。
- **验收**：真机 A/B（同版本全量同步）：9p 451s → 目标 ≤120s；virtiofs 68s → 目标 ≤45s；账本 digest 校验零失配；回落路径全量回归（bash 脚本契约测试不动）。
- **建议节奏**：等 0.3.2/0.3.3 部署实测新进度条基线后启动；先做 writer MVP（只接管全量拷贝+校验），增量模式二期。

## 6b. MVP 实测结果（2026-12-27，writer/ 已落地）

**构建**：零 zig 依赖——musl target + 工具链自带 rust-lld 自包含链接（纯 Rust 依赖成立），Windows 直出 **572KB** 静态单文件；crate 镜像走项目内 `writer/.cargo/config.toml`（rsproxy，不动全局配置）。rustup target 下载走 rsproxy env（官方源直连超时 7m+，镜像后秒级）。

**正确性**：3 文件夹具 digestOk=true + diff 全等；修掉一个真 bug（observed 行按 worker 完成顺序推送导致 digest 乱序——已改为按 manifest 下标重组，多 worker 下与 kman.digestOf 同序）。

**A/B 基准**（真机 WSL Debian，0.4.0-rc.1 镜像 22367 文件 / 473,675,402 bytes，virtiofs 读 → ext4 写，workers=16）：

| | 旧 bash 拷贝段（2026-12-27 14:21 实况日志） | writer MVP |
| --- | --- | --- |
| 耗时 | **284s**（COPY_BEGIN→COPY_DONE，06:21:17→06:26:01） | **9.5s**（elapsedMs=9538） |
| 校验 | COPY_DONE 后另起一趟 | 单趟含全树 sha256 + digest 重算 |
| 结果 | — | **digestOk=true（observed==manifest 逐字节一致）**、0 failed / 0 mismatch、吞吐 47.3 MB/s |

30× 于旧拷贝段，且把校验也并进来了（旧流程的校验耗时另计）。对照原验收目标（virtiofs ≤45s）大幅超额。9p 环境待 A/B（预期并行收益更大）。

**遗留（v0.4 接入项，待用户裁定）**：宿主接线（bash 检测镜像内 writer → 调用 → NDJSON 解析进 setProgress，缺则回落旧路径）、aarch64 target、契约/回归测试、writer 版本与镜像 manifest 联动。

## 7. 引用清单
- parcopy：https://crates.io/crates/parcopy · https://github.com/lucifer1004/parcopy
- fuc/cpz：https://github.com/SUPERCILEX/fuc · https://crates.io/crates/cpz
- indicatif：https://github.com/console-rs/indicatif（0.17 release note：原子 position/50ms 限频/非 TTY 静默）
- cargo-zigbuild：https://github.com/rust-cross/cargo-zigbuild · 配方实例 https://github.com/kirkbrauer/scrios BUILD.md（musl 双 target）
- zlayer-wsl：https://crates.io/crates/zlayer-wsl · https://github.com/BlackLeafDigital/ZLayer
- dsh-ops#576（wsl.exe spawn 合并实测）：https://github.com/T-Auto/dsh-ops/issues/576
- wsldrive#131（9p msize ~400Mb/s 转引 microsoft/WSL#9125；请求流水线设计）：https://github.com/wslkit/wsldrive/issues/131
- dsh-plugin-wsl-env PERFORMANCE.md（ext4 agent vs 9p 方法学）：https://github.com/Big-Dao/dsh-plugin-wsl-env
- WSL 官方：https://learn.microsoft.com/windows/wsl/use-custom-distro
