//! Read-only storage inspection shared by the settings overview (issue #162 P0).
//!
//! This module owns the platform volume probe, storage error classification,
//! per-volume cache and the pure overview collector. It deliberately does not
//! change any write policy: P1 connects the probe and classifier to writers.

use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
pub const VOLUME_CACHE_TTL: Duration = Duration::from_secs(5);

/// Why a storage operation failed, kept distinct from plugin logical quotas.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum StorageErrorKind {
    DiskFull,
    QuotaExceeded,
    PermissionDenied,
    PathUnavailable,
    Other,
}

/// Classify an operating system error without turning unrelated failures into
/// "disk full". Checks the portable `io::ErrorKind` first, then platform codes.
pub fn classify_io_error(error: &io::Error) -> StorageErrorKind {
    use io::ErrorKind;
    match error.kind() {
        ErrorKind::StorageFull => return StorageErrorKind::DiskFull,
        ErrorKind::PermissionDenied => return StorageErrorKind::PermissionDenied,
        ErrorKind::NotFound => return StorageErrorKind::PathUnavailable,
        _ => {}
    }
    if let Some(code) = error.raw_os_error() {
        #[cfg(windows)]
        {
            match code {
                39 | 112 => return StorageErrorKind::DiskFull,
                1295 => return StorageErrorKind::QuotaExceeded,
                5 | 19 => return StorageErrorKind::PermissionDenied,
                2 | 3 | 21 | 123 | 161 | 267 => return StorageErrorKind::PathUnavailable,
                _ => {}
            }
        }
        #[cfg(unix)]
        {
            if code == libc::ENOSPC {
                return StorageErrorKind::DiskFull;
            }
            if code == libc::EDQUOT {
                return StorageErrorKind::QuotaExceeded;
            }
            if matches!(code, libc::EACCES | libc::EPERM | libc::EROFS) {
                return StorageErrorKind::PermissionDenied;
            }
            if matches!(
                code,
                libc::ENOENT | libc::ENOTDIR | libc::ENAMETOOLONG | libc::ELOOP
            ) {
                return StorageErrorKind::PathUnavailable;
            }
        }
    }
    StorageErrorKind::Other
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "snake_case")]
pub enum StorageLevel {
    Ok,
    Warning,
    Danger,
}

/// Thresholds are expressed in bytes and volume percentage, taking the larger
/// value and capping huge volumes. The values follow the issue #162 proposal.
#[derive(Clone, Copy, Debug)]
pub struct StorageThresholds {
    pub warning_min_bytes: u64,
    pub warning_percent: u64,
    pub warning_max_bytes: u64,
    pub danger_min_bytes: u64,
    pub danger_percent: u64,
    pub danger_max_bytes: u64,
}

impl Default for StorageThresholds {
    fn default() -> Self {
        Self {
            warning_min_bytes: GIB,
            warning_percent: 5,
            warning_max_bytes: 8 * GIB,
            danger_min_bytes: 256 * MIB,
            danger_percent: 2,
            danger_max_bytes: 2 * GIB,
        }
    }
}

impl StorageThresholds {
    pub fn warning_bytes(&self, total_bytes: u64) -> u64 {
        let percent =
            u64::try_from(u128::from(total_bytes) * u128::from(self.warning_percent) / 100)
                .unwrap_or(u64::MAX);
        percent
            .max(self.warning_min_bytes)
            .min(self.warning_max_bytes)
    }

    pub fn danger_bytes(&self, total_bytes: u64) -> u64 {
        let percent =
            u64::try_from(u128::from(total_bytes) * u128::from(self.danger_percent) / 100)
                .unwrap_or(u64::MAX);
        percent
            .max(self.danger_min_bytes)
            .min(self.danger_max_bytes)
    }

    pub fn level(&self, total_bytes: u64, available_bytes: u64) -> StorageLevel {
        if available_bytes <= self.danger_bytes(total_bytes) {
            StorageLevel::Danger
        } else if available_bytes <= self.warning_bytes(total_bytes) {
            StorageLevel::Warning
        } else {
            StorageLevel::Ok
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VolumeSpace {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub volume_id: String,
}

#[cfg(windows)]
fn volume_identity(path: &Path) -> Result<String, StorageErrorKind> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(StorageErrorKind::PathUnavailable);
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            Ok(format!("{}:", (letter as char).to_ascii_uppercase()))
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => Ok(format!(
            "\\\\{}\\{}",
            server.to_string_lossy(),
            share.to_string_lossy()
        )),
        _ => Err(StorageErrorKind::PathUnavailable),
    }
}

#[cfg(unix)]
fn volume_identity(path: &Path) -> Result<String, StorageErrorKind> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).map_err(|error| classify_io_error(&error))?;
    Ok(format!("unix:{:x}", metadata.dev()))
}

#[cfg(not(any(windows, unix)))]
fn volume_identity(_path: &Path) -> Result<String, StorageErrorKind> {
    Err(StorageErrorKind::Other)
}

#[cfg(windows)]
fn query_volume(path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;

    let volume_id = volume_identity(path)?;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut available = 0u64;
    let mut total = 0u64;
    // SAFETY: `wide` is NUL-terminated and the out pointers are valid for the call.
    let result = unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut available),
            Some(&mut total),
            None,
        )
    };
    if let Err(error) = result {
        let code = error.code().0 as u32;
        let raw = if code & 0xffff_0000 == 0x8007_0000 {
            (code & 0xffff) as i32
        } else {
            code as i32
        };
        return Err(classify_io_error(&io::Error::from_raw_os_error(raw)));
    }
    Ok(VolumeSpace {
        total_bytes: total,
        available_bytes: available,
        volume_id,
    })
}

#[cfg(unix)]
fn query_volume(path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let volume_id = volume_identity(path)?;
    let encoded =
        CString::new(path.as_os_str().as_bytes()).map_err(|_| StorageErrorKind::PathUnavailable)?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::zeroed();
    // SAFETY: `encoded` is a valid path pointer and `stats` is writable.
    let result = unsafe { libc::statvfs(encoded.as_ptr(), stats.as_mut_ptr()) };
    if result != 0 {
        return Err(classify_io_error(&io::Error::last_os_error()));
    }
    // SAFETY: `statvfs` returned 0 and initialized `stats`.
    let stats = unsafe { stats.assume_init() };
    // statvfs block sizes and counts can be 32 or 64 bits depending on the ABI.
    fn bytes(blocks: impl Into<u64>, size: impl Into<u64>) -> u64 {
        blocks.into().saturating_mul(size.into())
    }
    let fragment = if stats.f_frsize > 0 {
        stats.f_frsize
    } else {
        stats.f_bsize
    };
    Ok(VolumeSpace {
        total_bytes: bytes(stats.f_blocks, fragment),
        available_bytes: bytes(stats.f_bavail, fragment),
        volume_id,
    })
}

#[cfg(not(any(windows, unix)))]
fn query_volume(_path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
    Err(StorageErrorKind::Other)
}

fn nearest_existing_directory(path: &Path) -> Option<&Path> {
    path.ancestors().find(|candidate| {
        !candidate.as_os_str().is_empty()
            && fs::metadata(candidate).is_ok_and(|metadata| metadata.is_dir())
    })
}

struct TtlCache<V> {
    ttl: Duration,
    entries: Mutex<HashMap<String, (Instant, V)>>,
}

impl<V: Clone> TtlCache<V> {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn get_or_try_compute<E>(
        &self,
        key: &str,
        now: Instant,
        compute: impl FnOnce() -> Result<V, E>,
    ) -> Result<V, E> {
        {
            let entries = self
                .entries
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some((at, value)) = entries.get(key)
                && now.saturating_duration_since(*at) < self.ttl
            {
                return Ok(value.clone());
            }
        }
        let value = compute()?;
        {
            let mut entries = self
                .entries
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            entries.retain(|_, (at, _)| now.saturating_duration_since(*at) < self.ttl);
            entries.insert(key.to_owned(), (now, value.clone()));
        }
        Ok(value)
    }

    #[cfg(test)]
    fn invalidate(&self) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries.clear();
    }
}

/// Probes are cached per volume, not per path, so consumers sharing a disk do
/// not each issue a platform call on every refresh.
#[derive(Clone)]
pub struct VolumeSpaceCache {
    inner: Arc<TtlCache<VolumeSpace>>,
}

impl VolumeSpaceCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(TtlCache::new(ttl)),
        }
    }

    pub fn probe(&self, path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
        // Windows expects a directory argument; download records point at
        // files, so always probe the nearest existing directory ancestor.
        let directory =
            nearest_existing_directory(path).ok_or(StorageErrorKind::PathUnavailable)?;
        let key = volume_identity(directory)?;
        self.inner
            .get_or_try_compute(&key, Instant::now(), || query_volume(directory))
    }

    /// Probes the volume containing `path`, whether it is a file or a path
    /// that does not exist yet.
    pub fn probe_nearest(&self, path: &Path) -> Result<VolumeSpace, StorageErrorKind> {
        self.probe(path)
    }
}

/// Sum of regular files below `path`, without following symlinks. Missing
/// paths count as zero so optional consumer directories need not exist.
pub fn path_bytes(path: &Path) -> Result<u64, StorageErrorKind> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(classify_io_error(&error)),
    };
    if metadata.file_type().is_symlink() {
        return Ok(0);
    }
    if metadata.is_file() {
        return Ok(metadata.len());
    }
    if !metadata.is_dir() {
        return Ok(0);
    }
    let mut total = 0u64;
    let mut pending = vec![path.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(classify_io_error(&error)),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(classify_io_error(&error)),
            };
            let child = entry.path();
            let metadata = match fs::symlink_metadata(&child) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(classify_io_error(&error)),
            };
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                pending.push(child);
            } else if metadata.is_file() {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    Ok(total)
}

/// SQLite keeps WAL and shared-memory sidecars next to the database file.
pub fn sqlite_with_siblings(path: &Path) -> Vec<PathBuf> {
    let mut paths = vec![path.to_path_buf()];
    for suffix in ["-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        paths.push(PathBuf::from(name));
    }
    paths
}

/// The bounded plugin artwork cache lives in a SQLite file directly under the
/// application cache directory. The writer and the storage overview share it.
pub const ARTWORK_CACHE_LIMIT_BYTES: u64 = 64 * MIB;

pub fn plugin_artwork_cache_path(cache_dir: &Path) -> PathBuf {
    cache_dir.join("plugin-artwork-v1.sqlite")
}

/// All per-account databases in the application data directory, including
/// their WAL/SHM sidecars. The guest database is always included.
pub fn database_files(data_dir: &Path) -> Vec<PathBuf> {
    let mut databases: Vec<PathBuf> = vec![data_dir.join("resonance.sqlite3")];
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with("profile-") && name.ends_with(".sqlite3") {
                databases.push(entry.path());
            }
        }
    }
    databases.sort();
    let mut paths = Vec::new();
    for database in databases {
        paths.extend(sqlite_with_siblings(&database));
    }
    paths
}

#[derive(Clone, Debug)]
pub struct ConsumerSpec {
    pub id: &'static str,
    pub paths: Vec<PathBuf>,
    pub limit_bytes: Option<u64>,
    pub reclaimable: bool,
}

/// How a local data domain participates in library sync.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataSyncScope {
    /// Follows the user's per-domain sync setting (for example `config.history`).
    OptionalSync,
    /// Syncs through the matching library or progress domain.
    Synced,
    /// Never leaves this device or profile.
    LocalOnly,
}

/// Read-only ownership metadata for one local data domain. `storage_consumer_id`
/// reuses the consumer IDs reported by the storage overview (#199).
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataOwnershipRecord {
    pub id: &'static str,
    pub storage_consumer_id: &'static str,
    pub writer: &'static str,
    pub retention: &'static str,
    pub sync_scope: DataSyncScope,
    pub release_condition: &'static str,
}

/// Single source of truth for where local data lives, who writes it, how long
/// it is retained, whether it syncs, and what may release it.
#[cfg_attr(not(test), allow(dead_code))]
pub const LOCAL_DATA_OWNERSHIP: &[DataOwnershipRecord] = &[
    DataOwnershipRecord {
        id: "play_history",
        storage_consumer_id: "main_database",
        writer: "LibraryRepository::record_play / sync::history_delete",
        retention: "最多保留最近 200 首不同歌曲、共 1000 行（trim_recent）",
        sync_scope: DataSyncScope::OptionalSync,
        release_condition: "主动删除时记录 cutoff/tombstone 并传播；自然淘汰仅在本机回收，不产生同步删除",
    },
    DataOwnershipRecord {
        id: "personalization",
        storage_consumer_id: "main_database",
        writer: "library / lyrics / chapters repositories",
        retention: "只要仍被收藏、歌单、历史、下载或本地音频引用就保留",
        sync_scope: DataSyncScope::Synced,
        release_condition: "失去最后一处有效引用后由 collect_unreferenced 回收",
    },
    DataOwnershipRecord {
        id: "downloads",
        storage_consumer_id: "downloads",
        writer: "DownloadRepository",
        retention: "用户拥有的下载记录与目标文件，不自动淘汰",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "仅在用户主动移除下载时释放；清理缓存或历史淘汰不会删除用户文件",
    },
    DataOwnershipRecord {
        id: "playback_cache",
        storage_consumer_id: "playback_cache",
        writer: "PlaybackCache::write",
        retention: "LRU 大小有界，可回收（reclaimable）",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "按 LRU 淘汰或用户清理播放缓存释放，与历史删除和下载解耦",
    },
    DataOwnershipRecord {
        id: "covers",
        storage_consumer_id: "plugin_artwork",
        writer: "plugin artwork cache / source_titles（source_title_cache 位于 main_database）",
        retention: "插件封面按字节与 TTL 有界缓存，来源标题按需缓存（reclaimable）",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "LRU/过期回收或清理缓存释放，不修改用户覆盖信息",
    },
    DataOwnershipRecord {
        id: "plugin_blobs",
        storage_consumer_id: "plugin_blobs",
        writer: "plugin Blob store",
        retention: "按插件配额管理，仅缓存可回收",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "卸载插件、显式删除或配额内缓存淘汰时释放",
    },
    DataOwnershipRecord {
        id: "settings",
        storage_consumer_id: "main_database",
        writer: "settings / sync_info / 窗口本地偏好",
        retention: "按设备或资料持久保存",
        sync_scope: DataSyncScope::LocalOnly,
        release_condition: "用户重置设置或移除资料时释放",
    },
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageVolume {
    pub id: String,
    pub total_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub state: StorageLevel,
    pub error_kind: Option<StorageErrorKind>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageConsumer {
    pub id: String,
    pub bytes: u64,
    pub limit_bytes: Option<u64>,
    pub reclaimable: bool,
    pub volume_ids: Vec<String>,
    pub error_kind: Option<StorageErrorKind>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StorageOverview {
    pub volumes: Vec<StorageVolume>,
    pub consumers: Vec<StorageConsumer>,
    pub total_bytes: u64,
}

#[derive(Clone)]
pub struct StorageState {
    pub cache: VolumeSpaceCache,
    pub thresholds: StorageThresholds,
}

impl Default for StorageState {
    fn default() -> Self {
        Self {
            cache: VolumeSpaceCache::new(VOLUME_CACHE_TTL),
            thresholds: StorageThresholds::default(),
        }
    }
}

fn consumer_paths(paths: &[PathBuf]) -> Vec<&Path> {
    let mut seen = HashSet::with_capacity(paths.len());
    let mut unique = Vec::with_capacity(paths.len());
    for path in paths {
        let path = path.as_path();
        if !path.as_os_str().is_empty() && seen.insert(path) {
            unique.push(path);
        }
    }
    // Keep first-seen volume order. A covering directory may be listed last.
    unique.retain(|path| !path.ancestors().skip(1).any(|parent| seen.contains(parent)));
    unique
}

impl StorageState {
    pub fn overview(&self, specs: Vec<ConsumerSpec>) -> StorageOverview {
        self.overview_with(specs, |path| self.cache.probe_nearest(path))
    }

    fn overview_with<P>(&self, specs: Vec<ConsumerSpec>, mut probe: P) -> StorageOverview
    where
        P: FnMut(&Path) -> Result<VolumeSpace, StorageErrorKind>,
    {
        let mut consumers = Vec::with_capacity(specs.len());
        let mut volumes: Vec<StorageVolume> = Vec::new();
        let mut total_bytes = 0u64;
        for spec in specs {
            let paths = consumer_paths(&spec.paths);
            let mut bytes = 0u64;
            let mut error_kind = None;
            let mut volume_ids: Vec<String> = Vec::new();
            for path in paths {
                match path_bytes(path) {
                    Ok(size) => bytes = bytes.saturating_add(size),
                    Err(error) => {
                        error_kind.get_or_insert(error);
                    }
                }
                match probe(path) {
                    Ok(space) => {
                        if !volume_ids.contains(&space.volume_id) {
                            volume_ids.push(space.volume_id.clone());
                        }
                        let state = self
                            .thresholds
                            .level(space.total_bytes, space.available_bytes);
                        if let Some(volume) =
                            volumes.iter_mut().find(|item| item.id == space.volume_id)
                        {
                            volume.total_bytes = Some(space.total_bytes);
                            volume.available_bytes = Some(space.available_bytes);
                            volume.state = state;
                            volume.error_kind = None;
                        } else {
                            volumes.push(StorageVolume {
                                id: space.volume_id,
                                total_bytes: Some(space.total_bytes),
                                available_bytes: Some(space.available_bytes),
                                state,
                                error_kind: None,
                            });
                        }
                    }
                    Err(error) => {
                        error_kind.get_or_insert(error);
                    }
                }
            }
            total_bytes = total_bytes.saturating_add(bytes);
            consumers.push(StorageConsumer {
                id: spec.id.to_owned(),
                bytes,
                limit_bytes: spec.limit_bytes,
                reclaimable: spec.reclaimable,
                volume_ids,
                error_kind,
            });
        }
        StorageOverview {
            volumes,
            consumers,
            total_bytes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "bilimusic-storage-governance-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn io_errors_keep_permission_path_and_disk_full_separate() {
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::StorageFull, "full")),
            StorageErrorKind::DiskFull
        );
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::PermissionDenied, "denied")),
            StorageErrorKind::PermissionDenied
        );
        assert_eq!(
            classify_io_error(&io::Error::new(io::ErrorKind::NotFound, "missing")),
            StorageErrorKind::PathUnavailable
        );
        assert_eq!(
            classify_io_error(&io::Error::other("other")),
            StorageErrorKind::Other
        );
        #[cfg(windows)]
        {
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(112)),
                StorageErrorKind::DiskFull
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(1295)),
                StorageErrorKind::QuotaExceeded
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(5)),
                StorageErrorKind::PermissionDenied
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(3)),
                StorageErrorKind::PathUnavailable
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::ENOSPC)),
                StorageErrorKind::DiskFull
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::EDQUOT)),
                StorageErrorKind::QuotaExceeded
            );
            assert_eq!(
                classify_io_error(&io::Error::from_raw_os_error(libc::EACCES)),
                StorageErrorKind::PermissionDenied
            );
        }
    }

    #[test]
    fn thresholds_take_the_larger_value_and_cap_large_volumes() {
        let policy = StorageThresholds::default();
        assert_eq!(policy.danger_bytes(10 * GIB), 256 * MIB);
        assert_eq!(policy.warning_bytes(10 * GIB), GIB);
        assert_eq!(policy.danger_bytes(100 * GIB), 2 * GIB);
        assert_eq!(policy.warning_bytes(100 * GIB), 5 * GIB);
        assert_eq!(policy.danger_bytes(1024 * GIB), 2 * GIB);
        assert_eq!(policy.warning_bytes(1024 * GIB), 8 * GIB);
    }

    #[test]
    fn threshold_boundaries_map_to_danger_warning_and_ok() {
        let policy = StorageThresholds::default();
        let total = 100 * GIB;
        let danger = policy.danger_bytes(total);
        let warning = policy.warning_bytes(total);
        assert_eq!(policy.level(total, danger), StorageLevel::Danger);
        assert_eq!(policy.level(total, danger + 1), StorageLevel::Warning);
        assert_eq!(policy.level(total, warning), StorageLevel::Warning);
        assert_eq!(policy.level(total, warning + 1), StorageLevel::Ok);
    }

    #[test]
    fn volume_cache_reuses_a_fresh_result_and_reprobes_after_expiry() {
        let ttl = Duration::from_secs(5);
        let cache = TtlCache::new(ttl);
        let start = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = |now: Instant| {
            cache
                .get_or_try_compute::<()>("C:", now, || {
                    calls.set(calls.get() + 1);
                    Ok(42u64)
                })
                .unwrap()
        };
        assert_eq!(probe(start), 42);
        assert_eq!(probe(start + Duration::from_secs(4)), 42);
        assert_eq!(calls.get(), 1);
        assert_eq!(probe(start + ttl), 42);
        assert_eq!(calls.get(), 2);
        cache.invalidate();
        assert_eq!(probe(start + ttl + Duration::from_secs(1)), 42);
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn probing_a_temp_directory_reports_space_and_its_volume() {
        let directory = TempDir::new();
        let cache = VolumeSpaceCache::new(Duration::from_secs(5));
        let space = cache.probe(&directory.0).unwrap();
        assert!(space.total_bytes > 0);
        assert!(space.available_bytes <= space.total_bytes);
        assert!(!space.volume_id.is_empty());
        let nested = directory.0.join("missing").join("child");
        assert_eq!(
            cache.probe_nearest(&nested).unwrap().volume_id,
            space.volume_id
        );
        let file = directory.0.join("download.bin");
        fs::write(&file, [0u8; 1]).unwrap();
        assert_eq!(cache.probe(&file).unwrap().volume_id, space.volume_id);
    }

    #[test]
    fn path_bytes_sums_nested_files_and_ignores_missing_paths() {
        let directory = TempDir::new();
        let nested = directory.0.join("a").join("b");
        fs::create_dir_all(&nested).unwrap();
        fs::write(directory.0.join("top.bin"), [0u8; 7]).unwrap();
        fs::write(nested.join("leaf.bin"), [0u8; 11]).unwrap();
        assert_eq!(path_bytes(&directory.0).unwrap(), 18);
        assert_eq!(path_bytes(&nested.join("leaf.bin")).unwrap(), 11);
        assert_eq!(path_bytes(&directory.0.join("absent")).unwrap(), 0);
    }

    #[test]
    fn overview_collects_consumers_limits_and_volumes() {
        let directory = TempDir::new();
        let cache_dir = directory.0.join("cache");
        fs::create_dir_all(&cache_dir).unwrap();
        fs::write(cache_dir.join("chunk"), [0u8; 64]).unwrap();
        let database = directory.0.join("resonance.sqlite3");
        fs::write(&database, [0u8; 32]).unwrap();
        fs::write(directory.0.join("resonance.sqlite3-wal"), [0u8; 8]).unwrap();
        let state = StorageState::default();
        let overview = state.overview(vec![
            ConsumerSpec {
                id: "playback_cache",
                paths: vec![cache_dir.clone()],
                limit_bytes: Some(512 * MIB),
                reclaimable: true,
            },
            ConsumerSpec {
                id: "main_database",
                paths: sqlite_with_siblings(&database),
                limit_bytes: None,
                reclaimable: false,
            },
        ]);
        assert_eq!(overview.consumers.len(), 2);
        assert_eq!(overview.total_bytes, 104);
        assert_eq!(overview.consumers[0].bytes, 64);
        assert_eq!(overview.consumers[0].limit_bytes, Some(512 * MIB));
        assert!(overview.consumers[0].reclaimable);
        assert_eq!(overview.consumers[1].bytes, 40);
        assert_eq!(overview.volumes.len(), 1);
        let volume = &overview.volumes[0];
        assert_eq!(overview.consumers[0].volume_ids, vec![volume.id.clone()]);
        assert!(volume.available_bytes.is_some());
    }

    #[test]
    fn large_download_list_keeps_siblings_and_drops_late_parent_duplicates() {
        let mut paths: Vec<_> = (0..4000)
            .flat_map(|n| ["m4a", "lrc"].map(|ext| PathBuf::from(format!("downloads/{n}.{ext}"))))
            .collect();
        paths.extend([
            PathBuf::new(),
            PathBuf::from("downloads/1.lrc"),
            PathBuf::from("archive/disc/track.m4a"),
            PathBuf::from("archive/disc"),
            PathBuf::from("archive"),
            PathBuf::from("archive-2"),
        ]);
        let result = consumer_paths(&paths);
        assert_eq!(result.len(), 8002);
        assert!(
            result[..8000]
                .iter()
                .copied()
                .eq(paths[..8000].iter().map(PathBuf::as_path))
        );
        assert_eq!(
            result[8000..],
            [Path::new("archive"), Path::new("archive-2")]
        );
    }

    #[test]
    fn overview_tracks_every_volume_and_does_not_double_count_paths() {
        let directory = TempDir::new();
        let first = directory.0.join("first");
        let nested = first.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(first.join("a.bin"), [0u8; 10]).unwrap();
        fs::write(nested.join("b.bin"), [0u8; 5]).unwrap();
        let other = directory.0.join("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("c.bin"), [0u8; 7]).unwrap();
        let state = StorageState::default();
        let probe = |path: &Path| {
            if path.starts_with(&other) {
                Ok(VolumeSpace {
                    total_bytes: 100,
                    available_bytes: 20,
                    volume_id: "D:".to_owned(),
                })
            } else {
                Ok(VolumeSpace {
                    total_bytes: 200,
                    available_bytes: 100,
                    volume_id: "C:".to_owned(),
                })
            }
        };
        let overview = state.overview_with(
            vec![
                ConsumerSpec {
                    id: "first",
                    paths: vec![first.clone(), first.clone(), nested.clone()],
                    limit_bytes: None,
                    reclaimable: true,
                },
                ConsumerSpec {
                    id: "second",
                    paths: vec![other.clone(), directory.0.join("missing")],
                    limit_bytes: None,
                    reclaimable: false,
                },
            ],
            probe,
        );
        assert_eq!(overview.consumers[0].bytes, 15);
        assert_eq!(overview.consumers[0].volume_ids, vec!["C:".to_owned()]);
        assert_eq!(overview.consumers[1].bytes, 7);
        assert_eq!(
            overview.consumers[1].volume_ids,
            vec!["D:".to_owned(), "C:".to_owned()]
        );
        assert_eq!(
            overview
                .volumes
                .iter()
                .map(|volume| volume.id.as_str())
                .collect::<Vec<_>>(),
            vec!["C:", "D:"]
        );
        assert_eq!(overview.total_bytes, 22);
    }

    #[test]
    fn database_files_include_profiles_and_sidecars() {
        let directory = TempDir::new();
        fs::write(directory.0.join("profile-42.sqlite3"), b"").unwrap();
        fs::write(directory.0.join("recommendations.sqlite3"), b"").unwrap();
        let files = database_files(&directory.0);
        assert!(files.contains(&directory.0.join("resonance.sqlite3")));
        assert!(files.contains(&directory.0.join("resonance.sqlite3-wal")));
        assert!(files.contains(&directory.0.join("profile-42.sqlite3")));
        assert!(files.contains(&directory.0.join("profile-42.sqlite3-shm")));
        assert!(!files.contains(&directory.0.join("recommendations.sqlite3")));
    }

    #[test]
    fn local_data_ownership_covers_required_domains_and_local_only_boundaries() {
        let ids: Vec<_> = LOCAL_DATA_OWNERSHIP
            .iter()
            .map(|record| record.id)
            .collect();
        for required in [
            "play_history",
            "personalization",
            "downloads",
            "playback_cache",
            "covers",
            "plugin_blobs",
            "settings",
        ] {
            assert!(
                ids.contains(&required),
                "missing local data ownership domain: {required}"
            );
        }
        assert_eq!(LOCAL_DATA_OWNERSHIP.len(), 7);

        for local_only in [
            "downloads",
            "playback_cache",
            "covers",
            "plugin_blobs",
            "settings",
        ] {
            let record = LOCAL_DATA_OWNERSHIP
                .iter()
                .find(|record| record.id == local_only)
                .unwrap();
            assert_eq!(
                record.sync_scope,
                DataSyncScope::LocalOnly,
                "{local_only} must stay LocalOnly"
            );
        }
        let history = LOCAL_DATA_OWNERSHIP
            .iter()
            .find(|record| record.id == "play_history")
            .unwrap();
        assert_eq!(history.sync_scope, DataSyncScope::OptionalSync);
        let personalization = LOCAL_DATA_OWNERSHIP
            .iter()
            .find(|record| record.id == "personalization")
            .unwrap();
        assert_eq!(personalization.sync_scope, DataSyncScope::Synced);

        let consumers = [
            "playback_cache",
            "plugin_artwork",
            "hot_search",
            "sync_cache",
            "updates",
            "music_lexicon",
            "diagnostics",
            "plugin_data",
            "plugin_blobs",
            "main_database",
            "recommendations",
            "downloads",
        ];
        for record in LOCAL_DATA_OWNERSHIP {
            assert!(
                consumers.contains(&record.storage_consumer_id),
                "{} references unknown storage consumer {}",
                record.id,
                record.storage_consumer_id
            );
            assert!(!record.writer.is_empty());
            assert!(!record.retention.is_empty());
            assert!(!record.release_condition.is_empty());
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_volume_identity_handles_drive_and_verbatim_paths() {
        assert_eq!(volume_identity(Path::new(r"C:\Users\demo")).unwrap(), "C:");
        assert_eq!(volume_identity(Path::new(r"\\?\D:\music")).unwrap(), "D:");
        assert_eq!(
            volume_identity(Path::new(r"\\server\share\folder")).unwrap(),
            r"\\server\share"
        );
    }
}
