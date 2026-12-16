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
}
