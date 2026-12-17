# R18 独立替换样本包

本样本包只依赖公开的 `@bilimusic/plugin-sdk`、`@bilimusic/plugin-ui` 约定与标准 JavaScript，不导入 `src/`、`src-tauri/`、`native/` 或 `platforms/` 下的任何宿主私有模块。它用于独立开发者在不修改宿主源码的前提下，修改静态榜单与候选源、重新打包并在冻结宿主上与原签名包对照。

## 包含内容

- `manifest.json`：`bmplugin/1`、宿主 API v2、最低应用版本 `0.6.2`，声明标准页 `songs`、工具命令 `open`，以及 `bilimusic.content.browse` v1 / `bilimusic.content.resolve` v1 提供者；`player.control` 用于播放动作，`catalog.search`（`providers: ["bilibili"]`、`kinds: ["video"]`）用于解析候选视频源。
- `code/main.js`：纯 JavaScript 的 `browse` 静态榜单与 `resolve` 候选视频源处理函数，以及打开页面、刷新状态与 `player.playList` 播放动作。`player.playList` 对应权限表中的 `player.control`（`actions: ["play"]`）。
- `code/ui.js`：标准页工厂函数，使用 `Stack`、`Text`、`Button`、`TrackList` 展示榜单，并触发刷新与播放动作。

## 独立修改与打包

在 BiliMusic 源码检出中先构建公开工具链，再把样本复制到仓库外的独立目录修改（不要把构建产物提交到样本目录）：

```sh
pnpm run build:plugin-tools
cp -R packages/plugin-tools/examples/r18-independent-sample /tmp/r18-sample
# 编辑 /tmp/r18-sample/code/main.js 中的 TRACKS / SOURCES 或 code/ui.js
node packages/plugin-tools/dist/cli.mjs validate /tmp/r18-sample
node packages/plugin-tools/dist/cli.mjs build /tmp/r18-sample --output /tmp/r18-sample-build/r18-independent-sample.bmplugin
```

发布到 npm 后等价命令为 `npx bilimusic-plugin validate <目录>` 与 `npx bilimusic-plugin build <目录> --output <路径>`。构建会输出包路径与 SHA-256，可在冻结宿主上安装验证并和真实签名原包 `licpp.music-charts@0.2.4` 对照。完整演练步骤、判定标准与待验状态见 [docs/M5_ACCEPTANCE.md](../../../../docs/M5_ACCEPTANCE.md)。
