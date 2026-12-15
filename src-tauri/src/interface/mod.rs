pub mod account;
pub mod commands;
pub mod downloads;
pub mod error;
pub mod feedback;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
pub mod hot_search;
pub mod linked_folders;

#[cfg(all(desktop, not(target_env = "ohos")))]
pub mod local_playlist;
#[cfg_attr(not(test), expect(dead_code))]
mod mcp_executor;
pub mod media;
pub mod playback;
pub mod playback_cache;
pub mod playlist_import;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_blob;
pub mod plugin_io;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_library;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_pages;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_platform;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_service;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_settings;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
mod plugin_statistics;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub mod plugin_storage;
pub mod plugin_tools;
pub mod plugins;
pub mod storage;

pub mod recommendation;
pub mod track_enrichment;
mod track_writes;

pub mod list_preferences;

mod playlist_sources;

pub mod chapters;
pub mod visibility;

pub mod imported_entries;

pub mod batch_matching;
pub mod diagnostics;
pub mod linked_batch_matching;
pub mod song_recognition;

pub mod playback_queue;
mod queue_ranker;
pub mod queue_resolution;
