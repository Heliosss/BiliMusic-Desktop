//! MCP 调用审计（MCP-06b）。
//!
//! Every policy decision is recorded locally: tool, owner, risk, decision,
//! optional JSON-RPC error code and duration. Arguments and results are never
//! stored, so the log can be exported without user content (D-35 keeps the
//! same 7-day/1,000-entry retention for Blob). Entries live in memory until
//! the tool management UI (MCP-10) reads or clears them.

use super::registry::ToolRisk;
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub(crate) const AUDIT_RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub(crate) const AUDIT_CAPACITY: usize = 1_000;

/// What the host decided for one call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AuditDecision {
    Allowed,
    PermissionDenied,
    ConfirmationDenied,
    ConfirmationTimeout,
    /// The user approved a registration that changed before execution.
    StaleRegistration,
    Cancelled,
}

/// One redacted call record.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuditEntry {
    /// Unix milliseconds; filled by [`AuditLog::record`].
    pub(crate) at_ms: u64,
    pub(crate) tool: String,
    /// `builtin` or the plugin id.
    pub(crate) owner: String,
    pub(crate) risk: ToolRisk,
    pub(crate) decision: AuditDecision,
    /// JSON-RPC error code when execution failed after the policy allowed it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<i32>,
    pub(crate) duration_ms: u64,
}

pub(crate) struct AuditLog {
    retention: Duration,
    capacity: usize,
    entries: Mutex<VecDeque<AuditEntry>>,
}

impl AuditLog {
    pub(crate) fn new() -> Self {
        Self::with_limits(AUDIT_RETENTION, AUDIT_CAPACITY)
    }

    pub(crate) fn with_limits(retention: Duration, capacity: usize) -> Self {
        Self {
            retention,
            capacity,
            entries: Mutex::new(VecDeque::new()),
        }
    }

    pub(crate) fn record(&self, entry: AuditEntry) {
        self.record_at(entry, SystemTime::now());
    }

    fn record_at(&self, mut entry: AuditEntry, now: SystemTime) {
        let now_ms = unix_millis(now);
        entry.at_ms = now_ms;
        let mut entries = lock(&self.entries);
        entries.push_back(entry);
        let cutoff = now_ms.saturating_sub(self.retention.as_millis() as u64);
        while entries.front().is_some_and(|entry| entry.at_ms < cutoff) {
            entries.pop_front();
        }
        while entries.len() > self.capacity {
            entries.pop_front();
        }
    }

    /// Oldest first, as shown by the tool management UI.
    pub(crate) fn entries(&self) -> Vec<AuditEntry> {
        lock(&self.entries).iter().cloned().collect()
    }

    pub(crate) fn clear(&self) {
        lock(&self.entries).clear();
    }
}

impl Default for AuditLog {
    fn default() -> Self {
        Self::new()
    }
}

fn unix_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(tool: &str) -> AuditEntry {
        AuditEntry {
            at_ms: 0,
            tool: tool.to_owned(),
            owner: "builtin".to_owned(),
            risk: ToolRisk::Read,
            decision: AuditDecision::Allowed,
            error: None,
            duration_ms: 1,
        }
    }

    #[test]
    fn entries_prune_by_age_and_capacity() {
        let log = AuditLog::with_limits(Duration::from_secs(60), 2);
        let now = SystemTime::now();
        log.record_at(entry("bm.old"), now - Duration::from_secs(120));
        log.record_at(entry("bm.fresh"), now);
        assert_eq!(
            log.entries()
                .iter()
                .map(|entry| entry.tool.as_str())
                .collect::<Vec<_>>(),
            ["bm.fresh"]
        );

        log.record_at(entry("bm.second"), now);
        log.record_at(entry("bm.third"), now);
        assert_eq!(
            log.entries()
                .iter()
                .map(|entry| entry.tool.as_str())
                .collect::<Vec<_>>(),
            ["bm.second", "bm.third"]
        );
    }

    #[test]
    fn records_keep_timestamps_and_clear_empties_the_log() {
        let log = AuditLog::new();
        log.record(entry("bm.tool_search"));
        let entries = log.entries();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].at_ms > 0);
        log.clear();
        assert!(log.entries().is_empty());
    }
}
