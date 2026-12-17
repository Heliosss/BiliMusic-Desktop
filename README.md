<p align="center">
  <img src="public/app-icon.png" width="112" height="112" alt="BiliMusic 图标">
</p>

<h1 align="center">BiliMusic</h1>

<p align="center">
  让 B 站成为你的音乐库。<br>
  音乐、有声书与长音频，在电脑、手机和大屏之间延续。
</p>

<p align="center">
  <a href="https://github.com/licpp/BiliMusic-Desktop/releases"><img src="https://img.shields.io/github/v/release/licpp/BiliMusic-Desktop?color=087f8c&label=release" alt="最新正式版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-087f8c" alt="MIT License"></a>
  <a href="https://bilimusic.cn"><img src="https://img.shields.io/badge/website-bilimusic.cn-087f8c" alt="BiliMusic 官网"></a>
</p>

<p align="center">
  <a href="#下载">下载安装</a> ·
  <a href="#功能">功能介绍</a> ·
  <a href="#插件与扩展">插件市场</a> ·
  <a href="#反馈">意见反馈</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

![BiliMusic 桌面端界面](docs/screenshots/bilimusic-desktop.png)

## 下载

[**官网下载**](https://bilimusic.cn/#download) · [**GitHub Releases**](https://github.com/licpp/BiliMusic-Desktop/releases) · [**CNB 国内镜像**](https://cnb.cool/bilimusic-desktop/releases/-/releases)

| 平台 | 安装包 | 系统与架构 |
| --- | --- | --- |
| macOS | DMG | macOS 12+ · Apple Silicon / Intel |
| Windows | 安装程序 | Windows 10 / 11 · x64 / ARM64 |
| Android 手机 / 平板 | APK | Android 8+ · ARM64 · 系统 WebView 91+ |
| iOS / iPadOS | 自签 IPA | iOS / iPadOS 15+ · ARM64 |
| HarmonyOS NEXT | 未签名 HAP 测试包 | HarmonyOS 6.0+ · ARM64 |
| 车机 / TV | 通用大屏 APK | Android 8+ · ARM64 / ARMv7（32 位）· 系统 WebView 66+ |
| Linux（测试版） | AppImage / DEB | x64 / ARM64 · 尚未经过完整实机测试 |

[iOS 自签安装](https://bilimusic.cn/ios.html) · [鸿蒙签名与安装](https://bilimusic.cn/harmony.html) · [Android 兼容说明](docs/ANDROID.md)

[查看最新正式版与更新说明](https://github.com/licpp/BiliMusic-Desktop/releases/latest)

## 功能

- **整理自己的音乐库**　用关键词、BV 号或 B 站链接搜索视频，按歌单、收藏和文件夹整理。歌单支持自定义排序、批量匹配和查重。
- **带上已有歌单**　导入 B 站收藏夹或已订阅合集，或从网易云、QQ 音乐、酷狗、酷我、咪咕的歌单链接、歌曲列表和 Spotify 导出文件匹配 B 站音源。桌面端支持扫描本地音乐文件夹，按歌曲信息匹配。
- **补全歌曲资料与歌词**　批量匹配封面与歌词，查看逐字歌词、翻译、音译和 B 站字幕。使用 AI 字幕辅助校准歌词偏移。
- **长内容按章节听**　优先显示 B 站原生章节，也可从带时间点的评论导入并编辑章节。合集支持展开分 P、隐藏条目和继续播放。
- **按自己的习惯播放**　拖动队列顺序，切换音质、倍速和随机播放，下载后可离线听。支持响度均衡、断点续播、视频、弹幕和全屏播放。
- **在设备之间延续**　配置坚果云 WebDAV 后，按需同步歌单、收藏、歌曲修改、歌词设置和播放记录。也可汇总同一账号的听歌时长、常听歌曲与热力日历。云同步默认关闭。
- **适合不同的屏幕**　电脑提供桌面歌词、迷你播放器和自定义快捷键。手机和平板支持后台播放和系统媒体控制。车机 / TV 使用适合触控和遥控器的大屏界面。
- **按需扩展玩法**　通过跨端插件按需添加主题、自定义页面、榜单、歌词源与音频工具，保持主程序纯粹轻盈。
- **在应用内更新**　macOS、Windows 和安卓版本可在应用内检查更新，查看更新说明后确认下载。iOS 和鸿蒙提供对应安装包的下载入口。

## 插件与扩展

> 本体保持纯粹，个性与创意交给插件。

BiliMusic 是一套面向开放生态的**跨端可执行插件平台**——不止于换色或配置项，插件拥有独立的运行环境与自定义页面，可以在不改动主程序的情况下自由扩展玩法，并随市场独立更新。

- **自由定制你的播放器**　支持完整主题（配色、字体、图标与背景）、自定义交互页面、探索卡片与榜单、第三方歌词源、章节与文件处理工具、音频采样等扩展形态。
- **一次开发，七端通用**　同一份逻辑、响应式页面与签名 `.bmplugin` 包，可在 macOS、Windows、Linux、iOS、Android、车机 / TV 与 HarmonyOS 上按声明运行；底层差异由宿主统一抹平。
- **按需安装，边界清晰**　在应用内「设置 → 插件」即可浏览、搜索、评分与一键更新；市场区分官方与社区来源并标注维护者与独立反馈入口。插件在隔离容器内运行，联网、读写与账号能力均按声明授权，配合自动化安全与权限差异审查，随时可停用、撤权或全端撤回。

### 开发者快速上手

BiliMusic 官方推荐使用 Vite 适配器 `@bilimusic/vite-bmplugin` 开发常规和复杂插件，尤其是 TypeScript 项目和带自定义页面的插件。适配器与脚手架目前从源码使用。纯声明主题、图标包和轻量脚本可选官方零配置 CLI `bilimusic-plugin`。源码上手、宿主调试和投稿步骤见下方开发指南。

[官网插件市场](https://bilimusic.cn/plugins) · [插件开发指南](docs/plugin-platform/DEVELOPER.md) · [投稿指南](https://github.com/licpp/BiliMusic-Plugins/blob/main/SUBMITTING.md) · [SDK 接口契约](docs/plugin-platform/SDK.md) · [收录仓库 BiliMusic-Plugins](https://github.com/licpp/BiliMusic-Plugins)

## 反馈

请在应用的「我的 → 关于 BiliMusic → 意见反馈」提交问题或建议。车机 / TV 可在「设置 → 意见反馈」打开。登录 B 站后可附上截图和诊断信息，在提交设备的「我的反馈」中查看非匿名反馈的进度、回复和补充入口。 [诊断记录说明](docs/DIAGNOSTICS.md)

## 使用声明

> 仅用于学习和测试，请于下载后24小时内删除。不提供任何破解内容。

BiliMusic 是独立开源项目，与哔哩哔哩及其他内容平台无隶属、合作或官方授权关系。

- 项目不内置、托管或销售音视频、歌词及封面等媒体资源；相关内容通过第三方服务获取，权利归相应权利人所有。
- 不提供破解服务，不提供绕过会员、付费、地区或其他访问限制的功能。接口可访问不代表取得平台或内容授权。
- 请在适用法律、平台规则与授权允许的范围内使用，未经许可不得复制、传播或用于商业用途。MIT 许可仅适用于本项目代码，不授予第三方内容使用权。
- 如涉及版权或其他权利问题，请在 BiliMusic 的「意见反馈」中选择「版权与权利反馈」联系维护者；公开 Issue 中请勿提交私人资料。

完整内容见[使用声明与隐私说明](DISCLAIMER.md)。请支持原创与正版。

## 开发与贡献

BiliMusic 使用 **React、TypeScript、Rust、Tauri 与 SQLite**。本地开发需要 Node.js 22+、Rust stable，以及目标平台的 Tauri 构建环境。

```sh
pnpm install --frozen-lockfile
pnpm run tauri dev
```

各平台环境、构建和测试步骤见 [开发指南](docs/DEVELOPMENT.md)。欢迎在 [GitHub Issues](https://github.com/licpp/BiliMusic-Desktop/issues) 讨论代码与开发问题，或提交 [Pull Request](https://github.com/licpp/BiliMusic-Desktop/pulls)。

## 开源许可

采用 [MIT License](LICENSE)。第三方代码与依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

BiliMusic 是独立开源项目，与哔哩哔哩无隶属关系。[使用声明](DISCLAIMER.md) · [代码来源说明](CLEAN_ROOM.md)
