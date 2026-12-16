use rusqlite::Connection;

// The enclosing query binds `t` to the exact track. A followed creator alone does
// not retain every upload. Only its exact saved collection checkpoint does.
pub(crate) const SAVED_TRACK_REFERENCE: &str = "(
    EXISTS(SELECT 1 FROM favorites WHERE track_id=t.id)
    OR EXISTS(SELECT 1 FROM playlist_items WHERE track_id=t.id)
    OR EXISTS(
        SELECT 1 FROM source_items s WHERE s.id=t.source_item_id AND s.provider='bilibili' AND (
            EXISTS(SELECT 1 FROM collections WHERE bvid=s.bvid)
            OR EXISTS(SELECT 1 FROM collection_progress p JOIN collections col
                ON col.bvid=p.reference OR col.bvid=p.creator_ref
                WHERE p.bvid=s.bvid AND p.cid=s.cid)
            OR EXISTS(SELECT 1 FROM source_title_cache st JOIN collections col
                ON col.bvid='season:'||json_extract(st.season_json,'$.uploaderId')||':'||json_extract(st.season_json,'$.id')
                WHERE st.track_id=t.id)
            OR EXISTS(SELECT 1 FROM linked_bili_folders f, json_each(f.videos_json) v
                WHERE json_extract(v.value,'$.bvid')=s.bvid)
        ))
)";

pub(crate) const LOCAL_TRACK_REFERENCE: &str = "(
    EXISTS(SELECT 1 FROM local_audio WHERE track_id=t.id)
    OR EXISTS(SELECT 1 FROM downloads WHERE track_id=t.id)
)";

/// Drop local song edits only for tracks that just lost a library reference.
/// Call within the same transaction as the removal, after installing any replacements.
pub fn collect_unreferenced(c: &Connection, ids: &[String]) -> rusqlite::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut referenced = c.prepare_cached(&format!(
        "SELECT EXISTS(SELECT 1 FROM tracks t WHERE t.id=?1 AND (
            EXISTS(SELECT 1 FROM play_history WHERE track_id=t.id)
            OR {SAVED_TRACK_REFERENCE} OR {LOCAL_TRACK_REFERENCE}))"
    ))?;
    let mut metadata = c.prepare("DELETE FROM metadata_overrides WHERE track_id=?1")?;
    let mut lyrics = c.prepare("DELETE FROM lyrics WHERE track_id=?1")?;
    let mut positions = c.prepare("DELETE FROM playback_positions WHERE track_id=?1")?;
    let mut songs = c.prepare(
        "DELETE FROM chapter_songs WHERE (bvid,cid)=(
             SELECT s.bvid,s.cid FROM tracks t JOIN source_items s ON s.id=t.source_item_id
             WHERE t.id=?1 AND s.provider='bilibili')",
    )?;
    let mut chapters = c.prepare(
        "DELETE FROM saved_chapters WHERE (bvid,cid)=(
             SELECT s.bvid,s.cid FROM tracks t JOIN source_items s ON s.id=t.source_item_id
             WHERE t.id=?1 AND s.provider='bilibili')",
    )?;
    for id in ids.iter().collect::<std::collections::BTreeSet<_>>() {
        if !referenced.query_row([id], |row| row.get::<_, bool>(0))? {
            metadata.execute([id])?;
            lyrics.execute([id])?;
            positions.execute([id])?;
            chapters.execute([id])?;
            songs.execute([id])?;
        }
    }
    Ok(())
}

pub fn trim_recent(c: &Connection) -> rusqlite::Result<Vec<String>> {
    let candidates = track_ids(
        c,
        "DELETE FROM play_history WHERE track_id IN (
             SELECT track_id FROM play_history GROUP BY track_id
             ORDER BY MAX(played_at) DESC,MAX(id) DESC LIMIT -1 OFFSET 200)
         RETURNING track_id",
        [],
    )?;
    let count: i64 = c.query_row("SELECT COUNT(*) FROM play_history", [], |row| row.get(0))?;
    if count > 1000 {
        // Keep one recent row per song even if repeat plays fill the event limit.
        c.execute(
            "DELETE FROM play_history WHERE id IN (
                 SELECT id FROM (
                     SELECT id,played_at,ROW_NUMBER() OVER (
                         PARTITION BY track_id ORDER BY played_at DESC,id DESC) AS recency
                     FROM play_history)
                 ORDER BY (recency=1) DESC,played_at DESC,id DESC LIMIT -1 OFFSET 1000)",
            [],
        )?;
    }
    Ok(candidates)
}

/// Natural recent-history eviction. Removes rows beyond the recent limits and
/// releases personalization that lost its last reference. This is a local view
/// bound, never an explicit history deletion or a sync tombstone.
pub fn evict_recent_history(c: &Connection) -> rusqlite::Result<Vec<String>> {
    let candidates = trim_recent(c)?;
    collect_unreferenced(c, &candidates)?;
    Ok(candidates)
}

pub fn playlist_candidates(c: &Connection, id: &str) -> rusqlite::Result<Vec<String>> {
    track_ids(
        c,
        "SELECT track_id FROM playlist_items WHERE playlist_id=?1",
        [id],
    )
}

pub fn linked_folder_candidates(c: &Connection, id: i64) -> rusqlite::Result<Vec<String>> {
    track_ids(
        c,
        "SELECT DISTINCT t.id FROM linked_bili_folders f, json_each(f.videos_json) v
         JOIN source_items s ON s.bvid=json_extract(v.value,'$.bvid') AND s.provider='bilibili'
         JOIN tracks t ON t.source_item_id=s.id WHERE f.folder_id=?1",
        [id],
    )
}

pub fn collection_candidates(c: &Connection, id: &str) -> rusqlite::Result<Vec<String>> {
    track_ids(
        c,
        "SELECT t.id FROM tracks t JOIN source_items s ON s.id=t.source_item_id
         WHERE s.provider='bilibili' AND (s.bvid=?1
            OR EXISTS(SELECT 1 FROM collection_progress p WHERE p.bvid=s.bvid AND p.cid=s.cid
                AND (?1=p.reference OR ?1=p.creator_ref))
            OR EXISTS(SELECT 1 FROM source_title_cache st WHERE st.track_id=t.id
                AND ?1='season:'||json_extract(st.season_json,'$.uploaderId')||':'||json_extract(st.season_json,'$.id')))",
        [id],
    )
}

pub fn track_ids(
    c: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<String>> {
    c.prepare(sql)?
        .query_map(params, |row| row.get(0))?
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn database() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES
                ('old','bilibili','BVold',1), ('new','bilibili','BVnew',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES
                ('old','old','Old'), ('new','new','New');",
        )
        .unwrap();
        c
    }

    #[test]
    fn removing_the_last_reference_keeps_the_base_track_and_listening_totals() {
        let c = database();
        c.execute_batch(
            "INSERT INTO metadata_overrides(track_id,title) VALUES ('old','Edit'), ('new','Unrelated edit');
             INSERT INTO lyrics(track_id,provider,raw_text,parsed_json) VALUES('old','netease','Words','[]');
             INSERT INTO saved_chapters VALUES ('BVold',1,'{}'), ('BVold',2,'{}');
             INSERT INTO playback_positions VALUES ('old',36,10);
             INSERT INTO listening_totals VALUES ('old',12);
             INSERT INTO downloads(id,track_id,target_path,status) VALUES ('download','old','song.m4a','completed');
             INSERT INTO linked_bili_folders VALUES (42,1,'Folder','[{\"bvid\":\"BVold\"}]',0);
             INSERT INTO collections(bvid) VALUES ('season:30:4');
             INSERT INTO source_title_cache(track_id,video_title,part_title,part_count,season_json)
                VALUES ('old','Title','Part',1,'{\"uploaderId\":30,\"id\":4}');",
        ).unwrap();
        let candidates = linked_folder_candidates(&c, 42).unwrap();
        assert_eq!(candidates, ["old"]);
        assert_eq!(
            collection_candidates(&c, "season:30:4").unwrap(),
            candidates
        );
        let count = |sql| c.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        for removed in [
            "DELETE FROM downloads",
            "DELETE FROM linked_bili_folders",
            "DELETE FROM collections",
        ] {
            collect_unreferenced(&c, &candidates).unwrap();
            assert_eq!(count("SELECT COUNT(*) FROM metadata_overrides"), 2);
            assert_eq!(count("SELECT COUNT(*) FROM saved_chapters"), 2);
            c.execute(removed, []).unwrap();
        }
        collect_unreferenced(&c, &candidates).unwrap();
        assert_eq!(
            count("SELECT COUNT(*) FROM metadata_overrides WHERE track_id='old'"),
            0
        );
        assert_eq!(count("SELECT COUNT(*) FROM lyrics"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM playback_positions"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM saved_chapters WHERE cid=2"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM saved_chapters"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM tracks"), 2);
        assert_eq!(count("SELECT COUNT(*) FROM listening_totals"), 1);
        assert_eq!(
            count("SELECT COUNT(*) FROM metadata_overrides WHERE track_id='new'"),
            1
        );
    }

    #[test]
    fn natural_eviction_keeps_personalization_for_referenced_tracks_without_sync_tombstones() {
        use super::super::library::{LibraryRepository, TrackInput};
        let mut c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-r13-evict-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let download_file = directory.join("song.m4a");
        std::fs::write(&download_file, b"user audio").unwrap();
        let download_path = download_file.to_string_lossy().into_owned();

        for cid in 1..=202 {
            let id = format!("bilibili:BVbig{cid}:{cid}");
            let bvid = format!("BVbig{cid}");
            c.execute(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili',?2,?3)",
                params![id, bvid, cid],
            )
            .unwrap();
            c.execute(
                "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Track')",
                [&id],
            )
            .unwrap();
            c.execute(
                "INSERT INTO play_history(track_id,played_at) VALUES(?1,?2)",
                params![id, format!("2000-01-01 00:{:02}:{:02}", cid / 60, cid % 60)],
            )
            .unwrap();
            if cid <= 3 {
                c.execute(
                    "INSERT INTO metadata_overrides(track_id,title) VALUES(?1,'Edit')",
                    [&id],
                )
                .unwrap();
                c.execute(
                    "INSERT INTO lyrics(track_id,provider,raw_text,parsed_json) VALUES(?1,'netease','Words','[]')",
                    [&id],
                )
                .unwrap();
                c.execute(
                    "INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES(?1,30,100)",
                    [&id],
                )
                .unwrap();
                c.execute(
                    "INSERT INTO saved_chapters(bvid,cid,register_json) VALUES(?1,?2,'{}')",
                    params![bvid, cid],
                )
                .unwrap();
                c.execute(
                    "INSERT INTO chapter_songs(bvid,cid,register_json) VALUES(?1,?2,'{}')",
                    params![bvid, cid],
                )
                .unwrap();
                c.execute("INSERT INTO listening_totals VALUES(?1,12)", [&id])
                    .unwrap();
            }
        }
        let playlist_id = "bilibili:BVbig1:1";
        let unreferenced_id = "bilibili:BVbig2:2";
        let downloaded_id = "bilibili:BVbig3:3";
        c.execute_batch(&format!(
            "INSERT INTO playlists(id,name) VALUES('pl','Playlist');
             INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('pl','{playlist_id}',0);"
        ))
        .unwrap();
        c.execute(
            "INSERT INTO downloads(id,track_id,target_path,status)
             VALUES('download',?1,?2,'completed')",
            params![downloaded_id, download_path],
        )
        .unwrap();

        let added = TrackInput {
            id: "bilibili:BVbig203:203".into(),
            bvid: "BVbig203".into(),
            aid: Some(1),
            cid: 203,
            page: 1,
            source_title: "Source".into(),
            source_title_context: None,
            title: "Added".into(),
            artist: None,
            album: None,
            cover_url: None,
            duration_seconds: 120,
            uploader_id: None,
            uploader_name: None,
        };
        LibraryRepository::record_play(&mut c, &added).unwrap();

        let count = |sql: &str| c.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT COUNT(*) FROM play_history"), 200);
        assert_eq!(
            count("SELECT COUNT(DISTINCT track_id) FROM play_history"),
            200
        );
        for id in [playlist_id, unreferenced_id, downloaded_id] {
            assert_eq!(
                count(&format!(
                    "SELECT COUNT(*) FROM play_history WHERE track_id='{id}'"
                )),
                0
            );
        }
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM metadata_overrides WHERE track_id='{playlist_id}'"
            )),
            1
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM lyrics WHERE track_id='{playlist_id}'"
            )),
            1
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM playback_positions WHERE track_id='{playlist_id}'"
            )),
            1
        );
        assert_eq!(
            count("SELECT COUNT(*) FROM saved_chapters WHERE bvid='BVbig1'"),
            1
        );
        assert_eq!(
            count("SELECT COUNT(*) FROM chapter_songs WHERE bvid='BVbig1'"),
            1
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM metadata_overrides WHERE track_id='{unreferenced_id}'"
            )),
            0
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM lyrics WHERE track_id='{unreferenced_id}'"
            )),
            0
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM playback_positions WHERE track_id='{unreferenced_id}'"
            )),
            0
        );
        assert_eq!(
            count("SELECT COUNT(*) FROM saved_chapters WHERE bvid='BVbig2'"),
            0
        );
        assert_eq!(
            count("SELECT COUNT(*) FROM chapter_songs WHERE bvid='BVbig2'"),
            0
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM metadata_overrides WHERE track_id='{downloaded_id}'"
            )),
            1
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM lyrics WHERE track_id='{downloaded_id}'"
            )),
            1
        );
        assert_eq!(
            count(&format!(
                "SELECT COUNT(*) FROM playback_positions WHERE track_id='{downloaded_id}'"
            )),
            1
        );
        assert_eq!(count("SELECT COUNT(*) FROM downloads"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM tracks"), 203);
        assert_eq!(count("SELECT COUNT(*) FROM listening_totals"), 3);
        assert_eq!(
            count("SELECT COUNT(*) FROM sync_info WHERE key LIKE 'history-delete:%'"),
            0
        );
        assert_eq!(count("SELECT COUNT(*) FROM sync_v2_outbox"), 0);
        assert_eq!(
            std::fs::read(&download_file).unwrap(),
            b"user audio".to_vec()
        );
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn repeated_plays_do_not_evict_distinct_tracks_before_the_recent_limit() {
        let c = database();
        c.execute_batch(
            "INSERT INTO play_history(track_id,played_at) VALUES ('old','2000-01-01');
             WITH RECURSIVE plays(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM plays WHERE i<1000)
             INSERT INTO play_history(track_id,played_at) SELECT 'new','2026-01-01' FROM plays;",
        )
        .unwrap();
        assert!(trim_recent(&c).unwrap().is_empty());
        assert_eq!(
            c.query_row("SELECT COUNT(*) FROM play_history", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            1000
        );
        assert_eq!(
            c.query_row(
                "SELECT COUNT(DISTINCT track_id) FROM play_history",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            2
        );
    }
}
