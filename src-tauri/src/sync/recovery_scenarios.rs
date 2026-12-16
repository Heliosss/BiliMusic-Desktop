//! R14 end-to-end recovery and session isolation scenarios over real SQLite
//! files, real legacy schemas/snapshots and the loopback WebDAV store.
use super::{
    Config, Database, Outcome, SyncState, background, engine, local_data, repair, statistics,
    statistics_v2, storage,
    test_dav::{self, Failure, Fault, Gate},
    transport::Secret,
};
use crate::infrastructure::{
    database::account_session,
    migrations,
    repositories::lyrics::{LyricBiasSource, LyricsRepository, SaveLyricsInput, StoredLyrics},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Notify;

const T1: &str = "bilibili:BV1qFuQz2EVx:1";
const T2: &str = "bilibili:BV1qFuQz2EVx:2";
const T3: &str = "bilibili:BV1qFuQz2EVx:3";
const P1: &str = "00000000-0000-4000-8000-000000000001";
const P2: &str = "00000000-0000-4000-8000-000000000002";

const DATA_TABLES: &[&str] = &[
    "source_items",
    "tracks",
    "metadata_overrides",
    "favorites",
    "playlists",
    "playlist_items",
    "play_history",
    "playback_positions",
    "local_audio",
    "collection_folders",
    "collections",
    "collection_progress",
    "creator_notes",
];
const ROLLBACK_TABLES: &[&str] = &[
    "sync_settings",
    "sync_info",
    "sync_base",
    "sync_target_base",
    "sync_v2_state",
    "sync_v2_documents",
    "sync_v2_outbox",
    "sync_v2_publications",
    "sync_v2_manifests",
    "sync_devices",
    "sync_device_meta",
    "sync_legacy_binding",
    "sync_scheduler",
];
const LYRIC_TABLES: &[&str] = &["lyrics", "sync_lyric_archive"];
const STATISTICS_TABLES: &[&str] = &[
    "listening_meta",
    "listening_buckets",
    "listening_source_totals",
    "listening_sessions",
];

fn total_changes(db: &Database) -> u64 {
    db.0.lock().unwrap().total_changes()
}

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bilimusic-r14-{label}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn file_device(dir: PathBuf, cfg: &Config) -> Database {
    std::fs::write(dir.join("active-profile"), &cfg.uid).unwrap();
    let c = Connection::open(dir.join("profile.sqlite3")).unwrap();
    migrations::migrate(&c).unwrap();
    storage::init(&c).unwrap();
    c.execute(
        "INSERT INTO sync_settings(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        [serde_json::to_string(cfg).unwrap()],
    )
    .unwrap();
    Database(Mutex::new(c), dir)
}

fn profile_device(dir: &Path, uid: &str, cfg: &Config) -> Database {
    let c = Connection::open(dir.join(format!("profile-{uid}.sqlite3"))).unwrap();
    migrations::migrate(&c).unwrap();
    storage::init(&c).unwrap();
    c.execute(
        "INSERT INTO sync_settings(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        [serde_json::to_string(cfg).unwrap()],
    )
    .unwrap();
    Database(Mutex::new(c), dir.to_path_buf())
}

fn sql(db: &Database, sql: &str) {
    db.0.lock().unwrap().execute_batch(sql).unwrap();
}

fn add_track(db: &Database, id: &str, title: &str, duration: i64) {
    let (bvid, cid) = id
        .strip_prefix("bilibili:")
        .unwrap()
        .split_once(':')
        .unwrap();
    let c = db.0.lock().unwrap();
    c.execute(
        "INSERT OR IGNORE INTO source_items(id,provider,bvid,cid,source_title) VALUES(?1,'bilibili',?2,?3,?4)",
        params![id, bvid, cid.parse::<i64>().unwrap(), title],
    )
    .unwrap();
    c.execute(
        "INSERT OR IGNORE INTO tracks(id,source_item_id,title,duration_seconds) VALUES(?1,?1,?2,?3)",
        params![id, title, duration],
    )
    .unwrap();
}

fn count(db: &Database, table: &str) -> i64 {
    db.0.lock()
        .unwrap()
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

fn snapshot(db: &Database, uid: &str, history: bool) -> super::model::Snapshot {
    storage::export(&db.0.lock().unwrap(), uid, history).unwrap()
}

fn restart(db: &Database) {
    let mut c = db.0.lock().unwrap();
    let path = c
        .path()
        .map(PathBuf::from)
        .unwrap_or_else(|| db.1.join("profile.sqlite3"));
    let old = std::mem::replace(&mut *c, Connection::open_in_memory().unwrap());
    old.close().unwrap();
    *c = Connection::open(&path).unwrap();
    migrations::migrate(&c).unwrap();
    storage::init(&c).unwrap();
}

async fn try_sync(db: &Database, cfg: &Config, secret: &Secret) -> Result<Outcome, String> {
    tokio::time::timeout(
        Duration::from_secs(10),
        engine::sync(db, cfg, secret, None, false),
    )
    .await
    .expect("sync timed out")
}

async fn run_sync(db: &Database, cfg: &Config, secret: &Secret) -> Outcome {
    try_sync(db, cfg, secret).await.unwrap()
}

async fn try_statistics(db: &Database, cfg: &Config, secret: &Secret) -> Result<(), String> {
    tokio::time::timeout(
        Duration::from_secs(10),
        statistics_v2::exchange(db, cfg, secret),
    )
    .await
    .expect("statistics timed out")
}

fn statistics_total_ms(db: &Database) -> u64 {
    let c = db.0.lock().unwrap();
    let data = statistics::query(&c, &db.1, "42").unwrap();
    (data["total"]["seconds"].as_f64().unwrap() * 1000.0).round() as u64
}

fn statistics_plays(db: &Database) -> f64 {
    let c = db.0.lock().unwrap();
    let data = statistics::query(&c, &db.1, "42").unwrap();
    data["total"]["plays"].as_f64().unwrap()
}

fn table_rows(db: &Database, table: &str) -> BTreeMap<String, usize> {
    let c = db.0.lock().unwrap();
    let exists: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table],
            |r| r.get(0),
        )
        .unwrap();
    if !exists {
        return BTreeMap::new();
    }
    let mut statement = c.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
    let columns = statement.column_count();
    let mut rows = statement.query([]).unwrap();
    let mut map = BTreeMap::new();
    while let Some(row) = rows.next().unwrap() {
        let mut parts = Vec::with_capacity(columns);
        for index in 0..columns {
            let value = match row.get_ref(index).unwrap() {
                rusqlite::types::ValueRef::Null => "N".to_owned(),
                rusqlite::types::ValueRef::Integer(value) => format!("I{value}"),
                rusqlite::types::ValueRef::Real(value) => format!("R{value}"),
                rusqlite::types::ValueRef::Text(value) => {
                    format!("T{}", String::from_utf8_lossy(value))
                }
                rusqlite::types::ValueRef::Blob(value) => format!(
                    "B{}:{}",
                    value.len(),
                    value.first().copied().unwrap_or_default()
                ),
            };
            parts.push(value);
        }
        *map.entry(parts.join("\u{1f}")).or_insert(0) += 1;
    }
    map
}

fn capture_tables(db: &Database, tables: &[&str]) -> Vec<BTreeMap<String, usize>> {
    tables.iter().map(|table| table_rows(db, table)).collect()
}

fn diff_tables(db: &Database, tables: &[&str], before: &[BTreeMap<String, usize>]) -> usize {
    tables
        .iter()
        .zip(before)
        .map(|(table, before)| {
            let after = table_rows(db, table);
            let keys: BTreeSet<&String> = before.keys().chain(after.keys()).collect();
            keys.into_iter()
                .map(|key| {
                    let old = before.get(key).copied().unwrap_or(0);
                    let new = after.get(key).copied().unwrap_or(0);
                    old.abs_diff(new)
                })
                .sum::<usize>()
        })
        .sum()
}

fn sync_info_value(db: &Database, table: &str, key: &str) -> Option<String> {
    db.0.lock()
        .unwrap()
        .query_row(
            &format!("SELECT value FROM {table} WHERE key=?1"),
            [key],
            |r| r.get(0),
        )
        .optional()
        .unwrap()
}

#[tokio::test]
async fn dual_device_offline_edits_converge_and_exclude_local_downloads_and_cache() {
    let (cfg, secret, _store, server) = test_dav::server().await;
    let dir_a = temp_dir("dual-a");
    let dir_b = temp_dir("dual-b");
    let a = file_device(dir_a.clone(), &cfg);
    let b = file_device(dir_b.clone(), &cfg);

    add_track(&a, T1, "Song 1", 180);
    add_track(&a, T2, "Local Song", 180);
    add_track(&b, T3, "Song 3", 180);
    sql(
        &a,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P1}','A playlist');
             INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{P1}','{T1}',0);
             INSERT INTO favorites(track_id) VALUES('{T1}');
             INSERT INTO metadata_overrides(track_id,title) VALUES('{T1}','A title');
             INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                VALUES('{T1}','lrclib','1','[00:01]line','[]',120,1,'manual');"
        ),
    );
    sql(
        &a,
        &format!(
            "INSERT INTO downloads(id,track_id,target_path,status) VALUES('dl-1','{T1}','/private/download.m4a','completed');
             INSERT INTO downloads(id,track_id,target_path,status) VALUES('dl-2','{T2}','/private/local.m4a','completed');
             INSERT INTO offline_subtitles(bvid,cid,language,language_key,label,ai,lines_json)
                VALUES('BV1qFuQz2EVx',1,'zh','zh','本地字幕',0,'[]');
             INSERT INTO local_audio(track_id,path) VALUES('{T2}','/private/local.m4a');
             INSERT INTO favorites(track_id) VALUES('{T2}');"
        ),
    );
    let cache_file = dir_a.join("playback-cache").join("chunk.bin");
    std::fs::create_dir_all(cache_file.parent().unwrap()).unwrap();
    std::fs::write(&cache_file, b"local playback bytes").unwrap();
    sql(
        &b,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P2}','B playlist');
             INSERT INTO favorites(track_id) VALUES('{T3}');
             INSERT INTO metadata_overrides(track_id,title) VALUES('{T3}','B title');"
        ),
    );

    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    // Offline concurrent independent-field edits on the SAME track T1:
    // A updates title + lyrics bias while B updates artist.
    sql(
        &a,
        &format!(
            "UPDATE metadata_overrides SET title='A concurrent title' WHERE track_id='{T1}';
             UPDATE lyrics SET bias_ms=260,bias_source='manual' WHERE track_id='{T1}';"
        ),
    );
    sql(
        &b,
        &format!(
            "UPDATE metadata_overrides SET artist='B concurrent artist' WHERE track_id='{T1}';"
        ),
    );
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    let snap_a = snapshot(&a, "42", cfg.history);
    let snap_b = snapshot(&b, "42", cfg.history);
    assert_eq!(snap_a, snap_b);
    for key in [
        format!("favorite:{T1}"),
        format!("favorite:{T3}"),
        format!("playlist:{P1}"),
        format!("playlist:{P2}"),
        format!("lyric:{T1}"),
        format!("track:{T1}"),
        format!("track:{T3}"),
    ] {
        assert!(snap_a.records.contains_key(&key), "missing {key}");
    }
    assert!(!snap_a.records.contains_key(&format!("favorite:{T2}")));
    assert!(!snap_a.records.contains_key(&format!("track:{T2}")));
    assert!(
        snap_a.records.keys().all(|key| {
            !key.starts_with("downloads:")
                && !key.starts_with("playback_cache:")
                && !key.starts_with("offline_subtitles:")
                && !key.starts_with("local_audio:")
        }),
        "device-local records leaked into the sync snapshot"
    );
    assert_eq!(
        snap_b.records[&format!("track:{T1}")].fields["overrideTitle"],
        json!("A concurrent title")
    );
    assert_eq!(
        snap_a.records[&format!("track:{T1}")].fields["overrideArtist"],
        json!("B concurrent artist")
    );
    assert_eq!(
        snap_a.records[&format!("track:{T3}")].fields["overrideTitle"],
        json!("B title")
    );
    assert_eq!(
        snap_b.records[&format!("lyric:{T1}")].fields["biasMs"],
        json!(260)
    );

    assert_eq!(count(&b, "downloads"), 0);
    assert_eq!(count(&b, "offline_subtitles"), 0);
    assert_eq!(count(&b, "local_audio"), 0);
    assert_eq!(count(&a, "downloads"), 2);
    assert_eq!(count(&a, "offline_subtitles"), 1);
    assert_eq!(count(&a, "local_audio"), 1);
    assert_eq!(std::fs::read(&cache_file).unwrap(), b"local playback bytes");

    drop(a);
    drop(b);
    server.abort();
    std::fs::remove_dir_all(dir_a).unwrap();
    std::fs::remove_dir_all(dir_b).unwrap();
}

#[tokio::test]
async fn disconnect_retry_and_process_restart_resume_without_loss_or_duplicate_stats() {
    let (mut cfg, secret, store, server) = test_dav::server().await;
    cfg.history = true;
    let dir = temp_dir("restart");
    let dir_b = temp_dir("restart-b");
    let db = file_device(dir.clone(), &cfg);
    add_track(&db, T1, "Resume Song", 180);
    sql(
        &db,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P1}','resume playlist');
             INSERT INTO favorites(track_id) VALUES('{T1}');"
        ),
    );
    statistics::record(
        &db.0.lock().unwrap(),
        &db.1,
        "42",
        T1,
        60.0,
        None,
        Some("listen-session-1"),
    )
    .unwrap();

    let before_restart_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    store.lock().unwrap().fault = Some(Fault {
        ordinal: None,
        method: Some("PUT".into()),
        contains: "sync-v2/".into(),
        failure: Failure::Before(503),
    });
    assert!(try_sync(&db, &cfg, &secret).await.is_err());
    assert!(store.lock().unwrap().fault.is_none());

    restart(&db);
    let after_restart_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    assert_ne!(before_restart_session, after_restart_session);
    let outcome = run_sync(&db, &cfg, &secret).await;
    assert!(outcome.conflicts.is_empty());
    sql(&db, "UPDATE playlists SET description='after restart'");
    assert!(run_sync(&db, &cfg, &secret).await.conflicts.is_empty());

    store.lock().unwrap().fault = Some(Fault {
        ordinal: None,
        method: Some("PUT".into()),
        contains: "sync-v2/".into(),
        failure: Failure::After(503),
    });
    assert!(try_statistics(&db, &cfg, &secret).await.is_err());
    assert!(store.lock().unwrap().fault.is_none());

    restart(&db);
    statistics::record(
        &db.0.lock().unwrap(),
        &db.1,
        "42",
        T1,
        15.0,
        None,
        Some("listen-session-1"),
    )
    .unwrap();
    try_statistics(&db, &cfg, &secret).await.unwrap();
    restart(&db);
    try_statistics(&db, &cfg, &secret).await.unwrap();

    let b = file_device(dir_b.clone(), &cfg);
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    try_statistics(&b, &cfg, &secret).await.unwrap();

    for device in [&db, &b] {
        let c = device.0.lock().unwrap();
        let (name, description): (String, String) = c
            .query_row(
                "SELECT name,description FROM playlists WHERE id=?1",
                [P1],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(name, "resume playlist");
        assert_eq!(description, "after restart");
        let favorites: i64 = c
            .query_row("SELECT COUNT(*) FROM favorites", [], |r| r.get(0))
            .unwrap();
        assert_eq!(favorites, 1);
    }
    assert_eq!(statistics_total_ms(&db), 75_000);
    assert_eq!(statistics_total_ms(&b), 75_000);
    assert_eq!(statistics_plays(&db), 1.0);
    assert_eq!(statistics_plays(&b), 1.0);

    drop(db);
    drop(b);
    server.abort();
    std::fs::remove_dir_all(dir).unwrap();
    std::fs::remove_dir_all(dir_b).unwrap();
}

#[tokio::test]
async fn duplicate_delivery_is_idempotent_and_statistics_never_double_count() {
    let (mut cfg, secret, store, server) = test_dav::server().await;
    cfg.history = true;
    let dir_a = temp_dir("dup-a");
    let dir_b = temp_dir("dup-b");
    let a = file_device(dir_a.clone(), &cfg);
    add_track(&a, T1, "Dup Song", 180);
    sql(
        &a,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P1}','dup playlist');
             INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{P1}','{T1}',0);
             INSERT INTO favorites(track_id) VALUES('{T1}');"
        ),
    );
    statistics::record(
        &a.0.lock().unwrap(),
        &a.1,
        "42",
        T1,
        45.0,
        None,
        Some("dup-listen-1"),
    )
    .unwrap();

    // Server commits the upload but the reply is lost: the client must replay safely.
    store.lock().unwrap().fault = Some(Fault {
        ordinal: None,
        method: Some("PUT".into()),
        contains: "sync-v2/".into(),
        failure: Failure::After(503),
    });
    assert!(try_sync(&a, &cfg, &secret).await.is_err());
    assert!(store.lock().unwrap().fault.is_none());
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    store.lock().unwrap().fault = Some(Fault {
        ordinal: None,
        method: Some("PUT".into()),
        contains: "sync-v2/".into(),
        failure: Failure::After(503),
    });
    assert!(try_statistics(&a, &cfg, &secret).await.is_err());
    assert!(store.lock().unwrap().fault.is_none());
    try_statistics(&a, &cfg, &secret).await.unwrap();
    try_statistics(&a, &cfg, &secret).await.unwrap();

    let b = file_device(dir_b.clone(), &cfg);
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    try_statistics(&b, &cfg, &secret).await.unwrap();
    try_statistics(&b, &cfg, &secret).await.unwrap();
    try_statistics(&a, &cfg, &secret).await.unwrap();

    for device in [&a, &b] {
        let c = device.0.lock().unwrap();
        let (playlists, items, favorites, tracks): (i64, i64, i64, i64) = c
            .query_row(
                "SELECT (SELECT COUNT(*) FROM playlists),(SELECT COUNT(*) FROM playlist_items),
                        (SELECT COUNT(*) FROM favorites),(SELECT COUNT(*) FROM tracks)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((playlists, items, favorites, tracks), (1, 1, 1, 1));
    }
    assert_eq!(statistics_total_ms(&a), 45_000);
    assert_eq!(statistics_total_ms(&b), 45_000);
    assert_eq!(statistics_plays(&a), 1.0);
    assert_eq!(statistics_plays(&b), 1.0);

    drop(a);
    drop(b);
    server.abort();
    std::fs::remove_dir_all(dir_a).unwrap();
    std::fs::remove_dir_all(dir_b).unwrap();
}

#[tokio::test]
async fn legacy_sqlite_upgrade_and_old_client_writeback_preserve_confirmed_edits() {
    let (mut cfg, secret, store, server) = test_dav::server().await;
    cfg.history = true;
    let dir = temp_dir("legacy");
    std::fs::write(dir.join("active-profile"), "42").unwrap();
    let c = Connection::open(dir.join("profile.sqlite3")).unwrap();
    c.execute_batch(include_str!("../../migrations/0001_initial.sql"))
        .unwrap();
    c.execute_batch(&format!(
        "INSERT INTO source_items(id,provider,bvid,cid,source_title)
            VALUES('{T1}','bilibili','BV1qFuQz2EVx',1,'旧视频标题');
         INSERT INTO tracks(id,source_item_id,title) VALUES('{T1}','{T1}','旧标题');
         INSERT INTO metadata_overrides(track_id,title,artist) VALUES('{T1}','确认标题','确认歌手');
         INSERT INTO favorites(track_id) VALUES('{T1}');
         INSERT INTO playlists(id,name) VALUES('{P1}','确认歌单');
         INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{P1}','{T1}',0);
         INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually)
            VALUES('{T1}','qq','42','[00:01]旧歌词','[]',-250,1);
         INSERT INTO play_history(track_id,played_at) VALUES('{T1}','2026-01-01 00:00:00');
         INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES('{T1}',12.5,123);
         PRAGMA user_version=1;"
    ))
    .unwrap();
    migrations::migrate(&c).unwrap();
    let version: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 21);
    let (bias, source): (String, String) = c
        .query_row(
            "SELECT l.bias_source,m.source FROM lyrics l JOIN metadata_overrides m ON m.track_id=l.track_id WHERE l.track_id=?1",
            [T1],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((bias.as_str(), source.as_str()), ("manual", "legacy"));
    let (raw, bias_ms): (String, i64) = c
        .query_row(
            "SELECT raw_text,bias_ms FROM lyrics WHERE track_id=?1",
            [T1],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(raw, "[00:01]旧歌词");
    assert_eq!(bias_ms, -250);
    storage::init(&c).unwrap();
    c.execute(
        "INSERT INTO sync_settings(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        [serde_json::to_string(&cfg).unwrap()],
    )
    .unwrap();
    let a = Database(Mutex::new(c), dir.clone());

    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    // An old client still writing the legacy v1 folder must not roll back the v2 vault.
    let v1_path = format!("/dav/BiliMusic-sync-v1/42/{}.json", uuid::Uuid::new_v4());
    let old_snapshot = serde_json::to_vec(&super::model::Snapshot::empty("42")).unwrap();
    store
        .lock()
        .unwrap()
        .files
        .insert(v1_path.clone(), (old_snapshot.clone(), 1_700_000_000));
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    let dir_b = temp_dir("legacy-b");
    let b = file_device(dir_b.clone(), &cfg);
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    for device in [&a, &b] {
        let snap = snapshot(device, "42", true);
        assert_eq!(
            snap.records[&format!("track:{T1}")].fields["overrideTitle"],
            json!("确认标题")
        );
        assert_eq!(
            snap.records[&format!("track:{T1}")].fields["overrideArtist"],
            json!("确认歌手")
        );
        assert_eq!(
            snap.records[&format!("lyric:{T1}")].fields["biasMs"],
            json!(-250)
        );
        assert_eq!(snap.records[&format!("favorite:{T1}")].kind, "favorite");
        assert_eq!(
            snap.records[&format!("playlist:{P1}")].fields["name"],
            json!("确认歌单")
        );
        assert_eq!(
            snap.records[&format!("item:{P1}|{T1}")].fields["position"],
            json!(0)
        );
        assert_eq!(
            snap.records[&format!("history:{T1}")].fields["playedAt"],
            json!("2026-01-01 00:00:00")
        );
        assert_eq!(
            snap.records[&format!("history:{T1}")].fields["resume"],
            json!("123:12500")
        );
    }
    assert_eq!(store.lock().unwrap().files[&v1_path].0, old_snapshot);

    drop(a);
    drop(b);
    server.abort();
    std::fs::remove_dir_all(dir).unwrap();
    std::fs::remove_dir_all(dir_b).unwrap();
}

#[tokio::test]
async fn corrupted_single_item_is_isolated_and_repair_resumes_valid_sync() {
    let (mut cfg, secret, store, server) = test_dav::server().await;
    cfg.history = true;
    let dir_a = temp_dir("corrupt-a");
    let dir_b = temp_dir("corrupt-b");
    let a = file_device(dir_a.clone(), &cfg);
    add_track(&a, T1, "Good Song", 180);
    sql(
        &a,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P1}','good playlist');
             INSERT INTO favorites(track_id) VALUES('{T1}');"
        ),
    );
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());

    let b = file_device(dir_b.clone(), &cfg);
    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    add_track(&b, T3, "B local Song", 180);
    sql(
        &b,
        &format!(
            "INSERT INTO favorites(track_id) VALUES('{T3}');
             PRAGMA foreign_keys=OFF;
             INSERT INTO favorites(track_id) VALUES('legacy-id');
             INSERT INTO play_history(track_id,played_at) VALUES('legacy-id','2024-01-01 00:00:00');
             PRAGMA foreign_keys=ON;"
        ),
    );
    let target = storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username).unwrap();
    let cache_dir = b.1.join("sync-v2-cache").join(&target);
    let cache_files: Vec<PathBuf> = std::fs::read_dir(&cache_dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
                .collect()
        })
        .unwrap_or_default();
    if let Some(cache_file) = cache_files.first() {
        std::fs::write(cache_file, b"corrupted single cache item").unwrap();
    }

    let before_remote: BTreeMap<String, Vec<u8>> = store
        .lock()
        .unwrap()
        .files
        .iter()
        .map(|(path, (bytes, _))| (path.clone(), bytes.clone()))
        .collect();
    let error = match try_sync(&b, &cfg, &secret).await {
        Err(error) => error,
        Ok(_) => panic!("invalid local row must fail sync"),
    };
    assert!(
        error.ends_with(super::model::MISSING_TRACK),
        "unexpected: {error}"
    );
    let after_remote: BTreeMap<String, Vec<u8>> = store
        .lock()
        .unwrap()
        .files
        .iter()
        .map(|(path, (bytes, _))| (path.clone(), bytes.clone()))
        .collect();
    assert_eq!(
        before_remote, after_remote,
        "invalid local row must not publish"
    );

    let preview = {
        let c = b.0.lock().unwrap();
        repair::preview(&c, true).unwrap().unwrap()
    };
    let preview_json = serde_json::to_value(&preview).unwrap();
    assert_eq!(preview_json["total"], 2);
    let revision = preview_json["revision"].as_str().unwrap().to_owned();
    let archive_path = {
        let c = b.0.lock().unwrap();
        repair::archive(&c, &b.1, "42", true, &revision).unwrap()
    };
    assert!(Path::new(&archive_path).exists());
    assert_eq!(count(&b, "favorites"), 2);
    assert_eq!(count(&b, "play_history"), 0);

    assert!(run_sync(&b, &cfg, &secret).await.conflicts.is_empty());
    assert!(run_sync(&a, &cfg, &secret).await.conflicts.is_empty());
    for device in [&a, &b] {
        let snap = snapshot(device, "42", true);
        assert!(snap.records.contains_key(&format!("favorite:{T1}")));
        assert!(snap.records.contains_key(&format!("favorite:{T3}")));
        assert!(snap.records.contains_key(&format!("playlist:{P1}")));
        assert!(!snap.records.contains_key("favorite:legacy-id"));
    }

    // A corrupted single remote object must fail atomically without clobbering local SQL,
    // and restoring that remote object must allow sync to converge cleanly.
    let dir_c = temp_dir("corrupt-c");
    let c = file_device(dir_c.clone(), &cfg);
    add_track(&c, T2, "C local kept", 180);
    sql(
        &c,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P2}','C local playlist');
             INSERT INTO favorites(track_id) VALUES('{T2}');"
        ),
    );
    let object_path = store
        .lock()
        .unwrap()
        .files
        .keys()
        .find(|path| path.contains("/objects/") && path.ends_with(".json.gz"))
        .unwrap()
        .clone();
    let original_bytes = store.lock().unwrap().files[&object_path].0.clone();
    store.lock().unwrap().files.get_mut(&object_path).unwrap().0 = b"corrupted-object".to_vec();
    assert!(try_sync(&c, &cfg, &secret).await.is_err());
    assert_eq!(
        c.0.lock()
            .unwrap()
            .query_row("SELECT name FROM playlists WHERE id=?1", [P2], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "C local playlist"
    );
    assert_eq!(count(&c, "favorites"), 1);
    store.lock().unwrap().files.get_mut(&object_path).unwrap().0 = original_bytes;
    assert!(run_sync(&c, &cfg, &secret).await.conflicts.is_empty());
    let snap_c = snapshot(&c, "42", true);
    assert!(snap_c.records.contains_key(&format!("favorite:{T1}")));
    assert!(snap_c.records.contains_key(&format!("favorite:{T2}")));
    assert!(snap_c.records.contains_key(&format!("favorite:{T3}")));
    assert!(snap_c.records.contains_key(&format!("playlist:{P1}")));
    assert!(snap_c.records.contains_key(&format!("playlist:{P2}")));

    drop(a);
    drop(b);
    drop(c);
    server.abort();
    std::fs::remove_dir_all(dir_a).unwrap();
    std::fs::remove_dir_all(dir_b).unwrap();
    std::fs::remove_dir_all(dir_c).unwrap();
}

#[tokio::test]
async fn account_switch_during_sync_retry_and_lyric_change_writes_zero_to_new_session() {
    for aba in [false, true] {
        run_account_switch_scenario(aba).await;
    }
}

async fn run_account_switch_scenario(aba: bool) {
    let (mut cfg, secret, store, server) = test_dav::server().await;
    cfg.history = true;
    let dir = temp_dir(if aba { "switch-aba" } else { "switch-ab" });
    std::fs::write(dir.join("active-profile"), "42").unwrap();
    let db = profile_device(&dir, "42", &cfg);
    add_track(&db, T1, "Shared Song", 180);
    sql(
        &db,
        &format!(
            "INSERT INTO playlists(id,name) VALUES('{P1}','A playlist');
             INSERT INTO favorites(track_id) VALUES('{T1}');
             INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                VALUES('{T1}','lrclib','1','A lyrics','[]',100,1,'manual');"
        ),
    );
    {
        let mut cfg_b = cfg.clone();
        cfg_b.uid = "43".into();
        cfg_b.device_id = uuid::Uuid::new_v4().to_string();
        let other = profile_device(&dir, "43", &cfg_b);
        add_track(&other, T1, "B Shared Song", 180);
        sql(
            &other,
            &format!(
                "INSERT INTO playlists(id,name) VALUES('{P2}','B playlist');
                 INSERT INTO favorites(track_id) VALUES('{T1}');
                 INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                    VALUES('{T1}','local','','B lyrics','[]',0,1,'none');
                 INSERT INTO sync_info(key,value) VALUES('sentinel','keep');"
            ),
        );
    }
    let (old_session, stale_lyrics): (String, StoredLyrics) = {
        let c = db.0.lock().unwrap();
        (
            account_session(&c).unwrap(),
            LyricsRepository::get(&c, T1).unwrap().unwrap(),
        )
    };
    let (old_manifest, old_backup) =
        local_data::export_payload_for_test(&db, &old_session).unwrap();
    statistics::record(
        &db.0.lock().unwrap(),
        &db.1,
        "42",
        T1,
        30.0,
        None,
        Some("switch-listen-1"),
    )
    .unwrap();
    // First attempt hits a transient 503, entering a real retry path.
    store.lock().unwrap().fault = Some(Fault {
        ordinal: None,
        method: Some("PUT".into()),
        contains: "sync-v2/".into(),
        failure: Failure::Before(503),
    });
    assert!(try_sync(&db, &cfg, &secret).await.is_err());

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    store.lock().unwrap().gate = Some(Gate {
        method: "PUT".into(),
        contains: "sync-v2/".into(),
        entered: entered.clone(),
        release: release.clone(),
    });
    let mut sync_future = Box::pin(engine::sync(&db, &cfg, &secret, None, false));
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::select! {
            _ = entered.notified() => {}
            result = &mut sync_future => match result {
                Ok(_) => panic!("sync completed before gate"),
                Err(error) => panic!("sync failed before gate: {error}"),
            },
        }
    })
    .await
    .expect("sync never reached the gate");

    // Change lyrics on account A while sync retry is in flight, then switch account.
    let updated_lyrics = {
        let c = db.0.lock().unwrap();
        LyricsRepository::save(
            &c,
            T1,
            &SaveLyricsInput {
                provider: "netease".into(),
                provider_lyric_id: "777".into(),
                raw_text: "A switched lyrics".into(),
                parsed_json: "[]".into(),
            },
            true,
        )
        .unwrap()
    };

    db.switch_profile(Some(43), Some("SESSDATA=b"), None)
        .unwrap();
    if aba {
        db.switch_profile(Some(42), Some("SESSDATA=a"), None)
            .unwrap();
    }
    let switched_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    assert_ne!(switched_session, old_session);
    let before_lyrics = capture_tables(&db, LYRIC_TABLES);
    let before_data = capture_tables(&db, DATA_TABLES);
    let before_rollback = capture_tables(&db, ROLLBACK_TABLES);
    let before_stats = capture_tables(&db, STATISTICS_TABLES);
    let before_changes = total_changes(&db);

    let stale_input = SaveLyricsInput {
        provider: "lrclib".into(),
        provider_lyric_id: "999".into(),
        raw_text: "[00:01]stale".into(),
        parsed_json: "[]".into(),
    };
    {
        let c = db.0.lock().unwrap();
        assert!(
            LyricsRepository::insert_automatic_for_session(&c, &old_session, T1, &stale_input)
                .unwrap()
                .is_none()
        );
        assert!(
            LyricsRepository::set_bias_if_current(
                &c,
                T1,
                999,
                LyricBiasSource::Manual,
                &stale_lyrics
            )
            .unwrap()
            .is_none()
        );
        assert!(
            LyricsRepository::set_bias_if_current(
                &c,
                T1,
                888,
                LyricBiasSource::Manual,
                &updated_lyrics
            )
            .unwrap()
            .is_none()
        );
        assert!(
            LyricsRepository::clear_if_current(&c, &stale_lyrics)
                .unwrap()
                .is_none()
        );
        assert!(
            LyricsRepository::clear_if_current(&c, &updated_lyrics)
                .unwrap()
                .is_none()
        );
        assert!(!LyricsRepository::complete(&c, T1, &stale_lyrics, "stale", "[]").unwrap());
    }
    assert!(
        local_data::restore_payload_for_test(
            &db,
            &old_manifest,
            &old_backup,
            local_data::ImportMode::Overwrite,
            &old_session,
        )
        .is_err(),
        "stale local rollback/restore must fail after account switch"
    );

    release.notify_one();
    let result = tokio::time::timeout(Duration::from_secs(10), sync_future)
        .await
        .expect("sync stalled after gate release");
    let error = match result {
        Err(error) => error,
        Ok(_) => panic!("stale sync must fail after account switch"),
    };
    if aba {
        assert_eq!(error, "同步账号会话已变更");
    } else {
        assert!(
            error.contains("账号") || error.contains("登录"),
            "unexpected error: {error}"
        );
    }
    let old_lyrics_writes = diff_tables(&db, LYRIC_TABLES, &before_lyrics);
    let old_data_writes = diff_tables(&db, DATA_TABLES, &before_data);
    let old_rollback_writes = diff_tables(&db, ROLLBACK_TABLES, &before_rollback);
    let old_stats_writes = diff_tables(&db, STATISTICS_TABLES, &before_stats);
    let actual_sql_writes = total_changes(&db) - before_changes;
    assert_eq!(old_lyrics_writes, 0, "aba={aba}");
    assert_eq!(old_data_writes, 0, "aba={aba}");
    assert_eq!(old_rollback_writes, 0, "aba={aba}");
    assert_eq!(old_stats_writes, 0, "aba={aba}");
    assert_eq!(actual_sql_writes, 0, "aba={aba}");

    let expected_lyrics = if aba { "A switched lyrics" } else { "B lyrics" };
    {
        let c = db.0.lock().unwrap();
        let raw: String = c
            .query_row("SELECT raw_text FROM lyrics WHERE track_id=?1", [T1], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(raw, expected_lyrics);
    }

    // Also verify statistics_v2::exchange and task-end listening_meta status recording
    // reject in-flight account switch (A->B and A->B->A) with zero SQLite writes to the new session.
    db.switch_profile(Some(42), Some("SESSDATA=a"), None)
        .unwrap();
    let stat_old_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    let stat_entered = Arc::new(Notify::new());
    let stat_release = Arc::new(Notify::new());
    store.lock().unwrap().gate = Some(Gate {
        method: "PUT".into(),
        contains: "sync-v2/".into(),
        entered: stat_entered.clone(),
        release: stat_release.clone(),
    });
    let mut stat_future = Box::pin(statistics_v2::exchange_for_session(
        &db,
        &cfg,
        &secret,
        &stat_old_session,
    ));
    tokio::time::timeout(Duration::from_secs(10), async {
        tokio::select! {
            _ = stat_entered.notified() => {}
            result = &mut stat_future => panic!("statistics completed before gate: {result:?}"),
        }
    })
    .await
    .expect("statistics never reached the gate");
    db.switch_profile(Some(43), Some("SESSDATA=b"), None)
        .unwrap();
    if aba {
        db.switch_profile(Some(42), Some("SESSDATA=a"), None)
            .unwrap();
    }
    let stat_switched_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    assert_ne!(stat_switched_session, stat_old_session);
    let before_stat_rollback = capture_tables(&db, ROLLBACK_TABLES);
    let before_stat_tables = capture_tables(&db, STATISTICS_TABLES);
    let before_stat_changes = total_changes(&db);
    stat_release.notify_one();
    let stat_err = tokio::time::timeout(Duration::from_secs(10), stat_future)
        .await
        .expect("statistics stalled after gate release")
        .unwrap_err();
    if aba {
        assert_eq!(stat_err, "同步账号会话已变更");
    } else {
        assert!(stat_err.contains("账号") || stat_err.contains("登录"));
    }
    for outcome in [
        Ok(()),
        Err("统计同步网络失败".to_owned()),
        Err("统计同步已取消".to_owned()),
    ] {
        assert!(
            !statistics::record_listening_sync_status(&db, &cfg, &stat_old_session, &outcome)
                .unwrap(),
            "stale listening_meta status write must be skipped for aba={aba}, outcome={outcome:?}"
        );
    }
    assert_eq!(
        diff_tables(&db, ROLLBACK_TABLES, &before_stat_rollback),
        0,
        "aba={aba}"
    );
    assert_eq!(
        diff_tables(&db, STATISTICS_TABLES, &before_stat_tables),
        0,
        "aba={aba}"
    );
    assert_eq!(
        total_changes(&db) - before_stat_changes,
        0,
        "actual SQLite writes during stale statistics exit must be 0 (aba={aba})"
    );

    // Current active session can still record status cleanly and resume synchronization.
    db.switch_profile(Some(42), Some("SESSDATA=a"), None)
        .unwrap();
    let current_session = {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    };
    assert!(
        statistics::record_listening_sync_status(&db, &cfg, &current_session, &Ok(())).unwrap()
    );
    assert_eq!(
        sync_info_value(&db, "listening_meta", "error").as_deref(),
        Some("")
    );
    assert!(sync_info_value(&db, "listening_meta", "last_target").is_some());

    // The new account session can resume valid synchronization after the stale task is rejected.
    let resumed = run_sync(&db, &cfg, &secret).await;
    assert!(resumed.conflicts.is_empty(), "aba={aba}");
    {
        let c = db.0.lock().unwrap();
        let raw: String = c
            .query_row("SELECT raw_text FROM lyrics WHERE track_id=?1", [T1], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(raw, "A switched lyrics");
    }

    drop(db);
    server.abort();
    std::fs::remove_dir_all(dir).unwrap();
}

async fn counting_cloud_server() -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    tokio::task::JoinHandle<()>,
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/api/sync/v1", listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            counter.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            let _ = stream
                .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n")
                .await;
        }
    });
    (url, hits, handle)
}

#[tokio::test]
async fn legacy_cloud_configs_are_unconnected_with_zero_http_requests_and_preserve_local_data_for_webdav()
 {
    use std::sync::atomic::Ordering;
    let (cloud_url, cloud_hits, cloud_server) = counting_cloud_server().await;
    let (mut webdav_cfg, secret, _store, dav_server) = test_dav::server().await;
    webdav_cfg.history = true;

    // 1 & 2: Legacy BiliMusic Cloud enabled=true and enabled=false/initialized=true must both be
    // treated as unconnected across status, library, background, history-delete, and statistics.
    for (label, enabled, initialized) in [
        ("cloud-enabled", true, true),
        ("cloud-paused-init", false, true),
    ] {
        let dir = temp_dir(label);
        let legacy_cfg = Config {
            enabled,
            provider: "cloud".into(),
            uid: "42".into(),
            url: cloud_url.clone(),
            history: true,
            statistics: true,
            initialized,
            device_id: uuid::Uuid::new_v4().to_string(),
        };
        let db = file_device(dir.clone(), &legacy_cfg);
        add_track(&db, T1, "Legacy Local Song", 180);
        sql(
            &db,
            &format!(
                "INSERT INTO playlists(id,name) VALUES('{P1}','Local kept playlist');
                 INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{P1}','{T1}',0);
                 INSERT INTO favorites(track_id) VALUES('{T1}');
                 INSERT INTO play_history(track_id,played_at) VALUES('{T1}','2026-12-01 10:00:00.000');
                 INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                    VALUES('{T1}','lrclib','1','[00:01]local','[]',0,1,'none');
                 INSERT INTO sync_base(provider,json) VALUES('cloud','{{\"legacy\":true}}');
                 INSERT INTO sync_info(key,value) VALUES('active_target','legacy-cloud-target');
                 INSERT INTO sync_info(key,value) VALUES('last_success:legacy-cloud-target','2026-12-01 09:00:00');
                 INSERT INTO sync_target_base(target,json) VALUES('legacy-cloud-target','{{\"legacy\":true}}');"
            ),
        );
        statistics::record(
            &db.0.lock().unwrap(),
            &db.1,
            "42",
            T1,
            45.0,
            None,
            Some(&format!("legacy-stat-{label}")),
        )
        .unwrap();

        let status = super::status_for_database(&db).unwrap();
        assert_eq!(status.config.provider, "webdav", "{label}");
        assert!(!status.config.enabled, "{label}");
        assert!(!status.config.initialized, "{label}");
        assert_eq!(
            status.config.url, "https://dav.jianguoyun.com/dav/",
            "{label}"
        );
        assert!(status.last_success.is_none(), "{label}");
        assert!(
            status.records > 0,
            "{label}: local library must stay readable"
        );
        assert!(status.bytes > 0, "{label}");

        assert!(super::validate_sync_config(&legacy_cfg).is_err(), "{label}");
        assert!(super::pause_sync_config(&db, false).is_err(), "{label}");
        assert!(
            background::background_eligible(&db).unwrap().is_none(),
            "{label}"
        );
        {
            let c = db.0.lock().unwrap();
            assert!(background::context_key(&db, &c).is_err(), "{label}");
            assert!(
                statistics::selected_config(&c, "42").unwrap().is_none(),
                "{label}"
            );
            let stat_query = statistics::query(&c, &db.1, "42").unwrap();
            assert!(stat_query["sync"]["provider"].is_null(), "{label}");
            assert_eq!(stat_query["sync"]["enabled"], json!(false), "{label}");
            assert!(stat_query["sync"]["lastSuccess"].is_null(), "{label}");
            assert!(stat_query["sync"]["error"].is_null(), "{label}");
            assert!(
                (stat_query["total"]["seconds"].as_f64().unwrap() - 45.0).abs() < 0.01,
                "{label}: local statistics must remain intact"
            );
        }
        assert!(
            statistics::account_config_with_session(&db)
                .unwrap()
                .is_none(),
            "{label}"
        );

        let session = {
            let c = db.0.lock().unwrap();
            account_session(&c).unwrap()
        };
        assert!(!super::history_presence(&db, &session).unwrap().can_sync);
        let sync_state = SyncState::default();
        assert_eq!(
            super::remove_history(&db, &sync_state, &[T1.to_owned()], &session)
                .await
                .unwrap(),
            1
        );
        assert_eq!(count(&db, "play_history"), 0);
        let queued_cloud_deletes: i64 =
            db.0.lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM sync_info WHERE key LIKE 'history-delete:%'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
        assert_eq!(queued_cloud_deletes, 0, "{label}");

        // Local backup still succeeds with all local data preserved and validates cleanly.
        let (manifest, backup) = local_data::export_payload_for_test(&db, &session).unwrap();
        assert!(backup.contains("Local kept playlist"));
        let preview = serde_json::to_value(
            local_data::local_data_preview_import_payload(manifest, backup).unwrap(),
        )
        .unwrap();
        assert_eq!(preview["counts"]["playlists"], json!(1), "{label}");
        assert_eq!(preview["counts"]["favorites"], json!(1), "{label}");
        assert_eq!(preview["counts"]["lyrics"], json!(1), "{label}");
        assert_eq!(cloud_hits.load(Ordering::SeqCst), 0, "{label}");

        // Switching to a fresh Jianguoyun WebDAV connection works without reusing legacy Cloud URL/baseline.
        let mut fresh_webdav = webdav_cfg.clone();
        fresh_webdav.device_id = uuid::Uuid::new_v4().to_string();
        super::save(&db, &fresh_webdav).unwrap();
        let outcome = run_sync(&db, &fresh_webdav, &secret).await;
        assert!(outcome.conflicts.is_empty(), "{label}");
        let stat_session = {
            let c = db.0.lock().unwrap();
            account_session(&c).unwrap()
        };
        statistics_v2::exchange_for_session(&db, &fresh_webdav, &secret, &stat_session)
            .await
            .unwrap();
        assert_eq!(cloud_hits.load(Ordering::SeqCst), 0, "{label}");

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // 3: Unconfigured profile stays disconnected and readable locally.
    {
        let dir = temp_dir("unconfigured");
        std::fs::write(dir.join("active-profile"), "42").unwrap();
        let c = Connection::open(dir.join("profile.sqlite3")).unwrap();
        migrations::migrate(&c).unwrap();
        storage::init(&c).unwrap();
        let db = Database(Mutex::new(c), dir.clone());
        add_track(&db, T1, "Unconfigured Song", 180);
        sql(
            &db,
            &format!("INSERT INTO favorites(track_id) VALUES('{T1}');"),
        );
        let status = super::status_for_database(&db).unwrap();
        assert_eq!(status.config.provider, "webdav");
        assert!(!status.config.enabled);
        assert!(!status.config.initialized);
        assert!(status.records > 0);
        assert!(background::background_eligible(&db).unwrap().is_none());
        assert!(
            statistics::account_config_with_session(&db)
                .unwrap()
                .is_none()
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    // 4: Normal WebDAV profile syncs library and statistics end-to-end with zero Cloud requests.
    {
        let dir = temp_dir("normal-webdav");
        let db = file_device(dir.clone(), &webdav_cfg);
        assert!(background::background_eligible(&db).unwrap().is_some());
        assert!(
            statistics::account_config_with_session(&db)
                .unwrap()
                .is_some()
        );
        let outcome = run_sync(&db, &webdav_cfg, &secret).await;
        assert!(outcome.conflicts.is_empty());
        let snap = snapshot(&db, "42", true);
        assert!(snap.records.contains_key(&format!("playlist:{P1}")));
        let session = {
            let c = db.0.lock().unwrap();
            account_session(&c).unwrap()
        };
        statistics_v2::exchange_for_session(&db, &webdav_cfg, &secret, &session)
            .await
            .unwrap();
        assert!(statistics_total_ms(&db) >= 45_000);
        assert_eq!(cloud_hits.load(Ordering::SeqCst), 0);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    cloud_server.abort();
    dav_server.abort();
}
