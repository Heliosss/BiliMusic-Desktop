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
}

impl StartupRecoveryState {
    pub fn new(data_dir: PathBuf, status: StartupBootStatus) -> Self {
        let optional_services_skipped = status.recovery_required;
        Self {
            data_dir,
            status: Mutex::new(status),
            optional_services_skipped: AtomicBool::new(optional_services_skipped),
        }
    }

    pub fn optional_services_skipped(&self) -> bool {
        self.optional_services_skipped.load(Ordering::Acquire)
    }

    pub fn status(&self) -> StartupBootStatus {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        current.safe_mode = safe_mode_enabled(&self.data_dir);
        current
    }

    pub fn update_status(&self, status: StartupBootStatus) -> StartupBootStatus {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut next = status;
        next.safe_mode = safe_mode_enabled(&self.data_dir);
        *current = next.clone();
        next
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
    let (database, status) = open_database_with_recovery(data_dir.to_path_buf())?;
    if status.database_ok && !status.recovery_required {
        Ok(StartupRetryOutcome {
            database: Some(database),
            result: StartupRetryResult {
                recovered: true,
                restart_required: optional_services_skipped,
                status,
            },
        })
    } else {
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
        assert!(!second.result.status.recovery_required);
        assert!(second.database.is_some());

        let third = retry_database_open(&dir, false).unwrap();
        assert!(third.result.recovered);
        assert!(!third.result.restart_required);
        assert!(third.result.status.database_ok);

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
        assert!(state.status().recovery_required);

        let recovered = StartupBootStatus {
            recovery_required: false,
            database_ok: true,
            database_deleted: false,
            safe_mode: false,
            stage: None,
            code: None,
            detail: None,
            preserved_database_path: Some(db_path.to_string_lossy().into_owned()),
        };
        let updated = state.update_status(recovered);
        assert!(updated.database_ok);
        assert!(!updated.recovery_required);
        // The current process still skipped optional services, so restart guidance stays required.
        assert!(state.optional_services_skipped());

        let healthy_dir = temp_dir("recovery-state-healthy");
        let (_, healthy_status) = open_database_with_recovery(healthy_dir.clone()).unwrap();
        let healthy_state = StartupRecoveryState::new(healthy_dir.clone(), healthy_status);
        assert!(!healthy_state.optional_services_skipped());

        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(healthy_dir).unwrap();
    }
}
