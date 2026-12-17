# 插件框架优化实施与验收

已确认的策略为 1A 和 2A。可信目录过期后停止可执行插件。依赖安装采用一次确认，展示依赖作者及权限，并允许拒绝可选项。最新验收要求覆盖全端可执行插件，以新版首次发布为起点。

## 目录续签与社区投稿收尾

- 官网与 Gitee 使用有效期为 90 天的 v4 签名目录。剩余 30 天进入续签窗口，常规续签至少间隔 7 天，在线密钥授权默认 365 天。维护者可用 `pnpm run plugins:renew` 在本机执行双源续签。回环测试覆盖双源验签、镜像发布中断后重跑及官网切换失败后回退。
- [GitHub 投稿仓库](https://github.com/licpp/BiliMusic-Plugins/commit/a7518f0d7c1518a78a654a3396b112266a3ccb57) 已启用新包校验并保留旧包。SDK 和 Tools 1.0.0 已发布到 npm，从公开 registry 在独立目录安装后通过 `init`、`validate`、`test`、`build`。CLI 输出可直接复制的桌面调试命令。
- iOS、Android 和鸿蒙补齐麦克风清单声明。车机复用探索卡片和榜单，为控件增加方向键定位标记，插件页返回时恢复原控件焦点。车机入口加载主题换肤样式，播放控件使用 Chrome 66 兼容的属性选择器。移除四个无入口的旧 React 日推组件，保留登录和历史数据读取。本轮未验证真机录音授权或实车遥控器。

## 回退点

- 起始提交为 `5b20f042c7ce337cb82efa3e6bfd2adb3608d098`。本轮开始前的工作区已有未提交及未跟踪的源码。验证时用该提交与 `artifacts/plugin-framework-optimization/baseline/` 下的快照还原到独立目录，按 `manifest.json` 处理已删除的路径。原工作区保留待提交的改动。
- 阶段变更在前一阶段通过验收后实施。记录测试源码、构建摘要和独立资料目录。生产市场、签名材料和正式账号资料不参与本机验收。
- 最终验收修正开始前的整组本地改动保存在 `artifacts/plugin-framework-optimization/acceptance-fixes-baseline/`，包括带二进制差异的补丁、未跟踪源码归档及文件摘要。

## 阶段状态

| 阶段 | 当前状态 | 完成证据 |
| --- | --- | --- |
| M1 运行隔离和诊断 | Mac、iOS、Android 9 车机及鸿蒙通过播放并行回归 | Mac ARM 的真实宿主通过故障注入、播放隔离、冷却、账号切换、进程回收、诊断和 180 次冷启动对照。iOS、Android 9 车机和鸿蒙的死循环插件约 1.5 秒中断，主界面和其他插件继续响应。完整的移动端系统生命周期仍待实测。 |
| M2 图片资源 | Mac、iPhone、Android 9 车机和鸿蒙通过 | 实际 WKWebView、车机 WebView 66 和 ArkWeb 使用签名测试包验证快慢图、300 行滚动、账号切换、资源隔离与 50 次回收。Mac 同时做了空页对照。 |
| M3 签名与原生验证 | iOS、Android、鸿蒙、Mac 和 Linux 已验证可执行页面 | 按作者声明的平台选择和拒绝可执行包。iOS 和 Android 已验证手机、平板，车机 WebView 66／74 验证了缩放和触控。Android 8.1／WebView 119 验证了 AndroidX 独立数据目录。Android 8.x 搭配没有该预启动能力的 WebView 时，自定义页面不可用。Windows x64 和 ARM64 已通过交叉编译检查，原生运行验证暂缓。 |
| M4 作者工具与设置 | 真实 Mac 宿主已验证自动重载及设置事务 | 独立安装 CLI 与 SDK 后完成初始化、类型检查、测试和可重复构建。阶段 2 最终复测的 20 次代码改动自动重载 P95 为 677 ms。两账号隔离、写入冲突、失败保留旧版和回退恢复均通过。 |
| M5 协作与迁移 | 依赖事务、宿主边界、官方及示例包已验证 | 已验证依赖冲突和成环、拒绝可选依赖、权限扩张再授权、原子提交及失败恢复。各包按作者声明的平台进入 v4 市场。Mac、iPhone、Android 9 车机和鸿蒙的推荐页使用可复用的本机上游响应。 |

## 阶段 1 本机复验（2026-12-01）

- 清理可重建的 Rust 与 Swift 缓存后，系统数据卷可用空间从 19 GiB 增至 36 GiB。验收结束后关闭 Mate 90 Pro、iPhone 和 Android 车机模拟器，清理本轮 Windows 和 Android 的临时 Rust 构建缓存，剩余 26 GiB。保留既有证据、测试签名材料和源码，另将本轮开始前的补丁及未跟踪源码归档于 `artifacts/plugin-framework-optimization/stage1/`。 清理后快照（`artifacts/plugin-framework-optimization/stage1/disk-after-cleanup.txt`） · 结束快照（`artifacts/plugin-framework-optimization/stage1/disk-final.txt`）
- Mate 90 Pro 模拟器重新冷启动并补采日推「更换视频」。ArkWeb 7.0.0.105 界面显示五条结果，弹窗从 32.95 到 516.19 CSS px，位于 549 CSS px 的可用范围。原图为 1280 × 2832 JPEG，目检标题、搜索和滚动区及底部按钮均完整。报告同时记录死循环在 1,509 ms 内终止，主界面与另一插件继续响应。 原始截图（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-cGSlkm/replacement-page.jpeg`） · 原生报告（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-cGSlkm/native-report.json`）
- 七端正常启动均严格要求 v4 离线根公钥。缺失公钥时宿主将市场状态标为未配置并禁用可执行插件。Rust 回归预置了已验签的 v3 缓存与镜像，仍然拒绝启动插件。正式 Tauri 打包入口可启用构建期密钥检查。使用临时根和在线测试密钥，在回环官网与本地 Git 镜像验证了 14 天有效期、48 小时续签窗口、完整验签、镜像中断、官网回滚、恢复切换和后续无改动。生产任务的配置和运行留待发布阶段。 双镜像与架构回归（`artifacts/plugin-framework-optimization/stage1/catalog-and-boundaries-final.log`）
- iPhone 模拟器在真实 WKWebView 通过文件句柄偏移读取、释放后拒绝再次读取和原生 `UIPasteboard` 文本往返。输入文件由夹具送入实际文件控件。AVPlayer 在死循环超时期间由 0.041 s 推进到 1.734 s，超时后可暂停、继续。系统 Files 选择流程、粘贴授权撤销和剪贴板 PNG 还需原生操作复验。 iOS 报告（`artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-Y0XmNw/native-report.json`）
- Android 9／WebView 66 车机模拟器从系统选择器选取文件，返回指定偏移的 3 字节。句柄不暴露路径，释放后再次读取被拒。原生 Android 播放器在插件死循环期间由 0.024 s 推进到 1.610 s，超时后可暂停、继续。 Android 报告（`artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-uSSqEw/native-report.json`）
- Mate 90 Pro 通过 ArkWeb 文件输入夹具完成同样的偏移读取和释放校验，文件路径未进入插件。系统文档选择器点击流程留待原生操作复验。 鸿蒙文件报告（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-9sPIHm/native-report.json`）
- Mate 90 Pro 的原生播放器从回环服务器请求了 WAV 和 AAC 音频的字节区间，两次都在故障注入前报音频启动失败。独立用例验证了插件超时及主界面和其他插件继续响应。阶段 2 定位并修复了音频启动失败。 WAV 日志（`artifacts/plugin-framework-optimization/stage1/harmony-playback-diagnostic.log`） · AAC 日志（`artifacts/plugin-framework-optimization/stage1/harmony-playback-aac.log`）
- 插件市场开启、安装、停用与主题均走 `.bmplugin` 和统一的宿主接口。开发回归从清单收集插件 ID，检查宿主分支，并检查插件、SDK、工具包的静态和动态导入。六个官方包与章节编辑器声明七端，文件转换和音频波形声明 macOS。九包均进入同一份本机签名与续签目录。
- Linux 新增最小引擎门槛的低于、等于、高于及未知版本回归。没有新建虚拟机，本轮未复测实际 WebKitGTK 的新门槛。Windows x64／ARM64 通过离线交叉编译，按计划保留 WebView2 原生验收边界。
- TypeScript 检查、普通和车机前端构建通过。前端主套件 1,033 项、SDK 与工具 16 项、实际 worker 进程 3 项通过。Rust 可执行插件库全量 559 项通过、26 项按配置忽略，最后一次插件专项 44 项通过。官网测试 44 项通过，4 项需要配置 PostgreSQL 的套件跳过。全仓 ESLint、oxfmt 和严格 Clippy 仍有报告项。 测试与静态检查日志（`artifacts/plugin-framework-optimization/stage1/`）

## 阶段 2 最终验收（2026-12-01）

- 清除原报告的 75 个 ESLint 错误并修正 72 个 oxfmt 文件。ESLint 结果为 0 错误，现有告警仍显示。oxfmt、Rust 格式、两组严格 Clippy、ArkTS、重复度、差异及变更条目校验通过。 阶段 2 实跑日志（`artifacts/plugin-framework-optimization/stage2/`）
- 鸿蒙音频已完成解复用。系统创建后台播放 WantAgent 时查找硬编码的正式应用包名，使隔离验收应用的创建请求失败。修复后播放器从当前 `UIAbilityContext.abilityInfo` 读取包名与 Ability 名。Mate 90 Pro 用回环 WAV 复验，最终 HAP 的失控插件超时期间播放从 0.007 s 推进到 1.765 s，并成功暂停、继续。主界面和第二个插件持续响应。 系统错误日志（`artifacts/plugin-framework-optimization/stage2/harmony-wantagent-before.log`） · 播放证据（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-CdnsKJ/native-report.json`）
- 鸿蒙原生样本通过文件输入夹具验证偏移读取和释放，确认日推弹窗中五条结果及受控尺寸。原图 1280 × 2832，目检标题、搜索、滚动区和底部取消按钮完整。最终 HAP 的 300 行图片交互 P95 为 97 ms。重编译和压力测试结束后，重放同一 HAP 得到 45.6 ms，两次均符合 100 ms 门槛。50 次开关及换号后受管资源计数归零。 弹窗原图（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-CdnsKJ/replacement-page.jpeg`） · 原生报告（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-CdnsKJ/native-report.json`） · 空载复测（`artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-qbMLCR/native-report.json`）
- 最终源码的八个 Vite 生产入口、前端 1,034 项、SDK／工具／目录 49 项、云同步 14 项均通过。官网用临时 UTF-8 PostgreSQL 通过 48／48 项。两组 Rust 库各通过 559 项，真实 worker 通过 3 项，离线同步 128 个随机种子的 4 项测试通过。Android Debug／Release 各通过 177 项、按夹具条件跳过 4 项。HarmonyOS HAP 构建和 Windows 两架构离线交叉检查通过。 前端（`artifacts/plugin-framework-optimization/stage2/frontend-exits.txt`） · 官网（`artifacts/plugin-framework-optimization/stage2/website.log`） · Rust（`artifacts/plugin-framework-optimization/stage2/rust-final-exits.txt`） · Android（`artifacts/plugin-framework-optimization/stage2/android-final.log`） · Windows（`artifacts/plugin-framework-optimization/stage2/windows-exits.txt`）
- Mac 原生宿主重新验证 v4 严格过期、进程挂起跨期、镜像轮换与撤回。回环双镜像覆盖续签失败后的回滚和恢复。独立工具安装和真实宿主自动重载通过，歌词选择器在首次搜索时激活提供方。 双镜像（`artifacts/plugin-framework-optimization/stage2/node-sdk-tools-catalog-final.log`） · Mac 分发（`artifacts/plugin-framework-optimization/m3/native/darwin-aOwXTD/native-report.json`） · Mac 设置与歌词（`artifacts/plugin-framework-optimization/m4/native/darwin-3LJZVW/native-report.json`）
- M1–M5 通过阶段 2 正式验收，可签收。Windows WebView2 原生验收按约定暂缓。临时缓存已清理，系统数据卷可用 25 GiB，无残留验收模拟器进程。 最终 QA 签收报告（`artifacts/plugin-framework-optimization/final-audit/QA.md`） · 磁盘快照（`artifacts/plugin-framework-optimization/stage2/disk-final.txt`）

### 跨端 SDK 与 WebView 要求

- 作者工具默认选择七个平台，根据不同引擎转译同一份代码。开发目录的相对路径曾进入 esbuild 注释，导致插件字节不同。移除生成路径后，不同层级的作者工作区产生相同包摘要。
- `minWebView` 只约束对应平台的自定义页面。目录工具核对包内与签名目录中的要求。宿主市场、安装计划、启用、回退、激活及页面权限共用当前原生引擎的数据。Android 由 AndroidX 读取活动提供方，Windows 使用活动 WebView2 环境，iOS／macOS 分别使用系统 WebKit 构建号，鸿蒙读取默认用户代理的 ArkWeb 版本。
- 宿主首次读取引擎版本失败时，下一次兼容检查会重新读取。回归覆盖原生接口先返回空值、随后返回无效字符串、最后返回有效构建号的情况。实测日志为 `artifacts/plugin-framework-optimization/acceptance-fixes/webview-detection-before.log` 和 `webview-detection-after.log`。
- 以下四个真实宿主均接受低门槛签名包，拒绝明确要求未来引擎版本的签名包。同一可执行包摘要为 `4ec41547fbe14e5fc899634a0af7174bd3699c3790268eee33c2c85f5ce92b19`。

| 环境 | 原生引擎 | 本机报告目录 |
| --- | --- | --- |
| Mac ARM | WKWebView 22625.2.8.11.9 | `artifacts/plugin-framework-optimization/m3/native/darwin-JBD0uQ/` |
| iPhone 模拟器 | WKWebView 8625.2.8.10.7 | `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-64p2Ap/` |
| Android 9 车机模拟器 | Android WebView 66.0.3359.158 | `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-NegBgn/` |
| HarmonyOS 7 Mate 90 Pro 模拟器 | ArkWeb 7.0.0.105 | `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-bTUf0O/` |

- 鸿蒙的签名夹具实际调用统一 SDK。版本不足的可选页面报告 `available: false`、`webview_incompatible`，尝试打开时返回 `unsupported`，同一插件仍可激活并执行。测试结束后实例回收。
- 文件选入共用 `files.pick`、`files.read` 和 `files.release`。手机、平板及车机使用宿主对话框触发系统文件选择器。Android 9／WebView 66 的签名夹具通过原生触控选择文档，返回大小与指定偏移的字节，且未暴露路径。验证同时发现旧引擎缺少 `crypto.randomUUID()`，插件宿主已改用应用共用的安全标识实现。证据见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-tUjHaO/native-report.json`。
- 七端公开同一 SDK 契约。宿主按照平台、当前引擎、可用系统 API 和插件授权报告能力。文件导出在桌面可用，剪贴板在桌面与 iOS 可用。移动端文件选择器和音频隔离的实测范围见阶段 1 记录。视图拖放事件尚未实现。

## 偏差记录

| 阶段 | 原设计与实际状态 | 原因及影响 |
| --- | --- | --- |
| M1 | 工作区已存在停用钩子、资源统计、共享插件诊断及安全模式的部分实现。 | 延续当前实现，重点验证终止、撤权、报告字段与原生界面。已有代码和历史 Mac 验证属于起点，不能作为新阶段的通过证据。 |
| M1 | 退出钩子覆盖常规退出。Tauri 的强制重启退出事件不允许延迟。 | 常规退出使用异步回收，重启及系统强制结束依赖运行进程终止路径。阶段验收分别记录。 |
| M1 | 页面渲染诊断记录原生容器打开耗时。 | 原生容器打开与 WebView 内容的第一帧是两个采样点。首个可交互帧由启动和页面验收夹具独立测量。 |
| M1 | Rust 注册表回归第一次失败，随后在本机回环获准后通过。 | 沙箱禁止夹具监听回环地址。记录首轮环境失败，复跑仍使用原测试与原回环地址。 |
| M1 | 原生夹具初次只完成安装和冷启动预检。 | 夹具误用 `commands.register`，改用现有 SDK 的 `commands.bind`。重新生成测试资料后故障注入通过，项目签名包与用户资料均未参与。 |
| M1 | 账号切换时，最初只在到达 500 ms 后终止正在等待异步操作的插件。 | 工作进程尚在等待当前请求结果。停用信号现会先取消该调用关联的任务，允许协作式退出。耗时改从请求停用时起算，普通取消和强停均完成原生复验。 |
| M2 | 远程封面由原生读取，插件自己生成的图片仍可通过旧 SDK 的字节接口传入。 | 保持字节接口兼容。原生校验生成图片并发放相同的本页资源地址。远程图片的二进制数据不经过插件工作进程或前端控制消息。 |
| M2 | 50 次后宿主管理的预算和页面计数归零。WebKit 辅助进程的 RSS 在同样的空页对照中也上升。 | 带图片的样本增长约 75 MiB，空白页增长约 76 MiB。宿主管理的计数可以归零，系统 WebKit 进程有独立的驻留策略。这组实验没有发现额外的图片 RSS 增长，不能据此断言 WebKit 的长时行为。 |
| M3 | 采用 14 天的签名目录最长有效期，每 48 小时续签。挂起跨期测试对独立 Mac 进程执行挂起和恢复。 | 覆盖恢复后立即重验和退出路径。整机休眠后的平台唤醒事件仍可在原生平台联测时复测。 |
| M3 | 旧声明目录的安装及统计测试在默认构建运行。桌面可执行构建另测 v4。 | 桌面可执行构建按现有策略禁用旧文件式推荐和热搜。复跑按各自入口区分目标，默认构建 30 项通过，桌面可执行构建 4 项 v4 校验通过。 |
| M3 | Linux 在本机 Fedora ARM64 虚拟机用 Xvfb 运行实际 WebKitGTK。 | 虚拟机内核在 Node 调用 `io_uring_setup` 时异常。验收仅在该虚拟机关闭 `io_uring` 并从锁文件对应的缓存离线编译。应用和 WebKitGTK 仍走正常运行路径，设备权限夹具观察到麦克风 API 不可用。 |
| M3 | Android 9 首次运行时加载 Rust 库失败。 | NDK 头文件在 API 29 以前内联设备版本查询，直接绑定导出符号会使低版本应用无法启动。改用系统属性接口，实际 WebView 66 启动及插件页面回归已通过。 |
| M3 | 鸿蒙首次打开插件时，启动阶段保存的进程模式不可用。 | 主应用先完成 ArkWeb 初始化。打开插件时读取当前模式，并为插件页面启用多渲染进程。插件可调用页面桥后，检查截图、触控和缩放。鸿蒙的渲染进程故障注入及首帧耗时仍需专项验证。 |
| M4 | M3 曾测到跨 Node 工具链的 ZIP 压缩字节不一致。 | 作者工具现在使用固定归档时间及 ZIP 存储模式。相同独立项目在 Node 25.8.1／zlib 1.2.12 和 Node 24.14.1／zlib 1.3.1 产生相同 SHA-256。记录见 `artifacts/plugin-framework-optimization/acceptance-fixes/sdk-reproducible.log`。 |

## M1 已取得的证据

- Mac ARM，macOS 27.2.1（26B131），真实 WKWebView 及独立 QuickJS worker。死循环期间音频继续推进，暂停、恢复和切歌成功，第二个插件可执行。故障注入用于固定静音音频，媒体源不依赖线上账户。
- 同一摘要的独立子进程三次意外退出触发冷却。用户解除后可再次启动。向待处理的插件集中提交 40 条调用得到 `busy`，其他插件仍可执行，关停后没有接受旧调用的成功结果。
- 安全模式关闭活动页面及子进程，最终复验用时 503 ms，其中包括达到 500 ms 后的终止与系统回收。安全模式期间拒绝启动和安装候选预检，重启后保留安全模式与诊断。原始结果见 `artifacts/plugin-framework-optimization/m1/native-isolation-report.json`。
- 通过应用原生账号变更路径切换 SQLite 会话，取消旧插件结果，重新建立实例。正常退出时实际子进程结束且应用退出码为 0。检查插件详情的原生截图 `artifacts/plugin-framework-optimization/m1/native-diagnostics.png`。
- 31 项前端和网站校验、33 项 Rust 插件校验、7 项 Rust 诊断校验通过。检查包含视图清理抛错后继续回收、诊断允许字段、限制插件流量占比及保留播放错误。
- iPhone 原生验收用独立签名插件运行死循环，1,513 ms 后返回 `timeout`，第二个签名插件在超时前成功响应，主界面取到动画帧用时 35 ms，关闭后宿主实例归零。播放与完整移动系统生命周期在此用例中未覆盖。见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-rx4XXQ/native-report.json`。
- 冷启动。基线及最终候选分别对 0／6／20 个已启用但未使用的插件测量 30 次。在真实桌面进程启动后，从可见且可点击的应用窗口取双动画帧标记，同时等待声明索引回报。每次冷启动采样时观察到的插件 worker 数为 0。主进程 RSS 在相同采样点读取，未计入系统 WebView 辅助进程。源码与构建固定，原始样本及文件摘要见 `artifacts/plugin-framework-optimization/m1/cold-start-report.json` 和 `confirmed-builds.sha256`。

| 启用数 | 基线首帧 P50／P95（ms） | 候选首帧 P50／P95（ms） | 基线／候选主进程 RSS 中位数（MiB） |
| --- | --- | --- | --- |
| 0 | 488／516 | 477／528 | 153.3／153.6 |
| 6 | 481／531 | 479／518 | 153.5／154.0 |
| 20 | 468／505 | 481／519 | 153.9／154.0 |

## M2 已取得的证据

- 保留旧版字符串资源接口。新版页面接口返回图片尺寸和本页 URL，支持释放。宿主限制图片格式、尺寸、并发及 8／16／64 MiB 的分级预算。相同来源在本页共用下载和字节，逐个资源地址独立释放。
- Mac ARM 的真实 WKWebView 使用本地签名包。两次 300 行测试在 3／5 ms 完成文字插入，快图 65／70 ms 渲染，首张 1.6 秒慢图仍未返回。50 个点击到可见反馈样本的 P95 为 50 ms。检查跨页读取被拒、无授权路径被拒和已释放地址失效。
- 连续打开、滚动、关闭 50 次，每次回到零页面、零资源和零在途请求。78 次慢图请求在滚动、关页或账号切换后，在测试服务器上观察到连接取消。换号使用真实 SQLite 账号会话。已签名日推、B 站推荐、更换视频均渲染并检查截图。上游服务和 CDN 响应使用可控的本机数据，业务页、权限判断、资源协议和 WebView 走实际宿主。
- 41 项针对性 Node 校验和 49 项扩展相关回归通过。Rust 图片筛选集 10 项通过，两项需要在线目录的既有测试被标识为忽略。类型检查和差异检查通过。
- iPhone 模拟器的实际 WKWebView 渲染 300 行，用 9 ms 插入标题，177 ms 显示快图，首张慢图未就绪。交互 P95 为 81 ms。50 次开关后封面字节、持有视图、在途请求和页面作用域均归零。换号后同样归零，回环服务观察到 66 次慢图取消。见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-7sOvhB/native-report.json`。
- iPhone 在 SDK 图片取消修复后复验。末次滚动约 16 ms 恢复封面，交互 P95 为 50 ms。50 次开关和切换账号后资源计数归零，回环服务观察到 72 次慢图取消。见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-rnJR2Q/native-report.json`。
- Android 9 ARM64 车机模拟器使用实际 WebView 66.0.3359.158。300 行的标题插入用时 12.6 ms，快图约 140 ms，交互 P95 为 49.1 ms。50 次开关及换号后资源计数归零，52 次慢图请求均被取消。见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-s00znG/native-report.json`。
- 此后增加滚动结束后当前可见区必须重新加载封面的断言。Android 9 可复现旧图片解码在取消后仍占用加载位置。SDK 显式结束取消中的解码等待。同一 APK 更新本机签名插件后，末次滚动约 48 ms 恢复封面，25 次交互 P95 为 59.3 ms，50 次开关与换号后资源仍归零，回环服务观察到 74 次慢图取消。该次也用 MIME 权限重新验证了系统文件读取，并观察到死循环在约 1.51 秒中断、第二个插件仍响应。见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-aXlqiG/native-report.json`。
- 鸿蒙 ARM64 模拟器使用 ArkWeb 7.0.0.105，300 行标题插入用时 10.7 ms，首屏快图约 80 ms，交互 P95 为 37.1 ms。快速滚动停止后 1.62 秒内可见区重新显示图片。50 次开关及换号后资源计数归零。回环服务观察到 83 次慢图请求取消。见 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-MIlC1J/native-report.json`。
- 鸿蒙使用和 iPhone 同摘要的新版签名包复验图片取消。末次滚动后可见区恢复封面，交互 P95 为 46.5 ms。50 次开关与换号后资源计数归零，91 次慢图取消。死循环约 1.51 秒中断，主界面仍可取帧，第二个插件正常响应。见 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-EdUUkm/native-report.json`。
- 保留原始证据和阶段回退点于 `artifacts/plugin-framework-optimization/m2/`。主要文件为 `native-artwork-report.json`、`native-control-report.json`、`native-{daily,feed,replacement}.png` 和 `checkpoint/`。下一阶段需独立验证 Windows WebView2 及 Linux WebKitGTK。

## M3 已取得的证据

- 独立 Ed25519 离线根授权 v4 在线签名密钥。双回环镜像可验证纪元提升、目录未到达时隔离、重启后拒绝旧镜像回放、相同修订冲突、错误签名、离线过期和撤回不可删除。轮换发生在安装候选预检与提交之间时，已安装指针仍指向上一版本。
- 安装提交中断夹具用实际安装写出的包与指针，重建新包和临时指针已落盘、正式指针尚未替换的状态。重新创建注册表后仍加载旧版，随后重新安装新版和回退均成功。日志在 `artifacts/plugin-framework-optimization/m3/desktop-install-interruption-regression.log`。
- 本机模拟镜像资产先就绪、索引晚于签名目录的发布中断。补齐索引后两个镜像均通过验签，验证同一份目录可以独立于客户端更新。
- Mac ARM 实际 WKWebView 验证断网到期、进程挂起跨期、同纪元续签、根授权轮换和签名撤回。三种停用场景都观察到插件视图关闭、系统工作进程退出，应用主体仍可用。实际页面无法访问主应用 Tauri 桥，弹窗和外部导航未到达测试服务。插件页面未获得麦克风访问 API。
- 使用三个桌面平台共用的本机验收脚本重跑 Mac ARM。WebKit 版本为 `22625.2.8.11.9`。强制结束测试插件工作进程后，观察到原页面关闭、同一应用进程可以再次打开插件。原始结果见 `artifacts/plugin-framework-optimization/m3/native/darwin-3TK1pV/native-report.json`。
- 在 Fedora 44 ARM64、WebKitGTK `2.52.1` 使用同一份测试源码复验。实际应用验证断网过期、挂起跨期、同纪元续签、跨镜像纪元轮换、签名撤回、窗口桥隔离及工作进程异常退出后的恢复。无越界请求，结束时页面关闭且插件工作进程计数为零。原始结果和参与编译的源码摘要在 `artifacts/plugin-framework-optimization/m3/native/linux-5hElo6/`。
- 使用本机已缓存的 MSVC CRT 和 Windows SDK，分别对 `x86_64-pc-windows-msvc` 和 `aarch64-pc-windows-msvc` 运行离线 `cargo xwin check --locked --features external-desktop-plugins --bin bilimusic-desktop`，两者均完成。交叉检查确认 Windows 条件编译路径和 SDK 类型，WebView2 的导航、权限与插件回收仍待原生验证。日志为 `artifacts/plugin-framework-optimization/m3/windows-x64-cross-check.log` 和 `artifacts/plugin-framework-optimization/m3/windows-arm64-cross-check.log`。
- `renew-desktop-v4` 在本机生成并验证续签候选，覆盖未到续签窗口、在线密钥不匹配和已发布包被更改的情况。续签保持纪元、包摘要与撤回记录，推进目录修订号。本机仅生成候选目录。
- 官网静态路由复现了签名文件内容变化、大小与修改时间相同却返回 `304` 的情况。插件目录元数据改用内容摘要作为 ETag，替换后会读取新文件。回环测试覆盖 v1 至 v4 元数据、轮换、`HEAD` 和不可变包路由。
- 桌面目录使用单调时间推进已观察的时间。读目录、定时停用和能力鉴权共用这个时间。首次观察到过期时，在注册表的写锁内保存时间下限，防止回拨或离线重启后恢复旧目录。设备时间比参考时间落后至少 30 秒且目录不可用时，插件设置提示校准。可控时钟、离线重启在内的 6 项 Rust 签名测试通过，Mac WKWebView 复跑流转通过。原始记录在 `artifacts/plugin-framework-optimization/m3/desktop-clock-regression.log` 和 `artifacts/plugin-framework-optimization/m3/native/darwin-DZ9Xll/native-report.json`。
- 时钟修改之后的 Windows x64／ARM64 交叉检查均通过，日志在 `artifacts/plugin-framework-optimization/m3/windows-{x64,arm64}-clock-cross-check.log`。
- Fedora 临时虚拟机在安装依赖时发生内核异常并转为只读，保留环境故障日志在 `artifacts/plugin-framework-optimization/m3/native/linux-clock-environment-retry/`。改用 Debian 13 ARM64、WebKitGTK `2.54.3` 完成对照。修复前，断网过期的签名目录在回拨来宾时钟后重新激活了插件。修复后，实际回拨约 35 秒仍拒绝激活，并报告需要校时。恢复时钟后，同纪元续签恢复插件。跨镜像轮换、撤回和异常退出回收均通过，结束时页面关闭且工作进程为零。两边的原始结果与源码摘要在 `artifacts/plugin-framework-optimization/m3/native/linux-dugJLY/`。
- 官网及 Node 目录回归共 57 项通过。4 项现有 PostgreSQL 集成测试因本机未配置数据库跳过。原始结果在 `artifacts/plugin-framework-optimization/m3/website-registry-regression.log`。Rust 注册表 30 项及可执行构建 4 项 v4 回归通过。TypeScript 和差异检查通过。
- 回退快照及产物校验见 `artifacts/plugin-framework-optimization/m3/`。两端使用独立本机配置及临时根密钥。Windows 需要带桌面会话和 WebView2 的实际环境，本机尚无该环境。 [运行方式](LOCAL_VERIFICATION.md#桌面签名与-webview-回归)
- iPhone 18 Pro 模拟器（iOS 27.2、ARM64、WKWebView `8625.2.8.10.7`）安装由本机 v4 目录分发的独立签名包。确认时授权，首次使用按需执行插件，页面嵌入应用导航和播放器之间。实际页面无法访问主应用 Tauri 桥，外部导航未到达测试服务，麦克风 API 不可用。停用后回到应用内容，页面和执行实例均回收。第一轮截图暴露高分屏坐标换算偏移，已使用主窗口实际缩放复验。报告和截图见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-56SyDr/`。
- iPad mini 模拟器（iPadOS 27.2、ARM64、同版 WKWebView）安装了摘要相同的签名包，通过同一套回归。截图确认页面位于标题栏与播放器之间。报告和截图见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-NNFRVl/`。
- Android 14 手机模拟器（API 34、ARM64、`com.android.webview` 113.0.5672.136）从本机 v4 目录安装签名包。原生页面运行于独立进程，应用导航和底部播放器仍在主进程。真实触点进入插件，主应用 Tauri 桥不可见，外部请求未到达夹具服务，停用后回到主界面且主进程 PID 保持一致。第一轮截图发现导航动画中的坐标偏移，改为由原生内容和标题各自完成进场后复验。报告和截图见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-rEiPz0/`。
- 同一 Android 14 模拟器按 768 dp 宽度验证平板布局，并单独安装车机入口在横屏复跑。两次使用摘要相同的签名包，均完成真实触控和停用回收，截图确认插件页、应用导航和播放栏同时可见。报告见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-ZHmj0L/` 和 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-ubbD2A/`。
- Android 9 车机模拟器（API 28、ARM64、`com.android.webview` 66.0.3359.158）实际加载签名插件。旧系统用独立进程的私有虚拟显示嵌入页面。实测触控、隔离和停用回收通过。内容区高度从 564 改到 395 CSS 像素，页面继续响应且保留之前的触控状态。报告和截图见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-tiPkpn/`。
- Android 10 车机模拟器（API 29、ARM64、同包名 WebView 74.0.3729.185）复用 Android 9 验证过的调试 APK 和签名插件，安装、触控、缩放、隔离和停用全部通过。报告和截图见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-hNa3F4/`。
- Android 8.1 车机模拟器（API 27、ARM64、`com.android.webview` 119.0.6045.0）用 Chromium 官方快照 1204197 验证 AndroidX 预启动接口。与 Android 9／WebView 66 复用同一签名测试包，两个模拟器均拒绝作者只开放给桌面的包，成功执行榜单贡献，并验证自定义页面触控、缩放和关停。报告为 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-v6Zyb0/native-report.json` 与 `android-emulator-8Q5Je7/native-report.json`。
- Android 原生按当前 WebView 提供方检测独立数据目录。Android 9 起使用系统接口。Android 8.x 使用提供方声明支持的 AndroidX 预启动接口。`views.open` 和 `views.contribute` 分别授权，设备没有独立页面容器时，必需 `views.open` 的发布由市场和原生拒绝，榜单可继续使用。Android 8.0 及 Android 8.1／WebView 66 组合的实际运行未验证。
- 鸿蒙 ArkUI 容器接入共用的签名、原生执行及授权路径。ArkWeb 页面使用每页的来源和渲染令牌。Rust ARM64 交叉检查、DevEco 全量构建、ArkTS Lint、TypeScript 检查及 1,035 项前端测试通过。日志位于 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-plugin-*.log`。
- Mate 90 Pro 模拟器（HarmonyOS 7.0.0.107、API 26、ARM64、ArkWeb 7.0.0.105／Chromium 144）用独立应用标识安装本机 v4 签名插件。实际验证按需激活、嵌入、触点事件、从 549 缩减到 384 CSS 像素后仍保留页面状态、应用桥隔离、外部导航拦截和停用回收。截图确认内容、标题栏和底部播放栏同时可见。报告和复验日志位于 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-Y6c2Kz/`。共用 Rust 完整测试 549 项通过，26 项按套件默认设置忽略。
- 本轮复跑前端自动测试 1,035 项通过。Rust 可执行插件构建测试 549 项通过，26 项按套件默认设置忽略。TypeScript 和 Chrome 66 车机前端产物校验通过。
- 市场可以说明作者未开放当前平台、应用版本过低、客户端宿主暂不可用及所需设备能力缺失。作者可以按平台限定某项权限，未声明为必需的设备能力缺失时仍可安装。运行时仍需查询是否可用。iOS 原生剪贴板和文件授权的后续复验见阶段 1。

## M4 与 M5 已取得的证据

- Mac 原生宿主在真实应用进程内连续重载 20 次，每次使用新版本的命令结果，P95 为 2,008 ms。并行设置写入验证旧修订号被拒，切换账号后校验两份独立设置，同时验证迁移失败、迁移成功和回退恢复。见 `artifacts/plugin-framework-optimization/m4/native/darwin-Sb8Aaw/native-report.json`。
- 同一原生宿主从独立签名包发现歌词提供方。打开应用歌词选择器时仍无活动实例，选中来源并搜索后才激活，结果带来源署名并可通过应用原有歌词流程保存。报告的 `lyricsProvider` 记录该结果。
- 依赖测试使用签名目录及独立插件包，覆盖必需版本冲突、必需成环、拒绝可选项、账号变化、权限扩张、候选预检失败及计划的原子提交。原始日志在 `artifacts/plugin-framework-optimization/acceptance-fixes/dependency-plan-rust.log`。
- Android 9／WebView 66 复验两个实际签名插件在未登录时的内嵌渲染和关停。插件页面改用旧 DOM 支持的内容替换，封面和弹层在插件样式中补齐 CSS 回退。截图和运行记录在 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-0XhzGu/`。真实账号环境下的列表与更换视频仍需做跨端对照。
- Android 9／WebView 66 复验已登录状态的日推、B 站推荐和更换视频。上游使用可重复的本机响应，实际签名、宿主、页面、图片协议及搜索结果渲染均参与验证。旧 WebView 的默认弹窗位置会裁切底部。日推插件显式居中，保留打开前的页面滚动位置。相同 APK 更新签名插件后，五条搜索结果可用，弹窗从纵向 33.8 到 530.2 px 完整位于 564 px 可用区域。截图和报告见 `artifacts/plugin-framework-optimization/acceptance-fixes/android-emulator-tm860i/`。
- iPhone 使用实际签名包和相同的本机上游响应完成日推、B 站推荐以及更换视频。五条搜索结果渲染完成，弹窗从纵向 35 到 548.9 px 完整位于 584 px 可用区域。截图和报告见 `artifacts/plugin-framework-optimization/acceptance-fixes/ios-simulator-rnJR2Q/`。
- 鸿蒙也通过相同的业务回归。实际插件页面打开五条视频结果，弹窗从纵向 32.9 到 516.2 px 完整位于 549 px 可用区域。上一轮的运行记录位于 `artifacts/plugin-framework-optimization/acceptance-fixes/harmony-emulator-EdUUkm/`，首次完整的弹窗截图见阶段 1。
- 完整前端测试通过 1,037 项，共用 Rust 测试通过 554 项，26 项按套件默认规则忽略。增加了插件依赖边界检查，避免应用宿主按插件 ID 特判及插件导入宿主私有模块。普通和车机前端执行生产构建。复验日志见 `artifacts/plugin-framework-optimization/acceptance-fixes/final-full-node.log`、`final-shared-rust.log`、`final-frontend.log` 与 `final-car-frontend.log`。
- 跨端文件验证发现两个作者示例声明了 MIME 类型，但宿主只识别后缀，SDK 中的分块大小也与宿主不同。文件选取和音频解码现在共用类型校验，SDK 校验与能力查询使用同一 512 KiB 限额。转换工具按宿主限额读写，测试覆盖多字节字符跨块和最后一块提交。
