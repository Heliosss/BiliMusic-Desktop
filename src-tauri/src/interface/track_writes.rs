//! Shared transactional discipline for binding and metadata writes.
//!
//! Every write locks the database, starts one SQLite transaction, rechecks the
//! expected account session inside that transaction, runs the operation and
//! commits atomically. Any validation error, stale version or SQL failure drops
//! the transaction and rolls every partial change back.
use super::account::{account_session_matches, check_account_session};
use crate::infrastructure::database::Database;
use crate::interface::error::CommandError;
use rusqlite::Transaction;

fn run_write_tx<T>(
    database: &Database,
    op: impl FnOnce(&Transaction<'_>) -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    let mut connection = database.0.lock().map_err(CommandError::database)?;
    let transaction = connection.transaction().map_err(CommandError::database)?;
    let value = op(&transaction)?;
    transaction.commit().map_err(CommandError::database)?;
    Ok(value)
}

/// Run a write transaction for an account-scoped mutation. A changed session
/// rejects the write before the operation runs and the transaction rolls back.
pub(super) fn run_scoped_write_tx<T>(
    database: &Database,
    expected_account_session: &str,
    op: impl FnOnce(&Transaction<'_>) -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    run_write_tx(database, |transaction| {
        check_account_session(transaction, expected_account_session)?;
        op(transaction)
    })
}

/// Same transaction discipline for late automatic writes that report a stale
/// account session as a conflict (`Ok(None)`) instead of an error.
pub(super) fn run_scoped_write_tx_if_session<T>(
    database: &Database,
    expected_account_session: &str,
    op: impl FnOnce(&Transaction<'_>) -> Result<T, CommandError>,
) -> Result<Option<T>, CommandError> {
    run_write_tx(database, |transaction| {
        if !account_session_matches(transaction, expected_account_session)? {
            return Ok(None);
        }
        op(transaction).map(Some)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::{
        database::account_session,
        migrations::migrate,
        providers::bilibili::{VideoPart, VideoParts},
        repositories::{
            library::{LibraryRepository, MetadataOverrideSource, MetadataPatch, TrackInput},
            lyrics::{LyricsRepository, SaveLyricsInput},
            playlists::PlaylistRepository,
        },
    };
    use crate::interface::batch_matching::{self, MatchGuard, MatchSnapshot};
    use rusqlite::Connection;
    use std::path::PathBuf;
    use std::sync::Mutex;

    const TRACK: &str = "bilibili:BV1GJ411x7h7:1";

    fn database() -> Database {
        let c = Connection::open_in_memory().unwrap();
        migrate(&c).unwrap();
        c.execute(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV1GJ411x7h7',1)",
            [TRACK],
        )
        .unwrap();
        c.execute(
            "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'原始视频标题')",
            [TRACK],
        )
        .unwrap();
        Database(Mutex::new(c), PathBuf::from("."))
    }

    fn metadata(title: &str) -> MetadataPatch {
        MetadataPatch {
            title: title.into(),
            artist: Some("王菲".into()),
            album: Some("唱游".into()),
            cover_url: Some("https://example.com/cover.jpg".into()),
        }
    }

    fn lyrics(id: &str) -> SaveLyricsInput {
        SaveLyricsInput {
            provider: "qq".into(),
            provider_lyric_id: id.into(),
            raw_text: "[00:01]还没好好的感受".into(),
            parsed_json: r#"[{"timeMs":1000,"text":"还没好好的感受"}]"#.into(),
        }
    }

    fn current_session(db: &Database) -> String {
        let c = db.0.lock().unwrap();
        account_session(&c).unwrap()
    }

    fn snapshot(db: &Database) -> MatchSnapshot {
        let c = db.0.lock().unwrap();
        batch_matching::snapshot(&c, TRACK, false, false, false).unwrap()
    }

    fn guard<'a>(snapshot: &'a MatchSnapshot) -> MatchGuard<'a> {
        MatchGuard {
            lyric_token: snapshot.lyric_token.as_deref(),
            pair_version: Some(&snapshot.pair_version),
            ..Default::default()
        }
    }

    fn rotate_account_session(db: &Database) {
        let c = db.0.lock().unwrap();
        for _ in 0..2 {
            c.execute(
                "UPDATE account_session SET token=lower(hex(randomblob(16)))",
                [],
            )
            .unwrap();
        }
    }

    fn assert_manual_selection(db: &Database, title: &str, lyric_id: &str) {
        let c = db.0.lock().unwrap();
        let track = LibraryRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(track.title, title);
        assert_eq!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .unwrap()
                .source,
            MetadataOverrideSource::Manual
        );
        let stored = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(stored.provider_lyric_id, lyric_id);
        assert!(stored.selected_manually);
    }

    #[test]
    fn late_automatic_match_with_stale_version_token_or_session_keeps_manual_choice() {
        let db = database();
        let before = snapshot(&db);
        let session = current_session(&db);
        batch_matching::save_manual_pair_scoped(
            &db,
            &session,
            TRACK,
            &before.pair_version,
            metadata("手动标题"),
            &lyrics("77"),
        )
        .unwrap();
        assert_manual_selection(&db, "手动标题", "77");
        let after = snapshot(&db);
        assert_ne!(before.pair_version, after.pair_version);
        assert_ne!(before.lyric_token, after.lyric_token);

        let stale_pair = MatchGuard {
            lyric_token: after.lyric_token.as_deref(),
            pair_version: Some(&before.pair_version),
            overwrite_legacy: false,
            force_overwrite: true,
        };
        assert!(
            !batch_matching::commit_scoped(
                &db,
                TRACK,
                &after.session,
                stale_pair,
                &metadata("自动标题"),
                &lyrics("42"),
                None,
            )
            .unwrap()
        );
        assert_manual_selection(&db, "手动标题", "77");

        let stale_token = MatchGuard {
            lyric_token: before.lyric_token.as_deref(),
            pair_version: Some(&after.pair_version),
            overwrite_legacy: false,
            force_overwrite: true,
        };
        assert!(
            !batch_matching::commit_scoped(
                &db,
                TRACK,
                &after.session,
                stale_token,
                &metadata("自动标题"),
                &lyrics("42"),
                None,
            )
            .unwrap()
        );
        assert_manual_selection(&db, "手动标题", "77");

        rotate_account_session(&db);
        assert!(
            !batch_matching::commit_scoped(
                &db,
                TRACK,
                &after.session,
                guard(&after),
                &metadata("自动标题"),
                &lyrics("42"),
                None,
            )
            .unwrap()
        );
        assert_manual_selection(&db, "手动标题", "77");
    }

    #[test]
    fn stale_pair_version_validation_and_sql_failures_roll_back_manual_writes() {
        let db = database();
        let session = current_session(&db);
        let initial = snapshot(&db);
        batch_matching::save_manual_pair_scoped(
            &db,
            &session,
            TRACK,
            &initial.pair_version,
            metadata("手动标题"),
            &lyrics("77"),
        )
        .unwrap();
        let current = snapshot(&db);

        assert!(
            batch_matching::save_manual_pair_scoped(
                &db,
                &session,
                TRACK,
                "stale-version",
                metadata("不能写入"),
                &lyrics("88"),
            )
            .is_err()
        );
        assert_manual_selection(&db, "手动标题", "77");

        let mut invalid = lyrics("99");
        invalid.parsed_json = "[]".into();
        assert!(
            batch_matching::save_manual_pair_scoped(
                &db,
                &session,
                TRACK,
                &current.pair_version,
                metadata("不能写入"),
                &invalid,
            )
            .is_err()
        );
        assert_manual_selection(&db, "手动标题", "77");

        {
            let c = db.0.lock().unwrap();
            c.execute_batch(
                "CREATE TRIGGER fail_manual_lyrics BEFORE INSERT ON lyrics BEGIN SELECT RAISE(ABORT,'disk full'); END;",
            )
            .unwrap();
        }
        assert!(
            batch_matching::save_manual_pair_scoped(
                &db,
                &session,
                TRACK,
                &current.pair_version,
                metadata("半途失败"),
                &lyrics("100"),
            )
            .is_err()
        );
        assert_manual_selection(&db, "手动标题", "77");
    }

    #[test]
    fn changed_playlist_entry_and_write_errors_roll_back_without_partial_changes() {
        let db = database();
        let session = current_session(&db);
        let track = TrackInput {
            id: TRACK.into(),
            bvid: "BV1GJ411x7h7".into(),
            aid: None,
            cid: 1,
            page: 1,
            source_title: "原始视频标题".into(),
            source_title_context: None,
            title: "原始视频标题".into(),
            artist: None,
            album: None,
            cover_url: None,
            duration_seconds: 200,
            uploader_id: None,
            uploader_name: None,
        };
        {
            let c = db.0.lock().unwrap();
            PlaylistRepository::create(&c, "list", "歌单").unwrap();
            PlaylistRepository::add_track(&c, "list", TRACK).unwrap();
        }
        let result = run_scoped_write_tx(&db, &session, |tx| {
            LibraryRepository::update_metadata(tx, TRACK, &metadata("不应写入"))
                .map_err(CommandError::database)?;
            match PlaylistRepository::replace_video_in_transaction(
                tx,
                &db.1,
                "list",
                "missing",
                &track,
                None,
            )
            .map_err(CommandError::database)?
            {
                None => Ok(()),
                Some(_) => Err(CommandError::validation("歌单条目已变化，请重新打开歌曲操作")),
            }
        });
        assert!(result.is_err());
        {
            let c = db.0.lock().unwrap();
            let stored = LibraryRepository::get(&c, TRACK).unwrap().unwrap();
            assert_eq!(stored.title, "原始视频标题");
            assert!(
                LibraryRepository::metadata_overrides(&c, TRACK)
                    .unwrap()
                    .is_none()
            );
            let ids: Vec<String> = PlaylistRepository::tracks(&c, "list")
                .unwrap()
                .into_iter()
                .map(|item| item.id)
                .collect();
            assert_eq!(ids, vec![TRACK.to_owned()]);
        }
    }

    #[test]
    fn account_session_mismatch_inside_lock_rejects_without_mutating_database() {
        let db = database();
        let wrong = "wrong-session";
        let error = run_scoped_write_tx(&db, wrong, |tx| {
            LibraryRepository::update_metadata(tx, TRACK, &metadata("不能写入"))
                .map_err(CommandError::database)
        })
        .unwrap_err();
        assert_eq!(error.message, "ACCOUNT_SESSION_EXPIRED");

        assert!(
            run_scoped_write_tx_if_session(&db, wrong, |tx| {
                LibraryRepository::update_metadata(tx, TRACK, &metadata("不能写入"))
                    .map_err(CommandError::database)
            })
            .unwrap()
            .is_none()
        );

        let c = db.0.lock().unwrap();
        let stored = LibraryRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(stored.title, "原始视频标题");
        assert!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .is_none()
        );
        assert!(LyricsRepository::get(&c, TRACK).unwrap().is_none());
    }

    #[test]
    fn source_hydration_preserves_manual_title_override_and_schema_version() {
        let db = database();
        let session = current_session(&db);
        let version = |c: &Connection| {
            (
                c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                c.query_row(
                    "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap(),
            )
        };
        let before = {
            let c = db.0.lock().unwrap();
            version(&c)
        };
        assert_eq!(before, (21, 21));
        run_scoped_write_tx(&db, &session, |tx| {
            LibraryRepository::update_metadata(tx, TRACK, &metadata("我的名称"))
                .map_err(CommandError::database)
        })
        .unwrap();
        let video = VideoParts {
            access: None,
            play_count: Some(100),
            comment_count: None,
            published_at: Some(1),
            bvid: "BV1GJ411x7h7".into(),
            aid: 1,
            title: "更新后的原视频标题".into(),
            cover_url: "https://example.com/new.jpg".into(),
            uploader_id: 1,
            uploader_name: "音乐".into(),
            season: None,
            parts: vec![VideoPart {
                cid: 1,
                page: 1,
                title: "第一集".into(),
                duration_seconds: 200,
                cover_url: "https://example.com/new.jpg".into(),
                first_frame_url: String::new(),
            }],
        };
        {
            let c = db.0.lock().unwrap();
            crate::sync::cache_source_titles(&c, &video).unwrap();
            let stored = LibraryRepository::get(&c, TRACK).unwrap().unwrap();
            assert_eq!(stored.title, "我的名称");
            assert!(stored.title_overridden);
            assert_eq!(stored.source_display_title, "更新后的原视频标题");
            assert_eq!(
                LibraryRepository::metadata_overrides(&c, TRACK)
                    .unwrap()
                    .unwrap()
                    .source,
                MetadataOverrideSource::Manual
            );
            assert_eq!(version(&c), before);
        }
    }
}
