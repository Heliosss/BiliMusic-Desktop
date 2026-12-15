//! Host-side tool executor (MCP-08).
//!
//! The policy layer decides whether a call runs; this module carries it out.
//! Plugin tools are routed through a [`ToolCaller`] into the running instance
//! and the result is returned as structured content. Built-in `bm.*` tools get
//! their executors with MCP-08b; until then they are rejected here.
//!
//! Keep the registration approved by policy intact across the dispatch boundary.
//! A plugin can replace a tool even within the same instance.

use crate::{
    infrastructure::bmmcp::{
        policy::ToolExecutor,
        registry::{RegisteredTool, ToolOwner},
    },
    plugin_runtime::PluginFailure,
};
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResponse, CallToolResult, ContentBlock},
};
use serde_json::{Map, Value};
use std::{future::Future, pin::Pin, sync::Arc};
use tokio_util::sync::CancellationToken;

/// Before dispatch, the caller must verify the running instance generation
/// and compare the live registration with `tool` using `same_registration`.
/// A matching plugin id and tool name alone cannot identify an approved call.
pub(crate) trait ToolCaller: Send + Sync + 'static {
    fn call<'a>(
        &'a self,
        tool: RegisteredTool,
        input: Value,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>>;
}

pub(crate) struct HostExecutor {
    caller: Arc<dyn ToolCaller>,
}

impl HostExecutor {
    pub(crate) fn new(caller: Arc<dyn ToolCaller>) -> Self {
        Self { caller }
    }
}

impl ToolExecutor for HostExecutor {
    fn execute<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
        Box::pin(async move {
            let ToolOwner::Plugin { .. } = tool.owner() else {
                return Err(McpError::invalid_params("内置工具尚未接入", None));
            };
            let input = arguments.map_or(Value::Null, Value::Object);
            match self.caller.call(tool, input, cancellation).await {
                Ok(value) => Ok(response(value)),
                // Plugin failures are tool-level errors: the client's model
                // sees the reason and can retry or change approach.
                Err(failure) => Ok(failure_response(&failure)),
            }
        })
    }
}

/// Structured content must be an object, so only object results carry one;
/// every result also has a text block for clients that ignore structure.
fn response(value: Value) -> CallToolResponse {
    let text = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned());
    let mut result = CallToolResult::success(vec![ContentBlock::text(text)]);
    if value.is_object() {
        result.structured_content = Some(value);
    }
    result.into()
}

fn failure_response(failure: &PluginFailure) -> CallToolResponse {
    CallToolResult::error(vec![ContentBlock::text(format!(
        "{}: {}",
        failure.code, failure.message
    ))])
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{registry::ToolRegistry, test_support::descriptor};
    use serde_json::json;
    use std::{future::ready, sync::Mutex};

    struct Fake {
        calls: Mutex<Vec<(RegisteredTool, Value, CancellationToken)>>,
        result: Result<Value, PluginFailure>,
    }

    impl Fake {
        fn new(result: Result<Value, PluginFailure>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                result,
            })
        }
    }

    impl ToolCaller for Fake {
        fn call<'a>(
            &'a self,
            tool: RegisteredTool,
            input: Value,
            cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send + 'a>> {
            self.calls.lock().unwrap().push((tool, input, cancellation));
            Box::pin(ready(self.result.clone()))
        }
    }

    fn plugin_tool() -> RegisteredTool {
        register_tool(&ToolRegistry::new(), "one")
    }

    fn register_tool(tools: &ToolRegistry, instance: &str) -> RegisteredTool {
        tools
            .register_plugin(
                "sunsy30.know",
                instance,
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        tools.get("sunsy30.know.search").unwrap()
    }

    fn builtin_tool() -> RegisteredTool {
        let tools = ToolRegistry::new();
        tools
            .register_builtin(descriptor("bm.player_state"))
            .unwrap();
        tools.get("bm.player_state").unwrap()
    }

    fn complete(response: CallToolResponse) -> rmcp::model::CallToolResult {
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a complete tool result");
        };
        result
    }

    #[tokio::test]
    async fn routes_plugin_tools_to_their_owner() {
        let fake = Fake::new(Ok(json!({"items": [1, 2]})));
        let executor = HostExecutor::new(fake.clone());
        let response = executor
            .execute(
                plugin_tool(),
                Some(Map::from_iter([("query".to_owned(), json!("x"))])),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            complete(response).structured_content,
            Some(json!({"items": [1, 2]}))
        );
        let calls = fake.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].0.owner(),
            &ToolOwner::plugin("sunsy30.know", "one")
        );
        assert_eq!(calls[0].0.name(), "sunsy30.know.search");
        assert_eq!(calls[0].1, json!({"query": "x"}));
    }

    #[tokio::test]
    async fn queued_call_preserves_the_approved_registration_after_replacement() {
        for instance in ["one", "two"] {
            let tools = ToolRegistry::new();
            let approved = register_tool(&tools, "one");
            let fake = Fake::new(Ok(Value::Null));
            let executor = HostExecutor::new(fake.clone());
            let token = CancellationToken::new();
            let queued = executor.execute(approved.clone(), None, token.clone());

            assert!(tools.unregister(approved.owner(), approved.name()));
            let replacement = register_tool(&tools, instance);
            queued.await.unwrap();

            let calls = fake.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            let (received, _, cancellation) = &calls[0];
            assert!(received.same_registration(&approved));
            assert!(!received.same_registration(&replacement));
            token.cancel();
            assert!(cancellation.is_cancelled());
        }
    }

    #[tokio::test]
    async fn scalar_results_stay_text_only() {
        let executor = HostExecutor::new(Fake::new(Ok(json!("done"))));
        let response = executor
            .execute(plugin_tool(), None, CancellationToken::new())
            .await
            .unwrap();
        let result = complete(response);
        assert!(result.structured_content.is_none());
        assert_eq!(result.content.len(), 1);
    }

    #[tokio::test]
    async fn plugin_failures_are_tool_level_errors() {
        let executor = HostExecutor::new(Fake::new(Err(PluginFailure::new(
            "busy",
            "插件执行队列已满",
        ))));
        let response = executor
            .execute(plugin_tool(), None, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(complete(response).is_error, Some(true));
    }

    #[tokio::test]
    async fn builtin_tools_are_not_routed_to_plugins() {
        let fake = Fake::new(Ok(Value::Null));
        let executor = HostExecutor::new(fake.clone());
        assert!(
            executor
                .execute(builtin_tool(), None, CancellationToken::new())
                .await
                .is_err()
        );
        assert!(fake.calls.lock().unwrap().is_empty());
    }
}
