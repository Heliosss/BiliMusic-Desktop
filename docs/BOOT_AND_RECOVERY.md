# 启动装配与最小恢复入口（R15）

本文档说明 BiliMusic 四类启动模式的模块装配边界以及故障恢复不变量（Refs #209）。

## 1. 启动模式装配表

统一装配逻辑位于 `src/runtime/bootAssembly.ts`（`BOOT_PROFILES`），各模式职责与装配范围如下：

| 模式 | 入口 | 装配模块 | 禁止事项 |
|---|---|---|---|
| **普通版（`normal`）** | `src/main.tsx` → `installMainWindowRuntime` / `installNormalRuntime` | `accountQueryScope`、`localPlayback` + 后台服务（`updates`、`musicLexicon`、`feedbackUpdates`、`cloudSync`、`automaticLyrics`、`listeningStatistics`、`preloadNextTrack`、`creatorQueue`、`floatingLyrics`）+ 可选扩展（`safeAreaPlugins`、`pluginMaintenance`、`extensionHost`） | 可选模块启动异常不得中断核心播放与恢复入口 |
| **大屏版（`large-screen`）** | `src/large-screen/main.tsx` → `installLargeScreenRuntime` | 独立经 `src/runtime/bootAssembly.ts` 装配，不反向依赖 `src/app/` | 禁止导入 `src/app/*`（架构方向守卫零例外） |
| **后台 / 辅助窗（`background`）** | `src/main.tsx`（`?window=lyrics` / `lyrics-unlock` / `tray`）→ `installBackgroundRuntime` | 仅 `accountQueryScope`（及可选辅助图标主题） | 禁止重复启动云同步、扩展宿主或更新检查 |
| **恢复模式（`recovery`）** | `src/main.tsx` / `src/large-screen/main.tsx` 在加载主题/插件/主壳前进入 `<RecoveryShell />` | **`[]`（零插件、零主题、零可选后台服务）** | 不得依赖外部插件、不得依赖网络、**绝不自动删库或清空用户资料** |

## 2. 四类故障恢复不变量

1. **坏主题快照**：`public/boot.js` 校验失败时立即清除损坏的 `bilimusic-extension-theme-boot` 缓存并回退默认主题，设置 `window.__bilimusicBootThemeRejected = true`，不阻断启动；恢复入口提供「重置扩展主题」清除全部扩展主题键与内联变量。
2. **插件启动异常**：`installRuntimeProfile` 对 `extensionHost`、`pluginMaintenance`、`safeAreaPlugins` 等可选模块做异常隔离并记录 `BootFault`，核心装配与恢复入口仍可达；复用现有 `plugin-safe-mode` 标记文件（`extension_set_safe_mode`）进入安全模式。
3. **数据库打开失败**：`src-tauri/src/infrastructure/startup_recovery.rs::open_database_with_recovery` 捕获打开/迁移失败后，**保持原 SQLite 文件逐字节不变**（`database_deleted = false`），仅挂载非破坏性内存占位连接以拉起窗口和 `startup_boot_status` / `extension_set_safe_mode`，前端在挂载主壳前直接进入 `<RecoveryShell />` 并展示保留路径与错误摘要。
4. **断网启动**：恢复入口、安全模式开关、主题重置、恢复摘要复制与本机离线曲库查询（`localPlayback`）均零网络依赖。
