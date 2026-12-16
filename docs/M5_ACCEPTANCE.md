# M5 R18 独立替换样本、兼容审计与验收手册

对应长期架构重构 M5 的 R18 最终交付演练。本轮交付独立替换样本、自动化 M5 验收与回退演练脚本（`scripts/plugins/m5-acceptance.mjs`）、兼容入口审计、操作手册、回归测试与变更记录，不修改任何外部兼容适配层，不扩张架构例外（M1..M5 例外均为 0），不代独立开发者执行替换演练，也不伪造真机验收结果。手册中的替换演练与真机验收当前均为 **PENDING**。

## 1. 候选基线信息

以下版本取自当前仓库源码；提交 SHA 与六个契约文件的 SHA-256 不写死在本文，统一由 [m5-compat-matrix.mjs](../../scripts/plugins/m5-compat-matrix.mjs) 读取当前工作区实时计算：

| 项目 | 来源 | 当前基线 |
| --- | --- | --- |
| 宿主应用基础版本 | `package.json`、`src-tauri/Cargo.toml` | `0.6.2` |
| 宿主 API 版本 | `packages/plugin-sdk/contract.mjs` | `HOST_API_VERSION = 2` |
| `@bilimusic/plugin-sdk` | `packages/plugin-sdk/package.json` | `1.7.0` |
| `@bilimusic/plugin-ui` | `packages/plugin-ui/package.json` | `1.2.0` |
| `@bilimusic/plugin-tools` | `packages/plugin-tools/package.json` | `1.4.0`（依赖 `@bilimusic/plugin-sdk` 精确版本 `1.7.0`） |
| 独立替换样本 | `packages/plugin-tools/examples/r18-independent-sample/` | `bilimusic-examples.r18-independent-sample@1.0.0`，`minAppVersion: 0.6.2`，覆盖 macos / windows / linux / ios / android / car / harmony |

实时基线与契约摘要通过下列命令获取，演练前把命令输出（`host.baselineSha` 与 `contracts.digests`）记录到演练执行记录中：

```sh
node scripts/plugins/m5-compat-matrix.mjs --check
node scripts/plugins/m5-compat-matrix.mjs --json
# 需要固定为某次提交的基线 SHA 时（40 位提交号）：
node scripts/plugins/m5-compat-matrix.mjs --json --baseline <40 位提交 SHA>
```

`contracts.digests` 固定包含六个契约文件，每项输出 `sha256` 与 `bytes`：

1. `packages/plugin-sdk/permissions.json`
2. `packages/plugin-sdk/limits.json`
3. `scripts/plugins/catalog.mjs`
4. `scripts/plugins/schema.mjs`
5. `tests/fixtures/ui-plugin/protocols.json`
6. `tests/fixtures/refactor-samples.json`

R17 矩阵记录的上游依赖仍为 `pending_upstream_pr`：`#220`（Rust 共享编解码 crate 与 `packages/plugin-platform`）与 `#222`（`#207` 运行时 blob/timeout 修复），R18 不重复实现。

## 1.1 验收证据分级（不得混淆）

`node scripts/plugins/m5-acceptance.mjs --json` 的报告把证据明确拆成三类，分别输出 `realHostChecks`、`ruleAndMicroBenchChecks` 与 `pendingExternalChecks`：

| 分类 | 含义 | 当前包含 |
| --- | --- | --- |
| `realHostChecks` | 通过真实打包、解包加载、宿主处理器、插件运行时激活与真实产品/宿主逻辑得到的自动化结果 | 真实打包并由真实运行时执行 `activate(sdk)` 的样本（`browse`/`resolve` 注册、`commands.bind` 打开标准页、`ui.js` 工厂渲染、刷新、按钮经生产 `entryHandlers` 的 `player.playList` 进入同一个真实 `usePlayerStore`/`EntryPlayer` 队列、在该按钮创建队列上人工换源与 `engine.advance` 队列前后切换）、架构例外 0/0、真实 `src-tauri/Cargo.toml` 平台隔离、R17 冻结锁文件 `docs/plugin-platform/m5-compat-lock.json` 比对、真实签名目录与安装器选包/拒装及篡改拒绝、真实 50 轮资源释放、真实撤权/切号/升级/同名重注册零迟到提交、真实临时目录卸载回退（含真实 Rust `PluginRegistry` 用例）与 M1–M5 宿主闭环 |
| `ruleAndMicroBenchChecks` | 规则级兼容校验与 Node 侧注册表/会话索引微基准 | 冻结矩阵规则校验、旧包/旧宿主兼容规则场景；`idleRegistryMicroBench`（与 `idlePluginsStartupPerf` 同源）**仅衡量 Node 侧宿主注册表与会话索引开销，不代表整机冷启动首帧或常驻原生进程 worker 达标** |
| `pendingExternalChecks` | 必须在外部环境或真实设备完成、当前明确保持 `status: "pending"` 的项 | 另一位开发者独立替换演练（`docs/M5_ACCEPTANCE.md` 第 3 节）、多端真机验收、整机冷启动首帧与常驻原生 worker 实测、外部官方真实签名原包 `licpp.music-charts@0.2.4` 本地对照、Sunsy30 `#220`/`#222` 合入后联调 |

自动化脚本不会把 `pendingExternalChecks` 标记为通过，也不会用构造样本或 Node 微基准代替真机、整机性能或外部官方原包验证。R18 验收只替换音频设备输出、网络媒体回复、系统桥接和内容可见性空回复，已打开标准页的 session、内容注册表、事件上下文、`usePlayerStore`、`EntryPlayer` 与 `entryHandlers` 位于同一个打包模块；结果中的 `substitutionBoundary` 明列这些替身边界。`engine.advance` 只证明队列前后切换，不冒充真实锁屏或系统媒体键验收。

### 1.2 普通 Node 测试与完整原生验收的分工

`runM5Acceptance(rootDir, options)` 通过显式选项 `includeRustHostTests` 区分两种模式，CLI `node scripts/plugins/m5-acceptance.mjs` 与 `--json` 默认 `includeRustHostTests: true`：

- **普通 Node 测试模式**：`npm test` 中的 `tests/r18-independent-replacement.test.mjs` 调用 `runM5Acceptance(root, {includeRustHostTests: false})`，不调用 `cargo test --lib`。此模式报告仍明确区分结果层级：`nodeChecksPassed` 表示所有 Node 层检查是否通过；`nativeHostVerified` 严格为 `false`（仅当全部 3 条 Rust 回退宿主测试实际执行并全部通过时才为 `true`）；`fullAcceptance` 仅在 `nodeChecksPassed && nativeHostVerified` 时为 `true`；`ok` 仅在 `fullAcceptance === true` 时为 `true`；`rollbackDrill.rustHostVerification` 为 `'not_executed'`，并在 `rollbackDrill.rustHostVerificationReason` 写明跳过原因。因此普通 Node 测试绝不冒充完整验收通过，且 Android/iOS/`checks-windows` CI 不再承担桌面 Rust 依赖或冷编译。
- **完整桌面原生验收模式**：`node scripts/plugins/m5-acceptance.mjs`（含 `--json`）执行完整验收，实际运行全部 3 条真实 Rust `PluginRegistry` 回退宿主测试且每条必须匹配并运行通过 `>= 1` 条用例；通过时 `nativeHostVerified === true`、`fullAcceptance === true`、`ok === true`、`rollbackDrill.rustHostVerification === 'passed'`，失败时为 `'failed'` 且 `ok === false`。桌面 CI 的 `checks` job 在 `npm run test:rust` 与 `npm run bindings:check` 之后执行该完整命令，复用本地已编译的桌面 Rust 缓存并保持 100% 验收强度。
- **失败诊断**：`formatAcceptanceFailureDiagnostics(report)` 汇总所有失败检查项名、失败断言 label 与详情，以及每条失败 Rust 测试的 `filter`、`status`、`signal`、`error`、`runningCount`、`passedCount`、`matchedTests` 与 stderr/stdout 摘要。CLI 失败时也会将该诊断输出到 stderr；`tests/r18-independent-replacement.test.mjs` 在总断言前输出诊断，使日志直接定位具体失败项而非只剩 `false !== true`。

## 2. 保留兼容适配层清单与移除条件

对应 `scripts/architecture-baseline.mjs` 中 `compatibilityEntries()` 的全部 8 条条目。本轮逐项保留，不删除、不放宽架构守卫，也不减少对应测试。

| ID | 路径 | 领域 / 类型 | 保留原因 | 目标里程碑 / 任务 | 逐项移除条件 |
| --- | --- | --- | --- | --- | --- |
| `desktop-api-forwarding` | `src/services/desktopApi.ts` | services / compatibility-facade | 保留旧命令转发与类型转导出，调用方分批迁移到领域模块后删除重复实现。 | M5 / R18 | 所有调用方迁移到领域模块且无受支持旧调用者后，删除转发与类型重导出。 |
| `local-queue-legacy-migration` | `src/features/player/queueJournal.ts` | player / legacy-migration | 首次迁移 `resonance-player-v1` 到本机 SQLite 队列表，保留 `local_queue_legacy` 原始快照供回退演练。 | M2 / R04 | 旧版回退演练完成，且不再需要从 `resonance-player-v1` 或 `local_queue_legacy` 快照恢复后移除。 |
| `player-legacy-storage-merge` | `src/features/player/playerStore.ts` | player / legacy-storage | 旧队列字段 `queueOrder`、`hiddenQueueTracks` 与本地曲目仍由持久化合并逻辑兼容读取。 | M2 / R04 | 旧队列字段与本地曲目完成迁移，并确认无需继续兼容读取后移除。 |
| `local-queue-storage-legacy` | `src-tauri/src/infrastructure/playback_queue.rs` | storage / legacy-storage | 本机队列表保留旧快照读取与备份命令，旧版回退恢复流程仍依赖该兼容入口。 | M2 / R06 | 旧版回退恢复流程结束，且本地队列不再读取旧快照与备份命令后移除。 |
| `sync-v2-historical-upgrade` | `src-tauri/src/sync/upgrade_merge.rs` | sync / legacy-compat | V1 首次导入、旧本地资料合并与历史库回退重放保持现有 V2 格式和合并规则。 | M4 / R14 | V1 首次导入与旧资料合并回退窗口结束，且确认不再需要历史库重放后移除。 |
| `sync-v2-legacy-cloud-transport` | `src-tauri/src/sync/cloud_transport.rs` | sync / legacy-compat | 未使用的旧云传输格式集中隔离，保留旧配置识别且不静默清除配置。 | M4 / R14 | 确认无旧云传输配置需要识别，且兼容窗口结束后移除。 |
| `plugin-declaration-v1` | `scripts/plugins/catalog.mjs` | plugins / legacy-format | 旧目录声明 `declaration/1` 与执行包投影并行，兼容旧客户端目录解析。 | M5 / R17 | 旧客户端全部支持新目录声明，且 `declaration/1` 兼容投影不再需要后移除。 |
| `plugin-bmplugin-v1` | `src/services/pluginRegistry.ts` | plugins / legacy-format | `bmplugin/1` 清单与 `minAppVersion 0.6.0` 旧包继续参与兼容性与安装校验。 | M5 / R17 | 旧 `bmplugin/1` 包与 `minAppVersion 0.6.0` 兼容窗口结束，且不再需要安装校验后移除。 |

此外按任务约束继续保留以下兼容边界：`browse/resolve v1` 内容协议、`catalog.lyrics-search v1` 宿主契约、旧队列迁移与备份命令。

### `src/app/localPlayback.ts` 审计结论

R15 已将 `src/app/mainWindowRuntime.ts` 改为委托 `src/runtime/bootAssembly.ts`，启动装配通过 `bootAssembly.ts` 直接导入 `src/runtime/localPlayback.ts`。R18 再次核对生产静态导入、动态导入、测试和架构清单：没有调用方引用 `src/app/localPlayback.ts`，`tests/main-window-runtime.test.mjs` 与 `tests/r15-minimal-boot-recovery.test.mjs` 验证的是 `bootAssembly` 的 `localPlayback` 模块 id，而非该转发文件。按 #209 的最小兼容面要求已删除这个无调用方的内部转发文件；`src/runtime/localPlayback.ts` 仍由 `bootAssembly` 使用，外部兼容入口不受影响。架构基线文件数与兼容清单不变。

## 3. 另一位开发者独立替换演练操作手册

**当前状态：PENDING（待另一位独立开发者执行）**。本阶段只提供可独立修改的样本包与判定标准，不代替执行、不预填通过结论。

### 3.1 前置准备

1. 在工作区外克隆或复制冻结宿主检出，记录 `git rev-parse HEAD`，并运行 `node scripts/plugins/m5-compat-matrix.mjs --json` 保存输出（宿主版本、`hostApiVersion`、SDK/UI/Tools 版本与六个契约摘要）。演练期间宿主源码、SDK、UI、Tools、契约文件与原始签名包均不得修改。
2. 准备冻结的真实签名原包 `licpp.music-charts@0.2.4`（来自官方 Release），独立计算并记录 SHA-256；与 `docs/M3_ACCEPTANCE.md` 记录的 `5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff` 核对一致后再使用。
3. 构建公开工具链并确认 CLI 可用：`npm run build:plugin-tools`，确认 `packages/plugin-tools/dist/cli.mjs` 存在。使用 Node.js 22 或更新版本。
4. 准备独立作者目录（如 `/tmp/r18-independent-author`）与临时构建输出目录（如 `/tmp/r18-sample-build`），不要把 `.bmplugin` 或依赖目录留在宿主工作区。

### 3.2 独立修改样本

1. 仅复制 `packages/plugin-tools/examples/r18-independent-sample/` 到独立作者目录（或另开一次性分支并在其中修改）。只允许修改 `code/main.js`、`code/ui.js`、`README.md`，按演练目的递增 `manifest.json` 版本（例如 `1.0.1`）。
2. 建议修改点：替换 `TRACKS` 中至少一首曲目的标题/歌手/顺序，修改 `DIRECTORY` 或 `LIST_REVISION`，调整 `SOURCES` 候选视频 ID，修改标准页刷新提示与按钮文案。至少验证“同一宿主、只换签名合规的新包，界面与解析结果随包内静态数据改变”。
3. 检查包内代码不得出现对 `src/`、`src-tauri/`、`native/`、`platforms/` 的导入，也不得依赖宿主私有类型或内部文件。

### 3.3 打包与对照

1. 校验并构建两次，记录两次 `sha256` 与包路径：

```sh
node packages/plugin-tools/dist/cli.mjs validate /tmp/r18-independent-author
node packages/plugin-tools/dist/cli.mjs build /tmp/r18-independent-author --output /tmp/r18-sample-build/r18-independent-sample.bmplugin
```

2. 把新包与 `licpp.music-charts@0.2.4` 分别安装到同一冻结宿主的独立测试资料目录（临时签名目录或本机测试目录），记录两份包的实际 SHA-256 与安装结果。
3. 在冻结宿主打开样本命令 `open` 与标准页 `songs`，检查榜单标题/歌手与独立修改后的静态数据一致；触发“刷新榜单”后状态更新；触发“播放第一首”或列表点击时通过 `player.playList` 进入队列并按 `resolve` 候选源播放；对照原音乐榜包的入口、目录、解析与播放结果，确认二者互不覆盖且原包行为未回退。若环境无真实音频或签名安装条件，明确标注该子项未完成，不以模拟结果代替。

### 3.4 通过 / 失败判定标准

| 项目 | 通过标准 | 失败判定 |
| --- | --- | --- |
| 工具链校验 | `validate` 退出码 0，输出 `bilimusic-examples.r18-independent-sample <版本> valid` | 清单、权限、组件、入口或提供者校验报错 |
| 独立打包 | `build` 产出 `.bmplugin`，重复构建摘要一致（同一目录与源码下） | 构建失败、产物不稳定或依赖宿主私有源码 |
| 包边界 | 包内代码仅使用标准 JS 与公开 SDK/UI 约定，无私有模块导入 | 出现 `src/`、`src-tauri/`、`native/`、`platforms/` 导入或宿主内部路径 |
| 换包生效 | 修改后的榜单、文案与候选源在冻结宿主中可见，且只有包内数据变化 | 修改未生效、需要改宿主才能生效或依赖未声明的宿主分支 |
| 原包对照 | `licpp.music-charts@0.2.4` 原包 SHA 未变、可正常安装运行，与样本互不冲突 | 原包摘要被改、安装失败或原包行为回退 |
| 与冻结基线一致 | 宿主流水中的版本、`HOST_API_VERSION` 与六个契约摘要与演练开始时记录一致 | 演练期间改了宿主、SDK、UI、Tools 或契约文件 |

演练结束后在交付记录中填写执行人、日期、冻结提交 SHA、六项契约摘要、两份包 SHA-256、各平台实际结果与未覆盖项。未执行前状态保持 **PENDING**（对应报告中的 `pendingExternalChecks.independentDeveloperDrill` 与 `pendingExternalChecks.officialReleaseComparison`）。

仓库内的 `tests/r18-independent-replacement.test.mjs` 会把样本复制到临时目录修改标题与候选 BV、在外部提供预期值，再执行打包 → 解包 → 激活 → 标准页点击播放，证明修改确实进入按钮创建的真实播放队列；它是仓库内部回归与故障注入自测（含产品 `player.playList` 抛错与无用户手势拒绝），**不计作另一位独立开发者的签收**，不改变上述 PENDING 状态。

## 4. R15–R18 最小回退集与逆序回退演练

R15–R18 不引入新的数据库 schema 变更；回退代码时应保留用户资料目录与数据库原样，先备份再操作。最小回退集按交付批次划分：

| 批次 | 提交 | 最小回退集（源码 / 文档 / 测试） |
| --- | --- | --- |
| R18 | 本次独立替换交付 | 新增 `packages/plugin-tools/examples/r18-independent-sample/`、`scripts/plugins/m5-acceptance.mjs`、`tests/r18-independent-replacement.test.mjs`、`docs/M5_ACCEPTANCE.md`、`docs/changes/refactor-r18-independent-replacement.json`；删除无调用方转发文件 `src/app/localPlayback.ts` |
| R17 | `f54323c8` | `src-tauri/src/infrastructure/plugins/platform_adapter.rs` 及对应测试、`scripts/plugins/m5-compat-matrix.mjs`、`docs/plugin-platform/M5_COMPATIBILITY_MATRIX.md`、`tests/r17-platform-compat-matrix.test.mjs`、`docs/changes/refactor-r17-platform-compat-matrix.json` 及关联的 Rust/TS 辅助提取 |
| R16 | `66f21f8f` | `src/features/plugins/capabilitySelection.ts`、`workspace.ts` / `pluginRegistry.ts` / `host.ts` 撤权与状态写入用例改动、`ExtensionsSettings.tsx`、`PluginInstallPlan.tsx`、`tests/r16-capability-lifecycle.test.mjs`、`docs/changes/refactor-r16-capability-lifecycle.json` |
| R15 | `ed8bd7bb` | `src/runtime/bootAssembly.ts`、`src/runtime/recovery.ts`、`src/runtime/RecoveryShell.tsx`、大屏入口装配改动、Rust `startup_recovery` 及测试、`tests/r15-minimal-boot-recovery.test.mjs`、`docs/changes/refactor-r15-minimal-boot-recovery.json` |

逆序回退演练步骤（演练前记录当前 `HEAD` 与工作区状态，确认没有未提交改动；以下以临时分支或可恢复副本执行，不直接重写共享历史）：

1. **回退 R18（R18 → R17）**：删除 R18 新增的样本包、`scripts/plugins/m5-acceptance.mjs`、`tests/r18-independent-replacement.test.mjs`、`docs/M5_ACCEPTANCE.md` 与 R18 变更条目，或对 R18 交付提交执行 `git revert --no-commit` 后检查工作区。验证：`npm run format:check`、`python3 scripts/release_changelog.py --check`、`node --test tests/architecture-boundaries.test.mjs tests/architecture-guards.test.mjs`，确认回到 R17 基线且兼容条目仍为 8 条、架构例外为 0。
2. **回退 R17（R17 → R16）**：恢复 R17 提交涉及的矩阵脚本、文档、样本适配器与测试，或 `git revert --no-commit f54323c8`。验证：`node --test tests/architecture-boundaries.test.mjs tests/architecture-guards.test.mjs`、`npm run architecture:baseline:check`（若基线快照包含 R17 条目需按回退后状态一致处理）、`python3 scripts/release_changelog.py --check`；确认无残留的平台适配器注册或上游 `#220/#222` 占位记录。
3. **回退 R16（R16 → R15）**：恢复 R16 的能力选择、撤权隔离与插件状态写入用例改动，或 `git revert --no-commit 66f21f8f`。验证：`node --test tests/r16-capability-lifecycle.test.mjs tests/architecture-guards.test.mjs`（该测试在 R16 引入，回退时同步移除）与其余插件/播放回归；确认不遗留半套 `capabilitySelection` 引用。
4. **回退 R15（R15 → 回退前）**：最后按需恢复 R15 启动装配、恢复入口与 Rust `startup_recovery`，或 `git revert --no-commit ed8bd7bb`。验证：`node --test tests/r15-minimal-boot-recovery.test.mjs tests/main-window-runtime.test.mjs`（随回退同步调整测试集）、`npm run format:check` 与相关启动/恢复回归；确认普通版与大屏入口仍能按旧装配启动且数据库不被清理。

每一步都记录回退后的 `git status --short`、测试命令输出与实际的架构例外统计；任一步失败时停止并回到上一步检查点，不跳过验证继续回退。

## 5. 多端真机验收待验清单

**当前状态：PENDING（待用户在真机完成）**。以下所有平台条目均未执行，本阶段不填通过结果，也不以代码测试或模拟器结果替代。每项需记录：操作系统版本、实际 WebView/引擎版本与 ABI（涉及旧 WebView 时）、测试包 SHA-256、宿主提交、步骤截图与日志（遵循共享诊断允许列表）。

| 平台 | 待验项目 | 状态 |
| --- | --- | --- |
| macOS | 样本命令与标准页打开、刷新/播放动作、消息与浅深主题、桌面窄窗口布局、与 `licpp.music-charts@0.2.4` 对照 | PENDING |
| Windows | 同 macOS，另含 Windows WebView2 版本记录、窄窗口与高 DPI | PENDING |
| Linux | 同 macOS，另含实际 WebKitGTK 版本记录 | PENDING |
| iOS | 手机/平板安全区与原生文本选择、标准页触控、音频播放、前后台切换、撤销授权与重装样本 | PENDING |
| Android 手机 / 平板 | 安全区、触控与返回手势、标准页渲染、音频播放、撤销授权与覆盖安装样本 | PENDING |
| 车机 / TV | 大屏/车机布局、遥控焦点与 `data-focus` 入口（如适用）、目录与播放动作、样本与音乐榜对照 | PENDING |
| 鸿蒙 | ArkTS 容器与标准页渲染、权限授权/撤销、后台播放与回前台 | PENDING |

每一端还需覆盖：仅安装样本包、仅安装音乐榜原包、两者同时安装、停用/卸载/重新启用、权限拒绝与撤销后的页面关闭、断网/超时后的重试提示，以及记录实际产出的包摘要与安装结果。整机冷启动首帧与常驻原生进程 worker 实测也归入本节待验范围，Node 侧 `idleRegistryMicroBench` 不作为该项证据。全部真机项目完成并由用户确认后，才可将本节状态更新为 completed（对应报告中的 `pendingExternalChecks.realDeviceVerification` 与 `pendingExternalChecks.coldStartFirstFrameAndPersistentWorker`）。
