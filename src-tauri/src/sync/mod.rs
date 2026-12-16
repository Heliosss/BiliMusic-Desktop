pub mod chapter_songs;
pub mod chapters;
pub(crate) mod favorite_order;
pub(crate) mod playlist_order;
mod register_extension;
mod source_titles;
pub mod visibility;
pub(crate) use source_titles::save as cache_source_titles;
pub mod actor;
pub mod background;
mod cache;
pub mod causal;
#[cfg(test)]
mod cloud_transport;
pub mod device_policy;
pub mod devices;
mod engine;
mod history_delete;
pub mod migration;
pub mod model;
pub mod outbox;
mod projection;
pub mod protocol_v2;
pub mod publication;
mod recovery;
#[cfg(test)]
mod recovery_scenarios;
pub(crate) mod repair;
pub(crate) mod request_budget;
mod scheduler;
#[cfg(test)]
mod simulation;
pub mod statistics;
mod statistics_v2;
pub mod storage;
#[cfg(test)]
mod test_dav;
pub(crate) mod traffic;
mod transport;
pub mod upgrade_merge;
mod v2_net;
use crate::infrastructure::{
    database::Database, providers::bilibili::BilibiliProvider, repositories::auth::AuthRepository,
};
use model::*;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
pub struct SyncState {
    scheduler: std::sync::Mutex<scheduler::Scheduler>,
    exchange_gate: tokio::sync::Mutex<()>,
    pub gate: tokio::sync::Mutex<()>,
    pub statistics_gate: tokio::sync::Mutex<()>,
    statistics_active: std::sync::Mutex<Option<tokio_util::sync::CancellationToken>>,
    source_hydration: source_titles::Hydration,
    // Playback only waits for actual account mutations, never sync HTTP requests.
    pub account_gate: tokio::sync::Mutex<()>,
    active: std::sync::Mutex<Option<tokio_util::sync::CancellationToken>>,
}
impl SyncState {
    pub fn interrupt(&self) {
        self.source_hydration.cancel();
        if let Ok(active) = self.statistics_active.lock()
            && let Some(token) = active.as_ref()
        {
            token.cancel();
        }
        if let Ok(active) = self.active.lock()
            && let Some(token) = active.as_ref()
        {
            token.cancel();
        }
    }
    fn begin(&self) -> tokio_util::sync::CancellationToken {
        let token = tokio_util::sync::CancellationToken::new();
        if let Ok(mut active) = self.active.lock() {
            *active = Some(token.clone());
        }
        token
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub enabled: bool,
    pub provider: String,
    pub uid: String,
    pub url: String,
    pub history: bool,
    // Kept for older saved configurations; account statistics no longer use this opt-in gate.
    #[serde(default)]
    pub statistics: bool,
    #[serde(default)]
    pub initialized: bool,
    #[serde(default)]
    pub device_id: String,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "webdav".into(),
            uid: String::new(),
            url: "https://dav.jianguoyun.com/dav/".into(),
            history: false,
            statistics: false,
            initialized: false,
            device_id: String::new(),
        }
    }
}
#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[cfg_attr(all(test, desktop), serde(rename = "SyncStatus"))]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub visibility_error: Option<String>,
    pub import_error: Option<String>,
    pub chapters_error: Option<String>,
    pub favorite_order_error: Option<String>,
    pub local_error: Option<String>,
    pub track_repair: Option<repair::Preview>,
    pub config: Config,
    pub last_success: Option<String>,
    pub records: usize,
    pub bytes: usize,
}
#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[cfg_attr(all(test, desktop), serde(rename = "SyncOutcome"))]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub skipped: bool,
    pub conflicts: Vec<Conflict>,
    pub visibility_error: Option<String>,
    pub import_error: Option<String>,
    pub chapters_error: Option<String>,
    pub favorite_order_error: Option<String>,
    pub records: usize,
    pub bytes: usize,
    pub changed: bool,
}
impl Outcome {
    fn has_extension_error(&self) -> bool {
        self.import_error.is_some()
            || self.visibility_error.is_some()
            || self.chapters_error.is_some()
            || self.favorite_order_error.is_some()
    }
}
fn config(db: &Database) -> Result<Config, String> {
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    Ok(config_from_connection(&c)?.unwrap_or_default())
}
fn config_from_connection(c: &rusqlite::Connection) -> Result<Option<Config>, String> {
    let s: Option<String> = c
        .query_row("SELECT json FROM sync_settings WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    s.map(|s| serde_json::from_str(&s).map_err(|_| "同步设置损坏".into()))
        .transpose()
}
fn save(db: &Database, cfg: &Config) -> Result<(), String> {
    db.0.lock().map_err(|_|"数据库正忙")?.execute("INSERT INTO sync_settings(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",[serde_json::to_string(cfg).unwrap()]).map_err(|e|e.to_string())?;
    Ok(())
}
pub(super) fn is_supported_provider(provider: &str) -> bool {
    provider == "webdav"
}
pub(super) fn effective_config(cfg: Config) -> Config {
    if is_supported_provider(&cfg.provider) {
        cfg
    } else {
        Config {
            uid: cfg.uid,
            ..Config::default()
        }
    }
}
fn active(db: &Database, uid: &str) -> Result<(), String> {
    if uid.is_empty()
        || std::fs::read_to_string(db.1.join("active-profile")).unwrap_or_default() != uid
    {
        Err("请登录对应的B站账号后再同步".into())
    } else {
        Ok(())
    }
}
fn secret(
    app: &AppHandle,
    c: &Config,
    value: Option<&str>,
    remove: bool,
) -> Result<Option<String>, String> {
    let key = format!("sync-{}-{}", c.uid, c.provider);
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let _ = app;
        let entry =
            keyring::Entry::new("app.bilimusic.sync", &key).map_err(|_| "无法访问系统凭据库")?;
        if remove {
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => return Ok(None),
                Err(_) => return Err("无法删除同步凭据".into()),
            }
        }
        if let Some(value) = value {
            entry.set_password(value).map_err(|_| "无法保存同步凭据")?;
            return Ok(None);
        }
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("无法读取同步凭据，请重新连接".into()),
        }
    }
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_player::secret(app, &key, value, remove)
    }
    #[cfg(target_os = "ios")]
    {
        tauri_plugin_ios_player::secret(app, &key, value, remove)
    }
    #[cfg(target_env = "ohos")]
    {
        tauri_plugin_ohos_player::secret(app, &key, value, remove)
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "windows",
        target_os = "android",
        target_os = "ios",
        target_env = "ohos"
    )))]
    {
        let _ = (app, key, value, remove);
        Err("此平台暂不支持安全保存同步凭据".into())
    }
}
pub(super) fn status_for_database(database: &Database) -> Result<Status, String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    let saved = config_from_connection(&c)?.unwrap_or_default();
    let supported = is_supported_provider(&saved.provider);
    let mut cfg = effective_config(saved);
    // Local import/export remains available even when no sync connection was made.
    if cfg.uid.is_empty() {
        let uid = std::fs::read_to_string(database.1.join("active-profile")).unwrap_or_default();
        if !uid.is_empty() && uid.bytes().all(|c| c.is_ascii_digit()) {
            cfg.uid = uid;
        }
    }
    let last = if supported {
        c.query_row(
            "SELECT value FROM sync_info WHERE key='last_success:' || (SELECT value FROM sync_info WHERE key='active_target')",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        None
    };
    let (snapshot, track_repair, local_error) = if cfg.uid.is_empty() {
        (None, None, None)
    } else {
        match storage::export(&c, &cfg.uid, cfg.history) {
            Ok(snap) => (Some(snap), None, None),
            Err(error) if error.ends_with(model::MISSING_TRACK) => {
                let repair = repair::preview(&c, cfg.history)?;
                let local_error = repair.is_none().then_some(error);
                (None, repair, local_error)
            }
            Err(error) => (None, None, Some(error)),
        }
    };
    Ok(Status {
        visibility_error: if supported {
            sync_area_error(&c, "visibility-error")?
        } else {
            None
        },
        import_error: if supported {
            sync_area_error(&c, "import-error")?
        } else {
            None
        },
        chapters_error: if supported {
            sync_area_error(&c, "chapters-error")?
        } else {
            None
        },
        favorite_order_error: if supported {
            sync_area_error(&c, "favorite-order-error")?
        } else {
            None
        },
        local_error,
        config: cfg,
        track_repair,
        last_success: last,
        records: snapshot.as_ref().map_or(0, |s| s.records.len()),
        bytes: snapshot
            .as_ref()
            .map_or(0, |s| serde_json::to_vec(s).unwrap().len()),
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn sync_status(database: State<'_, Database>) -> Result<Status, String> {
    status_for_database(&database)
}

fn sync_area_error(c: &rusqlite::Connection, key: &str) -> Result<Option<String>, String> {
    c.query_row(
        "SELECT json FROM sync_v2_state WHERE target=(SELECT value FROM sync_info WHERE key='active_target') AND key=?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| e.to_string())?
    .map(|value| serde_json::from_str::<Option<String>>(&value).map_err(|e| e.to_string()))
    .transpose()
    .map(Option::flatten)
}
/// Arguments for [`sync_connect_v2`].
#[derive(Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SyncConnectRequest {
    pub settings: Config,
    pub username: String,
    pub password: String,
    pub consent: bool,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_connect_v2(
    app: AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    state: State<'_, SyncState>,
    request: SyncConnectRequest,
) -> Result<Status, String> {
    let SyncConnectRequest {
        mut settings,
        username,
        password,
        consent,
    } = request;
    state.interrupt();
    let _exchange = state.exchange_gate.lock().await;
    let _gate = state.gate.lock().await;
    if !consent {
        return Err("请先确认同步范围及服务商授权说明".into());
    }
    let profile = provider
        .account_profile()
        .await
        .map_err(|_| "请先登录B站账号")?;
    let uid = profile
        .user_id
        .filter(|_| profile.logged_in)
        .ok_or("请先登录B站账号")?;
    settings.uid = uid.to_string();
    if std::fs::read_to_string(database.1.join("active-profile"))
        .unwrap_or_default()
        .is_empty()
    {
        let cookie = {
            let c = database.0.lock().map_err(|_| "数据库正忙")?;
            AuthRepository::get_cookie(&c, "bilibili")
                .map_err(|_| "读取登录状态失败")?
                .ok_or("请重新登录")?
        };
        let _account = state.account_gate.lock().await;
        database.switch(Some(uid), Some(&cookie))?;
    }
    active(&database, &settings.uid)?;
    if !is_supported_provider(&settings.provider) {
        return Err("客户端已停止支持 BiliMusic 云，请连接坚果云 WebDAV".into());
    }
    transport::validate_nutstore(&settings)?;
    if username.trim().is_empty() || password.is_empty() {
        return Err("请输入坚果云账号和应用密码".into());
    }
    let credentials = transport::Secret {
        username: username.trim().into(),
        password,
    };
    // Read-only connection test. A new remote will only be created by explicit first sync.
    engine::probe(&settings, &credentials).await?;
    let previous = config(&database)?;
    secret(
        &app,
        &settings,
        Some(&serde_json::to_string(&credentials).unwrap()),
        false,
    )?;
    if !is_supported_provider(&previous.provider)
        || uuid::Uuid::parse_str(&settings.device_id).is_err()
    {
        settings.device_id = uuid::Uuid::new_v4().to_string();
    }
    let target = storage::target_key(
        &settings.provider,
        &settings.uid,
        &settings.url,
        &credentials.username,
    )?;
    database.0.lock().map_err(|_| "数据库正忙")?.execute("INSERT INTO sync_info(key,value) VALUES('active_target',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[&target]).map_err(|e|e.to_string())?;
    database.0.lock().map_err(|_| "数据库正忙")?.execute("INSERT INTO sync_info(key,value) VALUES('scheduler_binding',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[&target]).map_err(|e|e.to_string())?;
    settings.enabled = true;
    settings.initialized = false;
    save(&database, &settings)?;
    sync_status(database)
}

/// Deprecated flat-argument form of [`sync_connect_v2`], kept for plugin and
/// older frontend builds. New callers must use the `_v2` command.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[expect(
    clippy::too_many_arguments,
    reason = "deprecated flat IPC shim; use sync_connect_v2"
)]
pub async fn sync_connect(
    app: AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    state: State<'_, SyncState>,
    settings: Config,
    username: String,
    password: String,
    consent: bool,
) -> Result<Status, String> {
    eprintln!("[deprecated] sync_connect is deprecated; use sync_connect_v2 with a request object");
    sync_connect_v2(
        app,
        database,
        provider,
        state,
        SyncConnectRequest {
            settings,
            username,
            password,
            consent,
        },
    )
    .await
}

pub(super) fn pause_sync_config(database: &Database, paused: bool) -> Result<(), String> {
    let mut c = config(database)?;
    if !is_supported_provider(&c.provider) {
        return Err("客户端已停止支持 BiliMusic 云，请连接坚果云 WebDAV".into());
    }
    if !paused {
        active(database, &c.uid)?;
    }
    c.enabled = !paused;
    save(database, &c)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_pause(
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    paused: bool,
) -> Result<(), String> {
    state.interrupt();
    let _gate = state.gate.lock().await;
    pause_sync_config(&database, paused)
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_disconnect(
    app: AppHandle,
    database: State<'_, Database>,
    state: State<'_, SyncState>,
) -> Result<(), String> {
    state.interrupt();
    let _gate = state.gate.lock().await;
    let mut c = config(&database)?;
    if !is_supported_provider(&c.provider) {
        return Ok(());
    }
    c.enabled = false;
    c.initialized = false;
    save(&database, &c)?;
    if !c.uid.is_empty() {
        secret(&app, &c, None, true)?;
    }
    Ok(())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn sync_conflict_options(
    database: State<'_, Database>,
) -> Result<engine::ConflictMenu, String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    let cfg = config_from_connection(&c)?.ok_or("尚未连接同步服务")?;
    if !is_supported_provider(&cfg.provider) {
        return Err("尚未连接同步服务".into());
    }
    active(&database, &cfg.uid)?;
    let target: String = c
        .query_row(
            "SELECT value FROM sync_info WHERE key='active_target'",
            [],
            |r| r.get(0),
        )
        .map_err(|_| "尚未连接同步目标")?;
    engine::get(&c, &target, "conflict-menu")?.ok_or("请先预览同步冲突".into())
}
pub(super) fn validate_sync_config(cfg: &Config) -> Result<(), String> {
    if !is_supported_provider(&cfg.provider) {
        return Err("客户端已停止支持 BiliMusic 云，请连接坚果云 WebDAV".into());
    }
    if !cfg.enabled {
        return Err("云同步已关闭".into());
    }
    Ok(())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_now(
    app: AppHandle,
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    resolution: Option<String>,
    preview: Option<bool>,
    automatic: Option<bool>,
) -> Result<Outcome, String> {
    let auto = automatic.unwrap_or(false);
    let cfg = config(&database)?;
    if !is_supported_provider(&cfg.provider) {
        if auto {
            return Ok(Outcome {
                skipped: true,
                conflicts: vec![],
                visibility_error: None,
                import_error: None,
                chapters_error: None,
                favorite_order_error: None,
                records: 0,
                bytes: 0,
                changed: false,
            });
        }
        return Err("客户端已停止支持 BiliMusic 云，请连接坚果云 WebDAV".into());
    }
    background::run(
        app.try_state::<crate::infrastructure::diagnostics::Diagnostics>()
            .map(|state| state.inner().clone()),
        &database,
        &state,
        scheduler::Domain::Library,
        auto,
        Box::pin(sync_now_inner(
            app.clone(),
            database.clone(),
            state.clone(),
            resolution,
            preview,
        )),
        |outcome| {
            (
                outcome.changed,
                !outcome.conflicts.is_empty(),
                outcome.has_extension_error(),
            )
        },
    )
    .await
    .map(|value| {
        value.unwrap_or(Outcome {
            skipped: true,
            conflicts: vec![],
            visibility_error: None,
            import_error: None,
            chapters_error: None,
            favorite_order_error: None,
            records: 0,
            bytes: 0,
            changed: false,
        })
    })
}
async fn sync_now_inner(
    app: AppHandle,
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    resolution: Option<String>,
    preview: Option<bool>,
) -> Result<Outcome, String> {
    let _gate = state.gate.lock().await;
    let cfg = config(&database)?;
    validate_sync_config(&cfg)?;
    active(&database, &cfg.uid)?;
    let cancellation = state.begin();
    if resolution
        .as_deref()
        .is_some_and(|s| !engine::validate_resolution(s))
    {
        return Err("无效的冲突处理选项".into());
    }
    let credentials: transport::Secret =
        serde_json::from_str(&secret(&app, &cfg, None, false)?.ok_or("请重新连接同步服务")?)
            .map_err(|_| "凭据无效，请重新连接")?;
    tokio::select! {
        _ = cancellation.cancelled() => Err("同步已取消".into()),
        result = async {
            let outcome = engine::sync(&database, &cfg, &credentials, resolution.as_deref(), preview.unwrap_or(false)).await?;
            if !preview.unwrap_or(false) && outcome.conflicts.is_empty() {
                let updated = config(&database)?;
                let _ = devices::after_sync(&database, &updated, &credentials).await;
            }
            Ok(outcome)
        } => result,
    }
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_import_guest(
    database: State<'_, Database>,
    state: State<'_, SyncState>,
) -> Result<usize, String> {
    let _gate = state.gate.lock().await;
    let uid = std::fs::read_to_string(database.1.join("active-profile")).unwrap_or_default();
    active(&database, &uid)?;
    let guest = rusqlite::Connection::open(database.1.join("resonance.sqlite3"))
        .map_err(|_| "无法打开本机访客资料库")?;
    crate::infrastructure::migrations::migrate(&guest).map_err(|e| e.to_string())?;
    let source = storage::export(&guest, &uid, true)?;
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    let current = storage::export(&c, &uid, true)?;
    let (mut merged, _) = merge(&Snapshot::empty(&uid), &current, &source, Some("local"));
    merged.compact(true);
    storage::apply(&c, &merged, true)?;
    Ok(merged.records.len())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_hydrate_sources(
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    state: State<'_, SyncState>,
    expected_account_session: String,
    track_ids: Option<Vec<String>>,
    title_ids: Option<Vec<String>>,
) -> Result<usize, String> {
    state
        .source_hydration
        .run(&database, &expected_account_session, async {
            match title_ids {
                Some(ids) => {
                    source_titles::hydrate_titles(
                        &database,
                        &provider,
                        &expected_account_session,
                        ids,
                    )
                    .await
                }
                None => {
                    source_titles::hydrate_placeholders(
                        &database,
                        &provider,
                        &expected_account_session,
                        track_ids,
                    )
                    .await
                }
            }
        })
        .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn sync_current_track(
    database: State<'_, Database>,
    track_id: String,
) -> Result<Option<crate::infrastructure::repositories::library::TrackRecord>, String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    crate::infrastructure::repositories::library::LibraryRepository::get(&c, &track_id)
        .map_err(|e| e.to_string())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_export(
    database: State<'_, Database>,
    state: State<'_, SyncState>,
) -> Result<String, String> {
    let _gate = state.gate.lock().await;
    let uid = std::fs::read_to_string(database.1.join("active-profile")).unwrap_or_default();
    active(&database, &uid)?;
    let snapshot = {
        let c = database.0.lock().map_err(|_| "数据库正忙")?;
        storage::export(&c, &uid, true)?
    };
    let path = database.1.join(format!("sync-backup-{uid}.json"));
    std::fs::write(&path, serde_json::to_vec_pretty(&snapshot).unwrap())
        .map_err(|_| "无法保存备份")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "无法设置备份权限")?;
    }
    Ok(path.to_string_lossy().into())
}
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn sync_delete_cloud(
    _app: AppHandle,
    _database: State<'_, Database>,
    _state: State<'_, SyncState>,
) -> Result<(), String> {
    Err("客户端已停止支持 BiliMusic 云，不再操作云端资料".into())
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct HistoryPresence {
    pub can_sync: bool,
}
/// Describe the current local sync scope without contacting the vault.
pub(crate) fn history_presence(
    database: &Database,
    session: &str,
) -> Result<HistoryPresence, String> {
    let c = database.0.lock().map_err(|_| "数据库正忙")?;
    history_delete::check_session(&c, session)?;
    let cfg = config_from_connection(&c)?.unwrap_or_default();
    Ok(HistoryPresence {
        can_sync: history_delete::can_sync(&cfg),
    })
}
/// Commit a delete under the same sync scope as the active account.
pub(crate) async fn remove_history(
    database: &Database,
    state: &SyncState,
    ids: &[String],
    session: &str,
) -> Result<usize, String> {
    let _gate = state.gate.lock().await;
    let (cfg, target) = {
        let c = database.0.lock().map_err(|_| "数据库正忙")?;
        history_delete::check_session(&c, session)?;
        let cfg = config_from_connection(&c)?.unwrap_or_default();
        if !history_delete::can_sync(&cfg) || history_delete::syncable_rows(&c, ids)?.is_empty() {
            return history_delete::remove_local(&c, ids, session, None);
        }
        active(database, &cfg.uid)?;
        let target: String = c
            .query_row(
                "SELECT value FROM sync_info WHERE key='active_target'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .ok_or("请先完成同步，再删除云端播放记录")?;
        (cfg, target)
    };
    engine::remove_history_cloud(database, &cfg, &target, ids, session)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
pub(crate) fn unlink_history_in_extension_transaction(
    c: &rusqlite::Connection,
    id: &str,
) -> Result<Option<Vec<String>>, String> {
    let cfg = config_from_connection(c)?.unwrap_or_default();
    let ids = [id.to_owned()];
    if history_delete::can_sync(&cfg) {
        return Ok(None);
    }
    history_delete::unlink_rows(c, &ids).map(|(_, candidates)| Some(candidates))
}

#[cfg(test)]
mod playback_gate_tests {
    #[tokio::test]
    async fn slow_sync_does_not_lock_playback_account_access() {
        let state = super::SyncState::default();
        let _sync = state.gate.lock().await;
        let account = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            state.account_gate.lock(),
        )
        .await
        .unwrap();
        assert!(state.account_gate.try_lock().is_err());
        drop(account);
        assert!(state.account_gate.try_lock().is_ok());
    }
}

pub mod import_entries;

pub mod local_data;
