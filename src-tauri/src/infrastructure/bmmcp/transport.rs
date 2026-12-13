//! MCP Streamable HTTP transport (MCP-04).
//!
//! rmcp owns the protocol; this module adapts the host tool registry to
//! `tools/list` and `tools/call` and mounts the service on loopback. Listing
//! reads the live registry, so registrations and lifecycle removals are
//! visible immediately, and pagination uses the registry cursor. Tool
//! execution is delegated to a [`ToolInvoker`]; the host implements it with
//! the permission, confirmation and audit checks (MCP-06). Binding, tokens
//! and the service state machine land with MCP-05/11, so until then the
//! transport is exercised by tests only.

use super::registry::{MAX_PAGE_SIZE, RegisteredTool, ToolRegistry};
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, ListToolsResult, PaginatedRequestParams,
        ServerCapabilities, ServerConfig, ServerResult, Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Map, Value};
use std::{future::Future, pin::Pin, sync::Arc};

/// Upper bound for one HTTP message body. Requests above it are rejected with
/// `413`; tool results above it become a structured error instead of being
/// streamed back to the client.
pub(crate) const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// Executes one tool call after the transport has resolved the name. The host
/// re-checks permissions, confirmations and platform at call time.
pub(crate) trait ToolInvoker: Send + Sync + 'static {
    fn invoke<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>>;
}

pub(crate) struct ToolServer {
    tools: Arc<ToolRegistry>,
    invoker: Arc<dyn ToolInvoker>,
}

impl ToolServer {
    pub(crate) fn new(tools: Arc<ToolRegistry>, invoker: Arc<dyn ToolInvoker>) -> Self {
        Self { tools, invoker }
    }
}

impl ServerHandler for ToolServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let after = request.and_then(|params| params.cursor);
        // Every registered tool is visible at this layer: plugin tools only
        // exist while their instance runs (MCP-02b), and client-level
        // filtering joins with the token scopes in MCP-05.
        let page = self.tools.list(|_| true, after.as_deref(), MAX_PAGE_SIZE);
        let mut result = ListToolsResult::with_all_items(page.tools.iter().map(mcp_tool).collect());
        result.next_cursor = page.next;
        Ok(result)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let Some(tool) = self.tools.get(&request.name) else {
            return Err(McpError::invalid_params(
                format!("未知工具：{}", request.name),
                None,
            ));
        };
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("调用已取消", None));
        }
        let response = self.invoker.invoke(tool, request.arguments).await?;
        let size = serde_json::to_vec(&ServerResult::from(response.clone()))
            .map_err(|error| McpError::internal_error(error.to_string(), None))?
            .len();
        if size > MAX_MESSAGE_BYTES {
            return Err(McpError::internal_error(
                format!("工具结果超过 {MAX_MESSAGE_BYTES} 字节上限"),
                None,
            ));
        }
        Ok(response)
    }
}

/// Converts a registry descriptor to the MCP tool shape. Host policy fields
/// (`risk`, `confirm`, `requiredPermissions`) stay host-side.
fn mcp_tool(tool: &RegisteredTool) -> Tool {
    let descriptor = tool.descriptor();
    let schema = descriptor
        .input_schema
        .as_object()
        .cloned()
        .unwrap_or_default();
    let mut converted = Tool::new(
        descriptor.name.clone(),
        descriptor.description.clone(),
        schema,
    );
    converted.title = descriptor.title.clone();
    converted.output_schema = descriptor
        .output_schema
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .map(Arc::new);
    converted
}

/// Builds the Streamable HTTP service. The caller mounts it on a loopback
/// listener; nothing here listens on its own.
pub(crate) fn service(
    tools: Arc<ToolRegistry>,
    invoker: Arc<dyn ToolInvoker>,
) -> StreamableHttpService<ToolServer, LocalSessionManager> {
    StreamableHttpService::new(
        move || Ok(ToolServer::new(tools.clone(), invoker.clone())),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().with_max_request_body_bytes(MAX_MESSAGE_BYTES),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::registry::{ToolConfirm, ToolDescriptor, ToolRisk};
    use rmcp::model::{CallToolResult, ContentBlock};
    use serde_json::json;
    use std::future::ready;
    use tokio_util::sync::CancellationToken;

    struct Echo;

    impl ToolInvoker for Echo {
        fn invoke<'a>(
            &'a self,
            tool: RegisteredTool,
            arguments: Option<Map<String, Value>>,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            let name = tool.name().to_owned();
            let echo = arguments
                .and_then(|mut args| args.remove("echo"))
                .map(|value| value.to_string())
                .unwrap_or_default();
            let result =
                CallToolResult::success(vec![ContentBlock::text(format!("{name}:{echo}"))]);
            Box::pin(ready(Ok(result.into())))
        }
    }

    fn descriptor(name: &str) -> ToolDescriptor {
        ToolDescriptor {
            name: name.to_owned(),
            title: None,
            description: "测试工具".to_owned(),
            input_schema: json!({"type": "object"}),
            output_schema: None,
            risk: ToolRisk::Read,
            confirm: ToolConfirm::Never,
            required_permissions: Vec::new(),
        }
    }

    struct Harness {
        url: String,
        session: String,
        client: reqwest::Client,
        cancel: CancellationToken,
    }

    async fn start(tools: Arc<ToolRegistry>) -> Harness {
        start_with(tools, Arc::new(Echo)).await
    }

    async fn start_with(tools: Arc<ToolRegistry>, invoker: Arc<dyn ToolInvoker>) -> Harness {
        let cancel = CancellationToken::new();
        let service = service(tools, invoker);
        let router = axum::Router::new().route_service("/mcp", service);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://127.0.0.1:{}/mcp",
            listener.local_addr().unwrap().port()
        );
        let stop = cancel.clone();
        tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async move { stop.cancelled().await })
                .await
                .unwrap();
        });
        let client = reqwest::Client::new();
        let initialize = client
            .post(&url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "bmmcp-test", "version": "0.0.0"}
                }
            }))
            .send()
            .await
            .unwrap();
        assert!(initialize.status().is_success(), "{initialize:?}");
        let session = initialize
            .headers()
            .get("Mcp-Session-Id")
            .expect("session id")
            .to_str()
            .unwrap()
            .to_owned();
        let harness = Harness {
            url,
            session,
            client,
            cancel,
        };
        harness
            .notify(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .await;
        harness
    }

    impl Harness {
        async fn post(&self, body: Value) -> Value {
            let response = self
                .client
                .post(&self.url)
                .header("Accept", "application/json, text/event-stream")
                .header("Content-Type", "application/json")
                .header("Mcp-Session-Id", &self.session)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success(), "{response:?}");
            response_from_body(&response.text().await.unwrap())
        }

        /// Sends a raw body so the transport's own size guard can reject it
        /// before JSON parsing.
        async fn post_raw(&self, body: String) -> reqwest::StatusCode {
            self.client
                .post(&self.url)
                .header("Accept", "application/json, text/event-stream")
                .header("Content-Type", "application/json")
                .header("Mcp-Session-Id", &self.session)
                .body(body)
                .send()
                .await
                .unwrap()
                .status()
        }

        async fn notify(&self, body: Value) {
            let response = self
                .client
                .post(&self.url)
                .header("Accept", "application/json, text/event-stream")
                .header("Content-Type", "application/json")
                .header("Mcp-Session-Id", &self.session)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success(), "{response:?}");
        }

        async fn call(&self, id: u32, method: &str, params: Value) -> Value {
            self.post(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
                .await
        }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            self.cancel.cancel();
        }
    }

    /// The streamable transport answers with SSE framing; take the JSON-RPC
    /// payload from the first non-empty `data:` event.
    fn response_from_body(text: &str) -> Value {
        text.lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim)
            .filter(|data| !data.is_empty())
            .find_map(|data| serde_json::from_str::<Value>(data).ok())
            .unwrap_or_else(|| panic!("响应中没有 JSON-RPC 载荷：{text:?}"))
    }

    #[tokio::test]
    async fn streamable_http_lists_pages_and_calls_tools() {
        let tools = Arc::new(ToolRegistry::new());
        for index in 0..(MAX_PAGE_SIZE + 1) {
            tools
                .register_builtin(descriptor(&format!("bm.tool_{index:03}")))
                .unwrap();
        }
        tools
            .register_plugin("sunsy30.know", &[], descriptor("sunsy30.know.search"))
            .unwrap();
        let harness = start(tools.clone()).await;

        let first = harness.call(2, "tools/list", json!({})).await;
        let page = &first["result"];
        assert_eq!(page["tools"].as_array().unwrap().len(), MAX_PAGE_SIZE);
        let cursor = page["nextCursor"].as_str().unwrap().to_owned();
        let second = harness
            .call(3, "tools/list", json!({"cursor": cursor}))
            .await;
        let rest = second["result"]["tools"].as_array().unwrap();
        assert_eq!(rest.len(), 2);
        assert!(second["result"]["nextCursor"].is_null());
        let names: Vec<&str> = rest
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"sunsy30.know.search"));
        assert_eq!(rest[0]["inputSchema"]["type"], "object");

        let call = harness
            .call(
                4,
                "tools/call",
                json!({"name": "sunsy30.know.search", "arguments": {"echo": "hi"}}),
            )
            .await;
        assert_eq!(
            call["result"]["content"][0]["text"],
            "sunsy30.know.search:\"hi\""
        );

        // A tool removed from the registry (instance stopped) is no longer
        // callable even if the client remembers its name.
        tools.unregister_owner(&crate::infrastructure::bmmcp::registry::ToolOwner::Plugin(
            "sunsy30.know".to_owned(),
        ));
        let missing = harness
            .call(
                5,
                "tools/call",
                json!({"name": "sunsy30.know.search", "arguments": {}}),
            )
            .await;
        assert_eq!(missing["error"]["code"], -32602);
    }

    struct Huge;

    impl ToolInvoker for Huge {
        fn invoke<'a>(
            &'a self,
            _tool: RegisteredTool,
            _arguments: Option<Map<String, Value>>,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            let text = "x".repeat(MAX_MESSAGE_BYTES + 1);
            let result = CallToolResult::success(vec![ContentBlock::text(text)]);
            Box::pin(ready(Ok(result.into())))
        }
    }

    #[tokio::test]
    async fn oversized_requests_and_results_are_capped() {
        let tools = Arc::new(ToolRegistry::new());
        tools.register_builtin(descriptor("bm.tool_big")).unwrap();
        let harness = start_with(tools, Arc::new(Huge)).await;

        let oversized = format!(
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"bm.tool_big","arguments":{{"blob":"{}"}}}}}}"#,
            "y".repeat(MAX_MESSAGE_BYTES)
        );
        assert_eq!(
            harness.post_raw(oversized).await,
            reqwest::StatusCode::PAYLOAD_TOO_LARGE
        );

        let call = harness
            .call(2, "tools/call", json!({"name": "bm.tool_big"}))
            .await;
        assert_eq!(call["error"]["code"], -32603);
        assert!(call["error"]["message"].as_str().unwrap().contains("上限"));
    }

    #[tokio::test]
    async fn registry_changes_are_visible_to_the_next_listing() {
        let tools = Arc::new(ToolRegistry::new());
        let harness = start(tools.clone()).await;
        let empty = harness.call(2, "tools/list", json!({})).await;
        assert!(empty["result"]["tools"].as_array().unwrap().is_empty());

        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let listed = harness.call(3, "tools/list", json!({})).await;
        assert_eq!(listed["result"]["tools"][0]["name"], "bm.tool_search");
    }
}
