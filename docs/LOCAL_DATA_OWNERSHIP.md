# 本机资料归属

本表对应 `src-tauri/src/infrastructure/storage_governance.rs` 的 `LOCAL_DATA_OWNERSHIP`，存储消费者 ID 沿用存储概览（#199）的分类。同步只覆盖协议内字段，本机缓存与用户文件不会因为同步导出或历史变化被带走或删除。

| 数据域 | 存储消费者 | 写入方 | 保留策略 | 同步范围 | 释放条件 |
| --- | --- | --- | --- | --- | --- |
| `play_history` 播放历史 | `main_database` | `LibraryRepository::record_play` / `sync::history_delete` | 最近 200 首不同歌曲、共 1000 行（`trim_recent`） | 可选同步（`config.history`） | 主动删除记录 cutoff/tombstone 并传播；自然淘汰只在本机回收 |
| `personalization` 个性化资料（`metadata_overrides`、`lyrics`、`playback_positions`、`saved_chapters`、`chapter_songs`） | `main_database` | library / lyrics / chapters 仓储 | 仍有收藏、歌单、历史、下载或本地音频引用时保留 | 按资料库、歌词、章节、进度域同步 | 失去最后一处有效引用后由 `collect_unreferenced` 回收 |
| `downloads` 下载记录与用户下载文件 | `downloads` | `DownloadRepository` | 用户拥有，不自动淘汰 | `LocalOnly`，不进入同步 | 仅用户主动移除下载时释放；清理缓存或历史淘汰不删除用户文件 |
| `playback_cache` 播放缓存（`playback-v1`） | `playback_cache` | `PlaybackCache::write` | LRU 大小有界，可回收（`reclaimable`） | `LocalOnly` | LRU 淘汰或用户清理播放缓存；与历史删除、下载解耦 |
| `covers` 封面与来源标题缓存（`plugin_artwork` + `source_title_cache`） | `plugin_artwork` | 插件封面缓存 / `source_titles` | 字节与 TTL 有界缓存，可回收（`reclaimable`） | `LocalOnly` | LRU/过期回收或清理缓存；不修改用户覆盖信息 |
| `plugin_blobs` 插件 Blob（`plugin-blobs`） | `plugin_blobs` | 插件 Blob 存储 | 按插件配额管理，仅缓存可回收 | `LocalOnly` | 卸载插件、显式删除或配额内缓存淘汰 |
| `settings` 设置与偏好（`settings`、`sync_info`、WebView 本地偏好） | `main_database` | 设置 / 同步信息 / WebView 偏好 | 按设备或资料持久保存 | `LocalOnly`，传输、账号会话与外观偏好不进入资料库同步 | 用户重置或移除资料时释放 |

## 边界

- **主动删除历史**：用户明确删除某首歌曲的播放记录时，本地删除历史行并回收失去最后引用的个性化资料；开启历史同步时记录删除 cutoff/tombstone 并随下一次同步传播。不会触发全量同步导出，也不会删除用户下载文件。
- **自然淘汰**：最近播放超过 200 首不同歌曲或 1000 行时，`evict_recent_history` / `trim_recent` 只在本机移除最旧的历史行，并回收失去最后引用的个性化资料；不写入 `history-delete:*` 同步意图或 outbox 墓碑，不会把本机淘汰当成云端删除。
- **清理播放缓存**：`PlaybackCache::clear` 只清理 `playback-v1` 的音频分片与索引，不修改播放历史、个性化资料、下载记录或磁盘上的用户下载文件。
