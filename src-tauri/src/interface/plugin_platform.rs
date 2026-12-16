use crate::{
    infrastructure::{
        bmmcp::registry::ToolRegistry,
        database::{Database, account_session},
        diagnostics::Step,
        plugins::{
            ExecutablePlugin, Grant, PluginRegistry, blob::BlobIdentity,
            plugin_statistics_authorized, providers,
        },
    },
    plugin_runtime::{
        HostCallback, PageStage, PluginCall, PluginFailure, PluginRuntime, RuntimeObserver,
        RuntimePhase,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::{Mutex as AsyncMutex, oneshot, watch};

#[path = "plugin_supervision.rs"]
mod supervision;
#[path = "plugin_themes.rs"]
mod theme_resources;
use supervision::{DiagnosticSamples, Faults, StopReason, diagnostic_event};

const RPC_EVENT: &str = "bilimusic-extension-request";
const RPC_CANCELLED_EVENT: &str = "bilimusic-extension-request-cancelled";
const STOPPED_EVENT: &str = "bilimusic-extension-stopped";
const RECOVERED_EVENT: &str = "bilimusic-extension-recovered";
const MAX_PENDING: usize = 32;
const SDK_CALL_TIMEOUT: Duration = Duration::from_secs(90);
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(8);
const DISPATCH_MAX_TIMEOUT: Duration = Duration::from_secs(60);
const CLOCK_RECHECK_INTERVAL: Duration = Duration::from_secs(5);

type Reply = Result<Value, PluginFailure>;

#[derive(Clone, Debug, Default, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
pub struct DispatchCallContext {
    pub request_id: Option<String>,
    pub remaining_ms: Option<u64>,
    pub scope: Option<String>,
    pub trace_id: Option<String>,
    pub caller_instance: Option<String>,
    pub auth_version: Option<String>,
    pub expected_instance: Option<String>,
    pub registration_id: Option<String>,
}

fn arbitrate_budget(
    requested_ms: Option<u64>,
    max_budget: Duration,
) -> Result<Duration, PluginFailure> {
    match requested_ms {
        Some(0) => Err(PluginFailure::new("timeout", "扩展接口响应超时")),
        Some(ms) => Ok(Duration::from_millis(ms).min(max_budget)),
        None => Ok(max_budget),
    }
}

fn validate_request_id(request_id: &str) -> Result<(), PluginFailure> {
    if request_id.is_empty() || request_id.len() > 128 {
        return Err(PluginFailure::new("invalid_argument", "请求标识无效"));
    }
    Ok(())
}

/// Installs the authoritative callback registration identity from the host call
/// context into the provider payload. Payload fields are untrusted input: a
/// forged or conflicting `$registration` is rejected, and without an
/// authoritative context any internal marker is stripped.
fn apply_provider_registration(
    payload: &mut Value,
    call_context: Option<&DispatchCallContext>,
) -> Result<(), PluginFailure> {
    let expected = call_context.and_then(|context| context.registration_id.as_deref());
    let object = payload
        .as_object_mut()
        .ok_or_else(|| PluginFailure::new("invalid_argument", "扩展接口参数无效"))?;
    match expected {
        Some(expected) => {
            if let Some(existing) = object.get("$registration")
                && existing.as_str() != Some(expected)
            {
                return Err(stale_context());
            }
            object.insert(
                "$registration".to_owned(),
                Value::String(expected.to_owned()),
            );
        }
        None => {
            object.remove("$registration");
        }
    }
    Ok(())
}

#[derive(Default)]
struct DispatchState {
    active: HashMap<String, watch::Sender<bool>>,
    pre_cancelled: std::collections::VecDeque<String>,
}

#[derive(Default)]
struct DispatchCancellation {
    state: Mutex<DispatchState>,
}

struct DispatchGuard {
    registry: Arc<DispatchCancellation>,
    request_id: String,
    cancelled: watch::Receiver<bool>,
}

impl DispatchGuard {
    async fn cancelled(&mut self) {
        let _ = self.cancelled.wait_for(|value| *value).await;
    }
}

impl Drop for DispatchGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.registry.state.lock() {
            state.active.remove(&self.request_id);
        }
    }
}

impl DispatchCancellation {
    fn register(self: &Arc<Self>, request_id: String) -> Result<DispatchGuard, PluginFailure> {
        let mut state = self.state.lock().map_err(|_| internal())?;
        if let Some(index) = state.pre_cancelled.iter().position(|id| id == &request_id) {
            state.pre_cancelled.remove(index);
            return Err(cancelled());
        }
        if state.active.contains_key(&request_id) {
            return Err(PluginFailure::new("invalid_argument", "重复的请求标识"));
        }
        let (sender, receiver) = watch::channel(false);
        state.active.insert(request_id.clone(), sender);
        Ok(DispatchGuard {
            registry: Arc::clone(self),
            request_id,
            cancelled: receiver,
        })
    }

    fn cancel(&self, request_id: &str) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if let Some(sender) = state.active.get(request_id) {
            let _ = sender.send(true);
            return true;
        }
        if !state.pre_cancelled.iter().any(|id| id == request_id) {
            state.pre_cancelled.push_back(request_id.to_owned());
            while state.pre_cancelled.len() > 64 {
                state.pre_cancelled.pop_front();
            }
        }
        false
    }

    fn cancel_all(&self) {
        if let Ok(state) = self.state.lock() {
            for sender in state.active.values() {
                let _ = sender.send(true);
            }
        }
    }

    #[cfg(test)]
    fn active_count(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.active.len())
            .unwrap_or(0)
    }
}

struct PendingCall {
    owner: Arc<Owner>,
    method: String,
    reply: oneshot::Sender<Reply>,
    may_show_prompt: bool,
    from_provider: bool,
}

#[derive(Default)]
pub(super) struct FrontendBridge {
    pending: Mutex<HashMap<String, PendingCall>>,
}

impl FrontendBridge {
    pub(super) async fn call(
        &self,
        app: &AppHandle,
        owner: &Arc<Owner>,
        mut call: PluginCall,
    ) -> Reply {
        if *call.cancelled.borrow() || !owner.is_current(app).await? {
            return Err(cancelled());
        }
        if (call.invocation == "extension" && call.context["context"]["queueResolution"] == true)
            || (call.invocation == "activate" && call.context["queueResolution"] == true)
        {
            if call.invocation == "extension"
                && call.context["contract"] == "bilimusic.content.browse"
                && call.method == "http.request"
            {
                let scope = owner
                    .grants
                    .iter()
                    .find(|grant| grant.name == "http.request")
                    .and_then(|grant| grant.scope.as_ref())
                    .ok_or_else(|| PluginFailure::new("permission_denied", "插件未获得联网授权"))?;
                let input = call.args.first().ok_or_else(internal)?;
                let deadline = call.deadline;
                let result = tokio::select! {
                    biased;
                    _=call.cancelled.changed()=>return Err(cancelled()),
                    result=async {
                        match deadline {
                            Some(limit) => tokio::time::timeout_at(limit, super::plugin_io::queue_http(input,scope))
                                .await
                                .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?,
                            None => super::plugin_io::queue_http(input,scope).await,
                        }
                    }=>result
                };
                if *call.cancelled.borrow() || !owner.is_current(app).await? {
                    return Err(cancelled());
                }
                return result;
            }
            return super::plugin_storage::queue_read(app, owner, call).await;
        }
        if call.method == "statistics.query" {
            let registry = app.state::<PluginRegistry>();
            super::plugin_statistics::authorize(
                &owner.grants,
                registry.plugin_statistics_available(),
            )?;
            if !statistics_dispatch_valid(owner) || !owner.is_current(app).await? {
                return Err(stale_context());
            }
            let application = app.clone();
            let account = owner.account().to_owned();
            let args = call.args;
            let result = tauri::async_runtime::spawn_blocking(move || {
                super::plugin_statistics::query(&application, &account, args)
            })
            .await
            .map_err(|_| internal())?;
            if *call.cancelled.borrow() {
                return Err(cancelled());
            }
            if !statistics_dispatch_valid(owner) || !owner.is_current(app).await? {
                return Err(stale_context());
            }
            return result;
        }
        let request = uuid::Uuid::new_v4().to_string();
        let (reply, receiver) = oneshot::channel();
        let context = call
            .context
            .get("context")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let may_show_prompt = context.get("userInitiated").and_then(Value::as_bool) == Some(true)
            && matches!(
                call.method.as_str(),
                "workspace.prompt"
                    | "workspace.open"
                    | "workspace.showActions"
                    | "library.choosePlaylist"
                    | "library.commit"
                    | "chapters.commit"
                    | "downloads.request"
                    | "downloads.manage"
                    | "files.pick"
                    | "clipboard.read"
                    | "clipboard.write"
                    | "audio.sample"
                    | "accounts.connect"
                    | "accounts.disconnect"
                    | "host.requestPermission"
            );
        {
            let mut pending = self.pending.lock().map_err(|_| internal())?;
            if pending
                .values()
                .filter(|p| p.owner.instance == owner.instance)
                .count()
                >= MAX_PENDING
            {
                return Err(PluginFailure::new("limit_exceeded", "插件请求过多"));
            }
            pending.insert(
                request.clone(),
                PendingCall {
                    owner: owner.clone(),
                    method: call.method.clone(),
                    reply,
                    may_show_prompt,
                    from_provider: call.invocation == "extension",
                },
            );
        }
        struct RemovePending<'a> {
            bridge: &'a FrontendBridge,
            app: &'a AppHandle,
            request: &'a str,
            instance: &'a str,
        }
        impl Drop for RemovePending<'_> {
            fn drop(&mut self) {
                let removed = self
                    .bridge
                    .pending
                    .lock()
                    .is_ok_and(|mut pending| pending.remove(self.request).is_some());
                if removed {
                    let _ = self.app.emit_to(
                        "main",
                        RPC_CANCELLED_EVENT,
                        json!({
                            "request": self.request,
                            "instance": self.instance,
                        }),
                    );
                }
            }
        }
        let _guard = RemovePending {
            bridge: self,
            app,
            request: &request,
            instance: &owner.instance,
        };
        app.emit_to(
            "main",
            RPC_EVENT,
            json!({
                "request": request,
                "plugin": &owner.id,
                "version": &owner.version,
                "instance": &owner.instance,
                "method": call.method,
                "args": call.args,
                "context": context,
                "manifest": &owner.manifest,
                "grants": &owner.grants,
            }),
        )
        .map_err(|_| internal())?;
        let timeout_deadline = match call.deadline {
            Some(limit) => limit.min(tokio::time::Instant::now() + SDK_CALL_TIMEOUT),
            None => tokio::time::Instant::now() + SDK_CALL_TIMEOUT,
        };
        let result = tokio::select! {
            biased;
            _ = call.cancelled.changed() => return Err(cancelled()),
            result = tokio::time::timeout_at(timeout_deadline, receiver) => {
                result
                    .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?
                    .map_err(|_| cancelled())?
            }
        };
        if owner.is_current(app).await? {
            result
        } else {
            Err(cancelled())
        }
    }

    fn cancel(&self, instance: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.retain(|_, call| call.owner.instance != instance);
        }
    }
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ManifestView {
    manifest: Value,
    digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_documents: Option<Value>,
    grants: Vec<Grant>,
}

pub(super) struct Owner {
    pub(super) id: String,
    pub(super) version: String,
    digest: String,
    pub(super) instance: String,
    account: String,
    manifest: Value,
    grants: Vec<Grant>,
    blob_identity: Option<BlobIdentity>,
    pub(super) active: AtomicBool,
    authority_expires_at: AtomicU64,
    authority_epoch: u64,
}

pub(super) struct Instance {
    pub(super) owner: Arc<Owner>,
    pub(super) runtime: PluginRuntime,
    pub(super) opened_pages: Mutex<std::collections::HashSet<String>>,
}

#[derive(Default)]
pub struct PluginHost {
    instances: AsyncMutex<HashMap<String, Arc<Instance>>>,
    publication_monitor: AtomicBool,
    starting: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    generation: watch::Sender<u64>,
    safe_mode: Mutex<Option<bool>>,
    exit_phase: AtomicU8,
    faults: Mutex<Faults>,
    samples: Mutex<DiagnosticSamples>,
    pub(super) bridge: Arc<FrontendBridge>,
    pub(super) pages: super::plugin_pages::PluginPages,
    tools: Arc<ToolRegistry>,
    dispatches: Arc<DispatchCancellation>,
}

impl PluginHost {
    /// The host tool registry. The MCP transport and the plugin runtime
    /// registration path (MCP-03/04) share this one instance, so `tools/list`
    /// and lifecycle removals always observe the same state.
    pub(crate) fn tools(&self) -> Arc<ToolRegistry> {
        self.tools.clone()
    }

    /// Activation can register tools before an Instance exists. Both failed
    /// starts and normal stops must invalidate the owner before taking the
    /// registry lock so an in-flight registration cannot outlive cleanup.
    fn deactivate_owner(&self, owner: &Owner) {
        owner.active.store(false, Ordering::Release);
        self.tools.unregister_instance(&owner.id, &owner.instance);
        self.bridge.cancel(&owner.instance);
    }

    /// Drops every generation of a plugin before a fresh instance starts, so a
    /// crashed generation cannot leave callable tools behind.
    fn release_stale_tools(&self, id: &str) {
        self.tools.unregister_plugin(id);
    }

    pub(super) fn monitor_publication(&self, app: &AppHandle) {
        if self.publication_monitor.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        let registry = app.state::<PluginRegistry>();
        let mut changes = registry.desktop_authority_changes();
        let mut prior_epoch = registry.executable_epoch_stamp();
        tauri::async_runtime::spawn(async move {
            let host = app.state::<PluginHost>();
            let registry = app.state::<PluginRegistry>();
            let mut prior_usable = true;
            while host.exit_phase.load(Ordering::Acquire) == 0 {
                let publication_changed = changes.has_changed().unwrap_or(false);
                if publication_changed {
                    changes.borrow_and_update();
                }
                let epoch = registry.executable_epoch_stamp();
                let expires_at = registry.executable_catalog_expires_at();
                if (expires_at.is_none() && prior_usable) || prior_epoch != epoch {
                    host.stop_instances(&app, StopReason::CatalogUnavailable)
                        .await;
                    if expires_at.is_none() {
                        registry.remember_desktop_expiry().await;
                    }
                }
                if let Some(due) = expires_at
                    && publication_changed
                {
                    let mut instances = host.instances.lock().await;
                    instances.retain(|id, instance| {
                        let owner = &instance.owner;
                        let authorized = registry.executable_release_authorized(
                            id,
                            &owner.version,
                            &owner.digest,
                        );
                        if !authorized {
                            host.stop_instance(&app, instance, StopReason::Revoked);
                        } else {
                            owner.authority_expires_at.store(due, Ordering::Release);
                        }
                        authorized
                    });
                }
                prior_epoch = epoch;
                prior_usable = expires_at.is_some();
                let delay = expires_at
                    .zip(registry.executable_authority_time())
                    .map(|(due, now)| Duration::from_secs(due).saturating_sub(now))
                    .unwrap_or(CLOCK_RECHECK_INTERVAL)
                    .min(CLOCK_RECHECK_INTERVAL);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    change = changes.changed() => {
                        if change.is_err() {
                            break;
                        }
                        changes.mark_changed();
                    }
                }
            }
        });
    }

    pub(super) fn safe_mode(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        let mut cached = self.safe_mode.lock().map_err(|_| internal())?;
        if let Some(enabled) = *cached {
            return Ok(enabled);
        }
        let enabled = safe_mode_path(app)?.try_exists().map_err(|_| internal())?;
        *cached = Some(enabled);
        Ok(enabled)
    }

    fn invalidate(&self) {
        self.dispatches.cancel_all();
        self.generation
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(super) fn generation(&self) -> watch::Receiver<u64> {
        self.generation.subscribe()
    }

    fn record_fault(&self, id: &str, digest: &str) {
        if let Ok(mut faults) = self.faults.lock() {
            faults.record(id, digest, Instant::now());
        }
    }

    fn cooling_down(&self, id: &str, digest: &str) -> Result<bool, PluginFailure> {
        let mut faults = self.faults.lock().map_err(|_| internal())?;
        Ok(faults.cooling_down(id, digest, Instant::now()))
    }

    pub(super) fn pending_owner(
        &self,
        request: &str,
        method: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .get(request)
            .filter(|pending| {
                pending.method == method && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    fn provider_caller(
        &self,
        request: &str,
        provider: &str,
        contract: &str,
        account: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        let pending = self.bridge.pending.lock().map_err(|_| internal())?;
        let call = pending
            .get(request)
            .filter(|call| {
                call.method == "extensions.call" && call.owner.active.load(Ordering::Acquire)
            })
            .ok_or_else(cancelled)?;
        if call.from_provider || call.owner.id == provider {
            return Err(PluginFailure::new("conflict", "插件不能递归调用扩展接口"));
        }
        if call.owner.account() != account
            || !providers::permits(
                &call.owner.grants,
                "extensions.call",
                contract,
                Some(provider),
            )
        {
            return Err(PluginFailure::new("permission_denied", "超出调用授权范围"));
        }
        Ok(call.owner.clone())
    }

    pub(super) fn prompted_owner(
        &self,
        request: &str,
        methods: &[&str],
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .get(request)
            .filter(|pending| {
                pending.may_show_prompt
                    && methods.contains(&pending.method.as_str())
                    && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    pub(super) async fn page_owner(&self, instance: &str) -> Result<Arc<Instance>, PluginFailure> {
        let instances = self.instances.lock().await;
        instances
            .values()
            .find(|current| {
                current.owner.instance == instance
                    && current.owner.active.load(Ordering::Acquire)
                    && current.runtime.is_running()
            })
            .cloned()
            .ok_or_else(cancelled)
    }

    async fn reconcile(
        &self,
        app: &AppHandle,
        plugins: &[ExecutablePlugin],
    ) -> Result<bool, PluginFailure> {
        let verified: HashMap<_, _> = plugins
            .iter()
            .map(|plugin| (plugin.manifest.id.as_str(), plugin))
            .collect();
        let mut instances = self.instances.lock().await;
        if self.safe_mode(app)? {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        instances.retain(|id, instance| {
            let owner = &instance.owner;
            let keep = instance.runtime.is_running()
                && verified
                    .get(id.as_str())
                    .is_some_and(|plugin| owner.matches_plugin(plugin));
            if !keep {
                let reason = match verified.get(id.as_str()) {
                    Some(plugin) if owner.digest != plugin.digest => StopReason::Updated,
                    Some(_) => StopReason::PermissionChanged,
                    None if registry.executable_revoked(id, &owner.version) => StopReason::Revoked,
                    None => StopReason::Disabled,
                };
                self.stop_instance(app, instance, reason);
            }
            keep
        });
        Ok(true)
    }

    fn stop_instance(
        &self,
        app: &AppHandle,
        instance: &Arc<Instance>,
        reason: StopReason,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let owner = &instance.owner;
        self.deactivate_owner(owner);
        self.pages.close_instance(&owner.instance);
        app.state::<PluginRegistry>().clear_verified_packages();
        instance.runtime.begin_deactivation(reason.as_str());
        let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
        let instance = instance.clone();
        tauri::async_runtime::spawn(async move { instance.runtime.finish_deactivation().await })
    }

    async fn stop_instances(&self, app: &AppHandle, reason: StopReason) {
        app.state::<PluginRegistry>().clear_verified_packages();
        self.invalidate();
        let stops = self
            .instances
            .lock()
            .await
            .drain()
            .map(|(_, instance)| self.stop_instance(app, &instance, reason))
            .collect::<Vec<_>>();
        futures_util::future::join_all(stops).await;
    }

    #[cfg(desktop)]
    pub(crate) fn defer_exit(
        &self,
        app: &AppHandle,
        code: Option<i32>,
        api: &tauri::ExitRequestApi,
    ) {
        if code == Some(tauri::RESTART_EXIT_CODE) || self.exit_phase.load(Ordering::Acquire) == 2 {
            return;
        }
        api.prevent_exit();
        if self
            .exit_phase
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let _ = crate::desktop_media::emit_action(app, "pause", 0.);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let host = app.state::<PluginHost>();
                host.stop_instances(&app, StopReason::Shutdown).await;
                host.exit_phase.store(2, Ordering::Release);
                app.exit(code.unwrap_or_default());
            });
        }
    }

    async fn start(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: String,
        activation: Value,
    ) -> Result<Arc<Instance>, PluginFailure> {
        let id = &plugin.manifest.id;
        if self.exit_phase.load(Ordering::Acquire) != 0 {
            return Err(cancelled());
        }
        if self.safe_mode(app)? {
            return Err(PluginFailure::new("plugin_safe_mode", "插件安全模式已开启"));
        }
        let generation = *self.generation.borrow();
        let starting = {
            let mut starting = self.starting.lock().map_err(|_| internal())?;
            starting.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = starting.get(id).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(AsyncMutex::new(()));
                starting.insert(id.clone(), Arc::downgrade(&lock));
                lock
            }
        };
        let _start = starting.lock().await;
        let still_current = || {
            generation == *self.generation.borrow()
                && current_account(app).is_ok_and(|current| current == account)
        };
        if !still_current() {
            return Err(cancelled());
        }
        let registry = app.state::<PluginRegistry>();
        let installed = if registry
            .is_active_executable(id, &plugin.digest, &plugin.grants)
            .await
        {
            None
        } else {
            Some(registry.active_executable(id).await.ok_or_else(cancelled)?)
        };
        let plugin = installed.as_ref().unwrap_or(plugin);
        self.monitor_publication(app);
        if plugin.manifest.entry.is_none() {
            return Err(PluginFailure::new("unsupported", "主题包没有程序入口"));
        }
        let error = match self
            .start_active(app, plugin, &account, activation.clone(), generation)
            .await
        {
            Ok(instance) => return Ok(instance),
            Err(error) => error,
        };
        if !still_current() || !startup_failure_is_recoverable(&error) {
            return Err(error);
        }
        let database = app.state::<Database>();
        let Some(previous) = registry
            .recover_executable(id, &plugin.digest, &plugin.grants, || {
                if generation != *self.generation.borrow() {
                    return None;
                }
                super::plugin_storage::lock_storage_account(&database, &account).ok()
            })
            .await
        else {
            return Err(error);
        };
        let _ = app.emit_to(
            "main",
            RECOVERED_EVENT,
            json!({"plugin": id, "version": previous.manifest.version.to_string()}),
        );
        self.start_active(app, &previous, &account, activation, generation)
            .await
    }

    async fn start_active(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: &str,
        activation: Value,
        generation: u64,
    ) -> Result<Arc<Instance>, PluginFailure> {
        if generation != *self.generation.borrow()
            || current_account(app)? != account
            || self.safe_mode(app)?
            || !app.state::<PluginRegistry>().executable_release_authorized(
                &plugin.manifest.id,
                &plugin.manifest.version.to_string(),
                &plugin.digest,
            )
        {
            return Err(cancelled());
        }
        let id = plugin.manifest.id.clone();
        if self.cooling_down(&id, &plugin.digest)? {
            return Err(PluginFailure::new(
                "plugin_cooldown",
                "此插件多次异常退出，请稍后重试或恢复上一版本",
            ));
        }
        let version = plugin.manifest.version.to_string();
        let digest = plugin.digest.clone();
        let manifest = serde_json::to_value(&plugin.manifest).map_err(|_| internal())?;
        let grants = plugin.grants.clone();
        let registry = app.state::<PluginRegistry>();
        let blob_identity = registry.blob_identity(&id);
        let authority_epoch = registry.executable_epoch_stamp();
        let authority_expires_at = registry
            .executable_catalog_expires_at()
            .ok_or_else(cancelled)?;
        let entry = manifest
            .get("entry")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("unsupported", "主题包没有程序入口"))?;
        let source = plugin
            .asset(entry)
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or_else(|| PluginFailure::new("invalid_argument", "插件入口无效"))?
            .to_owned();
        {
            let mut instances = self.instances.lock().await;
            if let Some(current) = instances.get(&id) {
                if current.runtime.is_running()
                    && current.owner.matches_plugin(plugin)
                    && current.owner.authority_active(app)
                    && current.owner.account == account
                {
                    return Ok(current.clone());
                }
                let reason = if current.owner.account != account {
                    StopReason::AccountChanged
                } else if current.owner.digest != plugin.digest {
                    StopReason::Updated
                } else {
                    StopReason::PermissionChanged
                };
                self.stop_instance(app, current, reason);
                instances.remove(&id);
            }
        }
        self.release_stale_tools(&id);
        let owner = Arc::new(Owner {
            id: id.clone(),
            version: version.clone(),
            digest,
            instance: uuid::Uuid::new_v4().to_string(),
            account: account.to_owned(),
            manifest,
            grants,
            blob_identity,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(authority_expires_at),
            authority_epoch,
        });
        let callback_owner = owner.clone();
        let bridge = self.bridge.clone();
        let handle = app.clone();
        let callback: HostCallback = Arc::new(move |call| {
            let owner = callback_owner.clone();
            let bridge = bridge.clone();
            let app = handle.clone();
            Box::pin(async move {
                let host = app.state::<PluginHost>();
                if generation != *host.generation.borrow() {
                    return Err(cancelled());
                }
                bridge.call(&app, &owner, call).await
            })
        });
        let diagnostics_app = app.clone();
        let plugin_id = id.clone();
        let plugin_digest = owner.digest.clone();
        let observer: RuntimeObserver = Arc::new(move |operation, phase, duration, failure| {
            if matches!(phase, RuntimePhase::Exit)
                || matches!(phase, RuntimePhase::Activate)
                    && failure.is_some_and(startup_failure_is_recoverable)
            {
                diagnostics_app
                    .state::<PluginHost>()
                    .record_fault(&plugin_id, &plugin_digest);
            }
            let step = match phase {
                RuntimePhase::Activate => Step::PluginActivate,
                RuntimePhase::Queue => Step::PluginQueue,
                RuntimePhase::Execute => Step::PluginExecute,
                RuntimePhase::Capability => Step::PluginCapability,
                RuntimePhase::Deactivate => Step::PluginDeactivate,
                RuntimePhase::Exit => Step::PluginExit,
            };
            diagnostic_event(
                &diagnostics_app,
                operation,
                &plugin_id,
                &version,
                step,
                duration,
                failure,
            );
        });
        let mut changes = self.generation();
        let runtime = if *changes.borrow() != generation {
            Err(cancelled())
        } else {
            tokio::select! {
                biased;
                _ = changes.changed() => Err(cancelled()),
                runtime = PluginRuntime::start_observed(source, activation, callback, observer) => runtime,
            }
        };
        let verified = if runtime.is_ok() {
            app.state::<PluginRegistry>().active_executable(&id).await
        } else {
            None
        };
        let mut instances = self.instances.lock().await;
        let ready = runtime.and_then(|runtime| {
            if generation == *self.generation.borrow()
                && current_account(app)? == owner.account
                && owner.authority_active(app)
                && app.state::<PluginRegistry>().executable_release_authorized(
                    &id,
                    &owner.version,
                    &owner.digest,
                )
                && verified
                    .as_ref()
                    .is_some_and(|current| owner.matches_plugin(current))
            {
                Ok(runtime)
            } else {
                Err(cancelled())
            }
        });
        match ready {
            Ok(runtime) => {
                let instance = Arc::new(Instance {
                    owner,
                    runtime,
                    opened_pages: Mutex::default(),
                });
                instances.insert(id.clone(), instance.clone());
                let observed = instance.clone();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    observed.runtime.closed().await;
                    let host = app.state::<PluginHost>();
                    let mut instances = host.instances.lock().await;
                    if instances
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &observed))
                    {
                        instances.remove(&id);
                        host.stop_instance(&app, &observed, StopReason::Shutdown);
                    }
                });
                Ok(instance)
            }
            Err(error) => {
                self.deactivate_owner(&owner);
                let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
                Err(error)
            }
        }
    }
}

fn startup_failure_is_recoverable(failure: &PluginFailure) -> bool {
    matches!(
        failure.code.as_str(),
        "internal" | "timeout" | "unsupported" | "invalid_argument" | "limit_exceeded"
    )
}

impl Owner {
    /// Whether this instance generation may still change host state. Cleared
    /// before its tools are released, so a registration that checks it under
    /// the registry lock cannot outlive the instance.
    pub(super) fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub(super) fn authority_active(&self, app: &AppHandle) -> bool {
        let registry = app.state::<PluginRegistry>();
        self.active.load(Ordering::Acquire)
            && self.authority_epoch == registry.executable_epoch_stamp()
            && registry.executable_authority_time().is_some_and(|now| {
                now < Duration::from_secs(self.authority_expires_at.load(Ordering::Acquire))
            })
    }

    pub(super) fn report_page(
        &self,
        app: &AppHandle,
        operation: &str,
        started: Instant,
        failure: Option<&PluginFailure>,
    ) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginRender,
            started.elapsed(),
            failure,
        );
    }

    pub(super) fn report_package_check(&self, app: &AppHandle, operation: &str, elapsed: Duration) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginPackageCheck,
            elapsed,
            None,
        );
    }

    pub(super) fn report_page_skeleton(&self, app: &AppHandle, operation: &str, elapsed: Duration) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginPageSkeleton,
            elapsed,
            None,
        );
    }

    pub(super) fn report_page_stage(
        &self,
        app: &AppHandle,
        operation: &str,
        stage: PageStage,
        elapsed: Duration,
    ) {
        let step = match stage {
            PageStage::Created => Step::PluginPageCreated,
            PageStage::Loaded => Step::PluginPageLoaded,
            PageStage::Painted => Step::PluginPagePainted,
            PageStage::Visible => Step::PluginPageVisible,
            PageStage::Reopened => Step::PluginPageReopened,
            PageStage::Presented(_, _, true) => Step::PluginPageRestored,
            PageStage::Presented(_, _, false) => Step::PluginPagePresented,
        };
        diagnostic_event(app, operation, &self.id, &self.version, step, elapsed, None);
    }

    pub(super) fn allows_service_read(&self, route: &str, provider: Option<&str>) -> bool {
        let permits = |name: &str, field: &str, value: &str| {
            self.grants
                .iter()
                .find(|grant| grant.name == name)
                .and_then(|grant| grant.scope.as_ref())
                .and_then(|scope| scope[field].as_array())
                .is_some_and(|entries| entries.iter().any(|entry| entry.as_str() == Some(value)))
        };
        permits("accounts.request", "routes", route)
            && provider.is_none_or(|id| permits("accounts.connect", "providers", id))
    }

    pub(super) fn storage_identity(&self) -> (&str, &[Grant]) {
        (&self.digest, &self.grants)
    }

    /// The permissions this instance was granted. The MCP registration bridge
    /// re-checks them so a tool cannot borrow a permission the plugin lacks.
    pub(super) fn grants(&self) -> &[Grant] {
        &self.grants
    }

    /// Publisher identity captured when this instance started. Blob data
    /// recorded under a different publisher is not mounted.
    pub(super) fn blob_identity(&self) -> Option<&BlobIdentity> {
        self.blob_identity.as_ref()
    }

    pub(super) fn account(&self) -> &str {
        &self.account
    }

    pub(super) fn matches_plugin(&self, plugin: &ExecutablePlugin) -> bool {
        self.active.load(Ordering::Acquire)
            && self.id == plugin.manifest.id
            && self.digest == plugin.digest
            && self.grants == plugin.grants
    }

    pub(super) async fn is_current(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        if !self.authority_active(app) || current_account(app)? != self.account {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        Ok(registry
            .is_active_executable(&self.id, &self.digest, &self.grants)
            .await
            && self.authority_active(app)
            && current_account(app)? == self.account)
    }
}

pub(super) fn main_window(window: &WebviewWindow) -> Result<(), PluginFailure> {
    if window.label() != "main" {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 主窗口",
        ));
    }
    Ok(())
}

fn cancelled() -> PluginFailure {
    PluginFailure::new("cancelled", "插件操作已取消")
}
fn internal() -> PluginFailure {
    PluginFailure::new("internal", "插件宿主暂时不可用")
}
fn stale_context() -> PluginFailure {
    PluginFailure::new("stale_context", "插件、权限或实例已切换")
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut ordered = serde_json::Map::new();
            for key in keys {
                if let Some(entry) = map.get(key) {
                    ordered.insert(key.clone(), canonicalize_json(entry));
                }
            }
            Value::Object(ordered)
        }
        _ => value.clone(),
    }
}

fn hash_utf8(value: &str) -> String {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x050c_5d1f;
    for &byte in value.as_bytes() {
        h1 = (h1 ^ u32::from(byte)).wrapping_mul(0x0100_0193);
        h2 = (h2 ^ u32::from(byte ^ 0x5a)).wrapping_mul(0x0100_0193);
    }
    format!("{h1:08x}{h2:08x}")
}

fn grants_fingerprint(grants: &[Grant]) -> String {
    let mut entries: Vec<(String, String)> = grants
        .iter()
        .map(|grant| {
            let scope = match grant.scope.as_ref() {
                None | Some(Value::Null) => String::new(),
                Some(value) => serde_json::to_string(&canonicalize_json(value)).unwrap_or_default(),
            };
            (grant.name.clone(), scope)
        })
        .collect();
    entries.sort();
    hash_utf8(&serde_json::to_string(&entries).unwrap_or_default())
}

fn auth_version_matches(expected: Option<&str>, digest: &str, grants: &[Grant]) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    let mut parts = expected.split(':');
    if parts.next() != Some(digest) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(expected_grants) => expected_grants == grants_fingerprint(grants),
    }
}

fn verify_executable_auth(
    auth_version: Option<&str>,
    plugin: &ExecutablePlugin,
) -> Result<(), PluginFailure> {
    if auth_version_matches(auth_version, &plugin.digest, &plugin.grants) {
        Ok(())
    } else {
        Err(stale_context())
    }
}

fn verify_owner_dispatch(
    owner: &Owner,
    plugin_id: &str,
    account: &str,
    expected_instance: Option<&str>,
    auth_version: Option<&str>,
) -> Result<(), PluginFailure> {
    let valid = owner.is_active()
        && owner.id == plugin_id
        && owner.account() == account
        && expected_instance.is_none_or(|expected| owner.instance == expected)
        && auth_version_matches(auth_version, &owner.digest, &owner.grants);
    if valid { Ok(()) } else { Err(stale_context()) }
}

async fn invoke_authorized_instance<F, Fut>(
    owner: &Owner,
    plugin_id: &str,
    account: &str,
    expected_instance: Option<&str>,
    auth_version: Option<&str>,
    invoke: F,
) -> Result<Value, PluginFailure>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Reply>,
{
    verify_owner_dispatch(owner, plugin_id, account, expected_instance, auth_version)?;
    invoke().await
}

fn statistics_dispatch_valid(owner: &Owner) -> bool {
    owner.is_active() && plugin_statistics_authorized(&owner.grants)
}

fn safe_mode_path(app: &AppHandle) -> Result<std::path::PathBuf, PluginFailure> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| internal())?
        .join("plugin-safe-mode"))
}

pub(crate) fn purge_page_cache(app: &AppHandle) {
    if let Some(registry) = app.try_state::<PluginRegistry>() {
        registry.clear_verified_packages();
    }
    if let Some(host) = app.try_state::<PluginHost>() {
        host.pages.purge_positions();
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_page_acceleration(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    enabled: Option<bool>,
    purge: Option<bool>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;

    let active = registry
        .page_acceleration(enabled)
        .map_err(|_| internal())?;
    if !active || purge == Some(true) {
        purge_page_cache(window.app_handle());
    }
    Ok(active)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;
    host.safe_mode(window.app_handle())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_set_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    enabled: bool,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    {
        let mut cached = host.safe_mode.lock().map_err(|_| internal())?;
        let path = safe_mode_path(window.app_handle())?;
        if enabled {
            std::fs::create_dir_all(path.parent().ok_or_else(internal)?).map_err(|_| internal())?;
            std::fs::File::create(&path).map_err(|_| internal())?;
            host.invalidate();
        } else if let Err(error) = std::fs::remove_file(&path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(internal());
        }
        *cached = Some(enabled);
    }
    if enabled {
        host.stop_instances(window.app_handle(), StopReason::SafeMode)
            .await;
    }
    Ok(())
}

pub(super) fn current_account(app: &AppHandle) -> Result<String, PluginFailure> {
    let database = app.state::<Database>();
    let connection = database.0.lock().map_err(|_| internal())?;
    account_session(&connection).map_err(|_| internal())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_active(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Vec<ManifestView>, PluginFailure> {
    main_window(&window)?;
    if host.safe_mode(window.app_handle())? {
        return Ok(Vec::new());
    }
    super::plugins::detect_plugin_web_view(window.app_handle(), &registry).await;
    let plugins = registry.active_executables().await;
    if !host.reconcile(window.app_handle(), &plugins).await? {
        return Ok(Vec::new());
    }
    plugins
        .iter()
        .map(|plugin| {
            Ok(ManifestView {
                digest: plugin.digest.clone(),
                icon_documents: plugin.contribution_icons(),
                manifest: serde_json::to_value(&plugin.manifest).map_err(|_| internal())?,
                grants: plugin.grants.clone(),
            })
        })
        .collect()
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    running: bool,
    cooling_down: bool,
    safe_mode: bool,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_runtime_status(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<RuntimeStatus, PluginFailure> {
    main_window(&window)?;
    let safe_mode = host.safe_mode(window.app_handle())?;
    let active = registry.active_executable(&plugin_id).await;
    let cooling_down = match &active {
        Some(plugin) => host.cooling_down(&plugin_id, &plugin.digest)?,
        None => false,
    };
    let running = !safe_mode
        && host
            .instances
            .lock()
            .await
            .get(&plugin_id)
            .is_some_and(|instance| {
                instance.runtime.is_running()
                    && active
                        .as_ref()
                        .is_some_and(|plugin| instance.owner.matches_plugin(plugin))
            });
    Ok(RuntimeStatus {
        running,
        cooling_down,
        safe_mode,
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_retry_runtime(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(cancelled)?;
    if host.safe_mode(window.app_handle())? {
        return Err(cancelled());
    }
    host.faults
        .lock()
        .map_err(|_| internal())?
        .retry(&plugin_id, &plugin.digest);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
) -> Result<theme_resources::ThemeView, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "插件主题未启用或已不可用");
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .filter(|plugin| plugin.manifest.version == version)
        .ok_or_else(missing)?;
    theme_resources::theme(&plugin, &theme_id).ok_or_else(missing)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
    preview: Option<bool>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "图标主题未启用或已不可用");
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    let document = if preview.unwrap_or(false) {
        registry
            .preview_icon_theme(&plugin_id, &version, &theme_id)
            .await
    } else {
        registry
            .active_executable(&plugin_id)
            .await
            .filter(|plugin| plugin.manifest.version == version)
            .and_then(|plugin| theme_resources::icon_theme(&plugin, &theme_id))
    };
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    document.ok_or_else(missing)
}

#[cfg(desktop)]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_current_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Option<Value>, PluginFailure> {
    if !matches!(
        window.label(),
        "tray-player" | "floating-lyrics" | "floating-lyrics-unlock"
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 附属窗口",
        ));
    }
    if host.safe_mode(window.app_handle())? {
        return Ok(None);
    }
    let document = registry.current_icon_theme().await;
    Ok(if host.safe_mode(window.app_handle())? {
        None
    } else {
        document
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_task_scope(
    window: WebviewWindow,
    database: State<'_, Database>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let connection = database.0.lock().map_err(|_| internal())?;
    Ok(json!({
        "partition": super::playlist_import::scope(&connection),
        "session": account_session(&connection).map_err(|_| internal())?,
    }))
}

fn scheduled_command_allowed(commands: Option<&Value>, grants: &[Grant], command: &str) -> bool {
    let declared = commands.and_then(Value::as_array).is_some_and(|items| {
        items
            .iter()
            .any(|item| item["id"].as_str() == Some(command))
    });
    declared
        && grants.iter().any(|grant| {
            grant.name == "tasks.background"
                && grant
                    .scope
                    .as_ref()
                    .and_then(|scope| scope["commands"].as_array())
                    .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(command)))
        })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn call_provider(
    app: &AppHandle,
    host: &PluginHost,
    plugin: &ExecutablePlugin,
    caller_request: Option<&str>,
    queue_resolution: bool,
    account: String,
    mut payload: Value,
    expected_instance: Option<String>,
    call_context: Option<DispatchCallContext>,
) -> Reply {
    const MAX_INPUT: usize = 64 * 1024;
    const MAX_OUTPUT: usize = 256 * 1024;
    let expected_instance = expected_instance.or_else(|| {
        call_context
            .as_ref()
            .and_then(|context| context.expected_instance.clone())
    });
    let auth_version = call_context
        .as_ref()
        .and_then(|context| context.auth_version.clone());
    let request_id = call_context
        .as_ref()
        .and_then(|context| context.request_id.clone());
    if let Some(request_id) = &request_id {
        validate_request_id(request_id)?;
    }
    if !queue_resolution
        && call_context
            .as_ref()
            .and_then(|context| context.scope.as_deref())
            == Some("queueResolution")
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "前台调用不能使用后台队列解析权限",
        ));
    }
    let budget = arbitrate_budget(
        call_context
            .as_ref()
            .and_then(|context| context.remaining_ms),
        PROVIDER_TIMEOUT,
    )?;
    let deadline = tokio::time::Instant::now() + budget;
    apply_provider_registration(&mut payload, call_context.as_ref())?;
    if serde_json::to_vec(&payload).map_or(true, |bytes| bytes.len() > MAX_INPUT) {
        return Err(PluginFailure::new("limit_exceeded", "扩展接口参数过大"));
    }
    let invalid = || PluginFailure::new("invalid_argument", "扩展接口参数无效");
    let contract = payload
        .get("contract")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let version = payload
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(invalid)?;
    if !providers::host_route(
        &contract,
        version,
        &payload,
        caller_request.is_some(),
        &plugin.digest,
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "内容来源未授权或已变更",
        ));
    }
    payload
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("digest");
    let provider = &plugin.manifest.id;
    let caller = caller_request
        .map(|request| host.provider_caller(request, provider, &contract, &account))
        .transpose()?;
    if !providers::permits(&plugin.grants, "extensions.provide", &contract, None) {
        return Err(PluginFailure::new(
            "permission_denied",
            "提供方没有此扩展接口的授权",
        ));
    }
    if plugin.manifest.host_api_version >= 2 {
        let registered = plugin
            .manifest
            .contributes
            .get("providers")
            .and_then(Value::as_array);
        let id = payload.get("id").and_then(Value::as_str);
        if !registered.is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry["contract"] == contract
                    && entry["version"] == version
                    && id.is_none_or(|id| entry["id"] == id)
            })
        }) {
            return Err(PluginFailure::new("not_found", "插件未声明可用的扩展接口"));
        }
    }
    verify_executable_auth(auth_version.as_deref(), plugin)?;
    let mut cancel_guard = match request_id.clone() {
        Some(request_id) => Some(host.dispatches.register(request_id)?),
        None => None,
    };
    // A provider invocation never carries a user gesture or the caller's permissions.
    payload["context"] = match &caller {
        Some(caller) => json!({"fromExtension": caller.id}),
        None if queue_resolution => json!({"queueResolution":true}),
        None => json!({}),
    };
    let mut activation = json!({"reason":"provider"});
    if queue_resolution {
        activation["queueResolution"] = json!(true);
    }
    let operation = async {
        verify_executable_auth(auth_version.as_deref(), plugin)?;
        if let Some(expected) = expected_instance.as_deref() {
            let instances = host.instances.lock().await;
            let live = instances.get(&plugin.manifest.id).is_some_and(|instance| {
                instance.owner.instance == expected
                    && instance.owner.id == plugin.manifest.id
                    && instance.owner.account() == account.as_str()
                    && instance.owner.is_active()
                    && instance.runtime.is_running()
            });
            if !live {
                return Err(stale_context());
            }
        }
        let instance = host.start(app, plugin, account.clone(), activation).await?;
        invoke_authorized_instance(
            &instance.owner,
            &plugin.manifest.id,
            &account,
            expected_instance.as_deref(),
            auth_version.as_deref(),
            || async {
                if !instance.owner.is_current(app).await? {
                    return Err(stale_context());
                }
                if let Some(expected) = expected_instance.as_deref() {
                    let instances = host.instances.lock().await;
                    let live = instances.get(&plugin.manifest.id).is_some_and(|current| {
                        Arc::ptr_eq(current, &instance)
                            && current.owner.instance == expected
                            && current.runtime.is_running()
                    });
                    if !live {
                        return Err(stale_context());
                    }
                }
                let result = instance
                    .runtime
                    .invoke_with_budget("extension", payload, Some(deadline), request_id.clone())
                    .await?;
                if !instance.owner.is_current(app).await? {
                    return Err(stale_context());
                }
                if let Some(expected) = expected_instance.as_deref() {
                    let instances = host.instances.lock().await;
                    let live = instances.get(&plugin.manifest.id).is_some_and(|current| {
                        Arc::ptr_eq(current, &instance) && current.owner.instance == expected
                    });
                    if !live {
                        return Err(stale_context());
                    }
                }
                verify_owner_dispatch(
                    &instance.owner,
                    &plugin.manifest.id,
                    &account,
                    None,
                    auth_version.as_deref(),
                )?;
                if serde_json::to_vec(&result).map_or(true, |bytes| bytes.len() > MAX_OUTPUT) {
                    return Err(PluginFailure::new("limit_exceeded", "扩展接口返回内容过大"));
                }
                Ok(result)
            },
        )
        .await
    };
    let caller_stopped = async {
        let Some(request) = caller_request else {
            return std::future::pending::<()>().await;
        };
        loop {
            if host
                .provider_caller(request, provider, &contract, &account)
                .is_err()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        biased;
        _ = async {
            match &mut cancel_guard {
                Some(guard) => guard.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        } => Err(cancelled()),
        _ = caller_stopped => Err(cancelled()),
        outcome = tokio::time::timeout_at(deadline, operation) => {
            let result = outcome.map_err(|_| PluginFailure::new("timeout", "扩展接口响应超时"))??;
            if let Some(request) = caller_request {
                host.provider_caller(request, provider, &contract, &account)?;
            }
            Ok(result)
        }
    }
}

fn instance_event_allowed(event: &Value, grants: &[Grant]) -> bool {
    match event.as_str() {
        Some("settings.changed") => true,
        Some("storage.changed") => grants.iter().any(|grant| grant.name == "storage.blob"),
        _ => false,
    }
}

#[test]
fn netease_account_routes_require_both_provider_and_exact_operation_grants() {
    let routes: Value = serde_json::from_str(include_str!(
        "../../../src/services/applicationServiceRoutes.json"
    ))
    .unwrap();
    let mut owner = Owner {
        id: "example.reader".into(),
        blob_identity: None,
        version: "1.0.0".into(),
        digest: String::new(),
        instance: "run".into(),
        account: "current".into(),
        manifest: json!({}),
        grants: vec![],
        active: AtomicBool::new(true),
        authority_expires_at: AtomicU64::new(u64::MAX),
        authority_epoch: 1,
    };
    let mut checked = 0;
    for (name, route) in routes.as_object().unwrap() {
        if route["provider"] != "netease" || route["kind"] != "account" {
            continue;
        }
        let grant = |key: &str, scope| Grant {
            name: key.into(),
            scope: Some(scope),
        };
        let connect = grant("accounts.connect", json!({"providers":["netease"]}));
        let request = grant("accounts.request", json!({"routes":[name]}));
        let denied = [
            vec![],
            vec![connect.clone()],
            vec![request.clone()],
            vec![
                connect.clone(),
                grant(
                    "accounts.request",
                    json!({"routes":["netease.legacy-daily"]}),
                ),
            ],
            vec![
                request.clone(),
                grant("accounts.connect", json!({"providers":["bilibili"]})),
            ],
        ];
        for grants in denied {
            owner.grants = grants;
            assert!(!owner.allows_service_read(name, Some("netease")), "{name}");
        }
        owner.grants = vec![connect, request];
        assert!(owner.allows_service_read(name, Some("netease")), "{name}");
        checked += 1;
    }
    assert!(checked >= 17);
}

#[cfg(test)]
#[test]
fn blob_instance_events_require_storage_grant() {
    let grants = [Grant {
        name: "storage.blob".into(),
        scope: None,
    }];
    assert!(instance_event_allowed(&json!("settings.changed"), &[]));
    assert!(!instance_event_allowed(&json!("storage.changed"), &[]));
    assert!(instance_event_allowed(&json!("storage.changed"), &grants));
    assert!(!instance_event_allowed(&json!("tasks.changed"), &grants));
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[allow(clippy::too_many_arguments)]
pub async fn extension_dispatch(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    plugin_id: String,
    kind: String,
    mut payload: Value,
    expected_instance: Option<String>,
    caller_request: Option<String>,
    call_context: Option<DispatchCallContext>,
) -> Reply {
    main_window(&window)?;
    if call_context
        .as_ref()
        .and_then(|context| context.scope.as_deref())
        == Some("queueResolution")
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "前台调用不能使用后台队列解析权限",
        ));
    }
    if let Some(request_id) = call_context
        .as_ref()
        .and_then(|context| context.request_id.as_deref())
    {
        validate_request_id(request_id)?;
    }
    let registry = window.state::<PluginRegistry>();
    if !matches!(kind.as_str(), "command" | "event" | "extension") {
        return Err(PluginFailure::new("invalid_argument", "插件触发类型无效"));
    }
    let account = current_account(window.app_handle())?;
    // A usage snapshot belongs to a live subscriber. Never start a new plugin for it.
    if (expected_instance.is_some() && kind != "extension")
        || (kind == "event" && payload["event"] == "storage.changed")
    {
        let expected = expected_instance.ok_or_else(cancelled)?;
        let request_id = call_context
            .as_ref()
            .and_then(|context| context.request_id.clone());
        let deadline = match call_context.as_ref() {
            Some(context) => Some(
                tokio::time::Instant::now()
                    + arbitrate_budget(context.remaining_ms, DISPATCH_MAX_TIMEOUT)?,
            ),
            None => None,
        };
        let mut cancel_guard = match request_id.clone() {
            Some(request_id) => Some(host.dispatches.register(request_id)?),
            None => None,
        };
        let operation = async {
            let instance = host.page_owner(&expected).await?;
            if instance.owner.id != plugin_id
                || instance.owner.account() != account
                || kind != "event"
                || !instance_event_allowed(&payload["event"], &instance.owner.grants)
                || !instance.owner.is_current(window.app_handle()).await?
            {
                return Err(cancelled());
            }
            match deadline {
                Some(limit) => {
                    instance
                        .runtime
                        .invoke_with_budget(&kind, payload, Some(limit), request_id.clone())
                        .await
                }
                None => instance.runtime.invoke(&kind, payload).await,
            }
        };
        return match deadline {
            Some(limit) => tokio::select! {
                biased;
                _ = async {
                    match &mut cancel_guard {
                        Some(guard) => guard.cancelled().await,
                        None => std::future::pending::<()>().await,
                    }
                } => Err(cancelled()),
                outcome = tokio::time::timeout_at(limit, operation) => {
                    outcome.map_err(|_| PluginFailure::new("timeout", "插件执行已超时"))?
                }
            },
            None => operation.await,
        };
    }
    let task_account = payload
        .as_object_mut()
        .and_then(|data| data.remove("taskAccount"));
    let scheduled = kind == "command" && payload["context"]["trigger"].as_str() == Some("schedule");
    let event = payload.get("event").and_then(Value::as_str);
    let task_event = kind == "event" && event == Some("tasks.changed");
    let task_invocation = scheduled || task_event;
    if task_invocation && task_account.as_ref().and_then(Value::as_str) != Some(account.as_str()) {
        return Err(PluginFailure::new("stale_context", "插件任务账号已切换"));
    }
    let checked = Instant::now();
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(|| PluginFailure::new("not_found", "插件未启用或已不可用"))?;
    let version = plugin.manifest.version.to_string();
    diagnostic_event(
        window.app_handle(),
        &uuid::Uuid::new_v4().to_string(),
        &plugin_id,
        &version,
        Step::PluginPackageCheck,
        checked.elapsed(),
        None,
    );
    if kind == "extension" {
        let expected = expected_instance.or_else(|| {
            call_context
                .as_ref()
                .and_then(|context| context.expected_instance.clone())
        });
        return call_provider(
            window.app_handle(),
            &host,
            &plugin,
            caller_request.as_deref(),
            false,
            account,
            payload,
            expected,
            call_context,
        )
        .await;
    }
    let command = if task_event {
        payload["payload"]["value"]["command"].as_str()
    } else {
        payload["id"].as_str()
    }
    .unwrap_or_default()
    .to_owned();
    let scope_error = || PluginFailure::new("permission_denied", "未授权执行这个后台命令");
    if task_invocation
        && !scheduled_command_allowed(
            plugin.manifest.contributes.get("commands"),
            &plugin.grants,
            &command,
        )
    {
        return Err(scope_error());
    }
    let reason = match kind.as_str() {
        "event" if event == Some("views.slotVisibilityChanged") => "slot",
        "event" => "event",
        "extension" => "provider",
        "command" if scheduled => "task",
        _ => "command",
    };
    let mut activation = json!({"reason": reason});
    if let Some(event) = event.filter(|_| kind == "event") {
        activation["event"] = Value::String(event.to_owned());
    }
    let request_id = call_context
        .as_ref()
        .and_then(|context| context.request_id.clone());
    let deadline = match call_context.as_ref() {
        Some(context) => Some(
            tokio::time::Instant::now()
                + arbitrate_budget(context.remaining_ms, DISPATCH_MAX_TIMEOUT)?,
        ),
        None => None,
    };
    let mut cancel_guard = match request_id.clone() {
        Some(request_id) => Some(host.dispatches.register(request_id)?),
        None => None,
    };
    let operation = async {
        let instance = host
            .start(window.app_handle(), &plugin, account, activation)
            .await?;
        if task_invocation {
            let owner = &instance.owner;
            if !scheduled_command_allowed(
                owner.manifest["contributes"].get("commands"),
                &owner.grants,
                &command,
            ) {
                return Err(scope_error());
            }
            if !owner.is_current(window.app_handle()).await? {
                return Err(cancelled());
            }
        }
        match deadline {
            Some(limit) => {
                instance
                    .runtime
                    .invoke_with_budget(&kind, payload, Some(limit), request_id.clone())
                    .await
            }
            None => instance.runtime.invoke(&kind, payload).await,
        }
    };
    match deadline {
        Some(limit) => tokio::select! {
            biased;
            _ = async {
                match &mut cancel_guard {
                    Some(guard) => guard.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            } => Err(cancelled()),
            outcome = tokio::time::timeout_at(limit, operation) => {
                outcome.map_err(|_| PluginFailure::new("timeout", "插件执行已超时"))?
            }
        },
        None => operation.await,
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_cancel(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request_id: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    validate_request_id(&request_id)?;
    host.dispatches.cancel(&request_id);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_complete(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
    result: Option<Value>,
    error: Option<PluginFailure>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let pending = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .remove(&request)
        .ok_or_else(cancelled)?;
    let reply = match error {
        Some(error) => Err(error),
        None => Ok(result.unwrap_or(Value::Null)),
    };
    let _ = pending.reply.send(reply);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_focus_main(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let show = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .get(&request)
        .is_some_and(|pending| pending.may_show_prompt);
    if !show {
        return Err(PluginFailure::new(
            "permission_denied",
            "当前请求不能调出主窗口",
        ));
    }
    #[cfg(desktop)]
    {
        window.show().map_err(|_| internal())?;
        if window.is_minimized().unwrap_or(false) {
            window.unminimize().map_err(|_| internal())?;
        }
        window.set_focus().map_err(|_| internal())?;
    }
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_stop_all(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    reason: Option<String>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let reason = if reason.as_deref() == Some("accountChanged") {
        StopReason::AccountChanged
    } else {
        StopReason::Shutdown
    };
    host.stop_instances(window.app_handle(), reason).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::registry::{ToolConfirm, ToolDescriptor, ToolRisk};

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

    fn owner(instance: &str) -> Owner {
        Owner {
            id: "sunsy30.know".into(),
            version: "1.0.0".into(),
            digest: String::new(),
            instance: instance.into(),
            account: "current".into(),
            manifest: json!({}),
            grants: vec![],
            blob_identity: None,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(u64::MAX),
            authority_epoch: 1,
        }
    }

    #[test]
    fn failed_activation_releases_tools_before_the_next_start() {
        let host = PluginHost::default();
        let tools = host.tools();
        let failed = owner("failed");
        let name = "sunsy30.know.search";
        let register = |owner: &Owner| {
            tools.register_plugin(&owner.id, &owner.instance, &[], descriptor(name), || {
                owner.is_active()
            })
        };
        register(&failed).unwrap();
        // Activation fails after registration, before insertion into instances.
        host.deactivate_owner(&failed);
        assert!(tools.get(name).is_none());
        assert!(!failed.is_active());
        assert!(register(&failed).is_err());
        register(&owner("replacement")).unwrap();
        host.deactivate_owner(&failed);
        assert!(tools.get(name).is_some());
    }

    #[test]
    fn stopping_a_plugin_releases_only_its_tools() {
        let host = PluginHost::default();
        let tools = host.tools();
        tools.register_builtin(descriptor("bm.status")).unwrap();
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        tools
            .register_plugin(
                "sunsy30.other",
                "one",
                &[],
                descriptor("sunsy30.other.ping"),
                || true,
            )
            .unwrap();

        host.deactivate_owner(&owner("one"));

        assert!(tools.get("sunsy30.know.search").is_none());
        assert!(tools.get("sunsy30.other.ping").is_some());
        assert!(tools.get("bm.status").is_some());
    }

    #[test]
    fn a_stopped_generation_does_not_release_the_replacement_tools() {
        let host = PluginHost::default();
        let tools = host.tools();
        tools
            .register_plugin(
                "sunsy30.know",
                "two",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();

        host.deactivate_owner(&owner("one"));

        assert!(tools.get("sunsy30.know.search").is_some());
        host.release_stale_tools("sunsy30.know");
        assert!(tools.get("sunsy30.know.search").is_none());
    }

    #[test]
    fn arbitrate_budget_handles_zero_tight_clamped_and_default() {
        assert_eq!(
            arbitrate_budget(Some(0), PROVIDER_TIMEOUT)
                .err()
                .unwrap()
                .code,
            "timeout"
        );
        assert_eq!(
            arbitrate_budget(Some(80), PROVIDER_TIMEOUT).unwrap(),
            Duration::from_millis(80)
        );
        assert_eq!(
            arbitrate_budget(Some(u64::MAX), PROVIDER_TIMEOUT).unwrap(),
            PROVIDER_TIMEOUT
        );
        assert_eq!(
            arbitrate_budget(None, PROVIDER_TIMEOUT).unwrap(),
            PROVIDER_TIMEOUT
        );
    }

    #[test]
    fn validate_request_id_rejects_empty_and_oversized_values() {
        assert_eq!(
            validate_request_id("").err().unwrap().code,
            "invalid_argument"
        );
        assert_eq!(
            validate_request_id(&"x".repeat(129)).err().unwrap().code,
            "invalid_argument"
        );
        assert!(validate_request_id(&"x".repeat(128)).is_ok());
        assert!(validate_request_id(&uuid::Uuid::new_v4().to_string()).is_ok());
    }

    #[tokio::test]
    async fn dispatch_cancellation_cancels_active_guard_and_cleans_up() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut guard = registry.register("req-active".into()).unwrap();
        assert_eq!(registry.active_count(), 1);
        assert!(registry.cancel("req-active"));
        tokio::time::timeout(Duration::from_millis(200), guard.cancelled())
            .await
            .unwrap();
        assert_eq!(registry.active_count(), 1);
        drop(guard);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_rejects_pre_cancelled_and_duplicate_requests() {
        let registry = Arc::new(DispatchCancellation::default());
        assert!(!registry.cancel("req-pre"));
        let error = registry.register("req-pre".into()).err().unwrap();
        assert_eq!(error.code, "cancelled");
        let guard = registry.register("req-pre".into()).unwrap();
        let error = registry.register("req-pre".into()).err().unwrap();
        assert_eq!(error.code, "invalid_argument");
        drop(guard);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_cancel_all_wakes_every_active_guard() {
        let registry = Arc::new(DispatchCancellation::default());
        let mut first = registry.register("req-one".into()).unwrap();
        let mut second = registry.register("req-two".into()).unwrap();
        assert_eq!(registry.active_count(), 2);
        registry.cancel_all();
        tokio::time::timeout(Duration::from_millis(200), first.cancelled())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_millis(200), second.cancelled())
            .await
            .unwrap();
        drop(first);
        drop(second);
        assert_eq!(registry.active_count(), 0);
    }

    #[tokio::test]
    async fn dispatch_cancellation_bounds_pre_cancel_buffer() {
        let registry = Arc::new(DispatchCancellation::default());
        for index in 0..80 {
            assert!(!registry.cancel(&format!("req-{index}")));
        }
        let guard = registry.register("req-0".into()).unwrap();
        drop(guard);
        let error = registry.register("req-79".into()).err().unwrap();
        assert_eq!(error.code, "cancelled");
    }

    fn statistics_owner(instance: &str, grants: Vec<Grant>) -> Owner {
        Owner {
            id: "author.stats".into(),
            version: "1.0.0".into(),
            digest: "digest-stats-1".into(),
            instance: instance.into(),
            account: "acct".into(),
            manifest: json!({}),
            grants,
            blob_identity: None,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(u64::MAX),
            authority_epoch: 1,
        }
    }

    #[tokio::test]
    async fn queued_dispatch_rejects_replaced_or_revoked_instance_before_invoking_it() {
        let grants = vec![Grant {
            name: "extensions.provide".into(),
            scope: Some(json!({"contracts": ["demo.format"]})),
        }];
        let mut old = statistics_owner("instance-old", grants.clone());
        old.id = "author.provider".into();
        let auth = format!("{}:{}:1", old.digest, grants_fingerprint(&old.grants));
        assert!(auth_version_matches(Some(&auth), &old.digest, &old.grants));

        let mut replacement = statistics_owner("instance-new", grants);
        replacement.id = "author.provider".into();

        let received = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &replacement,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        let mut replacement_same_digest =
            statistics_owner("instance-new", replacement.grants.clone());
        replacement_same_digest.id = "author.provider".into();
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &replacement_same_digest,
            "author.provider",
            "acct",
            None,
            Some(&format!(
                "digest-other:{}:1",
                grants_fingerprint(&replacement_same_digest.grants)
            )),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        // Revocation while the request is queued: active flag is cleared before
        // entering the instance, so the invocation closure never runs.
        let mut revoked = statistics_owner("instance-old", replacement.grants.clone());
        revoked.id = "author.provider".into();
        revoked.active.store(false, Ordering::Release);
        let counter = received.clone();
        let error = invoke_authorized_instance(
            &revoked,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({}))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_context");
        assert_eq!(received.load(Ordering::SeqCst), 0);

        // Sanity: the exact matching generation is allowed to enter.
        let confirmed = statistics_owner("instance-old", replacement.grants.clone());
        let mut confirmed = confirmed;
        confirmed.id = "author.provider".into();
        let counter = received.clone();
        let value = invoke_authorized_instance(
            &confirmed,
            "author.provider",
            "acct",
            Some("instance-old"),
            Some(&auth),
            || async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok::<_, PluginFailure>(json!({"ok": true}))
            },
        )
        .await
        .unwrap();
        assert_eq!(value, json!({"ok": true}));
        assert_eq!(received.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn statistics_query_requires_explicit_grant_and_never_inherits_permissions() {
        use crate::infrastructure::plugins::Platform;
        assert!(crate::infrastructure::plugins::plugin_statistics_available(
            Platform::Macos
        ));
        let inherited = vec![
            Grant {
                name: "library.read".into(),
                scope: None,
            },
            Grant {
                name: "extensions.provide".into(),
                scope: Some(json!({"contracts": ["catalog.lyrics-search"]})),
            },
        ];
        assert_eq!(
            super::super::plugin_statistics::authorize(&[], false)
                .unwrap_err()
                .code,
            "unsupported"
        );
        assert_eq!(
            super::super::plugin_statistics::authorize(&inherited, true)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let own = vec![Grant {
            name: "statistics.read".into(),
            scope: None,
        }];
        assert!(super::super::plugin_statistics::authorize(&own, true).is_ok());

        let mut owner = statistics_owner("stats-instance", own.clone());
        assert!(statistics_dispatch_valid(&owner));
        owner.grants.clear();
        assert!(!statistics_dispatch_valid(&owner));
        owner.grants = own;
        owner.active.store(false, Ordering::Release);
        assert!(!statistics_dispatch_valid(&owner));
    }

    #[test]
    fn statistics_query_connection_executes_authorized_query_and_checks_account() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE listening_buckets (source TEXT, month TEXT, json TEXT);
                 CREATE TABLE listening_meta (key TEXT, value TEXT);
                 INSERT INTO listening_meta VALUES ('migrated','1');
                 CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT, artist TEXT);
                 CREATE TABLE metadata_overrides (track_id TEXT PRIMARY KEY, title TEXT, artist TEXT);",
            )
            .unwrap();
        let session = crate::infrastructure::database::account_session(&connection).unwrap();
        let input = json!({
            "startMs": 1_738_339_200_000i64,
            "endMs": 1_738_598_400_000i64,
            "dimension": "summary"
        });
        let report = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            &session,
            vec![input.clone()],
        )
        .unwrap();
        assert_eq!(report["items"][0]["id"], "summary");
        assert_eq!(report["coverage"]["timezone"], "Asia/Shanghai");
        let stale = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            "other-account",
            vec![input],
        )
        .unwrap_err();
        assert_eq!(stale.code, "stale_context");
        let invalid = super::super::plugin_statistics::query_connection(
            &connection,
            "current",
            &session,
            vec![json!({})],
        )
        .unwrap_err();
        assert_eq!(invalid.code, "invalid_argument");
    }

    #[test]
    fn provider_registration_identity_is_forwarded_from_authoritative_call_context() {
        let context = DispatchCallContext {
            registration_id: Some("cb:worker-1:2".into()),
            ..Default::default()
        };
        let mut payload = json!({
            "contract": "demo.format",
            "version": 1,
            "method": "run",
            "input": {}
        });
        apply_provider_registration(&mut payload, Some(&context)).unwrap();
        assert_eq!(payload["$registration"], json!("cb:worker-1:2"));

        // Re-dispatching a payload that already carries the same identity keeps it.
        let mut existing = json!({"$registration": "cb:worker-1:2", "method": "run"});
        apply_provider_registration(&mut existing, Some(&context)).unwrap();
        assert_eq!(existing["$registration"], json!("cb:worker-1:2"));

        let initial = DispatchCallContext {
            registration_id: Some("$initial".into()),
            ..Default::default()
        };
        let mut cold_start = json!({"contract": "demo.format", "version": 1});
        apply_provider_registration(&mut cold_start, Some(&initial)).unwrap();
        assert_eq!(cold_start["$registration"], json!("$initial"));
    }

    #[test]
    fn provider_registration_rejects_forged_payload_identity_and_strips_without_authority() {
        let context = DispatchCallContext {
            registration_id: Some("cb:worker-1:2".into()),
            ..Default::default()
        };
        for forged in [
            json!("cb:worker-1:1"),
            json!("$initial"),
            json!(null),
            json!(1),
        ] {
            let mut payload = json!({"method": "run", "$registration": forged});
            let error = apply_provider_registration(&mut payload, Some(&context)).unwrap_err();
            assert_eq!(error.code, "stale_context");
        }

        // Without an authoritative host context, an external payload cannot inject
        // the internal marker for the SDK's registration check.
        let mut anonymous = json!({"method": "run", "$registration": "cb:worker-1:2"});
        apply_provider_registration(&mut anonymous, None).unwrap();
        assert!(anonymous.get("$registration").is_none());
        assert_eq!(anonymous["method"], json!("run"));

        let bare = DispatchCallContext::default();
        let mut anonymous_marker = json!({"$registration": "$initial"});
        apply_provider_registration(&mut anonymous_marker, Some(&bare)).unwrap();
        assert!(anonymous_marker.get("$registration").is_none());
    }

    #[test]
    fn auth_version_matches_typescript_provider_generations_golden_vector() {
        let grants = vec![
            Grant {
                name: "statistics.read".into(),
                scope: None,
            },
            Grant {
                name: "extensions.provide".into(),
                scope: Some(json!({"b": 1, "contracts": ["catalog.lyrics-search"], "a": true})),
            },
        ];
        assert_eq!(grants_fingerprint(&grants), "3cd3caecc4dceaa2");
        assert!(auth_version_matches(
            Some("digest-abc:3cd3caecc4dceaa2:7"),
            "digest-abc",
            &grants
        ));
        assert!(!auth_version_matches(
            Some("digest-abc:3cd3caecc4dceaa2:7"),
            "digest-abc",
            &grants[..1]
        ));
        assert!(!auth_version_matches(
            Some("digest-abc:0000000000000000:7"),
            "digest-abc",
            &grants
        ));
    }
}
