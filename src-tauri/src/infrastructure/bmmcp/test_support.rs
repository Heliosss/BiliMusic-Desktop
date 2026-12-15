//! 回环 HTTP 测试夹具，供传输层与访问边界测试共用。

use super::{
    gateway::Gateway,
    policy::GrantLookup,
    registry::{RegisteredTool, ToolConfirm, ToolDescriptor, ToolRegistry, ToolRisk},
    transport::{ToolInvoker, service},
};
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResponse, CallToolResult, ContentBlock},
};
use serde_json::{Map, Value, json};
use std::{
    future::{Future, ready},
    pin::Pin,
    sync::Arc,
};
use tokio_util::sync::CancellationToken;

/// 不做过滤的可见性实现，供不关心权限的传输/边界测试使用。
pub(crate) struct AllowAll;

impl GrantLookup for AllowAll {
    fn enabled(&self, _plugin_id: &str) -> bool {
        true
    }

    fn granted(&self, _plugin_id: &str, _permission: &str) -> bool {
        true
    }
}

/// 回显 `echo` 参数的工具实现。
pub(crate) struct Echo;

impl ToolInvoker for Echo {
    fn invoke<'a>(
        &'a self,
        tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        _cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
        let name = tool.name().to_owned();
        let echo = arguments
            .and_then(|mut args| args.remove("echo"))
            .map(|value| value.to_string())
            .unwrap_or_default();
        let result = CallToolResult::success(vec![ContentBlock::text(format!("{name}:{echo}"))]);
        Box::pin(ready(Ok(result.into())))
    }
}

pub(crate) fn descriptor(name: &str) -> ToolDescriptor {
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

/// 在 `127.0.0.1:0` 上启动服务并完成 MCP 握手；存在访问边界时使用其当前
/// 令牌，后续请求也自动带上。
pub(crate) struct Harness {
    url: String,
    session: Option<String>,
    client: reqwest::Client,
    cancel: CancellationToken,
    gateway: Option<Arc<Gateway>>,
}

impl Harness {
    pub(crate) async fn start(tools: Arc<ToolRegistry>) -> Self {
        Self::launch(tools, Arc::new(Echo), Arc::new(AllowAll), None).await
    }

    pub(crate) async fn start_with(
        tools: Arc<ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
    ) -> Self {
        Self::launch(tools, invoker, Arc::new(AllowAll), None).await
    }

    pub(crate) async fn start_with_grants(
        tools: Arc<ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
        grants: Arc<dyn GrantLookup>,
    ) -> Self {
        Self::launch(tools, invoker, grants, None).await
    }

    pub(crate) async fn start_behind(
        tools: Arc<ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
        gateway: Arc<Gateway>,
    ) -> Self {
        Self::launch(tools, invoker, Arc::new(AllowAll), Some(gateway)).await
    }

    async fn launch(
        tools: Arc<ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
        grants: Arc<dyn GrantLookup>,
        gateway: Option<Arc<Gateway>>,
    ) -> Self {
        let cancel = CancellationToken::new();
        let mut router = axum::Router::new()
            .route_service("/mcp", service(tools, invoker, grants, cancel.clone()));
        if let Some(gateway) = &gateway {
            router = super::gateway::protect(router, gateway.clone());
        }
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
        let mut harness = Self {
            url,
            session: None,
            client: reqwest::Client::new(),
            cancel,
            gateway,
        };
        let token = harness.token();
        let initialize = harness
            .send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "bmmcp-test", "version": "0.0.0"}
                    }
                })
                .to_string(),
                token.as_deref(),
                false,
                None,
            )
            .await;
        assert!(initialize.status().is_success(), "{initialize:?}");
        harness.session = initialize
            .headers()
            .get("Mcp-Session-Id")
            .map(|value| value.to_str().unwrap().to_owned());
        harness
            .notify(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .await;
        harness
    }

    pub(crate) fn token(&self) -> Option<String> {
        self.gateway.as_ref().and_then(|gateway| gateway.token())
    }

    async fn send(
        &self,
        body: String,
        token: Option<&str>,
        session: bool,
        origin: Option<&str>,
    ) -> reqwest::Response {
        let mut request = self
            .client
            .post(&self.url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .body(body);
        if session && let Some(session) = &self.session {
            request = request.header("Mcp-Session-Id", session);
        }
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        if let Some(origin) = origin {
            request = request.header("Origin", origin);
        }
        request.send().await.unwrap()
    }

    pub(crate) async fn post(&self, body: Value) -> Value {
        let token = self.token();
        let response = self
            .send(body.to_string(), token.as_deref(), true, None)
            .await;
        assert!(response.status().is_success(), "{response:?}");
        response_from_body(&response.text().await.unwrap())
    }

    pub(crate) async fn call(&self, id: u32, method: &str, params: Value) -> Value {
        self.post(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await
    }

    /// Issues a call without requiring a JSON-RPC payload. The transport may
    /// answer a cancelled request with keep-alive frames only, which is not a
    /// protocol error but carries nothing to parse.
    pub(crate) async fn call_without_reply(&self, id: u32, method: &str, params: Value) -> String {
        let token = self.token();
        let body = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let response = self
            .send(body.to_string(), token.as_deref(), true, None)
            .await;
        assert!(response.status().is_success(), "{response:?}");
        response.text().await.unwrap()
    }

    pub(crate) async fn notify(&self, body: Value) {
        let token = self.token();
        let response = self
            .send(body.to_string(), token.as_deref(), true, None)
            .await;
        assert!(response.status().is_success(), "{response:?}");
    }

    /// Sends a raw body so the transport's own size guard can reject it
    /// before JSON parsing.
    pub(crate) async fn post_raw(&self, body: String) -> reqwest::StatusCode {
        let token = self.token();
        self.send(body, token.as_deref(), true, None).await.status()
    }

    /// Sends a request with explicit credentials, keeping the session.
    pub(crate) async fn request(
        &self,
        body: Value,
        token: Option<&str>,
        origin: Option<&str>,
    ) -> reqwest::Response {
        self.send(body.to_string(), token, true, origin).await
    }

    pub(crate) async fn status(
        &self,
        body: Value,
        token: Option<&str>,
        origin: Option<&str>,
    ) -> reqwest::StatusCode {
        self.request(body, token, origin).await.status()
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// The streamable transport answers with SSE framing; take the JSON-RPC
/// payload from the first non-empty `data:` event.
pub(crate) fn response_from_body(text: &str) -> Value {
    text.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim)
        .filter(|data| !data.is_empty())
        .find_map(|data| serde_json::from_str::<Value>(data).ok())
        .unwrap_or_else(|| panic!("响应中没有 JSON-RPC 载荷：{text:?}"))
}
