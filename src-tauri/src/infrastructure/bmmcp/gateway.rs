//! MCP 本地服务边界（MCP-05）：Bearer 令牌、限流与来源校验。
//!
//! 每个服务一份访问令牌，客户端在 `Authorization: Bearer` 中携带；令牌可
//! 轮换或撤销，缺失或无效时返回 `401` 与 `WWW-Authenticate`。请求按固定
//! 窗口限流（默认 60 次/分），超限返回 `429` 与 `Retry-After`。Host 与
//! Origin 校验由传输层完成：只接受回环 Host，带 Origin 的浏览器请求一律
//! 拒绝。服务只应绑定回环地址，绑定与状态机归 MCP-11。

use axum::{
    extract::{Request, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, RETRY_AFTER, WWW_AUTHENTICATE},
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

pub(crate) const DEFAULT_RATE_LIMIT: u32 = 60;
pub(crate) const DEFAULT_RATE_WINDOW: Duration = Duration::from_secs(60);

/// 访问令牌：`rotate` 换发并立即作废旧令牌，`revoke` 使服务在换发前不可用。
struct ServiceToken {
    current: Mutex<Option<String>>,
}

impl ServiceToken {
    fn issue() -> Self {
        Self {
            current: Mutex::new(Some(new_token())),
        }
    }

    fn rotate(&self) -> String {
        let token = new_token();
        *lock(&self.current) = Some(token.clone());
        token
    }

    fn revoke(&self) {
        *lock(&self.current) = None;
    }

    fn current(&self) -> Option<String> {
        lock(&self.current).clone()
    }

    fn accepts(&self, presented: Option<&str>) -> bool {
        match (lock(&self.current).as_deref(), presented) {
            (Some(expected), Some(actual)) => {
                constant_time_eq(expected.as_bytes(), actual.as_bytes())
            }
            _ => false,
        }
    }
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn constant_time_eq(expected: &[u8], actual: &[u8]) -> bool {
    expected.len() == actual.len()
        && expected
            .iter()
            .zip(actual)
            .fold(0u8, |diff, (left, right)| diff | (left ^ right))
            == 0
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 固定窗口限流。
struct RateLimiter {
    limit: u32,
    window: Duration,
    state: Mutex<Window>,
}

struct Window {
    started: Instant,
    count: u32,
}

impl RateLimiter {
    fn new(limit: u32, window: Duration) -> Self {
        Self {
            limit,
            window,
            state: Mutex::new(Window {
                started: Instant::now(),
                count: 0,
            }),
        }
    }

    /// 允许时返回 `Ok(())`，否则返回建议的重试等待时间。
    fn check(&self) -> Result<(), Duration> {
        let mut state = lock(&self.state);
        let now = Instant::now();
        let elapsed = now.duration_since(state.started);
        if elapsed >= self.window {
            *state = Window {
                started: now,
                count: 0,
            };
        }
        if state.count >= self.limit {
            return Err(self.window.saturating_sub(elapsed));
        }
        state.count += 1;
        Ok(())
    }
}

/// 单个 MCP 服务的访问边界。
pub(crate) struct Gateway {
    token: ServiceToken,
    limiter: RateLimiter,
}

impl Gateway {
    pub(crate) fn new(limit: u32, window: Duration) -> Arc<Self> {
        Arc::new(Self {
            token: ServiceToken::issue(),
            limiter: RateLimiter::new(limit, window),
        })
    }

    /// 当前令牌，供宿主写入客户端配置；撤销后为 `None`。
    pub(crate) fn token(&self) -> Option<String> {
        self.token.current()
    }

    /// 换发令牌并返回新值，旧令牌立即失效。
    pub(crate) fn rotate(&self) -> String {
        self.token.rotate()
    }

    /// 撤销令牌，服务在再次换发前拒绝所有请求。
    pub(crate) fn revoke(&self) {
        self.token.revoke();
    }
}

/// 给已挂载的路由加上令牌与限流检查。
pub(crate) fn protect(router: axum::Router, gateway: Arc<Gateway>) -> axum::Router {
    router.layer(axum::middleware::from_fn_with_state(gateway, guard))
}

async fn guard(State(gateway): State<Arc<Gateway>>, request: Request, next: Next) -> Response {
    if !gateway.token.accepts(bearer(request.headers())) {
        return unauthorized();
    }
    match gateway.limiter.check() {
        Ok(()) => next.run(request).await,
        Err(retry_after) => too_many_requests(retry_after),
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = headers.get(AUTHORIZATION)?.to_str().ok()?.split_once(' ')?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

fn unauthorized() -> Response {
    let mut response = (StatusCode::UNAUTHORIZED, "缺少或无效的访问令牌").into_response();
    response.headers_mut().insert(
        WWW_AUTHENTICATE,
        HeaderValue::from_static("Bearer realm=\"bmmcp\""),
    );
    response
}

fn too_many_requests(retry_after: Duration) -> Response {
    let seconds = retry_after.as_millis().div_ceil(1000).max(1).to_string();
    let mut response = (StatusCode::TOO_MANY_REQUESTS, "请求过于频繁").into_response();
    if let Ok(value) = HeaderValue::from_str(&seconds) {
        response.headers_mut().insert(RETRY_AFTER, value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::{
        registry::ToolRegistry,
        test_support::{Echo, Harness, descriptor},
    };
    use serde_json::json;

    fn listing() -> serde_json::Value {
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    }

    #[tokio::test]
    async fn tokens_are_required_and_rotatable() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let gateway = Gateway::new(DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW);
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway.clone()).await;

        let response = harness.request(listing(), None, None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response
                .headers()
                .get(WWW_AUTHENTICATE)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer realm=\"bmmcp\""
        );
        assert_eq!(
            harness.status(listing(), Some("wrong"), None).await,
            StatusCode::UNAUTHORIZED
        );

        let old = gateway.token().expect("token");
        let rotated = gateway.rotate();
        assert_eq!(
            harness.status(listing(), Some(&old), None).await,
            StatusCode::UNAUTHORIZED
        );
        let listed = harness.call(2, "tools/list", json!({})).await;
        assert_eq!(listed["result"]["tools"][0]["name"], "bm.tool_search");
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::OK
        );

        gateway.revoke();
        assert_eq!(
            harness.status(listing(), Some(&rotated), None).await,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn browser_origins_are_rejected() {
        let tools = Arc::new(ToolRegistry::new());
        let gateway = Gateway::new(DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW);
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway).await;
        let token = harness.token();

        let response = harness
            .request(listing(), token.as_deref(), Some("http://evil.example"))
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            harness
                .status(listing(), token.as_deref(), Some("http://evil.example"))
                .await,
            StatusCode::FORBIDDEN
        );
        // 无 Origin 的原生客户端不受影响。
        assert_eq!(
            harness.status(listing(), token.as_deref(), None).await,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn requests_are_rate_limited_with_retry_after() {
        let tools = Arc::new(ToolRegistry::new());
        // 握手用掉两次请求（initialize 与 initialized 通知）。
        let gateway = Gateway::new(3, DEFAULT_RATE_WINDOW);
        let harness = Harness::start_behind(tools, Arc::new(Echo), gateway).await;

        assert_eq!(
            harness
                .status(listing(), harness.token().as_deref(), None)
                .await,
            StatusCode::OK
        );
        let response = harness
            .request(listing(), harness.token().as_deref(), None)
            .await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            response
                .headers()
                .get(RETRY_AFTER)
                .unwrap()
                .to_str()
                .unwrap(),
            "60"
        );
    }
}
