#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
mod page;
mod preparation;
#[cfg(desktop)]
mod process_limits;
mod protocol;
mod worker;
mod worker_transport;

#[cfg(target_os = "android")]
pub(crate) use page::android::{init as init_android_pages, supported as android_pages_supported};
#[cfg(target_env = "ohos")]
pub(crate) use page::ohos::init as init_ohos_pages;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub use page::{
    PageAssets, PageBounds, PageCallback, PageHooks, PageMotion, PageRequest, PageStage,
    PageStageCallback, PluginPage,
};
pub use preparation::prepare_candidate;

use protocol::{API_VERSION, HostFrame, SOURCE_LIMIT, WorkerFrame};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
};

use worker_transport::{WorkerTransport, WorkerWriter};
const MAX_PARALLEL_CALLS: usize = 16;
const EXECUTIONS_QUEUED: usize = 32;
const OPERATION_TIMEOUT: Duration = Duration::from_secs(60);
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(10);
const PIPE_WRITE_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_BUDGET: Duration = Duration::from_millis(500);
pub(super) const PLATFORM_SOURCE: &str =
    include_str!("../../../packages/plugin-platform/platform.js");

#[derive(Clone, Debug, Deserialize, Serialize, thiserror::Error)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[error("{code}: {message}")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginFailure {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

impl PluginFailure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retry_at_ms: None,
            field: None,
        }
    }

    fn disconnected() -> Self {
        Self::new("stale_context", "插件运行实例已结束")
    }

    fn stopped() -> Self {
        Self::new("cancelled", "插件操作已取消")
    }

    fn protocol() -> Self {
        Self::new("internal", "插件进程消息无效")
    }
}

#[derive(Clone, Debug)]
pub struct PluginCall {
    pub method: String,
    pub args: Vec<Value>,
    /// Set from the host's invocation, independently of any worker-sent fields.
    pub invocation: String,
    pub context: Value,
    pub programmatic: bool,
    pub cancelled: watch::Receiver<bool>,
    pub deadline: Option<tokio::time::Instant>,
}

pub type HostCallback = Arc<
    dyn Fn(PluginCall) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send>>
        + Send
        + Sync,
>;

type Outcome = Result<Value, PluginFailure>;

pub(crate) type RuntimeObserver =
    Arc<dyn Fn(&str, RuntimePhase, Duration, Option<&PluginFailure>) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RuntimePhase {
    Activate,
    Queue,
    Execute,
    Capability,
    Deactivate,
    Exit,
}

struct Execution {
    method: String,
    args: Value,
    completion: oneshot::Sender<Outcome>,
    queued_at: Instant,
    deadline: Option<tokio::time::Instant>,
    operation_id: Option<String>,
}

pub struct PluginRuntime {
    queue: mpsc::Sender<Execution>,
    stop: watch::Sender<bool>,
    shutdown: watch::Sender<Option<Deactivation>>,
    observer: Option<RuntimeObserver>,
}

#[derive(Clone)]
struct Deactivation {
    context: Value,
    deadline: tokio::time::Instant,
    started_at: Instant,
}

impl PluginRuntime {
    pub async fn start(
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch(source, activation, host, false, None).await
    }

    #[cfg(desktop)]
    #[doc(hidden)]
    pub async fn start_with_executable(
        executable: &std::path::Path,
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn_executable(executable)?,
            source,
            activation,
            host,
            false,
            None,
        )
        .await
    }

    pub(crate) async fn start_observed(
        source: String,
        activation: Value,
        host: HostCallback,
        observer: RuntimeObserver,
    ) -> Result<Self, PluginFailure> {
        Self::launch(source, activation, host, false, Some(observer)).await
    }

    async fn probe(
        source: String,
        context: Value,
        host: HostCallback,
    ) -> Result<(), PluginFailure> {
        let runtime = tokio::time::timeout(
            PREPARATION_TIMEOUT,
            Self::launch(source, context, host, true, None),
        )
        .await
        .map_err(|_| PluginFailure::new("timeout", "插件更新准备超时"))??;
        runtime.stop();
        Ok(())
    }

    async fn launch(
        source: String,
        activation: Value,
        host: HostCallback,
        preparing: bool,
        observer: Option<RuntimeObserver>,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn()?,
            source,
            activation,
            host,
            preparing,
            observer,
        )
        .await
    }

    #[cfg(all(unix, test))]
    async fn start_embedded(
        source: String,
        activation: Value,
        host: HostCallback,
    ) -> Result<Self, PluginFailure> {
        Self::launch_with_transport(
            WorkerTransport::spawn_embedded()?,
            source,
            activation,
            host,
            false,
            None,
        )
        .await
    }

    async fn launch_with_transport(
        (mut transport, stdin, mut stdout): (
            WorkerTransport,
            WorkerWriter,
            worker_transport::WorkerReader,
        ),
        source: String,
        activation: Value,
        host: HostCallback,
        preparing: bool,
        observer: Option<RuntimeObserver>,
    ) -> Result<Self, PluginFailure> {
        let activated_at = Instant::now();
        if source.is_empty() {
            return Err(PluginFailure::new("limit_exceeded", "插件入口源码为空"));
        }
        if source.len() > SOURCE_LIMIT {
            return Err(PluginFailure::new(
                "limit_exceeded",
                format!(
                    "插件代码大小超出运行限额（{} 字节，上限 {} 字节）",
                    source.len(),
                    SOURCE_LIMIT
                ),
            ));
        }
        let (outbound, mut queue) = mpsc::channel::<Execution>(EXECUTIONS_QUEUED);
        let (stop, mut stop_signal) = watch::channel(false);
        let (shutdown, mut shutdown_signal) = watch::channel(None::<Deactivation>);
        let (ready, ready_signal) = oneshot::channel();
        let (frames, incoming) = mpsc::channel::<WorkerFrame>(MAX_PARALLEL_CALLS);
        let reader = tokio::spawn(async move {
            while let Ok(Some(frame)) = protocol::read_async(&mut stdout).await {
                if frames.send(frame).await.is_err() {
                    break;
                }
            }
        });

        let connection_observer = observer.clone();
        tokio::spawn(async move {
            let activation_id = uuid::Uuid::new_v4().to_string();
            let mut connection = Connection {
                stdin,
                incoming,
                host,
                last_call_id: 0,
                observer: connection_observer,
            };
            let handshake = connection
                .exchange(
                    HostFrame::Start {
                        protocol: API_VERSION,
                        source,
                        activation: activation.clone(),
                        preparing,
                    },
                    if preparing { "prepare" } else { "activate" },
                    activation,
                    Completion::Startup(&mut stop_signal),
                    &activation_id,
                    None,
                )
                .await;
            let ready_result = handshake
                .map_err(|error| {
                    if error.code == "stale_context" {
                        PluginFailure::new("internal", "插件运行进程未完成启动")
                    } else {
                        error
                    }
                })
                .and_then(|outcome| outcome.map(|_| ()));
            let started = ready_result.is_ok();
            connection.observe(
                &activation_id,
                RuntimePhase::Activate,
                activated_at,
                ready_result.as_ref().err(),
            );
            if ready.send(ready_result).is_ok() && started && !preparing {
                let mut next_id: u64 = 0;
                while shutdown_signal.borrow().is_none() {
                    let Some(mut task) = (tokio::select! {
                        biased;
                        _ = stop_signal.changed() => None,
                        _ = shutdown_signal.changed() => None,
                        _ = transport.wait() => None,
                        next = queue.recv() => next,
                    }) else {
                        break;
                    };
                    if task.completion.is_closed() {
                        continue;
                    }
                    if task
                        .deadline
                        .is_some_and(|limit| limit <= tokio::time::Instant::now())
                    {
                        let _ = task
                            .completion
                            .send(Err(PluginFailure::new("timeout", "插件执行已超时")));
                        continue;
                    }
                    next_id += 1;
                    let operation = task
                        .operation_id
                        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    connection.observe(&operation, RuntimePhase::Queue, task.queued_at, None);
                    let started_at = Instant::now();
                    let frame = HostFrame::Invoke {
                        id: next_id,
                        method: task.method.clone(),
                        args: task.args.clone(),
                    };
                    let result = connection
                        .exchange(
                            frame,
                            &task.method,
                            task.args,
                            Completion::Invocation {
                                id: next_id,
                                caller: &mut task.completion,
                                stop: &mut stop_signal,
                                shutdown: Some(&mut shutdown_signal),
                            },
                            &operation,
                            task.deadline,
                        )
                        .await;
                    let failure = match &result {
                        Ok(outcome) => outcome.as_ref().err(),
                        Err(error) => Some(error),
                    };
                    connection.observe(&operation, RuntimePhase::Execute, started_at, failure);
                    match result {
                        Ok(outcome) => {
                            let _ = task.completion.send(outcome);
                        }
                        Err(failure) => {
                            let _ = task.completion.send(Err(failure));
                            break;
                        }
                    }
                }
                let cleanup = shutdown_signal.borrow_and_update().clone();
                if let Some(Deactivation {
                    context,
                    deadline,
                    started_at,
                }) = cleanup
                {
                    let (mut caller, result) = oneshot::channel();
                    let id = next_id + 1;
                    let cleanup =
                        if *stop_signal.borrow() || deadline <= tokio::time::Instant::now() {
                            Err(PluginFailure::new("timeout", "插件停用已达到回收时限"))
                        } else {
                            tokio::time::timeout_at(
                                deadline,
                                connection.exchange(
                                    HostFrame::Invoke {
                                        id,
                                        method: "deactivate".into(),
                                        args: context.clone(),
                                    },
                                    "deactivate",
                                    context,
                                    Completion::Invocation {
                                        id,
                                        caller: &mut caller,
                                        stop: &mut stop_signal,
                                        shutdown: None,
                                    },
                                    &activation_id,
                                    None,
                                ),
                            )
                            .await
                            .map_err(|_| PluginFailure::new("timeout", "插件停用已达到回收时限"))
                            .and_then(|outcome| outcome)
                            .and_then(|outcome| outcome)
                        };
                    connection.observe(
                        &activation_id,
                        RuntimePhase::Deactivate,
                        started_at,
                        cleanup.as_ref().err(),
                    );
                    drop(result);
                }
                if !*stop_signal.borrow() && shutdown_signal.borrow().is_none() {
                    let failure = PluginFailure::new("plugin_worker_exit", "插件进程意外结束");
                    connection.observe(
                        &activation_id,
                        RuntimePhase::Exit,
                        activated_at,
                        Some(&failure),
                    );
                }
            }
            reader.abort();
            transport.stop().await;
        });

        let runtime = Self {
            queue: outbound,
            stop,
            shutdown,
            observer,
        };
        ready_signal
            .await
            .map_err(|_| PluginFailure::disconnected())??;
        Ok(runtime)
    }

    pub async fn invoke(&self, method: &str, args: Value) -> Outcome {
        self.invoke_with_budget(method, args, None, None).await
    }

    pub async fn invoke_with_budget(
        &self,
        method: &str,
        args: Value,
        deadline: Option<tokio::time::Instant>,
        operation_id: Option<String>,
    ) -> Outcome {
        if deadline.is_some_and(|limit| limit <= tokio::time::Instant::now()) {
            return Err(PluginFailure::new("timeout", "插件执行已超时"));
        }
        if self.shutdown.borrow().is_some() {
            return Err(PluginFailure::stopped());
        }
        if !matches!(
            method,
            "command" | "view" | "event" | "extension" | "tool" | "$standard"
        ) {
            return Err(PluginFailure::new("invalid_argument", "插件调用类型无效"));
        }
        let (completion, result) = oneshot::channel();
        let queued_at = Instant::now();
        let diagnostic_id = operation_id.clone();
        let sent = self
            .queue
            .try_send(Execution {
                method: method.to_owned(),
                args,
                completion,
                queued_at,
                deadline,
                operation_id,
            })
            .map_err(|failure| match failure {
                mpsc::error::TrySendError::Full(_) => {
                    PluginFailure::new("busy", "插件执行队列已满")
                }
                mpsc::error::TrySendError::Closed(_) => PluginFailure::disconnected(),
            });
        if let Err(error) = &sent
            && let Some(observer) = &self.observer
        {
            observer(
                &diagnostic_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                RuntimePhase::Queue,
                queued_at.elapsed(),
                Some(error),
            );
        }
        sent?;
        result.await.map_err(|_| PluginFailure::disconnected())?
    }

    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }

    pub(crate) fn begin_deactivation(&self, reason: &'static str) {
        let started_at = Instant::now();
        let wall_deadline = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            + SHUTDOWN_BUDGET;
        let deadline = tokio::time::Instant::now() + SHUTDOWN_BUDGET;
        self.shutdown.send_if_modified(|pending| {
            if pending.is_some() {
                return false;
            }
            *pending = Some(Deactivation {
                context: json!({"reason": reason, "deadlineMs": wall_deadline.as_millis() as u64}),
                deadline,
                started_at,
            });
            true
        });
    }

    pub(crate) async fn finish_deactivation(&self) {
        let deadline = self.shutdown.borrow().as_ref().map(|stop| stop.deadline);
        if let Some(deadline) = deadline
            && tokio::time::timeout_at(deadline, self.closed())
                .await
                .is_err()
        {
            self.stop();
            self.closed().await;
        }
    }

    pub fn is_running(&self) -> bool {
        !*self.stop.borrow() && self.shutdown.borrow().is_none() && !self.queue.is_closed()
    }

    pub async fn closed(&self) {
        self.queue.closed().await;
    }
}

impl Drop for PluginRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Connection {
    stdin: WorkerWriter,
    incoming: mpsc::Receiver<WorkerFrame>,
    host: HostCallback,
    last_call_id: u64,
    observer: Option<RuntimeObserver>,
}

enum Completion<'a> {
    Startup(&'a mut watch::Receiver<bool>),
    Invocation {
        id: u64,
        caller: &'a mut oneshot::Sender<Outcome>,
        stop: &'a mut watch::Receiver<bool>,
        shutdown: Option<&'a mut watch::Receiver<Option<Deactivation>>>,
    },
}

impl Completion<'_> {
    async fn cancelled(&mut self, caller_pending: bool) -> bool {
        match self {
            Self::Startup(stop) => {
                let _ = stop.changed().await;
                true
            }
            Self::Invocation {
                caller,
                stop,
                shutdown,
                ..
            } => tokio::select! {
                _ = stop.changed() => true,
                _ = caller.closed(), if caller_pending => false,
                _ = async {
                    match shutdown {
                        Some(shutdown) => { let _ = shutdown.wait_for(Option::is_some).await; }
                        None => std::future::pending::<()>().await,
                    }
                }, if caller_pending => false,
            },
        }
    }
}

const CANCEL_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, PartialEq, Eq)]
enum InvocationAbort {
    Active,
    CallerCancelled,
    TimedOut,
}

impl InvocationAbort {
    fn error(self) -> PluginFailure {
        match self {
            Self::Active | Self::CallerCancelled => PluginFailure::stopped(),
            Self::TimedOut => PluginFailure::new("timeout", "插件执行已超时"),
        }
    }
}

impl Connection {
    fn observe(
        &self,
        operation: &str,
        phase: RuntimePhase,
        start: Instant,
        failure: Option<&PluginFailure>,
    ) {
        if let Some(observer) = &self.observer {
            observer(operation, phase, start.elapsed(), failure);
        }
    }

    async fn write(
        &mut self,
        frame: &HostFrame,
        completion: &mut Completion<'_>,
    ) -> Result<(), PluginFailure> {
        tokio::select! {
            biased;
            _ = completion.cancelled(false) => Err(PluginFailure::stopped()),
            result = tokio::time::timeout(PIPE_WRITE_TIMEOUT, protocol::write_async(&mut self.stdin, frame)) => {
                result.map_err(|_| PluginFailure::new("timeout", "插件进程未接收消息"))?
                    .map_err(|_| PluginFailure::protocol())
            }
        }
    }

    async fn exchange(
        &mut self,
        frame: HostFrame,
        invocation: &str,
        context: Value,
        mut completion: Completion<'_>,
        operation: &str,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<Outcome, PluginFailure> {
        let effective_deadline = match deadline {
            Some(limit) => limit.min(tokio::time::Instant::now() + OPERATION_TIMEOUT),
            None => tokio::time::Instant::now() + OPERATION_TIMEOUT,
        };
        let is_invocation = matches!(completion, Completion::Invocation { .. });
        self.write(&frame, &mut completion).await?;
        let mut active = std::collections::HashMap::<u64, watch::Sender<bool>>::new();
        let mut work = JoinSet::new();
        let mut abort = InvocationAbort::Active;
        let timeout = tokio::time::sleep_until(effective_deadline);
        tokio::pin!(timeout);
        let drain = tokio::time::sleep_until(effective_deadline);
        tokio::pin!(drain);
        let outcome = loop {
            tokio::select! {
                biased;
                stop = completion.cancelled(abort == InvocationAbort::Active) => {
                    if stop {
                        break Err(PluginFailure::stopped());
                    }
                    abort = InvocationAbort::CallerCancelled;
                    for cancel in active.values() {
                        let _ = cancel.send(true);
                    }
                    drain
                        .as_mut()
                        .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
                },
                _ = &mut timeout, if abort == InvocationAbort::Active => {
                    if !is_invocation {
                        break Err(PluginFailure::new("timeout", "插件执行已超时"));
                    }
                    abort = InvocationAbort::TimedOut;
                    for cancel in active.values() {
                        let _ = cancel.send(true);
                    }
                    drain
                        .as_mut()
                        .reset(tokio::time::Instant::now() + CANCEL_DRAIN_TIMEOUT);
                },
                _ = &mut drain, if abort != InvocationAbort::Active => {
                    break Err(abort.error());
                },
                frame = self.incoming.recv() => match frame {
                    Some(WorkerFrame::Call { id, method, args, programmatic }) => {
                        if id <= self.last_call_id || !valid_method(&method) || args.len() > 32 {
                            break Err(PluginFailure::protocol());
                        }
                        self.last_call_id = id;
                        if abort != InvocationAbort::Active {
                            let outcome = Err(abort.error());
                            if let Err(error) = self.write(&HostFrame::Complete { id, outcome }, &mut completion).await {
                                break Err(error);
                            }
                            continue;
                        }
                        if active.len() >= MAX_PARALLEL_CALLS {
                            break Err(PluginFailure::new("limit_exceeded", "插件运行中的调用数量过多"));
                        }
                        let (cancel, mut cancelled) = watch::channel(false);
                        let host = self.host.clone();
                        let observer = self.observer.clone();
                        let operation = operation.to_owned();
                        let mut trusted_context = context.clone();
                        if programmatic
                            && let Some(context) = trusted_context.as_object_mut() {
                                context.insert("userInitiated".into(), Value::Bool(false));
                                if let Some(nested) = context.get_mut("context").and_then(Value::as_object_mut) {
                                    nested.insert("userInitiated".into(), Value::Bool(false));
                                }
                            }
                        let call = PluginCall { method, args, invocation: invocation.to_owned(), context: trusted_context, programmatic, cancelled: cancelled.clone(), deadline: Some(effective_deadline) };
                        active.insert(id, cancel);
                        work.spawn(async move {
                            let started_at = Instant::now();
                            let track = !call.method.starts_with('$') && call.invocation != "deactivate";
                            let outcome = tokio::select! {
                                _ = cancelled.changed() => Err(PluginFailure::stopped()),
                                outcome = async {
                                    if call.method == "$delay" {
                                        delay(&call.args).await
                                    } else {
                                        host(call).await
                                    }
                                } => outcome,
                            };
                            if track && let Some(observer) = observer {
                                observer(&operation, RuntimePhase::Capability, started_at.elapsed(), outcome.as_ref().err());
                            }
                            (id, outcome)
                        });
                    }
                    Some(WorkerFrame::Cancel { id }) => {
                        if let Some(cancel) = active.get(&id) {
                            let _ = cancel.send(true);
                        }
                    }
                    Some(WorkerFrame::Ready { protocol: API_VERSION, outcome }) if matches!(completion, Completion::Startup(_)) => break Ok(outcome),
                    Some(WorkerFrame::Return { id, outcome }) if matches!(completion, Completion::Invocation { id: expected, .. } if id == expected) => {
                        break Ok(if abort != InvocationAbort::Active { Err(abort.error()) } else { outcome });
                    }
                    Some(_) => break Err(PluginFailure::protocol()),
                    None => break Err(PluginFailure::disconnected()),
                },
                result = work.join_next(), if !work.is_empty() => {
                    let Some(Ok((id, mut outcome))) = result else { break Err(PluginFailure::protocol()); };
                    active.remove(&id);
                    if abort != InvocationAbort::Active {
                        outcome = Err(abort.error());
                    }
                    if let Err(error) = self.write(&HostFrame::Complete { id, outcome }, &mut completion).await {
                        break Err(error);
                    }
                }
            }
        };
        for cancel in active.values() {
            let _ = cancel.send(true);
        }
        work.abort_all();
        outcome
    }
}

async fn delay(args: &[Value]) -> Outcome {
    let millis = match args {
        [value] => value.as_u64().filter(|millis| *millis <= 15_000),
        _ => None,
    }
    .ok_or_else(|| PluginFailure::new("invalid_argument", "插件定时器时长无效"))?;
    tokio::time::sleep(Duration::from_millis(millis)).await;
    Ok(Value::Null)
}

fn valid_method(method: &str) -> bool {
    (1..=120).contains(&method.len())
        && method
            .bytes()
            .all(|character| character.is_ascii_alphanumeric() || b"_.$".contains(&character))
}

/// Runs before creating a Tauri builder, loading app storage or opening windows.
#[cfg(desktop)]
pub fn run_worker_if_requested() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new(worker_transport::WORKER_ARG))
        && args.next().is_none()
    {
        Some(
            if process_limits::apply()
                .and_then(|()| worker::run(std::io::stdin().lock(), std::io::stdout().lock()))
                .is_ok()
            {
                0
            } else {
                1
            },
        )
    } else {
        None
    }
}

#[cfg(all(unix, test))]
async fn start_embedded_for_test(
    source: String,
    activation: Value,
    host: HostCallback,
) -> Result<PluginRuntime, PluginFailure> {
    PluginRuntime::start_embedded(source, activation, host).await
}

#[cfg(all(unix, test))]
mod tests {
    use super::*;
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::sync::Notify;

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('first', async () => {
                await sdk.host.getInfo();
                return 'first-done';
            });
            sdk.commands.bind('second', async () => {
                await sdk.workspace.getAppearance();
                return 'second-done';
            });
            sdk.commands.bind('probe', async () => {
                await sdk.host.getInfo();
                return 'probe-done';
            });
        }
    "#;

    fn command(id: &str) -> Value {
        json!({"id": id, "args": null, "context": {}})
    }

    #[tokio::test]
    async fn queued_invocation_skipped_when_caller_cancels_before_dequeue() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let second_ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let release = release.clone();
            let second_ran = second_ran.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let release = release.clone();
                let second_ran = second_ran.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            let _ = started.send(());
                            release.notified().await;
                            Ok(json!({"platform": "test"}))
                        }
                        "workspace.getAppearance" => {
                            second_ran.store(true, Ordering::SeqCst);
                            Ok(json!({}))
                        }
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut first = Box::pin(runtime.invoke("command", command("first")));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        let mut second = Box::pin(runtime.invoke("command", command("second")));
        tokio::select! {
            result = &mut second => panic!("second finished early: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        drop(second);
        release.notify_one();
        let first_result = tokio::time::timeout(Duration::from_secs(2), &mut first)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_result, json!("first-done"));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!second_ran.load(Ordering::SeqCst));
        runtime.stop();
    }

    #[tokio::test]
    async fn active_invocation_cancels_downstream_host_call_when_dropped() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let cancelled_slot = Arc::new(Mutex::new(None::<watch::Receiver<bool>>));
        let host: HostCallback = {
            let cancelled_slot = cancelled_slot.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let cancelled_slot = cancelled_slot.clone();
                Box::pin(async move {
                    *cancelled_slot.lock().unwrap() = Some(call.cancelled.clone());
                    let _ = started.send(());
                    std::future::pending::<Result<Value, PluginFailure>>().await
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut probe = Box::pin(runtime.invoke("command", command("probe")));
        tokio::select! {
            result = &mut probe => panic!("probe finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        drop(probe);
        let mut cancelled = cancelled_slot.lock().unwrap().take().unwrap();
        tokio::time::timeout(Duration::from_secs(1), cancelled.wait_for(|value| *value))
            .await
            .unwrap()
            .unwrap();
        assert!(*cancelled.borrow());
        runtime.stop();
    }

    #[tokio::test]
    async fn invoke_with_budget_enforces_shared_deadline_across_queue_and_execution() {
        // (a) A pre-expired deadline is rejected before queueing.
        let ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let ran = ran.clone();
            Arc::new(move |_call: PluginCall| {
                let ran = ran.clone();
                Box::pin(async move {
                    ran.store(true, Ordering::SeqCst);
                    Ok(json!({"platform": "test"}))
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let error = runtime
            .invoke_with_budget(
                "command",
                command("probe"),
                Some(tokio::time::Instant::now()),
                Some("expired-operation".into()),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert!(!ran.load(Ordering::SeqCst));
        runtime.stop();

        // (b) A tight budget times out an invocation blocked in a host call and
        // propagates the effective deadline into PluginCall.
        let captured_deadline = Arc::new(Mutex::new(None::<tokio::time::Instant>));
        let host: HostCallback = {
            let captured_deadline = captured_deadline.clone();
            Arc::new(move |call: PluginCall| {
                let captured_deadline = captured_deadline.clone();
                Box::pin(async move {
                    *captured_deadline.lock().unwrap() = call.deadline;
                    std::future::pending::<Result<Value, PluginFailure>>().await
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(200);
        let error = tokio::time::timeout(
            Duration::from_secs(2),
            runtime.invoke_with_budget(
                "command",
                command("probe"),
                Some(deadline),
                Some("budget-operation".into()),
            ),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert_eq!(*captured_deadline.lock().unwrap(), Some(deadline));
        runtime.stop();

        // (c) A queued invocation whose deadline expires behind an earlier
        // invocation returns timeout without running inside the worker.
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let release = Arc::new(Notify::new());
        let second_ran = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let release = release.clone();
            let second_ran = second_ran.clone();
            Arc::new(move |call: PluginCall| {
                let started = started_tx.clone();
                let release = release.clone();
                let second_ran = second_ran.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            let _ = started.send(());
                            release.notified().await;
                            Ok(json!({"platform": "test"}))
                        }
                        "workspace.getAppearance" => {
                            second_ran.store(true, Ordering::SeqCst);
                            Ok(json!({}))
                        }
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let mut first = Box::pin(runtime.invoke("command", command("first")));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(60);
        let mut second = Box::pin(runtime.invoke_with_budget(
            "command",
            command("second"),
            Some(deadline),
            Some("queued-operation".into()),
        ));
        tokio::select! {
            result = &mut second => panic!("second finished early: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(120)) => {}
        }
        release.notify_one();
        let first_result = tokio::time::timeout(Duration::from_secs(2), &mut first)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_result, json!("first-done"));
        let error = tokio::time::timeout(Duration::from_secs(2), &mut second)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert!(!second_ran.load(Ordering::SeqCst));
        runtime.stop();
    }

    #[tokio::test]
    async fn embedded_single_invocation_timeout_cancels_downstream_and_keeps_runtime_alive() {
        let (started_tx, mut started_rx) = mpsc::unbounded_channel::<()>();
        let cancelled = Arc::new(AtomicBool::new(false));
        let completed = Arc::new(AtomicBool::new(false));
        let host: HostCallback = {
            let cancelled = cancelled.clone();
            let completed = completed.clone();
            Arc::new(move |mut call: PluginCall| {
                let started = started_tx.clone();
                let cancelled = cancelled.clone();
                let completed = completed.clone();
                Box::pin(async move {
                    match call.method.as_str() {
                        "host.getInfo" => {
                            struct CancelDrop {
                                signal: watch::Receiver<bool>,
                                flag: Arc<AtomicBool>,
                            }
                            impl Drop for CancelDrop {
                                fn drop(&mut self) {
                                    if *self.signal.borrow() {
                                        self.flag.store(true, Ordering::SeqCst);
                                    }
                                }
                            }
                            let _guard = CancelDrop {
                                signal: call.cancelled.clone(),
                                flag: cancelled,
                            };
                            let _ = started.send(());
                            tokio::select! {
                                _ = call.cancelled.changed() => Err(PluginFailure::stopped()),
                                _ = tokio::time::sleep(Duration::from_millis(600)) => {
                                    completed.store(true, Ordering::SeqCst);
                                    Ok(json!({"platform": "test"}))
                                }
                            }
                        }
                        "workspace.getAppearance" => Ok(json!({"theme": "light"})),
                        _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                    }
                })
            })
        };
        let runtime = start_embedded_for_test(SOURCE.into(), json!({"reason": "command"}), host)
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(160);
        let mut first = Box::pin(runtime.invoke_with_budget(
            "command",
            command("first"),
            Some(deadline),
            Some("embedded-timeout-a".into()),
        ));
        tokio::select! {
            result = &mut first => panic!("first finished early: {result:?}"),
            started = started_rx.recv() => assert!(started.is_some()),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let second = runtime.invoke("command", command("second"));
        let (first_res, second_res) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(first, second)
        })
        .await
        .unwrap();
        assert_eq!(first_res.unwrap_err().code, "timeout");
        assert!(cancelled.load(Ordering::SeqCst));
        assert!(!completed.load(Ordering::SeqCst));
        assert_eq!(second_res.unwrap(), json!("second-done"));
        assert!(runtime.is_running());
        let third_res = tokio::time::timeout(
            Duration::from_secs(2),
            runtime.invoke("command", command("second")),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(third_res, json!("second-done"));
        runtime.stop();
    }
}
