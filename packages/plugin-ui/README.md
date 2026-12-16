# @bilimusic/plugin-ui

在插件的标准页入口默认导出一个视图工厂。宿主负责渲染、键盘焦点、列表滚动和安全区。视图在独立的 QuickJS 上下文中运行。

推荐用 Preact。下面的按钮将点击结果交给业务入口。

```tsx
import {Button, preactView} from '@bilimusic/plugin-ui/preact'

export default preactView<{title: string}>(({state}) => <Button label={state.title} onPress={() => 'refresh'} />)
```

也可以继续用 `components` 聚合：`const {Button} = components`。每个组件同时有命名导出、`displayName` 和 `Symbol.for('bilimusic.host-component')` 标记，构建工具据此收集组件清单，不依赖会被压缩改名的 `Function.name`。

导入 `@bilimusic/plugin-ui/preact` 不会创建 DOM 或注册自定义元素。首次调用 `element()`、`defineView()` 或渲染 Preact 视图时才初始化 Remote DOM polyfill。这样构建期在 Node 中 import 组件元数据不会产生全局副作用。

也可以使用原生 JavaScript。其他框架可以把渲染结果挂载到同一棵受限元素树，更新与关闭分别由 `update` 和 `close` 处理。

```js
import {defineView, element} from '@bilimusic/plugin-ui'

export default defineView((root, state) => {
  const render = value => root.replaceChildren(element('Button', {label: value.title, onPress: () => 'refresh'}))
  render(state)
  return {update: render}
})
```

清单中的 `renderer` 设为 `standard`，`uiEntry` 指向编译出的 `code/ui.js`，组件列表包含 `Button`。打包时标准页只保留对 `preact` 核心模块的引用。宿主在独立上下文提供 Preact 11.3.0，JSX 运行时和其他依赖随视图一起编译。

当前标准页上下文只提供受限元素树、同步渲染和微任务队列。`useState` 与 `useLayoutEffect` 当前可用；`useEffect` 以及各项计时器、异步状态能力尚未交付，依赖未发布的 `standard-ui.timers` 和 `standard-ui.async-state`。这两个 feature 当前不会出现在 `host.getInfo().features` 中，视图内不要调用 `useEffect` 或依赖计时器，也不要按原型协议预留调用。网络、存储、播放请求和其他异步逻辑放到业务入口，通过已授权的 SDK 能力完成，再把结果作为页面状态更新交给视图。

运行前读取 `host.getInfo()` 的 `protocols`、`components` 与 `features`。当前已交付的粗粒度 feature 是 `standard-ui.layout`、`standard-ui.display` 和 `standard-ui.icons`；组件只有列在 `components` 中且清单白名单已声明时才可用，缺少所需项时提供回退。

`Text` 支持 `display`、`heading`、`title`、`body`、`label`、`caption`、`eyebrow` 语义变体；日期可设置 `semantic: 'time'` 渲染为 `<time>`，并用 `accessibleLabel` 提供完整读法。`Surface` 的 `featured` 变体由宿主主题绘制强调渐变，扩展主题可由 material paint 覆盖，插件不能附加自定义样式。

`Notice` 的非交互消息区（图标、`title`、`message`）使用 `role="status"`（polite live region），`tone` 只表达视觉语义；`children` 仍渲染在同一个 Notice 视觉容器中，但位于 `role="status"` 之外，可放置 `Button` 等交互控件而不会被并入状态播报。当前没有 `aria-live` 或 role 控制属性，每秒倒计时等高频变化不要放进 live region，静态说明或按业务阈值更新的文案才应放进 Notice 消息区，live 控制留待后续批次。`IconReference` 的宿主图标必须是 [PROTOCOLS.md](../../docs/plugin-platform/PROTOCOLS.md) 列出的 143 个可渲染槽位名（如 `calendar` 使用 `calendar-days`、`close` 使用 `x`、`down` 使用 `chevron-down`、`list` 使用 `list-music`、`more` 使用 `more-horizontal`），插件自定义图标使用 `kind: 'plugin'`；仅供主题映射的 9 个槽位（`folder-pattern-1`…`folder-pattern-8`、`theme-system`）保留在 `ICON_SLOTS` 中，但不属于宿主图标引用白名单。当前批次不提供 `Stack`/`Grid` 响应式隐藏或横向滚动语义，`Tabs` 也不提供横向滚动；这些布局语义留到后续 PR-3（Pressable/ListItem 与布局扩展），插件不能以自定义样式绕过。

## 在标准页中打开子页

在业务入口读取 `(await sdk.host.getInfo()).protocols?.['standard-navigation'] === 1`，把结果作为 `canPush` 放进页面状态。需要打开详情时，可从标准组件的用户操作返回以下对象。

```ts
onPress: id => ({action: 'detail', payload: {id}, ...(state.canPush && {navigation: 'push'})})
```

业务处理函数返回新的页面状态后，宿主才记录上一级。顶部返回、系统返回和侧滑返回会恢复之前的页面状态及列表位置，回到根页面再次返回才退出。视图的 `update` 要能根据收到的完整状态重绘。普通动作仍在当前页更新，返回空值或动作失败不会新建层级。未声明导航协议的旧宿主可沿用页面内的返回按钮。

每个标准页最多保留 8 层历史，每层的状态和输入记录合计不超过 128 KiB。歌曲列表等大数据使用目录引用即可。
