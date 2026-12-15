# R09 / R10 宿主调用上下文、共享查询与真实取消接口说明

本文档说明 M3 R09 宿主侧前置基础设施的公开接口与协作约定，供 R09（`contentProviders.ts` / `sourceQueue.ts`）与后续 R10 直接接入，并保持与 `#207` P1 的演进兼容。

## 1. 显式调用上下文（`src/features/plugins/callContext.ts`）

- 不使用 `send.call({signal})` 作为正式接口，所有跨边界调用使用显式 `PluginCallContext`：
  - `createCallContext(options?)`：生成带唯一 `requestId`、权限范围 `authScope: 'foreground' | 'queueResolution'`、归属 `owner: 'page' | 'queue' | 'host'`、截止时间 `deadlineMs` 与可选 `signal?: AbortSignal` 的只读上下文。
  - `deriveCallContext(parent, overrides?)`：派生子调用上下文；保留 `traceId` / 会话 / 权限范围，并强制 `deadlineMs = Math.min(parent.deadlineMs, candidateDeadline)`（**只能收紧、不能延长总预算**）。
  - `remainingBudgetMs(context, now?)` / `isCallContextExpired(context, now?)` / `toWireCallContext(context, now?)`：计算剩余时长并序列化为跨 IPC 最小字段 `WireCallContext`（`requestId`、`remainingMs`、`scope`、`traceId?`、`callerInstance?`、`authVersion?`）。
  - `canonicalKey(value)`：确定性规范键（递归排序对象键，严格保留数组顺序）。
  - `linkAbortSignals(...signals)`：无泄漏组合多个 `AbortSignal`，返回 `{signal, dispose}`。

### R09 `contentProviders.ts` 接入示例

`host.ts` 已通过 `dispatchProviderExtension(plugin, 'extension', payload, callContext)` 注入 `createContentRegistry`，兼容既有 3 参 `Dispatch`；R09 侧升级 `Dispatch` 第 4 参数即可无缝接入真实取消与预算传递：

```ts
import {createCallContext, type PluginCallContext} from './callContext'

type Dispatch = (
  plugin: string,
  kind: 'extension',
  payload: Record<string, unknown>,
  callContext?: PluginCallContext
) => Promise<unknown>

// 在 DirectorySource.browse / metadata / resolve 中透传 context
const source: DirectorySource = {
  key,
  signal,
  accountSession: String(account),
  authScope: 'foreground',
  authVersion: extension.digest,
  check,
  browse: (input, cancel, context) =>
    call(provider, 'browse', input, context ?? createCallContext({signal: cancel, authScope: 'foreground'})),
  metadata: (kind, input, cancel, context) =>
    call(provider, kind, input, context ?? createCallContext({signal: cancel, authScope: 'foreground'})),
  resolve: resolver
    ? (id, input, cancel, context) =>
        id === resolver.id
          ? call(resolver, 'resolve', input, context ?? createCallContext({signal: cancel, authScope: 'foreground'}))
          : denied()
    : undefined
}
```

## 2. 通用在途只读查询共享池（`src/features/plugins/inflightQueries.ts`）

- `InflightQueryPool.run({key, context, tags, sourceSignal, check, now}, execute)`：
  - 同一规范键（由来源实例、账号会话、权限范围、授权版本、规范查询参数、列表版本与实际读取负载组成）的并发在途只读请求只触发一次底层执行。
  - 每个消费者拥有独立 `AbortSignal` 与独立更紧超时；单个消费者取消或超时不影响其他消费者；**仅最后一个消费者离开时**中止底层执行。
  - 后加入的消费者**不会**延长或重置已有在途请求的 `deadlineMs`。
  - `sourceSignal` 中止或调用 `invalidate` / `invalidateTag` / `clear` 时整组终止，并立即释放所有定时器与监听器；完成后立刻清理，不引入长期结果缓存。

## 3. `ContentDirectory` 分页与快照隔离（`src/features/plugins/content.ts`）

- 固定授权绑定：每个 `ContentDirectory` 及其生成的 `Snapshot`（含不可变 `snapshot.auth: {accountSession, authScope, authVersion}`）均绑定到固定的来源实例、账号会话、授权范围（`authScope`，默认 `foreground`）与授权版本（`authVersion`）。所有消费入口（`ensure` / `more` / `refresh` / `freeze` / `range` / `entries` / `metadata` / `resolve`）统一校验目录与快照授权身份：跨 `authScope` 立即返回 `permission_denied`，跨 `accountSession` / `authVersion` 立即返回 `stale_context`，`ContentBindings` 同样按完整授权身份分区，串行与并发及跨目录均不越权复用。同一授权身份下的多个目录（如页面句柄与已接纳播放队列句柄）仍可合法共享 `Snapshot` / `FixedOrder`、`InflightQueryPool` 与 `ContentBindings`，且页面销毁只释放页面任务，不影响已接纳队列。
- `ensure(options?)`：并发 `ensure` 共享同一次初始读取；支持按消费者独立取消/超时，并在提交快照及交付前复核截止时间。
- `more(expected, options?)`：按 `(snapshotId, revision, cursor | orderOffset)` 共享同一次底层读取，同一页最多追加一次；多个正常消费者互不取消；`stale_context` 触发的原子刷新同样在并发下合并为一次。
- `refresh(options?)`：递增单调 `refreshEpoch`、中止前一次 `refresh`（派生携带 `task.signal` 的独立 `requestId` 上下文以真实触发宿主 `extension_cancel`）并使旧分页请求失效；**即使刷新后的新快照 `listRevision` 与旧快照完全相同**，迟到旧分页仍因快照身份与 epoch 不匹配而被拒绝，绝不污染新快照。
- `entries` / `range` / `ordered` / `metadata` / `resolve`：均接受 `AbortSignal | RequestOptions`，通过 `InflightQueryPool` 共享在途读取；`entries` 键保留有序 ID 列表，`resolve` 键包含 `purpose`，前后台 `authScope` 严格隔离。
- `close()`：标记目录句柄失效（后续访问返回 `stale_context`），只释放当前目录拥有的页面任务，不中断同一共享池中其他存活消费者（如已接纳队列）的只读请求。

## 4. 宿主真实取消与 Rust 预算裁决

- **前端（`src/features/plugins/hostDispatch.ts` & `src/features/plugins/host.ts`）**：
  - `invokeExtension` / `dispatchProviderExtension` 在传入 `callContext` 时执行预取消/预超时校验，携带 `WireCallContext` 调用 `extension_dispatch`，并在 `signal` 中止时立即下发 `extension_cancel({requestId})` 取消后端真实任务，结束后清理监听器。
- **Rust（`src-tauri/src/interface/plugin_platform.rs` & `src-tauri/src/plugin_runtime/mod.rs`）**：
  - `extension_dispatch` 新增可选末参 `call_context: Option<DispatchCallContext>`；新增 `extension_cancel(request_id)` 命令。
  - `PluginHost.dispatches`（`DispatchCancellation`）支持在途取消、先到取消竞态（有界预取消缓冲）与 RAII 自动清理，在 `PluginHost::invalidate()` 时自动取消所有在途调用。
  - 前台 `extension_dispatch` 显式拒绝 `scope == "queueResolution"`（返回 `permission_denied`），隔离前后台权限范围。
  - `arbitrate_budget` 在 Rust 端做最终预算裁决（提供方上限 8s，通用 dispatch 上限 60s，0ms 直接返回 `timeout`），通过 `PluginRuntime::invoke_with_budget` 将同一 `deadline` 贯穿激活、排队、执行与下游 `FrontendBridge::call` / `queue_http`，桌面子进程与移动端嵌入式线程运行时统一走 `Connection::exchange` 的 `caller.closed()` + `sleep_until(effective_deadline)` 机制。

## 5. 错误语义与兼容性

- 合法空页与 `resolve` 返回 `{kind: 'unavailable'}` 均视为正常结果。
- 按 ID 重读缺少约定条目或使用已关闭的旧目录句柄返回 `stale_context`。
- 撤权后重新请求返回 `permission_denied`。
- 实例退出/主动取消保留 `cancelled`；超时返回 `timeout`；迟到结果不提交，不自动换路重试。
- `bilimusic.content.browse` 与 `bilimusic.content.resolve` v1 协议完全兼容，已签名插件无需修改或重新打包。
