//! Minimal startup recovery state and non-destructive database open wrapper.
//!
//! When opening the user's SQLite profile fails on startup, BiliMusic MUST NOT
//! automatically delete, truncate, or overwrite the database file. Instead, it
//! records a sanitized `StartupBootStatus` and falls back to an in-memory
//! placeholder database so the frontend recovery shell, `plugin-safe-mode`
//! controls, and local diagnostics export remain reachable without plugins or
//! network connectivity.

use super::database::Database;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StartupBootStatus {
    pub recovery_required: bool,
    pub database_ok: bool,
    pub restart_required: bool,
    pub database_deleted: bool,
    pub safe_mode: bool,
    pub stage: Option<String>,
    pub code: Option<String>,
    pub detail: Option<String>,
    pub preserved_database_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct StartupRetryResult {
    pub recovered: bool,
    pub restart_required: bool,
    pub status: StartupBootStatus,
}

pub struct StartupRecoveryState {
    data_dir: PathBuf,
    status: Mutex<StartupBootStatus>,
    optional_services_skipped: AtomicBool,
    using_fallback_connection: AtomicBool,
    retry_lock: Mutex<()>,
}

impl StartupRecoveryState {
    pub fn new(data_dir: PathBuf, status: StartupBootStatus) -> Self {
        let optional_services_skipped = status.recovery_required;
        let using_fallback_connection = !status.database_ok;
        Self {
            data_dir,
            status: Mutex::new(status),
            optional_services_skipped: AtomicBool::new(optional_services_skipped),
            using_fallback_connection: AtomicBool::new(using_fallback_connection),
            retry_lock: Mutex::new(()),
        }
    }

    pub fn optional_services_skipped(&self) -> bool {
        self.optional_services_skipped.load(Ordering::Acquire)
    }

    pub fn using_fallback_connection(&self) -> bool {
        self.using_fallback_connection.load(Ordering::Acquire)
    }

    fn decorate_status(&self, status: &mut StartupBootStatus) {
        status.safe_mode = safe_mode_enabled(&self.data_dir);
        let skipped = self.optional_services_skipped();
        status.restart_required = skipped;
        if skipped {
            status.recovery_required = true;
        }
    }

    pub fn status(&self) -> StartupBootStatus {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        self.decorate_status(&mut current);
        current
    }

    pub fn update_status(&self, status: StartupBootStatus) -> StartupBootStatus {
        let mut next = status;
        self.decorate_status(&mut next);
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *current = next.clone();
        next
    }

    /// Retries opening the on-disk database only while the active connection is
    /// still the in-memory recovery fallback. A healthy process or a process
    /// that already installed the repaired connection returns its current
    /// status without calling `Database::open_at` again.
    pub fn retry_database_open(&self, target: &Database) -> Result<StartupRetryResult, String> {
        let _serialized = self
            .retry_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !self.using_fallback_connection() {
            let status = self.status();
            let recovered = status.database_ok;
            return Ok(StartupRetryResult {
                recovered,
                restart_required: recovered && status.restart_required,
                status,
            });
        }
        let outcome = retry_database_open(&self.data_dir, self.optional_services_skipped())
            .map_err(|error| error.to_string())?;
        let mut result = outcome.result;
        if let Some(opened) = outcome.database {
            install_opened_database(target, opened)?;
            self.using_fallback_connection
                .store(false, Ordering::Release);
        }
        result.status = self.update_status(result.status);
        Ok(result)
    }
}

pub struct StartupRetryOutcome {
    pub database: Option<Database>,
    pub result: StartupRetryResult,
}

pub fn retry_database_open(
    data_dir: &Path,
    optional_services_skipped: bool,
) -> Result<StartupRetryOutcome, Box<dyn std::error::Error>> {
    let (database, mut status) = open_database_with_recovery(data_dir.to_path_buf())?;
    if status.database_ok {
        status.restart_required = optional_services_skipped;
        if optional_services_skipped {
            status.recovery_required = true;
        }
        Ok(StartupRetryOutcome {
            database: Some(database),
            result: StartupRetryResult {
                recovered: true,
                restart_required: optional_services_skipped,
                status,
            },
        })
    } else {
        status.restart_required = optional_services_skipped;
        Ok(StartupRetryOutcome {
            database: None,
            result: StartupRetryResult {
                recovered: false,
                restart_required: false,
                status,
            },
        })
    }
}

pub fn install_opened_database(target: &Database, opened: Database) -> Result<(), String> {
    let connection = opened
        .0
        .into_inner()
        .map_err(|_| "数据库连接不可用".to_owned())?;
    let mut slot = target.0.lock().map_err(|_| "数据库正忙".to_owned())?;
    *slot = connection;
    Ok(())
}

pub fn safe_mode_marker_path(data_dir: &Path) -> PathBuf {
    data_dir.join("plugin-safe-mode")
}

pub fn safe_mode_enabled(data_dir: &Path) -> bool {
    safe_mode_marker_path(data_dir)
        .try_exists()
        .unwrap_or(false)
}

fn sanitize_detail(error: &dyn std::fmt::Display) -> String {
    let raw = error.to_string();
    let trimmed = raw.trim();
    if trimmed.len() > 240 {
        format!("{}...", trimmed.chars().take(240).collect::<String>())
    } else {
        trimmed.to_owned()
    }
}

pub fn open_database_with_recovery(
    data_dir: PathBuf,
) -> Result<(Database, StartupBootStatus), Box<dyn std::error::Error>> {
    let safe_mode = safe_mode_enabled(&data_dir);
    let expected_path = Database::active_database_path(&data_dir);
    match Database::open_at(data_dir.clone()) {
        Ok(database) => Ok((
            database,
            StartupBootStatus {
                recovery_required: false,
                database_ok: true,
                restart_required: false,
                database_deleted: false,
                safe_mode,
                stage: None,
                code: None,
                detail: None,
                preserved_database_path: Some(expected_path.to_string_lossy().into_owned()),
            },
        )),
        Err(error) => {
            let fallback = Database::recovery_fallback(data_dir)?;
            Ok((
                fallback,
                StartupBootStatus {
                    recovery_required: true,
                    database_ok: false,
                    restart_required: false,
                    database_deleted: false,
                    safe_mode,
                    stage: Some("database".into()),
                    code: Some("database_open_failed".into()),
                    detail: Some(sanitize_detail(&error)),
                    preserved_database_path: Some(expected_path.to_string_lossy().into_owned()),
                },
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "bilimusic-r15-recovery-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn corrupt_database_enters_recovery_without_deleting_or_modifying_file() {
        let dir = temp_dir("corrupt-db");
        let db_path = dir.join("resonance.sqlite3");
        let original = b"not-a-valid-sqlite-database-header-keep-intact".to_vec();
        std::fs::write(&db_path, &original).unwrap();

        let (_db, status) = open_database_with_recovery(dir.clone()).unwrap();
        assert!(status.recovery_required);
        assert!(!status.database_ok);
        assert!(!status.database_deleted);
        assert_eq!(status.stage.as_deref(), Some("database"));
        assert_eq!(status.code.as_deref(), Some("database_open_failed"));
        assert_eq!(
            status.preserved_database_path.as_deref(),
            Some(db_path.to_string_lossy().as_ref())
        );
        // Original user database file MUST remain byte-for-byte untouched!
        assert_eq!(std::fs::read(&db_path).unwrap(), original);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn healthy_database_boots_normally_and_reports_safe_mode_marker() {
        let dir = temp_dir("healthy-db");
        std::fs::write(safe_mode_marker_path(&dir), "1").unwrap();

        let (_db, status) = open_database_with_recovery(dir.clone()).unwrap();
        assert!(!status.recovery_required);
        assert!(status.database_ok);
        assert!(!status.database_deleted);
        assert!(status.safe_mode);
        assert!(status.stage.is_none());
        assert!(status.code.is_none());

        drop(_db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn retry_reopens_corrupt_database_untouched_then_recovers_after_repair() {
        let dir = temp_dir("retry-db");
        let db_path = dir.join("resonance.sqlite3");
        let original = b"corrupt-sqlite-content-must-stay-byte-identical".to_vec();
        std::fs::write(&db_path, &original).unwrap();

        let first = retry_database_open(&dir, true).unwrap();
        assert!(!first.result.recovered);
        assert!(!first.result.restart_required);
        assert!(!first.result.status.database_ok);
        assert!(first.result.status.recovery_required);
        assert!(first.database.is_none());
        assert_eq!(std::fs::read(&db_path).unwrap(), original);

        std::fs::remove_file(&db_path).unwrap();
        drop(Database::open_at(dir.clone()).unwrap());

        let second = retry_database_open(&dir, true).unwrap();
        assert!(second.result.recovered);
        assert!(second.result.restart_required);
        assert!(second.result.status.database_ok);
        assert!(second.result.status.recovery_required);
        assert!(second.result.status.restart_required);
        assert!(second.database.is_some());

        let third = retry_database_open(&dir, false).unwrap();
        assert!(third.result.recovered);
        assert!(!third.result.restart_required);
        assert!(third.result.status.database_ok);
        assert!(!third.result.status.recovery_required);
        assert!(!third.result.status.restart_required);

        drop(first);
        drop(second);
        drop(third);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn insert_interrupted_downloads_and_marker(db: &Database) {
        let conn = db.0.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('s','bilibili','BV1',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES ('t','s','song');
             INSERT INTO downloads(id,track_id,target_path,status) VALUES ('q','t','/tmp/q','queued'),('d','t','/tmp/d','downloading');
             CREATE TEMP TABLE r15_marker(token TEXT NOT NULL);
             INSERT INTO r15_marker VALUES ('original');",
        )
        .unwrap();
    }

    fn connection_marker(db: &Database) -> Option<String> {
        let conn = db.0.lock().unwrap();
        conn.query_row("SELECT token FROM r15_marker", [], |row| row.get(0))
            .ok()
    }

    fn download_statuses(db: &Database) -> String {
        let conn = db.0.lock().unwrap();
        conn.query_row(
            "SELECT group_concat(status, ',') FROM (SELECT status FROM downloads ORDER BY id)",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn corrupt_database_retry_failure_keeps_recovery_and_original_bytes() {
        let dir = temp_dir("state-failure");
        let db_path = dir.join("resonance.sqlite3");
        let original = b"corrupt-sqlite-content-must-stay-byte-identical".to_vec();
        std::fs::write(&db_path, &original).unwrap();

        let (db, status) = open_database_with_recovery(dir.clone()).unwrap();
        let state = StartupRecoveryState::new(dir.clone(), status);
        assert!(state.optional_services_skipped());
        assert!(state.using_fallback_connection());

        let result = state.retry_database_open(&db).unwrap();
        assert!(!result.recovered);
        assert!(!result.restart_required);
        assert!(!result.status.database_ok);
        assert!(result.status.recovery_required);
        assert!(result.status.restart_required);
        assert_eq!(std::fs::read(&db_path).unwrap(), original);
        assert!(db_path.exists());
        assert!(state.using_fallback_connection());
        let current = state.status();
        assert!(!current.database_ok);
        assert!(current.recovery_required);
        assert!(current.restart_required);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn repaired_database_install_keeps_recovery_required_and_repeat_retry_reuses_connection() {
        let dir = temp_dir("state-recover");
        let db_path = dir.join("resonance.sqlite3");
        std::fs::write(&db_path, b"corrupt-sqlite-bytes").unwrap();

        let (db, status) = open_database_with_recovery(dir.clone()).unwrap();
        let state = StartupRecoveryState::new(dir.clone(), status);
        let failed = state.retry_database_open(&db).unwrap();
        assert!(!failed.recovered);
        assert_eq!(std::fs::read(&db_path).unwrap(), b"corrupt-sqlite-bytes");

        std::fs::remove_file(&db_path).unwrap();
        drop(Database::open_at(dir.clone()).unwrap());

        let recovered = state.retry_database_open(&db).unwrap();
        assert!(recovered.recovered);
        assert!(recovered.restart_required);
        assert!(recovered.status.database_ok);
        assert!(recovered.status.recovery_required);
        assert!(recovered.status.restart_required);
        assert!(!state.using_fallback_connection());
        assert!(state.optional_services_skipped());
        let public = state.status();
        assert!(public.database_ok);
        assert!(public.recovery_required);
        assert!(public.restart_required);

        insert_interrupted_downloads_and_marker(&db);
        let repeated = state.retry_database_open(&db).unwrap();
        assert!(repeated.recovered);
        assert!(repeated.restart_required);
        assert!(repeated.status.database_ok);
        assert!(repeated.status.recovery_required);
        assert!(repeated.status.restart_required);
        assert_eq!(connection_marker(&db).as_deref(), Some("original"));
        assert_eq!(download_statuses(&db), "downloading,queued");
        let queried = state.status();
        assert_eq!(queried, repeated.status);
        let queried_again = state.status();
        assert_eq!(queried_again, repeated.status);

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn complete_healthy_startup_clears_restart_requirement() {
        let dir = temp_dir("state-healthy-rebuild");
        let (db, status) = open_database_with_recovery(dir.clone()).unwrap();
        let state = StartupRecoveryState::new(dir.clone(), status);
        assert!(!state.optional_services_skipped());
        assert!(!state.using_fallback_connection());

        let result = state.retry_database_open(&db).unwrap();
        assert!(result.recovered);
        assert!(!result.restart_required);
        assert!(result.status.database_ok);
        assert!(!result.status.recovery_required);
        assert!(!result.status.restart_required);
        assert_eq!(state.status(), result.status);
        assert!(!state.optional_services_skipped());

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn healthy_database_retry_keeps_connection_and_interrupted_downloads() {
        let dir = temp_dir("healthy-no-reopen");
        let (db, status) = open_database_with_recovery(dir.clone()).unwrap();
        assert!(status.database_ok);
        assert!(!status.recovery_required);
        insert_interrupted_downloads_and_marker(&db);
        let state = StartupRecoveryState::new(dir.clone(), status);
        assert!(!state.using_fallback_connection());

        for _ in 0..2 {
            let result = state.retry_database_open(&db).unwrap();
            assert!(result.recovered);
            assert!(!result.restart_required);
            assert!(result.status.database_ok);
            assert!(!result.status.recovery_required);
            assert!(!result.status.restart_required);
            assert_eq!(connection_marker(&db).as_deref(), Some("original"));
            assert_eq!(download_statuses(&db), "downloading,queued");
            assert!(!state.using_fallback_connection());
        }

        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovery_state_keeps_optional_services_skipped_after_database_repair() {
        let dir = temp_dir("recovery-state");
        let db_path = dir.join("resonance.sqlite3");
        std::fs::write(&db_path, b"corrupt").unwrap();
        let (_, status) = open_database_with_recovery(dir.clone()).unwrap();
        let state = StartupRecoveryState::new(dir.clone(), status);
        assert!(state.optional_services_skipped());
        assert!(state.using_fallback_connection());
        assert!(state.status().recovery_required);
        assert!(state.status().restart_required);

        let recovered = StartupBootStatus {
            recovery_required: false,
            database_ok: true,
            restart_required: false,
            database_deleted: false,
            safe_mode: false,
            stage: None,
            code: None,
            detail: None,
            preserved_database_path: Some(db_path.to_string_lossy().into_owned()),
        };
        let updated = state.update_status(recovered);
        assert!(updated.database_ok);
        assert!(updated.recovery_required);
        assert!(updated.restart_required);
        // The current process still skipped optional services, so the next
        // public status query and boot-mode decision must stay in recovery.
        assert!(state.optional_services_skipped());
        let queried = state.status();
        assert!(queried.database_ok);
        assert!(queried.recovery_required);
        assert!(queried.restart_required);

        let healthy_dir = temp_dir("recovery-state-healthy");
        let (_, healthy_status) = open_database_with_recovery(healthy_dir.clone()).unwrap();
        let healthy_state = StartupRecoveryState::new(healthy_dir.clone(), healthy_status);
        assert!(!healthy_state.optional_services_skipped());
        assert!(!healthy_state.using_fallback_connection());
        assert!(!healthy_state.status().recovery_required);
        assert!(!healthy_state.status().restart_required);

        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(healthy_dir).unwrap();
    }
}
