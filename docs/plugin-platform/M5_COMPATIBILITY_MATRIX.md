# M5 跨平台装配与版本兼容矩阵

对应 [#209](https://github.com/licpp/BiliMusic-Desktop/issues/209) 的 R17。本文记录跨平台能力装配规则、宿主与插件工具链各仓版本关系，以及自动化校验入口。表内数字以仓库当前源码为准，实际检查由[矩阵脚本](../../scripts/plugins/m5-compat-matrix.mjs)实时读取文件并计算摘要。

## 跨平台能力装配规则

插件包声明自己的 `platforms`、权限名称、`required` 和可选的权限 `platforms` 子集。宿主只在实际平台、实际授权和可执行宿主能力同时满足时开放入口：

- **必需能力（`required: true`）**：当前平台缺少实现或未向该平台开放时，发布的 `compatible` 校验不通过。目录存在其他兼容版本时回退选择最高兼容旧版本；没有兼容版本时拒绝安装或启用。不得把必需能力降级为静默失败。
- **可选能力（`required: false`）**：缺少实现或平台不适用时不阻断安装和更新，只停用对应入口。`pluginCapability` / `host.getInfo().capabilities` 返回明确的不可用状态：权限限定了其他平台时返回 `platform_excluded`；宿主未内置或未向当前平台开放时返回 `implementation_missing`（宿主不支持）。插件应保留基础能力与页面。
- **非目标端隔离**：仅桌面可用的适配样本集中在 `src-tauri/src/infrastructure/plugins/platform_adapter.rs`，只在 `cfg(test)` 或 `feature = "test-platform-adapter"` 下编译，不进入生产二进制。目标桌面系统使用条件编译探针并注册 `desktop.window_probe`；Android、iOS、车机、鸿蒙及其他桌面系统不编译探针、不注册任何平台专有方法（`registered_methods(platform).is_empty()`），调用返回 `UnsupportedPlatform`。基础跨平台能力不依赖该适配器。
- **授权与句柄生命周期**：调用前校验显式授权；句柄绑定实例和授权版本。撤权或停止实例后旧句柄立即失效（`PermissionDenied` / `StaleHandle`），活跃句柄与监听器计数归零，重新授权也不会复活旧版本句柄。
- **旧客户端权限边界**：旧客户端只识别已知权限子集。遇到未识别的必需权限时拒绝选择或安装，解析过程不崩溃；契约校验 `validateManifest` 对未知权限名直接返回 `invalid_argument`。

## 跨仓版本兼容矩阵

| 组件 | 位置 / 来源 | 当前基线 | 兼容与协作约定 |
| --- | --- | --- | --- |
| 应用基础版本 | `package.json`、`src-tauri/Cargo.toml` | `0.6.2` | 两端版本必须一致；脚本校验 `versionsAligned`。 |
| 宿主 API 版本 | `packages/plugin-sdk/contract.mjs` | `HOST_API_VERSION = 2` | 清单 `hostApiVersion` 仅接受 `1` 或当前宿主版本；新增字段依赖最低应用版本与能力探测。 |
| Rust 共享编解码 crate | `crates/plugin-platform-codec` | `pending_upstream_pr`（`pending_pr_220`），PR `#220`，维护者 Sunsy30 | 尚未合入，R17 不重复创建。合入后由宿主、安装器和 CLI 共同引用，并在此矩阵补充摘要与版本。 |
| 环境类型包 | `packages/plugin-platform` | `pending_upstream_pr`（`pending_pr_220`），PR `#220`，维护者 Sunsy30 | 尚未合入，R17 不重复创建。合入后由 `@bilimusic/plugin-sdk` 与 `@bilimusic/plugin-tools` 声明同版本依赖。 |
| `#207` 运行时修复 | `#222`（`fix/207-p0-blob-timeout`） | `pending_upstream_pr`（`pending_pr_222`），PR `#222`，维护者 Sunsy30 | 尚未合入，R17 不重复实现 blob/timeout 修复。合入后核对契约摘要并把状态更新为 `present`。 |
| `@bilimusic/plugin-sdk` | `packages/plugin-sdk/package.json` | `1.7.0` | 导出 `.`、`./view`、`./contract`、`./theme`、`./permissions`、`./limits`。 |
| `@bilimusic/plugin-ui` | `packages/plugin-ui/package.json` | `1.2.0` | 导出 `.`、`./preact`；与 SDK 和宿主渲染协议保持同一发布波次。 |
| `@bilimusic/plugin-tools` | `packages/plugin-tools/package.json` | `1.4.0` | 依赖的 `@bilimusic/plugin-sdk` 必须与 SDK 包版本完全一致；导出 `.`、`./core`。 |
| 权限与限额契约 | `packages/plugin-sdk/permissions.json`、`packages/plugin-sdk/limits.json` | 由脚本计算 SHA-256 | 修改任一文件必须同步生成权限/限额与契约校验。 |
| 目录与协议契约 | `scripts/plugins/catalog.mjs`、`scripts/plugins/schema.mjs`、`tests/fixtures/ui-plugin/protocols.json`、`tests/fixtures/refactor-samples.json` | 由脚本计算 SHA-256 | 安装器、CLI 与测试夹具共用同一目录/协议形状。 |
| 安装器兼容校验 | `src-tauri/src/infrastructure/plugins/executable_package.rs`、桌面安装链 | `bmplugin/1`、宿主 API v1/v2 | 多版本目录按平台、最低应用版本、页面引擎和必需能力回退；可选能力缺失允许安装；未知必需权限拒绝。 |
| 外部插件仓库 | `BiliMusic-Plugins` 的 `catalog-v4.json`、签名包与镜像 | 与客户端同步发布 | 先完成 `#220`（编解码共享 crate 与环境类型包）和 `#222` 修复，再发布宿主与 SDK/UI/CLI；随后更新外部目录和签名包，最后同步官网与镜像。发布时必须保留旧客户端兼容的目录声明与兼容发布，撤回和权限扩张重新授权沿用现有规则。 |

## 兼容场景矩阵

[矩阵脚本](../../scripts/plugins/m5-compat-matrix.mjs)固定覆盖四组场景定义：

| 场景 ID | 组合 | 断言 |
| --- | --- | --- |
| `old-package-new-host` | 旧包 × 新宿主 | `bmplugin/1` 旧包继续按平台、`minAppVersion` 和必需能力判断；必需能力缺失时回退兼容旧版本或拒绝，可选能力缺失不阻断基础功能。 |
| `old-host-compatible-catalog` | 旧宿主 × 兼容目录 | 目录保留旧声明与兼容发布投影；旧客户端拒绝未知必需权限且不崩溃。 |
| `new-package-new-host` | 新包 × 新宿主 | SDK、UI、工具链版本与依赖对齐，导出表、协议与契约摘要一致；`validateManifest` 严格校验。 |
| `all-extensions-disabled` | 全禁用扩展 | 全部扩展停用或卸载后基础播放、曲库、同步和页面可用，无残留句柄、监听器或平台依赖。 |

## 平台依赖隔离

`src-tauri/Cargo.toml` 中的平台专有 crate 必须位于对应的 `[target.'cfg(...)'.dependencies]` 条件块或裸目标三元组块内，不得泄漏到全局 `[dependencies]`。脚本通过 `cargo metadata --offline --no-deps --format-version=1 --manifest-path src-tauri/Cargo.toml` 读取结构化清单，按 `manifest_path` 精确匹配根包（`bilimusic-desktop`）并只检查根包自身的 `dependencies` 数组：仅纳入 `dep.kind === null` 的普通运行/目标依赖，忽略 `dev` 与 `build` 依赖，并以真实包名 `dep.name` 归并（因此支持分表 `[dependencies.winreg]`、目标分表 `[target.'cfg(target_os = "windows")'.dependencies.winreg]`、多行表以及 `foo = { package = "winreg" }` / `[dependencies.win_alias] package = "winreg"` 重命名），同时从根包 `version` 读取 `cargoPackageVersion`；`dep.target` 为 `null` 时进入全局依赖，为 `cfg(...)` 或裸目标三元组时按原始条件表达式组成目标块。该调用严格离线且只读，不联网、不修改 `Cargo.lock`，`--check` 也不会重写冻结锁；`cargo metadata` 执行失败（如非法 TOML 或清单无法读取）必须明确报错并使 `--check` 非零退出。脚本同时按 `.github/workflows/release-all.yml`、`release-publish.yml`、`android.yml`、`ios.yml`、`build.yml`、`scripts/release_build.py` 与 `scripts/android-target.mjs` 核对实际构建目标，先读取每个真实目标三元组的 `rustc --print cfg --target <triple>` 事实集合，再按平台汇总：

| 平台 | 目标三元组 |
| --- | --- |
| `macos` | `aarch64-apple-darwin`、`x86_64-apple-darwin` |
| `windows` | `x86_64-pc-windows-msvc`、`aarch64-pc-windows-msvc` |
| `linux` | `x86_64-unknown-linux-gnu` |
| `android` | `aarch64-linux-android`、`armv7-linux-androideabi` |
| `ios` | `aarch64-apple-ios` |
| `harmony` | `aarch64-unknown-linux-ohos` |

目标差异说明：`scripts/tauri.mjs` 为 `x86_64-linux-android`、`i686-linux-android`、`aarch64-apple-ios-sim` 与 `x86_64-apple-ios` 生成绑定，但发布工作流与 `scripts/release_build.py` 只构建上表三元组；因此 Android 发布 ABI 为 `aarch64` 与 `armv7` 两项。`src-tauri/build.rs` 没有自定义 `cargo:rustc-cfg`，`tauri-build` 的 `desktop` / `mobile` 别名也不在 `rustc --print cfg` 事实内，目标依赖中使用这类无法确认的谓词会报 `uncovered` 并失败。校验只核对根包普通运行/目标依赖（`dep.kind === null`），`dev-dependencies` / `build-dependencies` 不进入平台隔离规则。

脚本内置 Rust `cfg(...)` 递归下降解析器与三值求值器（`true` / `false` / `unknown`），支持 `all(...)`、`any(...)`、`not(...)`、键值对（含 `target_feature`、`target_has_atomic` 等同名多值键）、裸谓词（`unix`、`windows` 等）以及裸目标三元组块。求值先固定每个目标三元组的事实集合，再汇总到平台；`platformDependencies.tripleEvaluations` 记录每个三元组的 `available`、`facts`、各块求值结果与有效依赖，`platformDependencies.platformEvaluations` 与 `effectiveDependenciesByTarget` 给出平台汇总。

平台专有依赖规则在全部非允许目标上求值结果必须严格为 `false`，任一越界输出「依赖名 + 原始条件表达式 + `平台 (目标三元组)`」。若目标 cfg 无法读取（`rustc` 失败、三元组事实缺失）、`cfg` 解析失败，或条件含无法确认的键/谓词，脚本必须输出带目标、平台、条件、依赖和原因的 `uncovered` 项并失败，`isolated` 与退出码不能为通过：

- macOS / Apple：`objc2*` 仅允许 macOS 与 iOS；`mac-notification-sys`、`cocoa`、`core-foundation*` 仅允许 macOS。
- Windows：`windows`、`windows-*`、`winreg`、`webview2-com*` 仅允许 Windows。
- Android：`tauri-plugin-android-player`、`jni`、`ndk` 等仅允许 Android。
- iOS：`tauri-plugin-ios-player` 仅允许 iOS。
- Linux：`gtk*`、`webkit2gtk*` 仅允许 Linux 且不得泄漏到鸿蒙；例如 `cfg(all(target_os = "linux", not(target_env = "ohos")))` 在 `linux` 为 `true`、在 `harmony` 为 `false`。去掉 `not(target_env = "ohos")` 或写成 `any(target_os = "linux", target_env = "ohos")` 会被判定越界。

负向回归用例覆盖 `any(target_os = "windows", target_os = "linux")` 携带 `winreg`、`not(target_os = "macos")` 携带 `winreg`、`gtk` 条件泄漏到鸿蒙、`any(target_os = "windows", all(target_os = "linux", target_arch = "x86_64"))` 在 Linux x86_64 越界、合法 Windows x86_64 限定、Windows ARM64/x86_64 的 `target_arch` 与裸三元组分歧、未知谓词/未知键与缺失目标事实的 `uncovered` 失败、不可解析的 `cfg(...)`、合法 Windows 目标分表 `[target.'cfg(target_os = "windows")'.dependencies.winreg]`、全局分表 `[dependencies.winreg]` 越界、重命名依赖 `win_alias = { package = "winreg" }` 越界、非法 TOML 导致 `cargo metadata` 失败时显式报错且 `--check` 非零退出，以及 `--check` 不重写锁文件，均要求 `collectCompatMatrix` / `validateCompatMatrix` 与 CLI `--check` 给出对应结论。

## 冻结清单与版本锁定

`docs/plugin-platform/m5-compat-lock.json` 是仓内冻结锁文件，生成与对照彻底分离：

```sh
# 重新生成冻结清单（修改契约文件或包版本后显式执行）
node scripts/plugins/m5-compat-matrix.mjs --freeze docs/plugin-platform/m5-compat-lock.json

# 默认对照 docs/plugin-platform/m5-compat-lock.json；--lock 可指定自定义锁文件
node scripts/plugins/m5-compat-matrix.mjs --check
node scripts/plugins/m5-compat-matrix.mjs --check --lock <lock.json>
```

冻结清单锁定 `host.packageVersion`、`host.cargoPackageVersion`、`host.hostApiVersion`、三个插件包的版本 / 导出表 / 依赖、六个契约与样本文件的真实 `sha256` 与 `bytes`，以及传入外部输入时可选的外部签名目录文件摘要与签名包摘要。`--check` 逐项比对实时计算结果，任一条目（哪怕改动 1 个字节的契约/样本文件或只修改包版本号）都会失败并输出 `字段: expected ..., actual ...` 差异。脚本导出 `createCompatLock(matrix)` 与 `compareCompatLock(matrix, lock)` 供回归测试和后续 R18 复用；`--root <dir>` 可指向临时副本做隔离验证。

## 签名目录与实包校验

`verifyCatalogAndInstallerMatrix(rootDir, options)` 以及 CLI 参数串联真实签名目录、签名包与宿主安装器选包逻辑：

```sh
node scripts/plugins/m5-compat-matrix.mjs --check \
  --catalog <签名目录> --package <真实 .bmplugin 路径> \
  --public-key <公钥 PEM> [--recovery-public-key <PEM>] [--verify-v2] [--verify-v3] [--desktop-only]
```

- **真实签名目录**：通过 `scripts/plugins/catalog.mjs` 的 `verifyDistribution` 校验目录签名、目录结构与包摘要（`--verify-v2` / `--verify-v3` / `--desktop-only` 与目录发布模式对应）。
- **真实签名原包**：读取并校验 `.bmplugin` 归档、`packages/plugin-sdk/contract.mjs` 的 `validateManifest`，与目录中发布条目的 `sha256` / `size` 及 `verifyExecutableManifest` 交叉核对。
- **新旧宿主选包**：加载真实 `src/services/pluginRegistry.ts` 的 `pluginReleases` / `pluginCapability` / `supportsPluginPermission`，验证旧包（`minAppVersion: 0.6.0`）在新宿主（`0.6.2`）可选、旧宿主（`0.5.0` 或仅旧权限集）回退兼容旧版或拒绝更高版本/未支持必需权限、新包在新宿主可选、必需能力缺失拒装、可选能力缺失降级不阻断。
- **篡改拒绝**：签名目录或包内容篡改 1 个字节均严格拒装；函数同时主动执行 1 字节篡改自检并写入报告。
- **待外部实物的边界**：未传入官方线上实包 `licpp.music-charts@0.2.4`（期望 SHA-256 `5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff`）时，报告将该外部实物对照项明确标为 `status: "pending"` 并提示通过 `--package <path>` 传入本地文件；测试构造的签名样本只用于验证流程，不会被当作外部官方真包通过。

`--freeze` 与 `--catalog` / `--package` / `--public-key` 同时使用时，会把已校验的外部目录文件摘要与签名包摘要写入锁文件的 `external` 条目；`--check` 携带相同外部输入时同时比对这部分摘要。

## 校验入口

```sh
node scripts/plugins/m5-compat-matrix.mjs --freeze docs/plugin-platform/m5-compat-lock.json
node scripts/plugins/m5-compat-matrix.mjs --check
node scripts/plugins/m5-compat-matrix.mjs --json
node scripts/plugins/m5-compat-matrix.mjs --check --catalog <签名目录> --package <真实 .bmplugin> --public-key <PEM>
node --test tests/r17-platform-compat-matrix.test.mjs
cd src-tauri && cargo test --lib platform_adapter && cargo test --lib executable_package
npm run architecture:baseline:check
python3 scripts/release_changelog.py --check
```

`--check` 校验版本对齐、上游待合入状态、导出表、六个契约文件摘要、基于 `cargo metadata --offline --no-deps` 结构化根包直接依赖读取的平台 `cfg` 全量求值与依赖隔离、四组兼容场景，并对照冻结清单输出差异；`--json` 输出可重复的完整矩阵记录与校验结果；`--baseline <40 位提交>` 可固定宿主基线 SHA。回归测试使用临时副本固化 `cfg(...)` 越界与锁文件差异负向用例，并通过 `scripts/plugins/catalog.mjs` 真实签发流程构造签名目录与 `.bmplugin` 实包，校验新旧宿主选包、必需/可选能力回退与 1 字节篡改拒装，同时核对架构例外清单已全量清零。
