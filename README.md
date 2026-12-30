# dsh-wsl-panel —— 官方壳内「WSL 托管」面板插件

> 一句话：官方 DSH Desktop 壳内的 WSL 托管入口——侧栏一键把 dsh web 内核托管进 WSL，终端是 WSL 内真实 Linux PTY，官方壳的极简模式预设照常可用；不用换壳、不起外部浏览器。

## 简介

「极简模式」持久终端的病根是 Windows ConPTY × 受限令牌。本插件把托管链路收进官方 DSH Desktop 壳内：侧栏装一个「WSL」按钮，点击后在壳内面板里托管跑在 WSL 里的 dsh web 内核（真实 Linux PTY），官方壳的极简模式预设照常可选，不换壳、不起外部浏览器。

**核心能力**
- **壳内托管**：侧栏「WSL」按钮 + 壳内 `shell.overlay` 面板 + 设置页「WSL 托管」节；面板 iframe 直连 WSL 内核 UI，支持外部浏览器 / 刷新 / 停止 / 关闭。
- **内核同步**：把 Windows 桌面包自带内核同步进 WSL（账本 + 增量硬链接拷贝 + 平台瘦身 + 校验 staging 版本后原子切换），替代 npm 全量下载；v0.3.1 起校验通过后只保留当前版本并自动清理旧版备份。
- **工程化底座（v0.3.0）**：显式状态机、可编程错误码（retryable + hint）、进程内单飞 + 跨进程文件锁、NDJSON 日志（7 天）、一键诊断包（不含密钥）。
- **失败可见**：受限令牌下 `wsl.exe` 返回 `Wsl/E_ACCESSDENIED` 时给出人话错误，不再误报「未检测到 WSL 发行版」；失败信封为 `{ ok:false, error:{ code, message, details:{ retryable, hint } } }`。
- **模型 API 共用**：「同步模型 API」把 Windows 侧 `settings.yaml` 的 `llm-pi-ai:` 块合并进 WSL 内核，并原样复制 `.credentials.yaml`（密钥不落插件、不打屏）。

**兼容性**：engines `node >=20`；无 npm peer 依赖（host 经 `connection.rpc` 桥、client 经 `@deepseek-ai/dsh-client-runtime` 注入交互）；原型自 0.1.2-alpha.1（DSH Desktop 2.0.4）/ 0.1.1-rc.x 起实证，当前运行于 DSH Desktop 现役内核 `0.3.0-rc.5`。完整版本演进见文末「附：版本演进详注」与「变更记录」。

## 组成与通道

| 部件 | 位置 | 说明 |
|---|---|---|
| 侧栏「WSL」按钮 | `sidebar.footer.action` | 状态点（灰/绿/红）+ 点击：未跑→启动并开面板；已跑→开面板 |
| 壳内面板 | `shell.overlay`（list） | iframe 直连 WSL 内核 UI（`http://127.0.0.1:<port>`），顶栏：外部浏览器/刷新/停止/关闭 |
| 控制面板 | `settings.section`「WSL 托管」 | 启停/状态/版本/日志尾部（2s 轮询）/「内核同步」/「同步模型 API」/说明 |

通道：client → `POST <base>/dsh-wsl-panel/body`（官方 client-connection RPC 信封协议
`{type:'client-request',rpcId,method:'body',payload}`；base=页面同源或 43120，桌面壳经 IPC bridge）
→ host `ctx.inject(['connection'])` 后 `connection.rpc.handle('/dsh-wsl-panel', handler)`（与 dsh-mnemon
`registerRpc` 同款；connection 服务在 apply 阶段未挂载，必须 inject 回调里取，不能 `ctx.get`）
→ 响应 `{type:'server-response',rpcId,result}` → 官方壳 main 进程。

## 原理

- **host 直接 require vendored `lib/wsl-backend.js`**（dsh_desktop MIT，486 行，未改动）——
  官方壳主进程 = Electron main = 与 minimal-wsl.mjs 相同的 Node 环境，链路完全一致：
  `configureAsync → ensureInstalled（3 轮重试）→ spawnServer（wsl.exe -d <distro> -e sh -lc '…node bin.js web --no-open --host 127.0.0.1 --port 0'）
  → 就绪行 URL → HTTP 探活`；停止 = pid 文件 kill（绝不 `wsl --terminate`）。
- 首次启动自动在 WSL 内 `npm install @deepseek-ai/dsh`（2–30 分钟，WSL `~/.npmrc` 已指向 npmmirror 镜像）；
  之后秒起。WSL 侧 `~/.dsh-desktop` 即内核 home，预设/会话数据全在 WSL 内。
- 插件卸载时若内核由本插件拉起 → 自动优雅停止（幂等）。
- 同源门：loopback host + Origin 同 host 校验（与官方 isTrustedApiRequest 同语义简化版），外部直连 403。
- **模型 API 共用**：「同步模型 API」把 Windows 侧 `DSH_HOME/settings.yaml` 的 `llm-pi-ai:` 块
  合并进 WSL 内核 `~/.dsh-desktop/settings.yaml`（保留 WSL 侧其它配置）+ 原样复制 `.credentials.yaml`
  （0600；`apiKeyEnv` 环境引用两边同构，密钥不落插件、不打屏）。重启内核后生效。
  独立脚本版：`tools/minimal-wsl/sync-models.mjs`。

## 部署 / 回滚

```powershell
# 部署（desktop profile；file: 真拷贝，须 remove+add 刷新）
# 将 <dsh-desktop-profile-dir> 替换为你的 DSH Desktop profile 目录
# 将 <path-to-this-repo> 替换为本仓库的本地路径
pnpm --dir "<dsh-desktop-profile-dir>" remove dsh-wsl-panel
pnpm --dir "<dsh-desktop-profile-dir>" add "file:<path-to-this-repo>"
# 重启 DSH Desktop 后生效

# 回滚
pnpm --dir "<dsh-desktop-profile-dir>" remove dsh-wsl-panel
```

## 测试

- `test/contract.mjs`（**纯逻辑，不需要 WSL/Electron**）：`node test/contract.mjs`，77 项断言覆盖
  错误码归类与失败信封、状态机迁移与计时、文件锁（原子创建/竞争/陈旧接管/token 守卫）、账本
  （排除平台变体/digest 顺序无关/差异/便宜校验）、同步脚本（全量必备项；增量必须有 `cp -al`
  且**不许**出现 `npm install`；`rm -f` 必须先于 `cp -p`）、诊断包脱敏、NDJSON 日志轮转。
  结果同时写 `test/last-contract.json`；退出码非 0 = 有 FAIL。
- `test/smoke.mjs`（ELECTRON_RUN_AS_NODE=1 + DSH Desktop.exe 直跑；普通 node 也可直跑，桌面内核树不可达时自动 SKIP）：host 模块加载（name/apply）、
  vendored wsl-backend 全 API 加载、client 工厂加载（apply/inject）——**ALL SMOKE PASS**。
  另有四段回归：`[vendored]`（原件 sha256 钉子）、`[preflight]`（服务级失败分类/人话化/潜在误判）、
  `[preflight] 探针桩测`（UTF-16LE 无 BOM + 退出码 -1 的真机形态）、`[preflight-live]`（真机现场，
  服务可见时自动跳过 start 端到端，避免测试真的拉起内核）；另有 `[fs-type]`（同步源 fstype 解析，含空输出兜底）。
- 端到端链路（启动/就绪/探活/停止）与 minimal-wsl 相同，已实测通过（tools/minimal-wsl/README.md）。
- v0.3.0 工程化回归段（smoke 第 12 节）：状态机非法迁移与失败态、错误码（受限令牌必须不可重试）、
  文件锁竞争、账本排除平台变体、增量脚本形态、诊断包脱敏、`status` 带 `machine`、P0/P1 入口已导出。
- **形式化验证**（2026-12-23，详见 `docs/formal-verification.md`）：Verus `proofs/*.rs` 4 文件 69 项验证 0 错 +
  `test/formal-exhaustive.mjs` 20,871 项不变量检查全过（直接跑真实 JS，无需 WSL）。覆盖状态机、文件锁、
  账本 diff/digest、同步模式决策与 GC、脱敏、行缓冲、RPC 信封与失败人话化幂等；验证驱动修复了
  `wsl-preflight.decorateMessage` 对「WSL 服务错误」二次包装不幂等的问题。复跑：
  `verus proofs/state.rs`（其余 3 个同理）+ `node test/formal-exhaustive.mjs`。

## 受限令牌下的失败可见性（0.2.11 纠错层）

2026-10-05 真机实证（WSL 3.0.1.0）：**DSH 会话在 `workspace-write` 沙箱下，shell 进程是 Low 完整性**
（`whoami /groups` = `Mandatory Label\Low Mandatory Level`）。此时 `wsl.exe` 的**一切服务操作**
（`-l`/`--status`/`-d <distro> …`/`wslc …`）都返回：

```
拒绝访问。            ← stdout（UTF-16LE 无 BOM），退出码 = -1，stderr 为空
错误代码： Wsl/E_ACCESSDENIED
```

同一台机器、同一分钟，把会话策略切到 `danger-full-access`（shell 变 Medium）后 `wsl -l -q` 立刻
返回 `Debian`（exit 0）——**所以这是调用方令牌的问题，不是 WSL 坏了、也不是插件坏了**。

问题在于**报错方式**：vendored `wsl-backend.js` 的 `wslListDistrosAsync` 只看退出码（非 0 → 空列表），
于是面板报出误导性的「未检测到 WSL 发行版。请确认已安装 WSL（wsl --install）」——真实原因被整条吞掉，
正是本插件 README 明令禁止的失败方式。同类吞掉也发生在其它 `Wsl/Service/...` 服务错误上（例如 VHD
挂载被拒），那是**不依赖沙箱、随时可能发生**的路径。

0.2.11 的处理（**不改 vendored 原件**）：

- `lib/wsl-preflight.js`：识别 `E_ACCESSDENIED` / `错误代码： Wsl/…` 指纹，产出人话错误（明确否定
  「没装 WSL」，并指出受限令牌这一真实原因）；`start` 前先跑一次服务探针。
- `lib/index.js`：RPC 边界（`recover`）与启动失败路径统一做**幂等**人话化 → status/start/stop/
  sync-kernel/sync-models/diag 六条方法都不再吞原因；探针无法判定时一律放行，交回 vendored 既有文案。
- **原件纪律**：`lib/wsl-backend.js` 逐字节未改，sha256 `0243ce5857d19a14fbd92530ac22dc47ae08bd558cc82289ce44b3278c49cc97`，
  由 `test/smoke.mjs` 的 `[vendored]` 段钉住——要改行为请改纠错层，不要改原件。

## /mnt 文件系统与内核同步速度（virtiofs）

「内核同步」的重头是 WSL 内一句 `cp -r /mnt/c/…/.dsh-wsl-panel/kernel-mirror/dsh-<版本>/node_modules <安装目录>/agent-staging/`
——**Linux 侧从 `/mnt` 读整棵树**，所以同步速度完全取决于 `/mnt` 的文件系统。

**开关**（插件不擅自改机器配置，由用户决定）：`%UserProfile%\.wslconfig`

```ini
[wsl2]
virtiofs=true
```

- 官方默认 `virtiofs=false`（[配置文档](https://learn.microsoft.com/en-us/windows/wsl/wsl-config) 亦注明需 `virtio` 与 `hostFileSystemAccess` 同时启用；
  上游 `WslCoreConfig.h` 的默认值是 `EnableVirtio = !Arm64 || IsWin11`、`EnableHostFileSystemAccess = true`
  ⇒ x64 Win11 上这两个前置**本来就满足**，只差 `virtiofs` 这一行）。
- 改完按「8 秒规则」：`wsl --shutdown` 后再启动发行版。
- 生效判据：`findmnt -no FSTYPE -T /mnt/c` → `virtiofs`（未生效是 `9p`）。

**基准**（本机 2026-10-05，负载 = 插件同步的真实源：366MB / 12410 文件 / 2508 目录；同一脚本、同一机器、同一发行版）：

| 同步源 fstype | 冷拷 | 热拷 | 拷贝字节 |
|---|---|---|---|
| `9p`（默认） | **450,997 ms（451 s）** | >600 s（超时未完成） | 364,271,852 |
| `virtiofs` | **67,999 ms（68 s）** | 64,323 ms（64 s） | 364,271,852 |

冷拷 **6.6×**；两次字节数完全一致（数据完整）。官方口径是「最高 2×」，在「多小文件」这种负载上实测更夸张。

**插件侧行为**：同步脚本里的 `cp` 自动受益，无需改代码；`内核同步` 的日志新增一行

```
   同步源文件系统: virtiofs
```

仍是 `9p` 时会追加开启提示（见上）。

**风险面**（都是 upstream open issue，知情选择）：`virtiofs=true` 下 Windows 侧新建文件的属主/chown 语义不同（#41746）、
`umask/fmask` 解析问题（#41711）、WSLg 共享内存 virtiofs 宿主崩溃会让 guest `sync` 永久挂起（#41727）。
本插件只从 `/mnt` **读**、写目标是发行版内 ext4，前三者对同步路径影响很小；**回滚** = 删掉 `.wslconfig` 里那一行 + `wsl --shutdown`。

## GUI 验证清单（用户测）

1. 重启 DSH Desktop → 侧栏底部出现「WSL」按钮（圆点灰）。
2. 点「WSL」→ 等待启动（已装秒过；首次 2–30 分钟，日志在设置页「WSL 托管」）→ 壳内自动打开内核 UI 面板。
3. 面板里新会话选「极简模式」→ 开持久终端 → `pwd` 显示 Linux 路径（如 `/home/<user>`）→ 真 Linux PTY。
4. 点「停止」→ 无 wsl.exe/node 残留（任务管理器核对）。
5. 设置 → 「WSL 托管」：状态/日志正常；「外部浏览器」可另开。

## 断链清单（WSL 内核内）

skillshare.exe（skill_manager 工具）、Mnemon CLI、Edge CDP 9222、pnpm file: 插件 —— 均不在 WSL 内核里，
WSL 托管面只能作为独立工作区。官方壳（当前会话）不受影响，两者并存。

## 文件

```
lib/index.js             host：桥 + 启停/状态/日志 + 内核同步（账本/增量/GC）
lib/errors.js            host：可编程错误码表 + 归类 + 失败信封（P1）
lib/state.js             host：显式状态机（迁移/计时/失败态，纯内存）
lib/locks.js             host：跨进程文件锁（原子创建/陈旧接管/token 释放）
lib/plog.js              host：NDJSON 结构化日志（按天轮转，保留 7 天）
lib/kernel-manifest.js   host：内核账本（walk/build/digest/diff/quickVerify）
lib/sync-plan.js         host：同步脚本生成（全量/增量，纯函数可单测）
lib/diag-bundle.js       host：诊断包（收集/脱敏/打包）
lib/wsl-preflight.js     host：wsl.exe 服务级失败识别 + 人话化（纠错层，原件不动）
lib/client.js            client：侧栏按钮 + shell.overlay 面板 + 设置页（含诊断包/重试）
lib/sync-models.js       host：llm-pi-ai 块合并 + credentials 复制 → WSL（UNC；不含密钥回显）
lib/wsl-backend.js       vendored dsh_desktop wsl-backend.js（MIT，未改动）
lib/scripts/lib/versions.js  vendored（wsl-backend 相对依赖）
cordis.patch.yml         composition insert（dsh.bundle.patch）
package.json             dsh: { bundle.patch, client.inject client-runtime, platform web }
test/smoke.mjs           加载冒烟（含 extractTopBlock/mergeTopBlock 自检 + v0.3.0 工程化回归）
test/contract.mjs        契约测试（纯逻辑 85 项；`node test/contract.mjs`，结果写 test/last-contract.json）
```

## 工程化（v0.3.0）——运行时产物与判定口径

| 产物 | 位置 | 说明 |
|---|---|---|
| 内核账本 | `~/.dsh-wsl-panel/kernel-mirror/dsh-<ver>/manifest.json` | 期望树（已剔除 win32/darwin 平台变体）；`digest` 为 `rel\0size\0sha256` 的 sha256 |
| WSL 侧账本 | `$INSTALL_DIR/agent/.panel-manifest.json` | 随同步脚本拷入；启动/同步时与期望 digest 比对 |
| 待同步物料 | `~/.dsh-wsl-panel/work/manifest-<ver>.json`、`delta-<ver>.tsv` | 走 `/mnt` 文件而非 argv（manifest 1MB+，远超 wsl.exe 32K 命令行上限） |
| 结构化日志 | `~/.dsh-wsl-panel/logs/panel-YYYY-MM-DD.ndjson` | 每行一个 JSON；保留 7 天；单行失败不影响业务 |
| 互斥锁 | `~/.dsh-wsl-panel/locks/kernel-sync.lock` | 死 pid / 超 TTL 自动接管；token 校验防误删 |
| 诊断包 | `~/.dsh-wsl-panel/diag/<ts>.zip` | 设置页「诊断包」按钮生成；含版本/状态机/账本/WSL 探针/日志，**不含密钥** |

判定口径（都可从设置页与诊断包直接读到）：

- **跳过同步**：版本一致 **且** 两侧 digest 一致 **且** 依赖检查 OK → 一次账本比对，零拷贝。
- **增量同步**：版本一致、两侧都有账本、差异文件占比 <40% → `cp -al` 硬链接克隆旧树（同盘秒级）+ 只 `rm -f`/`cp -p` 差异项；native 不重装，只校验精确版本；任何一步失败**自动降级全量**。
- **全量同步**：首次 / 版本变化 / 增量失败 → npm 补 linux native + 整树 cp + 剔平台变体 + 版本校验 + 原子切换。
- **更新后自动清理（v0.3.1）**：同步/跳过路径在校验通过后只保留当前版本——C 盘 `kernel-mirror/dsh-<旧版>`、`work/` 旧版 manifest/delta 删除；WSL 内 `agent-prev`、残留 `agent-staging` 删除（输出 `CLEANUP_OK freed_kb=…`）。删除失败只记日志（`mirror gc-partial` / `cleanup wsl-prev ok:false`），不回滚同步。**不再保留回退档**。
- **同步进度可观测（v0.3.1）**：全量拷入每 2s 输出 `COPY_PROGRESS files=… bytes=…`（面板显示「拷入中: N 个文件 · XMB」）；增量每 100 个输出 `DELTA_PROGRESS`；3s 无输出时宿主补 `⏳ 同步进行中… 已用时` 心跳；stderr 行以 `stderr|` 进日志；客户端 store 不可变更新 + 2s 轮询保证重渲染。
- **失败码**：RPC 失败信封为 `{ ok:false, error:{ code, message, details:{ retryable, hint } } }`，`WSL_ACCESS_DENIED` 恒不可重试。

## 附：版本演进详注（v0.1.0–v0.3.1，原顶部说明迁入）

> 2026-08-27 原型 v0.1.0。解决：「极简模式」持久终端病根（Windows ConPTY × 受限令牌）的**壳内化**形态——
> 不用换壳、不起外部浏览器：官方 DSH Desktop 里装一个按钮 + 壳内面板，一键把 **dsh web 内核托管进 WSL**，
> 终端是 WSL 内真实 Linux PTY，官方壳的极简模式预设照常可选。
>
> **兼容性**（v0.1.1 声明）：engines `node >=20`；无 npm peer 依赖（host 经 `connection.rpc` 桥、
> client 经 `@deepseek-ai/dsh-client-runtime` 注入交互）。已实证运行于上游核心 0.1.2-alpha.1
> （DSH Desktop 2.0.4 运行时）与 0.1.1-rc.x。
>
> **v0.2.0：「内核同步」**——设置页新增「内核同步」按钮：把 Windows 桌面包自带内核
> （扁平布局、无 symlink、WSL `/mnt` 可直读的桌面 `node_modules`；路径随打包形态自适应，
> 见 v0.2.6）增量同步进 WSL，替代 npm 全量下载。
> 动机：0.1.2-alpha.1 未发布到 npm registry，WSL 侧 `npm install @deepseek-ai/dsh@0.1.2-alpha.1`
> 会 404 失败，桌面即唯一权威构建产物。语义与 updater 对齐：`agent-staging` 内先 `npm install`
> koffi/sharp/node-addon-require-builtin 的 linux 变体（锁桌面包精确版本）→ 桌面整树拷入合并
> → 校验 staging 版本 = 桌面版本 → 原子切换（`agent`→`agent-prev` 留档回退）。已端到端实测
> 0.1.1-rc.2 → 0.1.2-alpha.1 通过（web 启动 + token 鉴权 401/303）。
>
> **v0.2.1：修复就绪 URL 丢 token**——0.1.2-alpha.1 起内核就绪行 URL 带 `?token=`（BrowserAuth
> 鉴权），旧 `urlFromLine` 正则只截到端口导致 iframe 401 白屏「dsh web authentication required」；
> 正则保留完整 URL，探活接受 303（token→cookie 交换）。
>
> **v0.2.2：内核同步补装 landlock-run**——native 补装清单新增 `@deepseek-ai/node-addon-landlock-run`
> （桌面只带 win32 变体；漏装 linux 变体 → sandbox `probe()="unusable"` → workspace-write 模式
> bash 拒绝无隔离运行 → 模型退化为拿文件编辑器猜路径（`/repo` 幻觉）报 FS_NOT_FOUND）。已实证：
> 补装后 `probe()="full"`，Landlock 沙箱 bash 端到端 EXIT=0。
>
> **v0.2.3：平台瘦身（省 ~50MB）**——整树拷贝后删除 win32/darwin 平台二进制变体
> （`@koromix/koffi-win32-*`、`@img/sharp-win32-*`、`node-addon-require-builtin-win32-*`、
> `@vscode/ripgrep-win32-*`、`node-pty/prebuilds/{win32,darwin}-*`），Linux 侧永不加载。
> ⚠️ 保留 `dsh-win32-process` / `dsh-sandbox-windows-acl`（`dsh-sandbox-local` 静态 import，
> 删除会导致内核启动 `ERR_MODULE_NOT_FOUND`，已实测）。实测 293M → 243M，启动正常。
>
> **v0.2.6：修「内核同步坏了 → connection: invalid server-response result」**（2026-09-17，用户实证）。
> 两个独立缺陷叠加，症状被伪装成一句看不懂的 RPC 报错：
> ① **内核源探测失效**：DSH Desktop 新打包形态把 `app.asar`/`app.asar.unpacked` 换成**未打包的
> `resources/app`**（实测 0.1.5-rc.2），而探测只认 `app.asar.unpacked` → 返回 null → 同步一进去就
> 抛「未找到桌面包内核源」。现改为**枚举 `resources/app*` + 版本择优**（三代布局全兼容），失败信息
> 列出全部已探测候选。
> ② **RPC 结果信封违约（真正的"看不懂"来源）**：0.1.5-rc.x 的客户端 `parseConnectionResponse`
> 要求 result 恰好是 `{ok:true,value}` 或 `{ok:false,error:{code,message,details}}`；旧实现返回
> `{ok:false, error:'<文本>'}`（字符串 error）→ 客户端抛 `TypeError("connection: invalid
> server-response result")`，**真实失败原因被整条吞掉**。现在 host 只在 RPC 边界构造信封
> （`dispatch()` 回到"返回纯数据 / 抛错"），client 侧 `normalizeRpcResult()` 摊平 `value`，
> 并对旧内核形态原样透传。附：`status/start/stop` 的成功值此前也落在信封之外（`value` 为空），
> 面板读 `res.state`/`res.url` 实际拿不到值——同一次修复覆盖。

> **v0.3.0：工程化地基（2026-12-06）**——把"无账本全量 cp"的同步链路改成可审计、可增量、
> 可诊断的三层：① **账本**（`kernel-mirror/dsh-<ver>/manifest.json` ＋ WSL 侧
> `agent/.panel-manifest.json`，digest = 文件级 sha256 集合）；② **显式状态机**
> （`idle→preflight→syncing→starting→ready→stopping→failed`，UI 不再靠布尔拼状态）；
> ③ **可编程错误码**（`WSL_ACCESS_DENIED / NATIVE_MISSING / MANIFEST_MISMATCH / LOCK_BUSY …`，
> 带 retryable + 排查方向，客户端据此决定"重试"还是"给一条命令"）。
> 配套：进程内单飞 + 跨进程文件锁（多窗口不再互踩 staging）、**增量同步**（`cp -al` 硬链接克隆 +
> 只拷差异文件，仅在同版本且差异 <40% 时启用，失败自动降级全量）、**镜像 GC**（v0.3.0 只留当前+上一版，
> v0.3.1 起改为只留当前版，见下）、**NDJSON 日志**（按天，保留 7 天）、**一键诊断包**（含状态机/账本摘要/
> WSL 探针/settings 结构，不含密钥）、`test/contract.mjs`（85 项纯逻辑契约，无需 WSL）。
>
> **v0.3.1：更新后自动清理旧版本备份 + 同步日志持续刷新（2026-12-16）**
> ① **自动清理**：同步落地校验（WSL 账本 digest 与期望一致）通过后，自动删除
>    - C 盘旧内核镜像 `~/.dsh-wsl-panel/kernel-mirror/dsh-<旧版本>`（约 500MB/版）；
>    - C 盘旧工作账本 `~/.dsh-wsl-panel/work/manifest-<旧版本>.json`、`delta-<旧版本>.tsv`；
>    - WSL 内 `~/.dsh-desktop/agent-prev`（上一版本回退档，约 500MB）与残留 `agent-staging`。
>    只保留当前版本；已是最新（skip）时也会补清历史残留；清理失败只记日志不回滚同步，下次同步/手动 `gc-mirror` 再试。
>    ⚠️ **不再保留回退档**：`agent-prev` 删除后 `wsl-backend.rollback()` 无上一版可回；需要旧版本请用对应桌面安装包重新同步生成。
>    清理只发生在同步成功之后；失败时旧 `agent` 原样保留（staging 仍由 trap 清理）。
> ② **修复「同步时卡住不刷新日志」**（根因三处叠加）：
>    - **client store 原地改**：`useSyncExternalStore` 用 `Object.is` 比较快照，旧代码改同一对象再 `emit()` 不触发 React 重渲染 →
>      改为 `updateStore(patch)` 每次换新对象引用；轮询 5s → **2s**。
>    - **WSL 全量 cp 期间零输出**：脚本新增 `COPY_BEGIN` / 每 2s `COPY_PROGRESS files=… bytes=…` / `COPY_DONE`；
>      增量新增 `DELTA_BEGIN` / 每 100 个 `DELTA_PROGRESS`；命令执行器加**静默心跳**（3s 无输出 → `⏳ … 已用时 Xs`），
>      stderr 也逐行进日志（`stderr|`）。
>    - **流式切行**：`runWslAsync` 改为跨 chunk 的完整行缓冲（不再把半行拆成两条），并要求子进程 `close` 后才 resolve（尾部输出不丢）。
>    回归：`test/contract.mjs` 增至 85 项；`test/smoke.mjs` 第 13 节覆盖 GC / 进度格式化 / 跨 chunk 流式+心跳 / client 不可变 store。

---

## 变更记录

| 版本 | 日期 | 说明 |
|------|------|------|
| 0.4.2 | 2026-12-30 | **修复同步进度 MB 不准（两处进度计数器作用域 bug）**。① `copyTreeAsync` 递归每层目录各用局部 `done/bytes` 回调全局进度 → 解包镜像时 MB 与文件数反复归零/乱跳；改为递归全程共享累计计数器，每累计 200 文件回调一次并在顶层补发终值。② `wslp-writer` 把 `bytes.fetch_add(local_bytes)` 放在 worker 文件循环末尾 → 250ms 进度泵在拷入期间始终读到 `bytes=0`、结束时突跳；改为每文件完成即累加全局 bytes，重新编译 `bin/wslp-writer-x64`（musl 静态）。补测：smoke §14.2b 多层目录进度单调性、contract `writer/progress-bytes-per-file` 静态防回归；OSS smoke 的 vendored SHA 钉子同步为脱敏版原件哈希。contract 110/0、smoke ALL PASS、穷举 21339/0；WSL 实跑 writer 600 文件/625084B：首条进度 `120/600 bytes=124914`，单调增至终值且 `WRITER_OK`。 |
| 0.4.1 | 2026-12-27 | **delta 模式 writer 化 + 修复增量落点隐藏 bug**。① `deltaSyncScript` 增可选 `writer`：changed 文件拷入+校验由 writer `--files` 子集模式完成（逐文件 unlink→copy→hash，硬链接安全；digest 重算跳过由逐文件 sha 兜底），缺位回落 bash 循环；② **修复真 bug**：changed 落点 `agent-staging/$rel` 与 full 布局 `agent-staging/node_modules/` 不一致 → delta 版本校验必败、恒被「降级全量」兜底掩盖（生产未暴露的原因）——落点统一为 `agent-staging/node_modules/$rel`，writer `--dst` 同口径；③ writer copy 前先 unlink（写穿保护）。**aarch64 构建线裁撤**（本机 x86 无对应环境，过度预留）：rustup target/构建残留/config 段已清，bin 仅 wslp-writer-x64。delta 子集模式 WSL 实测：2/3 文件精确拷贝、big.bin 未动、WRITER_OK。contract 109/0、穷举 21339/0、Verus 12/0。 |`fullSyncScript` 增可选 `writer` 参数：bin/wslp-writer-x64 就位且可执行时，「整树拷入+校验」段由 writer 并行完成（NDJSON 事件流，宿主 `routeSyncLine` 纯函数路由进 setProgress/日志）；writer 缺位/不可执行 → 自动回落 bash cp 兜底（compat 层惯例）；writer 失败 exit 45 fail-closed（绝不静默重拷）。合并语义与 `cp -r` 对齐（staging 里 npm 装的 linux natives 保留，writer 只覆盖/新增 manifest 文件）。`bin/` 为构建产物不入库：`cargo build --release --target x86_64-unknown-linux-musl`（rust-lld 自包含，572KB）后复制到 bin/。**A/B 实测**：0.4.0-rc.1 镜像 22367 文件/451.7MB（virtiofs→ext4，16 workers）——旧 bash 拷贝段 284s → writer **9.5s（30×）**，digestOk=true 零失配；delta 模式暂走 bash（MVP 全量）。形式化：writer 核心 Verus 12 定理 0 errors（proofs/writer.rs）+ 穷举 21339/0（含路由真值表）。contract 103/0、smoke 全过（§15 接线回归）。 |
| 0.3.3 | 2026-12-27 | **进度脱离日志流（原地瞬态）+ 同步源准备 async 化**。① 进度模型对齐 listr2 `task.output` / cli-progress：五处进度回调（解包镜像/建账本/COPY_PROGRESS/DELTA_PROGRESS/心跳）改写 `state.progress` 单对象原地更新，**不再灌进 UI 日志流**（9p 下 451s ≈225 行进度把步骤/版本比对全顶出 40 行窗口的实证修复）；开始/完成事件（COPY_BEGIN/COPY_DONE/DELTA_BEGIN）仍进日志；NDJSON 侧节流（label 变化/≥10s/收尾，`progressNdjsonDue` 纯函数可测）；客户端日志框上方新增原地进度条（label + done/total 百分比 + MB + 已用时，复用 2s 轮询）。② 修「点同步后约 1 分钟无日志」：根因是 `syncKernelLocked` 首个 await 前同步跑 433MB `copyTreeSync` + 万级 sha256 `kman.build` 阻塞事件循环，2s 轮询得不到响应——`copyTreeAsync`/`scanMissingDepsAsync`/`ensureRealSyncSourceAsync`/`buildMirrorManifestAsync`（kernel-manifest 加 `walkAsync/sha256FileAsync/buildAsync/quickVerifyAsync`，每 50~500 项 setImmediate 让路）改为逐文件 await 不阻塞，期间轮询/日志/进度条持续刷新；sync API 语义与产物逐字段不变。smoke 增 §14（buildAsync digest 与 build 逐字节一致、copyTreeAsync 计数/幂等、进度不进日志、节流判定、路由接线）；contract 85/0、穷举 20871/0。 |
| 0.3.2 | 2026-12-27 | **内核同步日志步骤序号改为发射时动态分配**：序号硬编码在文案里，步骤重排后同步流显示成 ③①②④⑤⑥（skip 路径有 ⑤ 无 ④）。新增 `makeStepLogger()`（listr2 / Docker `Step N/M` 同款原则：序号是发射时点的属性，主步骤占号、缩进 detail 行不占号，每次独立从 ① 计），同步流 7 处 + 启动流 3 处硬编码序号全部改用——序号恒等于显示顺序，后续重排步骤不再烂。纯日志文案变化，同步/校验/清理逻辑零改动；contract 85/0、smoke 全过、穷举 20871/0。 |
| 0.3.1 | 2026-12-16 | **更新后自动清理旧版本备份 + 修复同步日志不刷新**：① 校验通过后只保留当前版本——自动删 C 盘旧 `kernel-mirror/dsh-<旧版>`、`work/` 旧版 manifest/delta 与 WSL 内 `agent-prev`/残留 staging（skip 路径补清历史残留；失败只记日志不影响同步；不再保留回退档）；② 全量 cp 每 2s `COPY_PROGRESS`、增量每 100 个 `DELTA_PROGRESS`、3s 静默心跳、stderr 逐行进日志、`runWslAsync` 跨 chunk 完整行缓冲；client store 改不可变更新修复 `useSyncExternalStore` 不重渲染 + 轮询 2s。契约 77→85 项，smoke 增第 13 节回归。 |
| 0.3.0 | 2026-12-06 | **工程化地基（P0+P1）**：内核账本（manifest+digest，两侧比对）＋显式状态机＋可编程错误码（retryable/hint）＋进程内单飞＋跨进程文件锁＋**增量同步**（`cp -al` 硬链接 + 只拷差异，<40% 才启用，失败自动降级全量）＋**镜像 GC**（保留第 2 版）＋NDJSON 日志（7 天）＋一键诊断包（不含密钥）＋`test/contract.mjs` 77 项契约。行为不变的部分：vendored 逐字节未改、token→cookie 代理、RPC 信封契约、`wsl --terminate` 永不调用。 |
| 0.2.12 | 2026-10-05 | **内核同步吃上 virtiofs + 可观测**：日志新增「同步源文件系统」行（`findmnt -no FSTYPE`），仍为 9p 时给出开启提示；本机实测开启 `[wsl2] virtiofs=true` 后同一份同步负载 **451s → 68s（6.6×）**，见下节基准表。插件只观测、不改机器级配置。 |
| 0.2.11 | 2026-10-05 | **修「失败原因被吞」**：受限令牌（DSH `workspace-write` 沙箱 → Low 完整性 shell）下 wsl.exe 的服务操作返回 `Wsl/E_ACCESSDENIED`（退出码 -1、UTF-16LE 写 stdout），vendored 后端只看退出码 → 面板误报「未检测到 WSL 发行版」。新增 `lib/wsl-preflight.js`（start 前服务探针 + RPC 边界幂等人话化），**vendored 原件逐字节未改**并由 `[vendored]` sha256 钉子守住；smoke 增 4 段回归。 |
| 0.2.10 | 2026-09-26 | 插件页简介按行呈现：新增 `locale/en+zh.json`（`meta.title`/`meta.description`）经 exports 供内核 `readPluginMeta` 读取；description 精简回一段话（此前堆积的逐版变更说明迁至本 README 与 git 历史）。 |

## 许可与第三方代码

- 本项目采用 **MITNC-1.1（MIT + No Capture License）**，详见 `LICENSE`；属 source-available 自定义许可（非 OSI 认证开源许可），GitHub 显示为 Other，`package.json` 按 npm 规范标 `SEE LICENSE IN LICENSE`。
- `lib/wsl-backend.js`（vendored 自 `dsh_desktop`）及 `lib/compat.cjs` 中的兼容片段来自 DSH Desktop（MIT，未改动）；其版权归原作者所有，按 MIT 许可随本仓库分发。
