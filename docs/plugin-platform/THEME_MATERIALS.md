# 主题材质

[官方示例「封面流光」](../../plugins/desktop/bilimusic-examples.cover-glass)包含完整清单和主题文件，1.1.0 起采用 0.6.2 扩展材质（市场中同时保留 1.0.0 以兼容 0.6.0 / 0.6.1 宿主）。

把 [material.json](examples/material.json) 作为 `contributes.themes[].entry` 指向的主题文件，或把其中的 `material` 合并到已有主题。纯主题插件可以继续使用 `entry: null` 和 `permissions: []`。播放封面由宿主读取和绘制，插件不会因此获得播放信息、封面地址或宿主 DOM 的访问权。

下图为同一张播放封面在移动端布局中的浏览器预览，使用示例数据。

| 浅色音乐库 | 深色音乐库 | 播放队列 |
| --- | --- | --- |
| ![浅色音乐库](../screenshots/cover-glass-light.png) | ![深色音乐库](../screenshots/cover-glass-dark.png) | ![播放队列](../screenshots/cover-glass-queue.png) |

## 基础材质

| 原型效果 | 主题声明 | 宿主行为 |
| --- | --- | --- |
| 跟随播放封面 | `material.background.source: "nowPlaying"` | 跟随当前歌曲切换，优先复用缩略图。没有封面、加载中或失败时显示 `backgrounds.app`，没有壁纸时使用主题底色 |
| 固定壁纸 | `material.background.source: "app"` | 使用包内 `backgrounds.app` 的 PNG，沿用[主题资源限制](SDK.md) |
| 模糊底图、调整饱和度 | `background.blur`、`background.saturation` | 只处理背景图层，文字和列表保持清晰 |
| 明暗渐变纱层 | `background.shade` | 以当前模式的 `background` 配色叠加遮罩，单个数值表示均匀遮罩，三个数值分别对应顶部、中间、底部 |
| 顶栏、主导航和播放栏 | `surface.featured` | 首页播放卡、聆听总览等重点卡片 |
| `surface.card` | 歌单、账号、统计卡及插件入口 |
| `surface.group` | 设置分组和插件标准页面分组 |
| `surface.tile` | 设置图标底座 |
| `chrome` | 使用 `surface` 配色，保留播放器专属背景和沉浸歌词 |
| 首页卡片、侧栏、歌单卡片、设置分组 | `panel` | 基础版本调整底色透明度，滚动列表不逐行模糊 |
| 队列、操作菜单、通用对话框 | `overlay` | 独立控制弹层底色和模糊 |

## 参数

所有字段从主题 JSON 的 `material` 开始。未声明的区域保留原样。只需在 `material.light` 或 `material.dark` 中填写对应模式要覆盖的字段，同一区域内的其他字段继续继承通用配置。例如 `"dark": {"background": {"shade": 0.8}}` 只改变深色遮罩，仍然跟随通用配置中的封面来源。

| 字段 | 允许值 | 已声明区域内的默认值 |
| --- | --- | --- |
| `background.source` | `app` 或 `nowPlaying` | `app` |
| `background.shade` | 0–1 或三个 0–1 的数值组成的数组 | 0.82 |
| `background.blur` | 0–64 CSS px | 0 |
| `background.saturation` | 0–2 | 1 |
| `chrome.opacity`、`chrome.blur` | 0–1、0–20 CSS px | 0.8、0 |
| `panel.opacity` | 0–1 | 声明 `panel` 时必填 |
| `overlay.opacity`、`overlay.blur` | 0–1、0–32 CSS px | 0.94、0 |

`opacity` 和 `shade` 的值越大，底色越实。数值不带单位，颜色仍为六位十六进制。校验器拒绝空配置、未定义的字段、超出范围的值和任意 CSS。宿主会根据最亮或最暗的背景提高不透明度，并调整文字和强调色以满足对比度要求。配置值是期望效果，最终显示以宿主适配为准。

例如深色表面为 `#0b1721` 时，单层 `chrome.opacity: 0.62` 会提高到 0.71。宿主以最不利的封面像素为底，按黑色或白色文字 7:1 的对比度计算最低遮罩，再校正实际文字颜色。播放栏和导航下方已有播放封面遮罩时，宿主会扣除重复遮罩，保留轻微的表面色。检查效果时应看合成后的画面。

## 在开发宿主中调试

使用 Node.js 22 或更新版本，按[开发指南](../DEVELOPMENT.md)准备桌面端构建环境。取最新的 BiliMusic-Desktop `main`，在宿主根目录运行 `pnpm install --frozen-lockfile`。主题项目放在仓库外，以下示例使用同级目录 `../navo.glass`。

**从源码构建**。在宿主根目录运行以下命令，`build:plugin-tools` 会一起构建 SDK。

```sh
pnpm run build:plugin-tools
node packages/plugin-tools/dist/cli.mjs validate ../navo.glass
node packages/plugin-tools/dist/cli.mjs dev ../navo.glass
```

**使用 npm 工具**。也可以在主题项目目录运行以下命令。CLI 1.4.0 自带配套的 SDK 1.6.0。纯 JSON 主题不用单独安装 SDK。

```sh
npx --yes @bilimusic/plugin-tools@1.4.0 validate .
npx --yes @bilimusic/plugin-tools@1.4.0 dev .
```

保持 `dev` 运行，在另一个终端进入宿主源码根目录，执行 CLI 打印的对应系统的完整命令。首次从本地开发目录安装并启用插件，再到外观设置中选用主题。保持开发会话开启，修改主题文件可触发重载。

只有匹配会话标识、回环目录和临时签名密钥的桌面调试宿主才会使用源码支持的预览版本。当前插件兼容版本为 `0.6.2`（已发行版本更高时沿用更高版本），插件列表、安装和 `host.getInfo()` 使用同一值。普通启动和正式包继续按应用实际版本检查。平台、权限、签名和 WebView 限制不变。

## 在现有主题上添加效果

已有主题继续按原格式运行，原来的最低版本和主题 ID 可以保留。下面的扩展针对下一版宿主，当前使用 `minAppVersion: "0.6.2"` 作为兼容门槛。仅当新版主题使用了扩展字段时才需要提高该主题版本的门槛。市场保留旧包。旧版工具会拒绝新字段，请使用上面的开发工具。

例如已有 `material.panel.opacity`，可以直接在原对象中补上圆角和内描边。无需改成配方。

```json
{
  "material": {
    "panel": {
      "opacity": 0.7,
      "radius": 20,
      "stroke": {"width": 1, "color": "#ffffff", "alpha": 0.55}
    }
  }
}
```

完整示例有[封面玻璃](examples/material-glass.json)、[纸张](examples/material-paper.json)和[纯色细线](examples/material-flat.json)。把任意一份放到示例插件的 `themes/material.json`，在副本的清单中调整最低版本，即可用下方命令检查。

### 复用与覆盖

- `values` 为局部数值或颜色表。用 `"$round"` 引用。名称从英文字母开始，后接字母、数字、短横线或下划线，最长 48 个字符。最多 64 个值、32 个配方，引用最多 8 层。未使用的定义也会校验。循环、缺失、重名、未知键和超出预算均拒绝。
- `recipes` 定义可复用的绘制参数。对象内先应用 `use` 指定的配方，再应用当前字段，最后应用配方内的 `light` 或 `dark`。同名字段整体替换，包括数组。只声明一种模式时，另一种模式沿用原样式。
- `bindings` 将角色绑定到配方名或内联参数。先计算 `material` 及其明暗覆盖，再按字段应用同角色绑定。部件依次回退到所属角色和宿主样式。状态按禁用、按下、选中、悬停的顺序优先。每个目标只能声明一次。
- 主题文档上限仍为 16 KiB。每个模式最多 256 个绘制单位，按目标、颜色层或色标、边线和阴影计数。Vite 适配器与 CLI 通过同一个打包入口解析引用、合并重复配方。展开后超过文档上限时保留已验证的紧凑源码。未使用扩展的文件保持原字节。

| 角色 | 宿主提供的绘制区域 |
| --- | --- |
| `canvas` | 使用共享页面容器的内容区域。全局封面仍由 `material.background` 控制 |
| `surface` | 对应 `material.panel`。播放卡、歌单卡、账号卡、设置分组和插件标准卡片 |
| `surface.featured` | 首页播放卡、聆听总览等重点卡片 |
| `surface.card` | 歌单、账号、统计卡及插件入口 |
| `surface.group` | 设置分组和插件标准页面分组 |
| `surface.tile` | 设置图标底座 |
| `chrome` | 对应 `material.chrome`。手机播放栏和导航栏连续绘制同一条渐变。需要独立绘制时可用 `chrome.header`、`chrome.sidebar`、`chrome.playback`、`chrome.navigation` |
| `overlay` | 对应 `material.overlay`。通用对话框、菜单、队列、底部面板。贴屏边缘由宿主裁切 |
| `row` | 音乐库和插件标准列表行。宿主管理行高和当前播放标记 |
| `control` | 标签组、搜索框、选择器及标准页的次级控件。主要操作、危险操作、焦点环保留宿主语义 |

`row`、`surface`、`control` 可追加 `.hovered`、`.pressed`、`.selected` 或 `.disabled`。状态只能设置 `fill`、`opacity`，仅在控件提供该状态时生效。宿主管理安全区、分段滑动指示器和布局，主题无需定位标题栏或获取 DOM。

子角色按属性继承 `surface`，局部指定圆角时仍保留父级填充、描边和阴影。未声明子角色的主题无需更改。页面切换保留旧页面位置，半透明 `canvas` 只显示自己的背景和封面。

### 玻璃边缘和滚动透色

[完整示例主题](examples/material-lens.json)可直接对照下方的明暗效果。截图来自 Chrome 的手机布局预览，音乐库已向下滚动，便于观察底栏上缘的透色。

<details>
<summary>查看此刻、我的和音乐库的明暗效果</summary>

| 浅色 | 深色 |
| --- | --- |
| ![此刻浅色](../screenshots/material-lens-home-light.png) | ![此刻深色](../screenshots/material-lens-home-dark.png) |
| ![我的浅色](../screenshots/material-lens-settings-light.png) | ![我的深色](../screenshots/material-lens-settings-dark.png) |
| ![音乐库浅色](../screenshots/material-lens-library-light.png) | ![音乐库深色](../screenshots/material-lens-library-dark.png) |

</details>

要给现有主题添加玻璃效果，可将下面的 `bindings` 放在主题根级，与 `material` 同级。已有 `bindings` 时只需合并对应的角色。

```json
{
  "bindings": {
    "surface": {"radius": 16, "opacity": 0.48, "glass": {"rim": 0.65}},
    "surface.featured": {"radius": 26},
    "chrome": {"blur": 10, "opacity": 0.6, "glass": {"rim": 0.8, "refraction": true}}
  }
}
```

- `glass.rim` 为 0–1 的边缘光强度。卡片使用方向性亮边，弹层使用内侧高光。列表卡片不逐行采样或模糊。
- 只有 `chrome` 接受开启 `refraction`。手机布局在支持背景模糊时让播放栏和导航栏共用玻璃层，首页、音乐库、搜索和设置等宿主管理的滚动区可从下方经过。保留列表末尾的可操作空间。独立设置播放栏或导航栏填充时改用各自材质，单独更改模糊或描边不会切断共享渐变。
- 共享玻璃的实时模糊范围为 8–20 px。宿主仅对上缘 20 px 应用固定的曲面位移。浏览器不支持 SVG 背景滤镜时仍可显示模糊与亮边。静态或关闭材质模式不启用实时玻璃，主题无法传入外部滤镜、选择器或着色器。
- 文字对比度按实际背景遮罩计算。底栏和浮层可能覆盖任意内容，单独执行对比度保护。

### 绘制参数

| 参数 | 取值与限制 |
| --- | --- |
| `fill` | 前景在前，最多三层。纯色层为 `{"type":"solid","color":"surface","alpha":0.7}`。渐变类型为 `linear` 或 `radial`，每层 `stops` 有 2–8 个色标，包含 `color`、可选的 `alpha` 和严格递增的 `at`（0–1）。线性渐变可填 `angle`（0–360，默认 180） |
| `color` | 六位十六进制颜色，或 `surface`、`surfaceRaised`、`background`、`accent`、`textPrimary`、`textMuted`。可写 `{"mix":["surface","accent",0.2]}` 混入 20% 的强调色 |
| `opacity`、`alpha` | 0–1。前者乘到各填充层的透明度，后者控制各颜色。文字、图标、子控件不受这两个参数直接影响 |
| `radius` | 0–32 CSS px，行和普通控件最多 16。固定栏、页面和贴屏边缘保留宿主形状 |
| `stroke`、`divider` | `width` 0–2，加颜色和可选透明度。描边仅允许 `edge: "inside"`，不改变布局。分隔线仅在有对应边的部件绘制 |
| `shadow` | 最多两层，每层含颜色、`x`、`y`（−16 至 16）、`blur`（0–32）和可选的 `alpha`、`inset`。宿主限制浓度，重复行和控件省略阴影 |
| `blur` | 固定栏最多 20，弹层最多 32。滚动内容、侧栏和重复控件不启用实时模糊。封面模糊仍按原字段设置 |

宿主只从固定属性和验证后的值生成样式。主题没有任意 CSS、网络请求、DOM、定位、层级、事件或时间轴接口。安装、授权、登录、恢复主题和危险确认等区域优先使用宿主底色、字体和图标。独立页面只能获得已有的外观摘要，标准页通过宿主组件使用材质。

## 降级与验证

- Android 保留模糊底图和半透明栏，常规固定栏停用实时模糊。启用 `chrome.glass` 的手机布局可由独立的底栏玻璃层处理实时模糊。车机、TV、缺少背景滤镜支持的引擎，以及系统要求减少透明度时，扩展主题保留静态填充和边缘，停用封面实时效果。增强对比度时关闭材质。强制颜色模式下停用插件配色。
- 启动快照只保存受限配色和包内壁纸的取色结果，不保存播放封面。关闭主题时宿主移除背景层和材质变量。
- 旧版校验器会拒绝 `material`。开发时用已包含此功能的主分支宿主和仓库内工具链。对外发布时将 `minAppVersion` 对齐实际支持材质的宿主发行版，并保留旧版主题供旧客户端使用。

在仓库根目录构建工具链后可直接校验自己的插件，将示例路径换成插件目录。

```sh
pnpm run build:plugin-tools
node packages/plugin-tools/dist/cli.mjs validate /path/to/my-theme
node packages/plugin-tools/dist/cli.mjs build /path/to/my-theme
```

扩展主题的 `validate` 会按明暗模式列出标准、Android 和静态模式的生效区域及对比度修正、效果降级。建议在浅色和深色下分别切换浅色封面、深色封面和无封面歌曲，再打开播放队列、歌词和设置检查文字、滚动边缘与返回行为。相关讨论见 [#101](https://github.com/licpp/BiliMusic-Desktop/issues/101)。
