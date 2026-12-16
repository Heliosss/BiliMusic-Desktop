# BiliMusic Plugin Platform

`@bilimusic/plugin-platform` 提供插件沙箱 globals 的公开 TypeScript 类型。逻辑入口和标准页在没有 DOM 的 QuickJS 上下文中运行，需要这些类型时按需引入；自定义 WebView 页面使用真实浏览器全局，应保留 DOM lib，不要引入本包类型。

包本体只提供生成后的类型声明和必要说明，不包含 QuickJS 引擎、原生二进制或宿主实现；当前作为私有 pnpm workspace 按可发布结构维护，首次发布由维护者安排。运行时环境脚本、生成脚本与共享夹具维护在本仓库的 `packages/plugin-platform/` 中，`platform.js` 由宿主在构建时嵌入。旧签名插件包无需重发即可继续运行。

## 作者用法

逻辑入口和标准页的 tsconfig 不包含 DOM lib（例如 `"lib": ["ES2023"]`），并按入口类型按需引入声明模块：

```ts
// 逻辑入口：共有 globals + 逻辑端定时器
import type {} from '@bilimusic/plugin-platform/logic'
// 标准页：仅共有 globals，不含定时器
import type {} from '@bilimusic/plugin-platform/standard'
// 只需要共有 globals 时也可单独引入
import type {} from '@bilimusic/plugin-platform/globals'
```

也可以在包含的源文件或 `env.d.ts` 中写 triple-slash 引用，例如逻辑端：

```ts
/// <reference types="@bilimusic/plugin-platform/logic" />
```

`./logic` 与 `./standard` 都复用 `./globals` 的声明，入口之间不会重复声明，也不会自动把类型放进没有引入它们的项目。引入后：

- `./globals` 提供逻辑端与标准页共有的 `AbortSignal`、`AbortController`、`TextEncoder`、`TextDecoder` 和 `queueMicrotask`，以及由 Rust/Specta 生成的共享 API 类型（如 `CodecEncodeInto`、`CodecTextDecodeOptions`、`CodecError`、`CodecBase64Error`、`CodecErrorKind`）。
- `./logic` 在共有 globals 之上额外提供逻辑端 `setTimeout` / `clearTimeout`。这些定时器由宿主 bootstrap 通过 SDK 操作队列提供（单次最长 15 秒，并受每实例并发操作上限约束），不是浏览器或 Node 定时器；标准页不注入它们。
- `./standard` 只提供共有 globals，不含定时器。

这些入口只是类型声明模块，没有运行时代码，也不依赖 `@bilimusic/plugin-sdk`。`@bilimusic/plugin-sdk` 导入信号类型等公开 API 时，在逻辑端引入 `logic`（或仅需共有声明时引入 `globals`）、标准页引入 `standard` 即可。

自定义 WebView 页面（`views`）继续使用浏览器 DOM 的全局类型，不要把上述类型入口加入页面 tsconfig，也不要尝试从页面直接导入运行时代码。

## 当前 globals 语义

- `TextEncoder`：UTF-8 编码；`encodeInto` 只写入目标容量内的完整字节，不拆分 UTF-16 代理对，返回 `{read, written}`，其中 `read` 按 UTF-16 单元计数。孤立代理项编码为 U+FFFD。
- `TextDecoder`：仅支持 UTF-8（标签 `utf-8`、`utf8`、`unicode-1-1-utf-8`，大小写与首尾空白不敏感），其他标签抛出 `RangeError`。支持 `fatal` 与 `ignoreBOM`（默认 `false`，只移除开头的首个 BOM）。不支持流式解码，`options.stream` 为 `true` 时抛出 `TypeError`。非法序列在非 `fatal` 时按现有纯 JS 实现替换为 U+FFFD，`fatal` 时抛出 `TypeError`。
- `AbortSignal` / `AbortController`：支持 `aborted`、`reason`、`abort` 事件与 `once` 监听、`throwIfAborted` 和 `abort(reason?)`。
- `queueMicrotask`：在当前 JS 任务之后排入回调，用于框架调度；不需要宿主计时器。
- 逻辑端的 `setTimeout` / `clearTimeout`：由宿主有界调度并通过 SDK 操作队列计数；回调不是函数时抛出 `TypeError`，达到操作上限时返回带 `code: 'busy'` 的错误。

沙箱 globals 只包含标准语言/编码与上述纯本地能力，不提供 `fetch`、文件、存储、账号凭据、任务调度或宿主桥；宿主能力必须经 `@bilimusic/plugin-sdk` 和用户授权调用。自定义 WebView 页面使用浏览器自己的实现。

## 生成与维护

`globals.d.mts`、`logic.d.mts`、`standard.d.mts` 和 `platform.js` 均为确定性生成物（文件头带 `@generated` 标记），提交入库但禁止手改：

- `src/platform.ts`：纯 JS 运行时实现与类型的唯一 TS 源，经 tsc 生成运行时代码和共享全局声明。
- `src/timers.ts`：逻辑端定时器类型源；生成时与宿主 `src-tauri/src/plugin_runtime/bootstrap.mjs` 实际安装的全局键相互校验。
- `src/generated/rust-globals.ts`：由 Rust `plugin-platform-codec` 的 Specta 导出生成的纯类型片段（默认 feature 零第三方依赖），归属共享 globals。重新生成与校验：

  ```sh
  cargo run --manifest-path crates/plugin-platform-codec/Cargo.toml --features specta-export --bin export-codec-types -- --out packages/plugin-platform/src/generated/rust-globals.ts
  cargo run --manifest-path crates/plugin-platform-codec/Cargo.toml --features specta-export --bin export-codec-types -- --check packages/plugin-platform/src/generated/rust-globals.ts
  ```

生成与检查命令（缺失 Rust/Specta 输入会直接失败，不提供手写回退）：

```sh
node packages/plugin-platform/scripts/generate.mjs
node packages/plugin-platform/scripts/generate.mjs --check
pnpm --filter @bilimusic/plugin-platform test
```

生成脚本会保留源码中的 JSDoc 文档注释（`@internal` 除外）到生成的 `.d.mts` 声明，并在生成时校验公开声明均带 JSDoc、源码 JSDoc 未在生成链路中丢失；`src/generated/rust-globals.ts` 的注释同样会带入 `globals.d.mts`。生成脚本在隔离 vm 中执行生成的 `platform.js` 得到实际新增 global 键集合，并与 tsc 声明名、宿主 bootstrap 定时器名、夹具中的平台 API 名自动互检；`--check` 临时重新生成后逐字节比较，CI 可据此保证提交产物与源码一致。

## 一致性与兼容

- 纯 JS 实现源为 `src/platform.ts`，生成的 `platform.js` 由仓库内的构建直接嵌入逻辑端与标准页上下文，不保留第二份副本；`bootstrap.mjs` 接 SDK 与定时器桥接仍属于宿主运行时。
- `fixtures/codec-conformance.json` 是纯 JS 实现与 Rust `plugin-platform-codec` 共用的静态一致性夹具；字符串用 UTF-16 code unit 数组表示，便于覆盖孤立代理项与非法 UTF-8。修改 globals 语义时必须同时更新类型源、实现与夹具。
- 新增 globals 只做加法并保持旧签名包行为；现有 `TextDecoder` 流式拒绝等语义不因实现替换而改变，旧包不要求重发。
