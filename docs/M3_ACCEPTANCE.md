# M3 队列合流验收

对应 [#209](https://github.com/licpp/BiliMusic-Desktop/issues/209) 的 R07–R10 和 [PR #227](https://github.com/licpp/BiliMusic-Desktop/pull/227)。在当前 PR 检出目录执行，使用 Node.js 22、npm、Rust 和桌面构建环境。完整模式还需要 `unzip`。

## 从干净检出开始

```sh
pnpm install --frozen-lockfile
pnpm run build:plugin-sdk
pnpm run build:plugin-ui
node --test tests/r10-queue-convergence.test.mjs tests/ios-player.test.mjs tests/native-media-actions.test.mjs tests/plugin-blob-events.test.mjs
pnpm run test:queue-scenarios
node scripts/plugins/content-scenarios.mjs
pnpm run test:plugin-integration
```

[队列回归](../tests/r10-queue-convergence.test.mjs)覆盖以下断言。

- 旧歌播放时加载 210 首索引列表，首屏 5 首。补全中点第二首、再改选或暂停，旧音频在等待期间不被中断，完成后只执行最后一次有效点选。原请求尚未回包时点选也不会提前发出目录请求。
- 已加载目录计算摘要时暂停，直接调用与 RPC 都取消这次接纳。冷目录首次超时保留旧歌的播放状态，显式重选可恢复。
- 模拟 `extension_complete` 拒绝，经过生产 `host.ts` 的错误处理后立即重试播放或追加。取消、失败的预约释放资源，失效引用及依赖它的追加不能修改队列。
- 所有撤权清理先完成，单个恢复回调异常不影响其他来源。JS `QueueJournal` 使用模拟 IPC，验证补全后重选和恢复授权。
- [移动播放器测试](../tests/ios-player.test.mjs)向实际播放器状态管理模块发送系统暂停事件，覆盖补全中、解析中、重复事件、过期会话和普通暂停快照。

## 三来源与桌面 QuickJS 联测

[验收脚本](../scripts/plugins/m3-acceptance.mjs)的完整模式使用[音乐榜 0.2.4 发布原包](https://github.com/licpp/music-charts/releases/tag/plugin-licpp.music-charts-v0.2.4)。可在仓库外保存原包。以下为 macOS / Linux 命令。

```sh
cargo build --locked --manifest-path src-tauri/Cargo.toml --bin bilimusic-desktop
sample="$(mktemp -d)/music-charts-0.2.4.bmplugin"
curl -fL https://github.com/licpp/music-charts/releases/download/plugin-licpp.music-charts-v0.2.4/licpp.music-charts-0.2.4.bmplugin -o "$sample"
node scripts/plugins/m3-acceptance.mjs "$sample"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib queue_resolution
cargo test --locked --manifest-path src-tauri/Cargo.toml --test plugin_worker
```

自定义 Cargo 输出目录时用 `BILIMUSIC_WORKER` 指向本次检出构建的桌面可执行文件。脚本在 Node 进程内加载原包代码前检查 SHA-256 `5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff`。该检查只确认样本一致性，市场签名校验属于安装链路。缺少可执行文件、包摘要不符、子进程无响应或断言失败都会报错退出。

仅跑内置来源和每日推荐可执行 `node scripts/plugins/m3-acceptance.mjs --smoke`。此模式明确列出跳过项，不能用于完整验收。

### 通过条件

完整模式输出 JSON，要求 `mode=full` 且 `skipped=[]`。

| 验证层 | 预期结果 |
| --- | --- |
| 内置来源、仓内每日推荐、音乐榜发布包 | 同一份 60 首列表，顺序一致，重复项位于下标 9 和 24。点选 24，下一首为 25。手动换视频不丢失，无重复入队。 |
| 超时及重试 | 三个来源均在解析时注入一次超时。`observedErrorCodes` 包含 `timeout`，该行回到 pending，80 ms 内 `timeoutReplays=0`，显式重试成功。 |
| 两个插件 | 插件代码自身发起播放。退出页面不取消队列，撤权后禁止新解析，同账号恢复后可重选，切账号后旧来源不能继续解析。内置来源不涉及插件授权。 |
| 桌面 QuickJS 子进程 | 冷、热目录分别收到 2 个 `player.playList`，完成 2 次回包，队列和版本相同。首次回包前无新增分发，接纳、browse、resolve、播放回调各 1 次。 |

三来源测试模拟网络、存储、系统媒体操作及音频端口。延迟采样每来源 25 次，终点为 `EntryPlayer.ports.play` 回调。桌面联测用测试插件跑真实 QuickJS，通过管道传递帧，接入生产 `host.ts`、`entryHandlers`、`contentProviders`、`EntryPlayer`，由宿主在每次回包后触发 `afterComplete`。Tauri 事件和 IPC 由测试桥代替。

Rust `queue_resolution` 单测独立覆盖数据库中的会话、队列、条目、绑定版本及重试策略。`plugin_worker` 单测使用测试提供的宿主回调。完整 WebView 到 Rust 的实例和权限范围校验、实际音频出声耗时、Android / iOS / 鸿蒙锁屏暂停与回前台仍需端上验证。
