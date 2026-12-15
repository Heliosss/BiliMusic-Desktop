//! MCP service lifecycle (MCP-11).
//!
//! The service only ever binds `127.0.0.1`. `start` moves
//! `disabled → enabling → listening`, `stop` drains through `draining →
//! stopped`, and `disable` additionally parks the service in `disabled`.
//! A port collision is reported as [`ServiceError::PortInUse`] and leaves the
//! service stopped. Mobile foreground/playback gating and the settings UI
//! build on this state machine (MCP-09).

use super::{
    gateway::Gateway,
    policy::GrantLookup,
    transport::{ToolInvoker, service},
};
use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, RwLock},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

/// Loopback bind address; the port is chosen by the caller or by the OS.
const LOOPBACK: Ipv4Addr = Ipv4Addr::LOCALHOST;

/// How long shutdown waits for in-flight requests before giving up.
pub(crate) const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ServiceState {
    Disabled,
    Enabling,
    Listening,
    Draining,
    Stopped,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ServiceError {
    #[error("端口 {port} 已被占用")]
    PortInUse { port: u16 },
    #[error("无法监听回环地址：{0}")]
    Bind(#[from] std::io::Error),
}

struct Running {
    addr: SocketAddr,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
}

enum Status {
    Disabled,
    Enabling,
    Listening(Running),
    Draining,
    Stopped,
}

pub(crate) struct McpService {
    tools: Arc<super::registry::ToolRegistry>,
    invoker: Arc<dyn ToolInvoker>,
    grants: Arc<dyn GrantLookup>,
    gateway: Arc<Gateway>,
    status: RwLock<Status>,
    transition: Mutex<()>,
}

impl McpService {
    pub(crate) fn new(
        tools: Arc<super::registry::ToolRegistry>,
        invoker: Arc<dyn ToolInvoker>,
        grants: Arc<dyn GrantLookup>,
        gateway: Arc<Gateway>,
    ) -> Self {
        Self {
            tools,
            invoker,
            grants,
            gateway,
            status: RwLock::new(Status::Disabled),
            transition: Mutex::new(()),
        }
    }

    pub(crate) async fn state(&self) -> ServiceState {
        match &*self.status.read().await {
            Status::Disabled => ServiceState::Disabled,
            Status::Enabling => ServiceState::Enabling,
            Status::Listening(_) => ServiceState::Listening,
            Status::Draining => ServiceState::Draining,
            Status::Stopped => ServiceState::Stopped,
        }
    }

    /// The bound loopback address while listening.
    pub(crate) async fn address(&self) -> Option<SocketAddr> {
        match &*self.status.read().await {
            Status::Listening(running) => Some(running.addr),
            _ => None,
        }
    }

    /// Binds and serves; starting an already listening service is a no-op that
    /// returns the current address.
    pub(crate) async fn start(&self, port: Option<u16>) -> Result<SocketAddr, ServiceError> {
        let _guard = self.transition.lock().await;
        {
            let mut status = self.status.write().await;
            if let Status::Listening(running) = &*status {
                return Ok(running.addr);
            }
            *status = Status::Enabling;
        }

        let requested = port.unwrap_or(0);
        let listener = match TcpListener::bind((LOOPBACK, requested)).await {
            Ok(listener) => listener,
            Err(error) => {
                *self.status.write().await = Status::Stopped;
                return Err(if error.kind() == std::io::ErrorKind::AddrInUse {
                    ServiceError::PortInUse { port: requested }
                } else {
                    ServiceError::Bind(error)
                });
            }
        };
        let addr = listener.local_addr()?;
        let cancel = CancellationToken::new();
        let router = super::gateway::protect(
            axum::Router::new().route_service(
                "/mcp",
                service(
                    self.tools.clone(),
                    self.invoker.clone(),
                    self.grants.clone(),
                    cancel.clone(),
                ),
            ),
            self.gateway.clone(),
        );
        let stop = cancel.clone();
        let handle = tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, router)
                .with_graceful_shutdown(async move { stop.cancelled().await })
                .await
            {
                eprintln!("MCP 服务退出：{error}");
            }
        });
        *self.status.write().await = Status::Listening(Running {
            addr,
            cancel,
            handle,
        });
        Ok(addr)
    }

    /// Drains in-flight requests and stops listening. Stopping a service that
    /// is not listening is a no-op.
    pub(crate) async fn stop(&self) {
        let _guard = self.transition.lock().await;
        self.stop_locked().await;
    }

    /// Stops if needed and parks the service in `disabled`.
    pub(crate) async fn disable(&self) {
        let _guard = self.transition.lock().await;
        self.stop_locked().await;
        *self.status.write().await = Status::Disabled;
    }

    async fn stop_locked(&self) {
        let running = {
            let mut status = self.status.write().await;
            match std::mem::replace(&mut *status, Status::Draining) {
                Status::Listening(running) => Some(running),
                other => {
                    *status = other;
                    None
                }
            }
        };
        let Some(running) = running else {
            return;
        };
        running.cancel.cancel();
        if tokio::time::timeout(DRAIN_TIMEOUT, running.handle)
            .await
            .is_err()
        {
            eprintln!("MCP 服务未在 {DRAIN_TIMEOUT:?} 内排空");
        }
        *self.status.write().await = Status::Stopped;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{
        gateway::DEFAULT_RATE_WINDOW,
        registry::ToolRegistry,
        test_support::{AllowAll, Echo, descriptor},
    };
    use rmcp::{ErrorData as McpError, model::CallToolResponse};
    use serde_json::{Map, Value, json};
    use std::{future::Future, pin::Pin, sync::Mutex};

    fn gateway() -> Arc<Gateway> {
        Gateway::new(60, DEFAULT_RATE_WINDOW)
    }

    fn service_with_tools() -> (McpService, Arc<Gateway>) {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let gateway = gateway();
        (
            McpService::new(tools, Arc::new(Echo), Arc::new(AllowAll), gateway.clone()),
            gateway,
        )
    }

    async fn initialize(addr: SocketAddr, token: Option<&str>) -> reqwest::Response {
        let mut request = reqwest::Client::new()
            .post(format!("http://{addr}/mcp"))
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        request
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
            .unwrap()
    }

    #[tokio::test]
    async fn service_moves_through_the_state_machine() {
        let (service, gateway) = service_with_tools();
        assert_eq!(service.state().await, ServiceState::Disabled);
        assert!(service.address().await.is_none());

        let addr = service.start(None).await.unwrap();
        assert!(addr.ip().is_loopback());
        assert_eq!(service.state().await, ServiceState::Listening);
        assert_eq!(service.address().await, Some(addr));

        let response = initialize(addr, gateway.token().as_deref()).await;
        assert!(response.status().is_success(), "{response:?}");
        assert!(response.headers().get("Mcp-Session-Id").is_some());

        // A second start is idempotent while listening.
        assert_eq!(service.start(None).await.unwrap(), addr);

        service.stop().await;
        assert_eq!(service.state().await, ServiceState::Stopped);
        assert!(service.address().await.is_none());

        let restarted = service.start(None).await.unwrap();
        assert_eq!(service.state().await, ServiceState::Listening);
        assert_eq!(service.address().await, Some(restarted));
        service.disable().await;
        assert_eq!(service.state().await, ServiceState::Disabled);
        assert!(service.address().await.is_none());
    }

    #[tokio::test]
    async fn port_conflicts_are_reported_and_leave_the_service_stopped() {
        let (first, _) = service_with_tools();
        let addr = first.start(None).await.unwrap();

        let (second, _) = service_with_tools();
        let error = second.start(Some(addr.port())).await.unwrap_err();
        assert!(matches!(error, ServiceError::PortInUse { port } if port == addr.port()));
        assert_eq!(second.state().await, ServiceState::Stopped);

        first.stop().await;
    }

    #[derive(Default)]
    struct Waiting {
        started: tokio::sync::Notify,
        token: Mutex<Option<CancellationToken>>,
    }

    impl ToolInvoker for Waiting {
        fn invoke<'a>(
            &'a self,
            _tool: super::super::registry::RegisteredTool,
            _arguments: Option<Map<String, Value>>,
            cancellation: CancellationToken,
        ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
            *self
                .token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(cancellation);
            self.started.notify_one();
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn stopping_the_service_cancels_inflight_calls() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let invoker = Arc::new(Waiting::default());
        let gateway = gateway();
        let token = gateway.token().expect("token");
        let service = McpService::new(tools, invoker.clone(), Arc::new(AllowAll), gateway.clone());
        let addr = service.start(None).await.unwrap();

        let client = reqwest::Client::new();
        let url = format!("http://{addr}/mcp");
        let initialize = client
            .post(&url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token}"))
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
        let session = initialize
            .headers()
            .get("Mcp-Session-Id")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        client
            .post(&url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token}"))
            .header("Mcp-Session-Id", &session)
            .json(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .send()
            .await
            .unwrap();
        let call = tokio::spawn({
            let client = client.clone();
            let url = url.clone();
            let token = token.clone();
            let session = session.clone();
            async move {
                client
                    .post(&url)
                    .header("Accept", "application/json, text/event-stream")
                    .header("Content-Type", "application/json")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Mcp-Session-Id", &session)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": "bm.tool_search", "arguments": {}}
                    }))
                    .send()
                    .await
            }
        });
        invoker.started.notified().await;
        service.stop().await;
        assert!(
            invoker
                .token
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .is_cancelled(),
            "service stop did not cancel the in-flight call token"
        );
        call.abort();
    }
}
