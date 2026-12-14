use super::plugin_blob::Blobs;
use crate::infrastructure::{
    database::Database,
    lyric_sidecar,
    media_proxy::MediaProxy,
    storage_governance::{self, ConsumerSpec, StorageOverview, StorageState, sqlite_with_siblings},
};
use std::{collections::BTreeSet, path::PathBuf};
use tauri::{AppHandle, Manager, State};

/// Matches the disk cache budget in `plugin_artwork_disk.rs`.
const ARTWORK_CACHE_LIMIT_BYTES: u64 = 64 * 1024 * 1024;

/// Read-only view of local disk space and the app-managed storage consumers.
/// Phase 0 only reports: nothing is deleted and no write policy changes.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn storage_overview(
    app: AppHandle,
    database: State<'_, Database>,
    proxy: State<'_, MediaProxy>,
    blobs: State<'_, Blobs>,
    storage: State<'_, StorageState>,
) -> Result<StorageOverview, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取应用数据目录".to_owned())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法读取应用缓存目录".to_owned())?;

    let download_files = {
        let connection = database.0.lock().map_err(|_| "数据库正忙".to_owned())?;
        let mut statement = connection
            .prepare("SELECT DISTINCT target_path FROM downloads WHERE target_path IS NOT NULL AND target_path <> ''")
            .map_err(|_| "无法读取下载记录".to_owned())?;
        let paths = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| "无法读取下载记录".to_owned())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "无法读取下载记录".to_owned())?;
        let mut unique = BTreeSet::new();
        for value in paths {
            let path = PathBuf::from(value);
            if path.as_os_str().is_empty() {
                continue;
            }
            unique.insert(lyric_sidecar::path_for(&path));
            unique.insert(path);
        }
        unique.into_iter().collect::<Vec<_>>()
    };

    let blob_location = blobs.location();
    let default_blob_root = data_dir.join("plugin-blobs");
    let mut blob_paths = vec![default_blob_root.clone()];
    let configured_blob_root = PathBuf::from(blob_location.root);
    let default_data_root = PathBuf::from(blob_location.default_root);
    if configured_blob_root != default_data_root
        && !configured_blob_root.as_os_str().is_empty()
        && !configured_blob_root.starts_with(&default_blob_root)
    {
        blob_paths.push(configured_blob_root);
    }

    let sync_caches = [
        "sync-v2-cache",
        "import-entry-cache",
        "chapter-sync-cache",
        "favorite-order-sync-cache",
        "import-playlist-order-sync-cache",
        "visibility-cache",
    ]
    .into_iter()
    .map(|name| data_dir.join(name))
    .collect();

    let mut specs = vec![
        ConsumerSpec {
            id: "playback_cache",
            paths: vec![cache_dir.join("playback-v1")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "plugin_artwork",
            paths: sqlite_with_siblings(&cache_dir.join("plugin-artwork-v1.sqlite3")),
            limit_bytes: Some(ARTWORK_CACHE_LIMIT_BYTES),
            reclaimable: true,
        },
        ConsumerSpec {
            id: "hot_search",
            paths: vec![cache_dir.join("music-hot-search-v1")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "sync_cache",
            paths: sync_caches,
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "updates",
            paths: vec![cache_dir.join("updates")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "music_lexicon",
            paths: vec![data_dir.join("music-lexicon")],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "diagnostics",
            paths: vec![data_dir.join("diagnostics-v1")],
            limit_bytes: None,
            reclaimable: true,
        },
        ConsumerSpec {
            id: "plugin_data",
            paths: vec![data_dir.join("plugins-v1")],
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "plugin_blobs",
            paths: blob_paths,
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "main_database",
            paths: storage_governance::database_files(&data_dir),
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "recommendations",
            paths: sqlite_with_siblings(&data_dir.join("recommendations.sqlite3")),
            limit_bytes: None,
            reclaimable: false,
        },
        ConsumerSpec {
            id: "downloads",
            paths: download_files,
            limit_bytes: None,
            reclaimable: false,
        },
    ];

    let playback_cache = proxy.cache().ok().cloned();
    let state = storage.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(cache) = playback_cache
            && let Ok(status) = cache.status()
            && let Some(spec) = specs.iter_mut().find(|spec| spec.id == "playback_cache")
        {
            spec.limit_bytes = Some(status.limit_bytes);
        }
        state.overview(specs)
    })
    .await
    .map_err(|_| "无法读取存储信息".to_owned())
}
