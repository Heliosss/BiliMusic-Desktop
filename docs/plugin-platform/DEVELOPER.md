# 插件开发者指南

[返回设计目录](README.md) · [SDK 接口契约](SDK.md) · [包格式与分发](PACKAGE.md)

本指南适用于 BiliMusic 0.5.0 起的可执行插件。使用本机开发宿主和测试目录验证安装与运行。

## 选择插件形态

| 要做的功能 | 作者提供的内容 |
| --- | --- |
| 成套主题 | 配色、字体、图标和背景声明，以及包内资源。仅含主题贡献的包可以使用 `entry: null`。 |
| 查看器、编辑器或计算工具 | 清单入口、JS 处理程序和自定义页面。自己的算法、组件和界面依赖随包提供。 |
| 内容来源或定期查询 | 插件定义刷新规则、上游响应解析、缓存和页面。宿主提供任务、网络、账号和入库操作。 |
| 文件或音频处理 | 插件调用经用户授权的选取、导出、解码和短时采样能力，自己处理数据、展示或保存结果。 |

作者通过公开的 `@bilimusic/plugin-sdk` 与宿主交互。Vite 适配器和官方 CLI 均支持 TypeScript、TSX、JSX 和 npm 依赖。代码入口和页面入口分别编译，包内清单引用生成的 JavaScript，页面使用 `@bilimusic/plugin-sdk/view` 的视图消息连接本插件的逻辑进程。 [SDK 接口契约](SDK.md)

`manifest.platforms` 由作者填写。可用平台标识是 `macos`、`windows`、`linux`、`ios`、`android`、`car` 和 `harmony`。只做桌面工具时可以仅列桌面平台。支持手机、平板或车机的插件沿用同一个包格式和 SDK，并按实际使用的原生能力声明必需或可选权限。可选能力的可用性和授权状态通过 `host.getInfo()` 查询。

共用能力在各端采用相同的接口名、参数、返回值及错误码，文件选择、系统权限、容器、布局和导航的差异由宿主实现。平台专有能力可按平台列入清单，其可用状态由宿主报告。插件含自定义页面并依赖新版引擎时，可以按需填写 `minWebView`。 [页面兼容性](PACKAGE.md#页面兼容性)

## 页面与内容入口

下列入口面向 0.6.0 开发版，使用宿主 API v2、SDK 和 CLI 1.2.0、标准页 UI 包 1.0.0。开发时可用本地构建的 tarball。发布前保留旧版本，市场按客户端版本、平台和 WebView 能力选择兼容包。应用和工具包分别发布。

| 需求 | 清单和入口 | 运行方式 |
| --- | --- | --- |
| 展示目录和歌曲 | 在 `contributes.providers` 注册 `{"id":"songs","title":"歌曲","contract":"bilimusic.content.browse","version":1}`，声明 `extensions.provide` 的 `scope.contracts` 包含该契约，并声明 `views.open` 的 `scope.renderers` 为 `["standard"]` | 在命令中调用 `sdk.views.open('songs')`。宿主提供列表，可省去页面文件。 |
| 标准页 | 在 `contributes.views` 注册下文的 home，声明 `views.open` 的 `scope.renderers` 为 `["standard"]` | 业务入口调用 `sdk.views.open('home', {title: '刷新'})`。标准页用宿主控件，业务入口通过 `sdk.views.handle('home', {refresh: () => ({title: '已刷新'})})` 回传数据。 |
| 自定义网页 | 视图使用 `entry: "views/home.html"`，页面引入 `@bilimusic/plugin-sdk/view` | 自行处理 DOM，页面从 `view.getContext()` 读取状态。仅用旧网页时可保留原清单。 |
| 混合入口 | 同时声明上述两种视图，ID 不同，`scope.renderers` 填 `["standard","webview"]` | 标准页的 `fallback` 指向同包的自定义页 ID。用 `minWebView` 描述网页的引擎要求。 |

标准页清单片段与[官网的六个示例](https://bilimusic.cn/plugins#examples)一起由独立工程测试。

```json
{"id":"home","title":"首页","presentation":"page","renderer":"standard","registration":"home","uiEntry":"code/ui.js","components":["Button"]}
```

标准页优先选 Preact，`create-bmplugin` 默认的 `standard-preact` 模板即生成标准页；Svelte、React、Vue 模板使用各自的自定义页（WebView），可直接在浏览器预览。标准页只访问受限元素树。需要完整浏览器 API 时选择自定义页。标准页仅把 `preact` 核心交给宿主加载，JSX 运行时和其他依赖跟随 UI 入口打包。当前上下文可用 `useState` 与 `useLayoutEffect`；`useEffect`、计时器和异步状态依赖尚未发布的 `standard-ui.timers` 和 `standard-ui.async-state`，当前不可用，异步逻辑应放在业务入口并通过 SDK 授权调用后回传页面状态。运行前按 `host.getInfo()` 的 `protocols`、`components` 与 `features` 检查可用能力，当前交付 `standard-ui.layout`、`standard-ui.display` 和 `standard-ui.icons`。业务入口单独打包，负责通过 SDK 发起授权调用。

目录中的每次出现都有稳定的 `sourceEntryId`。顺序、过滤条件或成员变化时更新 `listRevision`。整列播放前检查 `player.queue-entries` 和 `player.control`，按实际播放来源声明搜索或解析权限。权限不足时仍可浏览。发现页入口和命令均可使用 `{"kind":"plugin","id":"chart"}`，对应的 `icons/list.json` 可以写成 `{"format":"vector-v1","icons":{"bars":["M4 20V12H7V20Z","M10 20V4H13V20Z","M16 20V8H19V20Z"]}}`。资源解析限定在所属插件及安装版本中。详见[协议与上限](PROTOCOLS.md)和[列表播放](SDK.md)。

## 选择开发工具

BiliMusic 官方推荐常规和复杂插件优先使用 Vite 适配器 `@bilimusic/vite-bmplugin`，尤其是 TypeScript 项目和带自定义页面的插件；脚手架 `create-bmplugin` 与适配器同步发布。纯声明主题、图标包和轻量脚本可用官方零配置 CLI `bilimusic-plugin`。

### 用 Vite 预览和构建

`@bilimusic/vite-bmplugin` 与 `create-bmplugin` 已发布到 npm，直接使用最新版本即可。工具链要求 Node.js 22.18 或更高、pnpm 12.26.0；`create-bmplugin` 生成的项目已经按验证过的版本固定依赖。

在已有的 Vite 插件项目中添加适配器（`vite` 按项目自己的版本安装；标准页还需要 `preact` 与 `@bilimusic/plugin-ui`）：

```sh
pnpm add -D @bilimusic/vite-bmplugin@latest
# 或
npm install --save-dev @bilimusic/vite-bmplugin@latest
```

适配器按约定自动发现 `src/views`、`src/commands`、`src/themes`、`src/icons`、`src/activation.ts` 与 `src/configuration.ts`，并把结果与 `bmplugin.config.ts` 的显式声明合并。配置字段、默认值与合并优先级见 [vite-bmplugin README](https://github.com/Sunsy30/bilimusic-plugin/blob/main/packages/vite-bmplugin/README.md)。

运行 `pnpm run dev` 预览：自定义页在浏览器打开 Vite 地址下的 `/src/views/home/`（或视图对应的路径）；标准页由宿主渲染，Vite dev server 单独打开看不到页面，需要先构建 `.bmplugin` 后在 BiliMusic 中打开。Vite 生产构建默认输出到 `dist/plugin/production/<id>-<version>.bmplugin`。从本机临时签名目录安装包，在实际宿主验证授权、页面和原生能力。 [本机目录回归](#本机目录回归)

个人插件「音乐榜」是最早使用 Vite 适配器的实装例子，可作为完整插件参考：[音乐榜源码](https://github.com/licpp/music-charts) · [实装记录](https://github.com/Sunsy30/bilimusic-plugin/pull/44)

### 用 create-bmplugin 创建新项目

在独立目录执行：

```sh
pnpm create bmplugin@latest my-plugin
# 或
npx create-bmplugin@latest my-plugin
```

默认模板 `standard-preact` 生成标准页项目；自定义页模板有 `svelte`、`react`、`vue`、`vanilla-ts` 与 `view-only`，workspace 使用 `--template monorepo`。常用参数：`--id author.my-plugin`、`--platforms windows,macos,linux`、`--minimal`（只保留骨架）、`--no-install`、`--no-git`、`--package-manager <pnpm|npm|yarn|bun>`；`monorepo` 模板要求 pnpm。除 `view-only` 与 `--minimal` 外，生成项目都带有可构建的命令、主题、图标主题、激活事件与设置示例。

脚手架结束时会按模板提示下一步、查看 demo 的顺序与常用命令。单插件项目通常为：

```sh
cd my-plugin
pnpm install
pnpm run dev        # 自定义页：打开 Vite 打印地址下的 /src/views/home/
pnpm run test
pnpm run typecheck
pnpm run build      # 生成 dist/plugin/production/<id>-<version>.bmplugin
```

标准页（默认 `standard-preact`）由宿主渲染，改为先 `pnpm run build` 安装 `.bmplugin` 查看；`view-only` 与 `--minimal` 保持最小骨架。在生成的 `bmplugin.config.ts` 中填写稳定 ID、用途、支持平台与所需权限，并在 `package.json` 补上 `repository`、`bugs`、`homepage` 等发布所需信息。模板与参数详情见 [create-bmplugin README](https://github.com/Sunsy30/bilimusic-plugin/blob/main/packages/create-bmplugin/README.md)。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)

需要未发布的工具链版本或参与工具链开发时，从 [Sunsy30/bilimusic-plugin](https://github.com/Sunsy30/bilimusic-plugin) 源码构建：先 `pnpm install --frozen-lockfile`，再分别执行 `pnpm --filter @bilimusic/vite-bmplugin build` 与 `pnpm --filter create-bmplugin build`；本地 CLI 位于 `packages/create-bmplugin/dist/cli.js`。仓库内运行 `pnpm test`、`pnpm typecheck` 与 `pnpm lint` 做本地验证。

### 用官方 CLI 开发和调试

```sh
npm install @bilimusic/plugin-sdk @bilimusic/plugin-tools
npx bilimusic-plugin init my-plugin --id author.my-plugin --min-app-version 0.5.0
npx bilimusic-plugin validate my-plugin
npx bilimusic-plugin build my-plugin
```

构建成功后，用 `npx bilimusic-plugin dev my-plugin` 启动开发目录。

1. 使用 Node.js 22 或更新版本，在 BiliMusic 源码目录之外运行示例中的 `init` 命令。将 `author.my-plugin` 改为自己的稳定 ID，填写用途、主要入口和支持平台，逐项标记必需与可选权限。只随某个平台生效的权限在清单中标明平台。 [清单格式](PACKAGE.md#包格式) · [权限与平台](PERMISSIONS.md)
2. 运行 `bilimusic-plugin dev my-plugin`，在已安装依赖的宿主源码根目录复制 CLI 打印的 macOS/Linux 或 PowerShell 启动命令。回环地址、临时公钥和独立应用标识由工具生成。运行中的宿主显示插件使用的权限，可查看该插件自己的日志。保存代码或页面资源后，本地重载产生新实例，便于检查关闭前实例和恢复草稿。
3. 用 `bilimusic-plugin validate` 校验命令、菜单和页面引用、SDK 版本及权限申请。先在 `bilimusic-plugin test` 的模拟环境跑纯逻辑和边界，再在实际桌面宿主里走授权、页面和原生能力。
4. 用 `bilimusic-plugin build` 生成 `.bmplugin` 和内容摘要。从本机临时签名目录安装，重新验证表现，核对关闭开发模式之后仍可通过正常安装路径运行。

## 本机目录回归

使用 CLI 热重载时，用 `bilimusic-plugin dev` 输出的回环目录和宿主启动命令。验证构建后的包在实际宿主里的签名安装，以及更新、回退或目录失联时的行为，可使用 [平台验收矩阵](ACCEPTANCE.md) 和 [本机验证办法](LOCAL_VERIFICATION.md) 中的签名夹具。测试使用独立应用资料和临时密钥。

## 示例 · 章节编辑器

清单注册一个编辑命令和一个页面。权限申请使用 `views.open`、`chapters.read` 和 `chapters.write`。编辑器的时间输入、排序和错误提示由作者的 HTML、CSS 和 JS 实现。

插件逻辑绑定命令和页面操作。

```js
export function activate(sdk) {
  sdk.commands.bind('edit', async () => {
    await sdk.views.open('chapter-editor')
    return null
  })

  sdk.views.handle('chapter-editor', {
    load: () => sdk.chapters.readCurrent(),
    save: ({editToken, entries}) => sdk.chapters.commit({editToken, entries})
  })
}
```

页面打开后调用 `view.request('load', null)` 取得当前分 P、章节和编辑令牌。保存请求由页面发送给插件逻辑，最终通过 `chapters.commit` 交给宿主。收到版本冲突或上下文失效时，页面保留草稿并提示重新读取。宿主的编辑授权、同步及写入规则见 [章节接口](SDK.md#4-播放和音乐数据)。

在固定宿主上出两个插件版本。第一个版本手动编辑章节，第二个版本增加一种时间轴粘贴格式。通过市场测试接口更新包，观察实际输入解析变化，然后回退和卸载。插件停用后，已经保存到歌曲上的章节仍属于音乐库。

## 测试记录

- 为每个所用能力测试成功、用户取消、缺少授权和宿主上下文切换。页面同时检查浅色、深色、窄窗口和键盘操作。重载、关闭和停用要清理订阅、任务及临时资源。
- 用 SDK 模拟器复现网络返回和确定性数据。账号或设备依赖用实际宿主验证。提交截图时使用示例资料，日志中保留错误码和阶段。

## 投稿流程

递增插件版本，先构建并测试，再在源码仓库发布 GitHub Release，显式上传公开的 `.bmplugin` 资产。使用已登录的 GitHub CLI，按所用构建工具发起收录 PR。

- **Vite 项目**在 `bmplugin.config.ts` 的 `marketplace` 中填写 `category`；`name`、`description`、`keywords`、`repository`、`supportUrl` 未写时会从 `package.json` 推断，缺失时发布会报错。先执行 `pnpm run build`，并创建标签 `plugin-<id>-v<version>` 的 GitHub Release 上传 `<id>-<version>.bmplugin`，再进入插件项目目录运行 `pnpm run plugin:publish`（即 `vite-bmplugin publish`，可加 `--repo licpp/BiliMusic-Plugins`）。命令使用现成产物，不隐式构建或上传 Release；默认根据 GitHub `origin`、标签和文件名定位 Release 资产，地址不同时用 `--release-url <资产HTTPS地址>` 指定；可先用 `--dry-run` 在本地预览。
- **CLI 项目**运行 `npx @bilimusic/plugin-tools publish ./my-plugin --release-url <资产HTTPS地址>`。CLI 校验项目、运行测试、重新构建两次并比对摘要和远端包。也可通过 GitHub `origin` 自动查找同版本 Release 资产。项目根目录可放投稿用的 `plugin.json`，填写名称、描述、分类、关键词和该版本的 `changelog`。用 `--author-name`、`--repository`、`--support-url` 补充归属。
- 两种命令都支持 `--dry-run` 离线查看文件和 PR 摘要。加 `--registry-dir <本机收录仓路径>` 可预览与既有记录合并后的结果。
- 在 PR 补充源码提交号、依赖锁、实际构建和测试步骤、权限用途与已验证的平台。收录仓 CI 比对权限和归属变化，将首次上架或扩权提交交给维护者复核。通过审核的插件由维护者签入 v4，并同步官网和 Gitee。紧急撤回由维护者运行 `npm run plugins:revoke -- --id <插件ID> --version <版本>`。 [投稿仓库](https://github.com/licpp/BiliMusic-Plugins) · [签发与撤回](../PLUGINS.md#维护与发布)
