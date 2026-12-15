//! Call-time tool policy (MCP-06a).
//!
//! `tools/list` already hides tools the caller may not see, but a client can
//! still call a name it saw earlier. Every call therefore re-checks the
//! plugin state at call time: the instance must be running and every
//! `requiredPermissions` entry must still be granted. The descriptor's
//! `risk`/`confirm` policy decides whether the host asks the user first;
//! refusals and confirmation timeouts default to deny and never reach the
//! executor. Cancellation while a call is in flight drops the late result.
//!
//! Execution itself is provided by a [`ToolExecutor`] (built-in tools and the
//! plugin runtime arrive with MCP-08/MCP-09); this module owns the policy and
//! is exercised with fakes until then. Audit records land with MCP-06b.

use super::audit::{AuditDecision, AuditEntry, AuditLog};
use super::registry::{
    RegisteredTool, ToolConfirm, ToolDescriptor, ToolOwner, ToolRegistry, ToolRisk,
};
use super::transport::ToolInvoker;
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResponse, CallToolResult, ContentBlock},
};
use serde_json::{Map, Value};
use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

/// How long the host waits for the user before refusing the call.
pub(crate) const DEFAULT_CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);

/// Plugin state at call time, read from the host permission store.
pub(crate) trait GrantLookup: Send + Sync + 'static {
    /// Whether the plugin instance is running (enabled, installed, signed in).
    fn enabled(&self, plugin_id: &str) -> bool;
    /// Whether one permission is currently granted to the plugin.
    fn granted(&self, plugin_id: &str, permission: &str) -> bool;

    /// Whether the caller may see and call this tool: built-ins always, plugin
    /// tools only while the instance runs and every required permission is
    /// still granted. `tools/list` and `bm.tool_search` share this rule.
    fn visible(&self, tool: &RegisteredTool) -> bool {
        match tool.owner() {
            ToolOwner::Builtin => true,
            ToolOwner::Plugin { id: plugin_id, .. } => {
                self.enabled(plugin_id)
                    && tool
                        .descriptor()
                        .required_permissions
                        .iter()
                        .all(|permission| self.granted(plugin_id, permission))
            }
        }
    }
}

/// Host confirmation bridge; the UI answers through the Tauri layer.
pub(crate) trait Confirmer: Send + Sync + 'static {
    fn confirm(&self, request: ConfirmRequest) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

/// What the user is asked before a call runs. Arguments are the client's own
/// request, shown locally and never logged.
pub(crate) struct ConfirmRequest {
    pub(crate) tool: String,
    pub(crate) title: Option<String>,
    pub(crate) description: String,
    pub(crate) risk: ToolRisk,
    pub(crate) owner: ToolOwner,
    pub(crate) arguments: Option<Map<String, Value>>,
}

/// Runs the tool after policy allows it. The executor should also observe
/// `cancellation` so a cancelled call stops its side effects.
pub(crate) trait ToolExecutor: Send + Sync + 'static {
    fn execute<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>>;
}

pub(crate) struct PolicyInvoker {
    tools: Arc<ToolRegistry>,
    grants: Arc<dyn GrantLookup>,
    confirmer: Arc<dyn Confirmer>,
    executor: Arc<dyn ToolExecutor>,
    audit: Arc<AuditLog>,
    confirm_timeout: Duration,
}

impl PolicyInvoker {
    pub(crate) fn new(
        tools: Arc<ToolRegistry>,
        grants: Arc<dyn GrantLookup>,
        confirmer: Arc<dyn Confirmer>,
        executor: Arc<dyn ToolExecutor>,
    ) -> Self {
        Self {
            tools,
            grants,
            confirmer,
            executor,
            audit: Arc::new(AuditLog::new()),
            confirm_timeout: DEFAULT_CONFIRM_TIMEOUT,
        }
    }

    /// Shares the host audit log; without it the invoker keeps a private one.
    pub(crate) fn with_audit(mut self, audit: Arc<AuditLog>) -> Self {
        self.audit = audit;
        self
    }

    pub(crate) fn with_confirm_timeout(mut self, timeout: Duration) -> Self {
        self.confirm_timeout = timeout;
        self
    }

    async fn run(
        &self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        cancellation: CancellationToken,
    ) -> Result<CallToolResponse, McpError> {
        let started = Instant::now();
        let mut audit = AuditGuard::new(
            self.audit.clone(),
            tool.name().to_owned(),
            owner_label(tool.owner()),
            tool.descriptor().risk,
            started,
        );
        let (result, decision) = self.evaluate(tool, arguments, cancellation).await;
        audit.finish(decision, result.as_ref().err().map(|error| error.code.0));
        result
    }

    async fn evaluate(
        &self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        cancellation: CancellationToken,
    ) -> (Result<CallToolResponse, McpError>, AuditDecision) {
        if cancellation.is_cancelled() {
            return cancelled_call();
        }
        if let ToolOwner::Plugin { id: plugin_id, .. } = tool.owner() {
            if !self.grants.enabled(plugin_id) {
                return (
                    Ok(denied("permission_denied", "插件未启用")),
                    AuditDecision::PermissionDenied,
                );
            }
            for permission in &tool.descriptor().required_permissions {
                if !self.grants.granted(plugin_id, permission) {
                    return (
                        Ok(denied(
                            "permission_denied",
                            &format!("缺少权限 {permission}"),
                        )),
                        AuditDecision::PermissionDenied,
                    );
                }
            }
        }

        if requires_confirmation(tool.descriptor()) {
            let descriptor = tool.descriptor();
            let request = ConfirmRequest {
                tool: descriptor.name.clone(),
                title: descriptor.title.clone(),
                description: descriptor.description.clone(),
                risk: descriptor.risk,
                owner: tool.owner().clone(),
                arguments: arguments.clone(),
            };
            let confirmation = self.confirmer.confirm(request);
            let outcome = tokio::select! {
                biased;
                _ = cancellation.cancelled() => return cancelled_call(),
                outcome = tokio::time::timeout(self.confirm_timeout, confirmation) => outcome,
            };
            match outcome {
                Ok(true) => {}
                Ok(false) => {
                    return (
                        Ok(denied("confirmation_denied", "用户拒绝调用")),
                        AuditDecision::ConfirmationDenied,
                    );
                }
                Err(_) => {
                    return (
                        Ok(denied("confirmation_timeout", "确认超时，已拒绝调用")),
                        AuditDecision::ConfirmationTimeout,
                    );
                }
            }
            // The approval belongs to the registration the user was shown.
            if let Some(refusal) = self.recheck_after_confirmation(&tool) {
                return refusal;
            }
            if cancellation.is_cancelled() {
                return cancelled_call();
            }
        }

        // A cancelled call returns immediately; the executor's pending result
        // is dropped instead of being sent late.
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return cancelled_call(),
            result = self
                .executor
                .execute(tool, arguments, cancellation.clone()) => result,
        };
        (result, AuditDecision::Allowed)
    }

    /// Re-reads the registration after the user approved. A stopped instance,
    /// a re-registered tool or a revoked grant invalidates the approval.
    fn recheck_after_confirmation(
        &self,
        tool: &RegisteredTool,
    ) -> Option<(Result<CallToolResponse, McpError>, AuditDecision)> {
        let Some(current) = self
            .tools
            .get(tool.name())
            .filter(|entry| entry.same_registration(tool))
        else {
            return Some((
                Ok(denied(
                    "stale_registration",
                    "工具注册已变化，请重新发起调用",
                )),
                AuditDecision::StaleRegistration,
            ));
        };
        if !self.grants.visible(&current) {
            return Some((
                Ok(denied(
                    "permission_denied",
                    "实例或权限已变化，请重新授权后调用",
                )),
                AuditDecision::PermissionDenied,
            ));
        }
        None
    }
}

/// Records exactly one audit entry even if the transport drops the invocation
/// while it is waiting for confirmation or execution. Without the guard a
/// cancellation would release the future before `run` reaches `record`.
struct AuditGuard {
    audit: Arc<AuditLog>,
    entry: AuditEntry,
    started: Instant,
    recorded: bool,
}

impl AuditGuard {
    fn new(
        audit: Arc<AuditLog>,
        tool: String,
        owner: String,
        risk: ToolRisk,
        started: Instant,
    ) -> Self {
        Self {
            audit,
            entry: AuditEntry {
                at_ms: 0,
                tool,
                owner,
                risk,
                decision: AuditDecision::Cancelled,
                error: None,
                duration_ms: 0,
            },
            started,
            recorded: false,
        }
    }

    fn finish(&mut self, decision: AuditDecision, error: Option<i32>) {
        self.entry.decision = decision;
        self.entry.error = error;
        self.entry.duration_ms = self.started.elapsed().as_millis() as u64;
        self.audit.record(self.entry.clone());
        self.recorded = true;
    }
}

impl Drop for AuditGuard {
    fn drop(&mut self) {
        if !self.recorded {
            self.entry.duration_ms = self.started.elapsed().as_millis() as u64;
            self.audit.record(self.entry.clone());
        }
    }
}

fn cancelled_call() -> (Result<CallToolResponse, McpError>, AuditDecision) {
    (
        Ok(denied("cancelled", "调用已取消")),
        AuditDecision::Cancelled,
    )
}

fn owner_label(owner: &ToolOwner) -> String {
    match owner {
        ToolOwner::Builtin => "builtin".to_owned(),
        ToolOwner::Plugin { id, .. } => id.clone(),
    }
}

impl ToolInvoker for PolicyInvoker {
    fn invoke<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
        Box::pin(self.run(tool, arguments, cancellation))
    }
}

fn requires_confirmation(descriptor: &ToolDescriptor) -> bool {
    match descriptor.confirm {
        ToolConfirm::Never => false,
        ToolConfirm::Always => true,
        ToolConfirm::Risk => descriptor.risk != ToolRisk::Read,
    }
}

/// Policy refusals are tool-level errors, so the client's model sees why the
/// call did not run instead of a transport failure.
fn denied(code: &str, message: &str) -> CallToolResponse {
    CallToolResult::error(vec![ContentBlock::text(format!("{code}: {message}"))]).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{
        registry::ToolRegistry,
        test_support::{Harness, descriptor},
    };
    use serde_json::json;
    use std::{
        future::ready,
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };

    struct Grants {
        enabled: bool,
        granted: Vec<String>,
    }

    impl GrantLookup for Grants {
        fn enabled(&self, _plugin_id: &str) -> bool {
            self.enabled
        }

        fn granted(&self, _plugin_id: &str, permission: &str) -> bool {
            self.granted.iter().any(|item| item == permission)
        }
    }

    struct Recorder {
        calls: AtomicUsize,
        delay: Option<Duration>,
    }

    impl ToolExecutor for Recorder {
        fn execute<'a>(
            &'a self,
            tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            _cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let delay = self.delay;
            let name = tool.name().to_owned();
            Box::pin(async move {
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                Ok(CallToolResult::success(vec![ContentBlock::text(name)]).into())
            })
        }
    }

    struct FixedConfirmer {
        approved: bool,
        seen: Mutex<Vec<ConfirmRequest>>,
    }

    impl Confirmer for FixedConfirmer {
        fn confirm(
            &self,
            request: ConfirmRequest,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            self.seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(request);
            Box::pin(ready(self.approved))
        }
    }

    struct SilentConfirmer;

    impl Confirmer for SilentConfirmer {
        fn confirm(
            &self,
            _request: ConfirmRequest,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            Box::pin(std::future::pending())
        }
    }

    fn tool(tools: &ToolRegistry, name: &str) -> RegisteredTool {
        tools
            .get(name)
            .unwrap_or_else(|| panic!("missing {name}; registry holds {}", tools.len()))
    }

    fn text(response: &CallToolResponse) -> String {
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a completed result");
        };
        assert_eq!(result.is_error, Some(true));
        match &result.content[0] {
            ContentBlock::Text(text) => text.text.clone(),
            other => panic!("expected text content, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn plugin_calls_recheck_enabled_state_and_grants() {
        let tools = Arc::new(ToolRegistry::new());
        let mut plugin_descriptor = descriptor("sunsy30.know.search");
        plugin_descriptor.required_permissions = vec!["library.read".to_owned()];
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                plugin_descriptor,
                || true,
            )
            .unwrap();
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: None,
        });
        let confirmer = Arc::new(FixedConfirmer {
            approved: true,
            seen: Mutex::new(Vec::new()),
        });

        let disabled = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: false,
                granted: vec!["library.read".to_owned()],
            }),
            confirmer.clone(),
            executor.clone(),
        );
        let response = disabled
            .run(
                tool(&tools, "sunsy30.know.search"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&response).starts_with("permission_denied"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);

        let revoked = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: Vec::new(),
            }),
            confirmer,
            executor.clone(),
        );
        let response = revoked
            .run(
                tool(&tools, "sunsy30.know.search"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&response).contains("library.read"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);

        let allowed = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: vec!["library.read".to_owned()],
            }),
            Arc::new(FixedConfirmer {
                approved: true,
                seen: Mutex::new(Vec::new()),
            }),
            executor.clone(),
        );
        allowed
            .run(
                tool(&tools, "sunsy30.know.search"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(executor.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn confirmation_policy_follows_risk_and_defaults_to_deny() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let mut write = descriptor("bm.tool_write");
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Risk;
        tools.register_builtin(write).unwrap();
        let mut destructive = descriptor("bm.tool_wipe");
        destructive.risk = ToolRisk::Destructive;
        destructive.confirm = ToolConfirm::Always;
        tools.register_builtin(destructive).unwrap();
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: None,
        });
        let confirmer = Arc::new(FixedConfirmer {
            approved: false,
            seen: Mutex::new(Vec::new()),
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: Vec::new(),
            }),
            confirmer.clone(),
            executor.clone(),
        )
        .with_audit(audit.clone());

        let response = invoker
            .run(tool(&tools, "bm.tool_wipe"), None, CancellationToken::new())
            .await
            .unwrap();
        assert!(text(&response).starts_with("confirmation_denied"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);
        {
            let seen = confirmer.seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].tool, "bm.tool_wipe");
            assert!(seen[0].title.is_none());
            assert_eq!(seen[0].description, "测试工具");
            assert_eq!(seen[0].risk, ToolRisk::Destructive);
            assert_eq!(seen[0].owner, ToolOwner::Builtin);
            assert!(seen[0].arguments.is_none());
        }

        // `risk` asks for writes and above; reads run without asking.
        let read = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: Vec::new(),
            }),
            confirmer.clone(),
            executor.clone(),
        );
        read.run(
            tool(&tools, "bm.tool_search"),
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(executor.calls.load(Ordering::SeqCst), 1);
        assert_eq!(confirmer.seen.lock().unwrap().len(), 1);

        let refused = invoker
            .run(
                tool(&tools, "bm.tool_write"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&refused).starts_with("confirmation_denied"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn confirmation_timeouts_and_cancellation_discard_the_call() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let mut write = descriptor("bm.tool_write");
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools.register_builtin(write).unwrap();
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: Some(Duration::from_secs(30)),
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: Vec::new(),
            }),
            Arc::new(SilentConfirmer),
            executor.clone(),
        )
        .with_audit(audit.clone())
        .with_confirm_timeout(Duration::from_millis(10));
        let response = invoker
            .run(
                tool(&tools, "bm.tool_write"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&response).starts_with("confirmation_timeout"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);

        // A read tool runs without confirmation; cancelling mid-flight drops
        // the pending result.
        let cancellation = CancellationToken::new();
        cancellation.cancel();
        let response = invoker
            .run(tool(&tools, "bm.tool_search"), None, cancellation)
            .await
            .unwrap();
        assert!(text(&response).starts_with("cancelled"));
        // Cancellation is checked before the executor is even polled.
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);
        let decisions: Vec<AuditDecision> =
            audit.entries().iter().map(|entry| entry.decision).collect();
        assert_eq!(
            decisions,
            [AuditDecision::ConfirmationTimeout, AuditDecision::Cancelled]
        );
    }

    #[tokio::test]
    async fn audit_records_decisions_without_arguments_or_results() {
        let tools = Arc::new(ToolRegistry::new());
        let mut write = descriptor("bm.tool_write");
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools.register_builtin(write).unwrap();
        let audit = Arc::new(AuditLog::new());
        let invoker = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: Vec::new(),
            }),
            Arc::new(FixedConfirmer {
                approved: true,
                seen: Mutex::new(Vec::new()),
            }),
            Arc::new(Recorder {
                calls: AtomicUsize::new(0),
                delay: None,
            }),
        )
        .with_audit(audit.clone());

        let arguments = Map::from_iter([("secret".to_owned(), Value::from("token-xyz"))]);
        invoker
            .run(
                tool(&tools, "bm.tool_write"),
                Some(arguments),
                CancellationToken::new(),
            )
            .await
            .unwrap();

        let entries = audit.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].tool, "bm.tool_write");
        assert_eq!(entries[0].owner, "builtin");
        assert_eq!(entries[0].risk, ToolRisk::Write);
        assert_eq!(entries[0].decision, AuditDecision::Allowed);
        assert!(entries[0].error.is_none());
        let serialized = serde_json::to_string(&entries).unwrap();
        assert!(!serialized.contains("secret"));
        assert!(!serialized.contains("token-xyz"));
    }

    struct MutableGrants {
        enabled: bool,
        granted: Mutex<Vec<String>>,
    }

    impl GrantLookup for MutableGrants {
        fn enabled(&self, _plugin_id: &str) -> bool {
            self.enabled
        }

        fn granted(&self, _plugin_id: &str, permission: &str) -> bool {
            self.granted
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .iter()
                .any(|item| item == permission)
        }
    }

    struct SwappingConfirmer {
        replacement_instance: &'static str,
        tools: Arc<ToolRegistry>,
        descriptor: ToolDescriptor,
    }

    impl Confirmer for SwappingConfirmer {
        fn confirm(
            &self,
            _request: ConfirmRequest,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            if self.replacement_instance == "one" {
                assert!(self.tools.unregister(
                    &ToolOwner::plugin("sunsy30.know", "one"),
                    &self.descriptor.name
                ));
            } else {
                self.tools.unregister_instance("sunsy30.know", "one");
            }
            self.tools
                .register_plugin(
                    "sunsy30.know",
                    self.replacement_instance,
                    &["library.read".to_owned()],
                    self.descriptor.clone(),
                    || true,
                )
                .unwrap();
            Box::pin(ready(true))
        }
    }

    struct RevokingConfirmer {
        grants: Arc<MutableGrants>,
    }

    impl Confirmer for RevokingConfirmer {
        fn confirm(
            &self,
            _request: ConfirmRequest,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            self.grants
                .granted
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clear();
            Box::pin(ready(true))
        }
    }

    struct BlockingConfirmer {
        started: tokio::sync::Notify,
    }

    impl Confirmer for BlockingConfirmer {
        fn confirm(
            &self,
            _request: ConfirmRequest,
        ) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
            self.started.notify_one();
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn approval_is_bound_to_the_registration_that_was_shown() {
        check_swapped_registration("two").await;
    }

    #[tokio::test]
    async fn approval_expires_when_the_same_instance_registers_an_identical_tool_again() {
        check_swapped_registration("one").await;
    }

    async fn check_swapped_registration(replacement_instance: &'static str) {
        let tools = Arc::new(ToolRegistry::new());
        let mut write = descriptor("sunsy30.know.search");
        write.required_permissions = vec!["library.read".to_owned()];
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                write.clone(),
                || true,
            )
            .unwrap();
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: None,
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = PolicyInvoker::new(
            tools.clone(),
            Arc::new(Grants {
                enabled: true,
                granted: vec!["library.read".to_owned()],
            }),
            Arc::new(SwappingConfirmer {
                replacement_instance,
                tools: tools.clone(),
                descriptor: write,
            }),
            executor.clone(),
        )
        .with_audit(audit.clone());

        let response = invoker
            .run(
                tool(&tools, "sunsy30.know.search"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&response).starts_with("stale_registration"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            audit.entries()[0].decision,
            AuditDecision::StaleRegistration
        );
    }

    #[tokio::test]
    async fn approval_does_not_survive_a_revoked_grant() {
        let tools = Arc::new(ToolRegistry::new());
        let mut write = descriptor("sunsy30.know.search");
        write.required_permissions = vec!["library.read".to_owned()];
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                write,
                || true,
            )
            .unwrap();
        let grants = Arc::new(MutableGrants {
            enabled: true,
            granted: Mutex::new(vec!["library.read".to_owned()]),
        });
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: None,
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = PolicyInvoker::new(
            tools.clone(),
            grants.clone(),
            Arc::new(RevokingConfirmer {
                grants: grants.clone(),
            }),
            executor.clone(),
        )
        .with_audit(audit.clone());

        let response = invoker
            .run(
                tool(&tools, "sunsy30.know.search"),
                None,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(text(&response).starts_with("permission_denied"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);
        assert_eq!(audit.entries()[0].decision, AuditDecision::PermissionDenied);
    }

    #[tokio::test]
    async fn cancellation_while_waiting_for_confirmation_is_audited_once() {
        let tools = Arc::new(ToolRegistry::new());
        let mut write = descriptor("bm.tool_write");
        write.risk = ToolRisk::Write;
        write.confirm = ToolConfirm::Always;
        tools.register_builtin(write).unwrap();
        let confirmer = Arc::new(BlockingConfirmer {
            started: tokio::sync::Notify::new(),
        });
        let executor = Arc::new(Recorder {
            calls: AtomicUsize::new(0),
            delay: None,
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = Arc::new(
            PolicyInvoker::new(
                tools.clone(),
                Arc::new(Grants {
                    enabled: true,
                    granted: Vec::new(),
                }),
                confirmer.clone(),
                executor.clone(),
            )
            .with_audit(audit.clone()),
        );
        let cancellation = CancellationToken::new();
        let task = {
            let invoker = invoker.clone();
            let call = tool(&tools, "bm.tool_write");
            let cancellation = cancellation.clone();
            tokio::spawn(async move { invoker.run(call, None, cancellation).await.unwrap() })
        };
        confirmer.started.notified().await;
        cancellation.cancel();
        let response = task.await.unwrap();
        assert!(text(&response).starts_with("cancelled"));
        assert_eq!(executor.calls.load(Ordering::SeqCst), 0);
        let entries = audit.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].decision, AuditDecision::Cancelled);
    }

    struct BlockingExecutor {
        started: tokio::sync::Notify,
        dropped: CancellationToken,
        calls: AtomicUsize,
    }

    impl ToolExecutor for BlockingExecutor {
        fn execute<'a>(
            &'a self,
            _tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                let _guard = self.dropped.clone().drop_guard();
                self.started.notify_one();
                cancellation.cancelled().await;
                Ok(CallToolResult::success(vec![ContentBlock::text("late")]).into())
            })
        }
    }

    #[tokio::test]
    async fn cancelling_over_http_records_one_entry_and_releases_the_executor() {
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(descriptor("bm.wait")).unwrap();
        let executor = Arc::new(BlockingExecutor {
            started: tokio::sync::Notify::new(),
            dropped: CancellationToken::new(),
            calls: AtomicUsize::new(0),
        });
        let audit = Arc::new(AuditLog::new());
        let invoker = Arc::new(
            PolicyInvoker::new(
                tools.clone(),
                Arc::new(Grants {
                    enabled: true,
                    granted: Vec::new(),
                }),
                Arc::new(FixedConfirmer {
                    approved: true,
                    seen: Mutex::new(Vec::new()),
                }),
                executor.clone(),
            )
            .with_audit(audit.clone()),
        );
        let harness = Harness::start_with(tools.clone(), invoker).await;
        let call =
            harness.call_without_reply(2, "tools/call", json!({"name":"bm.wait","arguments":{}}));
        tokio::pin!(call);
        let cancel = async {
            executor.started.notified().await;
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": {"requestId": 2}
            });
            harness.notify(notification).await;
            executor.dropped.cancelled().await;
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::select! {
                () = cancel => (),
                _ = &mut call => executor.dropped.cancelled().await,
            }
        })
        .await
        .expect("in-flight tool was not released on cancellation");

        let entries = audit.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].decision, AuditDecision::Cancelled);
        assert_eq!(executor.calls.load(Ordering::SeqCst), 1);
    }
}
