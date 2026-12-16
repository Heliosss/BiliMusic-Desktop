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

`src-tauri/Cargo.toml` 中的平台专有 crate 必须位于对应的 `[target.'cfg(...)'.dependencies]` 条件块内，不得泄漏到全局 `[dependencies]`：

- macOS：`objc2*`、`mac-notification-sys`、Apple 基础桥接依赖（`objc2*` 允许出现在 macOS/iOS 的 Apple 条件块）。
- Windows：`windows`、`windows-*`、`winreg`、`webview2-com*`。
- Android：`tauri-plugin-android-player`、`jni`、`ndk` 等。
- iOS：`tauri-plugin-ios-player` 及 Apple 条件块依赖。
- Linux：`gtk*`、`webkit2gtk*`。

脚本解析 target 条件块并重新检查全局依赖与各条件块；发现全局泄漏或放错平台条件块时 `--check` 以非零状态退出。

## 校验入口

```sh
node scripts/plugins/m5-compat-matrix.mjs --check
node scripts/plugins/m5-compat-matrix.mjs --json
node --test tests/r17-platform-compat-matrix.test.mjs
cd src-tauri && cargo test --lib platform_adapter && cargo test --lib executable_package
npm run architecture:baseline:check
python3 scripts/release_changelog.py --check
```

`--check` 校验版本对齐、上游待合入状态、导出表、六个契约文件摘要、平台依赖隔离与四组兼容场景；`--json` 输出可重复的完整矩阵记录，`--baseline <40 位提交>` 可固定宿主基线 SHA。回归测试同时通过 esbuild 加载真实 `pluginRegistry.ts` 与 `plugin-sdk/contract.mjs` 验证必需/可选能力与未知权限拒绝，并核对架构例外清单已全量清零。
