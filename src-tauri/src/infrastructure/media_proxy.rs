use super::{
    legacy_avc::AvcPatch,
    playback_cache::{CHUNK_SIZE, PlaybackCache, Variant},
};
use axum::{
    Router,
    body::Body,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header},
    routing::get,
};
use futures_util::StreamExt;
use reqwest::Client;
use std::pin::Pin;
#[cfg(any(target_os = "ios", test))]
use std::sync::atomic::AtomicBool;
type BlockProgress = (Arc<Vec<u8>>, bool, Option<String>);
type BlockReceiver = tokio::sync::watch::Receiver<BlockProgress>;
type BlockStream =
    Pin<Box<dyn futures_util::Stream<Item = Result<axum::body::Bytes, std::io::Error>> + Send>>;
use std::{
    collections::HashMap,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    net::TcpListener,
    sync::{Mutex, RwLock},
};
use uuid::Uuid;

const ENTRY_LIFETIME: Duration = Duration::from_secs(6 * 3600);
const MAX_ENTRIES: usize = 24;
const LOCAL_READ_CAPACITY: usize = 64 * 1024;
const PREFIX_LIMIT: usize = 256 * 1024;
const MEDIA_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
#[cfg(test)]
#[path = "long_audio_probe.rs"]
mod long_audio_probe;
#[cfg(test)]
#[path = "startup_benchmark.rs"]
mod startup_benchmark;

#[derive(Clone)]
enum FragmentManifest {
    Ready(Arc<String>),
    Pending(String),
}

// The legacy AVC patch is resolved once per media entry and shared with the
// streaming tasks.
type LegacyAvcCell = Arc<tokio::sync::OnceCell<Option<(u64, Arc<AvcPatch>)>>>;

#[derive(Clone)]
struct MediaEntry {
    manifest: Option<FragmentManifest>,
    upgrade_gate: Option<(u64, Arc<tokio::sync::OnceCell<bool>>)>,
    upstream_urls: Vec<String>,
    content_type: String,
    expires_at: Instant,
    local_path: Option<std::path::PathBuf>,
    prefix: Arc<RwLock<(Vec<u8>, u64)>>,
    legacy_edit: Arc<tokio::sync::OnceCell<Option<usize>>>,
    legacy_avc: LegacyAvcCell,
    cached: Option<Arc<CachedAudio>>,
}

#[derive(Clone)]
struct ProxyState {
    access_token: String,
    client: Arc<RwLock<Client>>,
    entries: Arc<RwLock<HashMap<String, MediaEntry>>>,
    cache: Option<Arc<PlaybackCache>>,
    app: Option<tauri::AppHandle>,
}

struct ProxyServer {
    base_url: String,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}
pub struct MediaProxy {
    server: Mutex<ProxyServer>,
    health_client: Client,
    #[cfg(any(target_os = "ios", test))]
    background_idle: AtomicBool,
    state: ProxyState,
}

impl MediaProxy {
    // The app starts the proxy through `start_cached`; the plain constructor
    // exists for the proxy tests, which do not need the app cache.
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn start() -> Result<Self, Box<dyn std::error::Error>> {
        Self::start_inner(None, None).await
    }
    pub async fn start_cached(app: tauri::AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = app
            .path()
            .app_cache_dir()
            .ok()
            .zip(app.path().app_config_dir().ok())
            .and_then(|(root, config)| {
                PlaybackCache::open(root.join("playback-v1"), config.join("playback-cache.json"))
                    .ok()
            })
            .map(Arc::new);
        Self::start_inner(cache, Some(app)).await
    }
    async fn start_inner(
        cache: Option<Arc<PlaybackCache>>,
        app: Option<tauri::AppHandle>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let state = ProxyState {
            access_token: Uuid::new_v4().simple().to_string(),
            client: Arc::new(RwLock::new(Self::build_client()?)),
            entries: Arc::new(RwLock::new(HashMap::new())),
            cache,
            app,
        };
        let server = Self::serve(listener, state.clone());
        Ok(Self {
            server: Mutex::new(ProxyServer {
                base_url: format!("http://{address}"),
                task: Some(server),
            }),
            health_client: Client::builder()
                .no_proxy()
                .pool_max_idle_per_host(0)
                .timeout(Duration::from_millis(700))
                .build()?,
            #[cfg(any(target_os = "ios", test))]
            background_idle: AtomicBool::new(false),
            state,
        })
    }
    fn serve(listener: TcpListener, state: ProxyState) -> tauri::async_runtime::JoinHandle<()> {
        let router = Router::new()
            .route("/_health/{token}", get(proxy_health))
            .route("/{token}/{media_id}", get(proxy_media))
            .route("/{token}/{media_id}/index.m3u8", get(proxy_manifest))
            .with_state(state);
        tauri::async_runtime::spawn(async move {
            if let Err(error) = axum::serve(listener, router).await {
                eprintln!("media proxy stopped: {error}");
            }
        })
    }
    // iOS may defunct a listening socket while paused/suspended without terminating
    // axum's accept task. Refreshing the CDN client cannot repair that listener.
    pub async fn ensure_running(&self) -> std::io::Result<()> {
        #[cfg(any(target_os = "ios", test))]
        self.background_idle.store(false, Ordering::SeqCst);
        let mut server = self.server.lock().await;
        let healthy = if server.task.is_some() {
            self.health_client
                .get(format!(
                    "{}/_health/{}",
                    server.base_url, self.state.access_token
                ))
                .send()
                .await
                .is_ok_and(|response| response.status() == StatusCode::NO_CONTENT)
        } else {
            false
        };
        if healthy {
            return Ok(());
        }
        // Bind first to a new ephemeral port. Old URLs stay invalid; newly resolved
        // audio/video URLs use the replacement, with entries and cache intact.
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        if let Some(task) = server.task.take() {
            task.abort();
        }
        server.base_url = format!("http://{address}");
        server.task = Some(Self::serve(listener, self.state.clone()));
        *self.state.client.write().await = Self::build_client().map_err(std::io::Error::other)?;
        eprintln!(
            "BiliMusic local media listener rebuilt on port {}",
            address.port()
        );
        if let Some(app) = &self.state.app {
            let _ = app.emit("media-proxy-restarted", ());
        }
        Ok(())
    }
    // Background parking is driven by the iOS host and the proxy tests; other
    // platforms keep the listener alive for the whole process.
    #[cfg(any(target_os = "ios", test))]
    pub fn set_background_idle(&self, idle: bool) {
        self.background_idle.store(idle, Ordering::SeqCst);
    }
    #[cfg(any(target_os = "ios", test))]
    pub async fn park_if_idle(&self) {
        let mut server = self.server.lock().await;
        // A queued background callback must not close a listener just revived by play.
        if !self.background_idle.load(Ordering::SeqCst) {
            return;
        }
        if let Some(task) = server.task.take() {
            task.abort();
        }
    }
    /// Reuse the normal range/cache path; never download an entire upcoming track.
    pub async fn preload_start(&self, url: &str) -> Result<bool, String> {
        let id = url.rsplit('/').next().ok_or("预加载地址无效")?;
        let cached = self
            .state
            .entries
            .read()
            .await
            .get(id)
            .and_then(|entry| entry.cached.clone());
        let Some(audio) = cached else {
            return Ok(false);
        };
        let work = async {
            audio
                .block(&self.state, 0)
                .await
                .map_err(|_| "起播缓存暂不可用")?;
            let total = audio.total.load(std::sync::atomic::Ordering::Relaxed);
            if total > CHUNK_SIZE {
                audio
                    .block(&self.state, (total - 1) / CHUNK_SIZE)
                    .await
                    .map_err(|_| "音频索引缓存暂不可用")?;
            }
            Ok(true)
        };
        tokio::time::timeout(Duration::from_secs(6), work)
            .await
            .map_err(|_| "起播缓存预热超时".to_owned())?
    }
    async fn local_url(&self, id: &str) -> String {
        let server = self.server.lock().await;
        format!("{}/{}/{}", server.base_url, self.state.access_token, id)
    }

    fn build_client() -> Result<Client, reqwest::Error> {
        Client::builder()
            .referer(false)
            .connect_timeout(Duration::from_secs(8))
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
    }

    pub async fn refresh_connections(
        &self,
    ) -> Result<(), super::providers::bilibili::ProviderError> {
        *self.state.client.write().await = Self::build_client()?;
        Ok(())
    }

    pub async fn register_stream(
        &self,
        upstream_url: String,
        backup_urls: Vec<String>,
        content_type: String,
    ) -> String {
        let media_id = Uuid::new_v4().simple().to_string();
        let mut upstream_urls = vec![upstream_url];
        for backup in backup_urls {
            if !upstream_urls.contains(&backup) {
                upstream_urls.push(backup);
            }
        }
        let mut entries = self.state.entries.write().await;
        entries.retain(|_, entry| entry.expires_at > Instant::now());
        if let Some((id, entry)) = entries.iter_mut().find(|(_, entry)| {
            entry.upgrade_gate.is_none()
                && entry.local_path.is_none()
                && entry.content_type == content_type
                && entry
                    .upstream_urls
                    .iter()
                    .any(|url| url == &upstream_urls[0])
        }) {
            // A re-resolved playurl may keep the primary URL while rotating its
            // backup CDNs. Refresh the route instead of retaining stale backups.
            if let Some(preferred) = entry.upstream_urls.first()
                && let Some(index) = upstream_urls.iter().position(|url| url == preferred)
            {
                upstream_urls.swap(0, index);
            }
            entry.upstream_urls = upstream_urls;
            entry.expires_at = Instant::now() + ENTRY_LIFETIME;
            return self.local_url(id).await;
        }
        if entries.len() >= MAX_ENTRIES
            && let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(id, _)| id.clone())
        {
            entries.remove(&oldest);
        }
        entries.insert(
            media_id.clone(),
            MediaEntry {
                manifest: None,
                upgrade_gate: None,
                upstream_urls,
                content_type,
                expires_at: Instant::now() + ENTRY_LIFETIME,
                local_path: None,
                prefix: Arc::new(RwLock::new((Vec::new(), 0))),
                legacy_edit: Default::default(),
                legacy_avc: Default::default(),
                cached: None,
            },
        );
        self.local_url(&media_id).await
    }

    pub async fn register_local(&self, path: std::path::PathBuf) -> String {
        let id = Uuid::new_v4().simple().to_string();
        let mut entries = self.state.entries.write().await;
        entries.retain(|_, entry| entry.expires_at > Instant::now());
        if entries.len() >= MAX_ENTRIES
            && let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(id, _)| id.clone())
        {
            entries.remove(&oldest);
        }
        entries.insert(
            id.clone(),
            MediaEntry {
                manifest: None,
                upgrade_gate: None,
                upstream_urls: vec![],
                content_type: audio_mime(&path).unwrap_or("audio/mp4").into(),
                expires_at: Instant::now() + Duration::from_secs(24 * 3600),
                local_path: Some(path),
                prefix: Arc::new(RwLock::new((Vec::new(), 0))),
                legacy_edit: Default::default(),
                legacy_avc: Default::default(),
                cached: None,
            },
        );
        self.local_url(&id).await
    }
    pub fn cache(&self) -> Result<&Arc<PlaybackCache>, String> {
        self.state
            .cache
            .as_ref()
            .ok_or_else(|| "播放缓存暂不可用".into())
    }
    pub async fn cached_audio(&self, track_id: &str, quality: u32) -> Option<String> {
        let cache = self.state.cache.as_ref()?.clone();
        let id = track_id.to_owned();
        let variant = tokio::task::spawn_blocking(move || cache.find(&id, quality))
            .await
            .ok()??;
        Some(self.register_cached(variant, vec![], None).await)
    }
    pub async fn complete_cached_audio(&self, track_id: &str, quality: u32) -> Option<String> {
        let cache = self.state.cache.as_ref()?.clone();
        let id = track_id.to_owned();
        let variant =
            tauri::async_runtime::spawn_blocking(move || cache.find_complete(&id, quality))
                .await
                .ok()??;
        Some(self.register_cached(variant, vec![], None).await)
    }
    pub async fn guard_upgrade(&self, url: &str, bandwidth: u64) -> String {
        let id = Uuid::new_v4().simple().to_string();
        let raw = url.strip_suffix("/index.m3u8").unwrap_or(url);
        let local = self.local_url(&id).await;
        let mut entries = self.state.entries.write().await;
        let Some(mut entry) = raw
            .rsplit('/')
            .next()
            .and_then(|key| entries.get(key))
            .cloned()
        else {
            return url.to_owned();
        };
        // The same CDN route can already serve explicit playback. Give the
        // automatic candidate its own gate without changing that route's policy.
        entry.upgrade_gate = Some((bandwidth, Arc::new(tokio::sync::OnceCell::new())));
        // A guarded route owns its byte ranges too. It must survive eviction of
        // the original unguarded route, without retaining a stale source ID.
        entry.manifest = entry.manifest.map(|manifest| match manifest {
            FragmentManifest::Ready(text) => {
                FragmentManifest::Ready(Arc::new(text.replace(raw, &local)))
            }
            FragmentManifest::Pending(_) => FragmentManifest::Pending(local.clone()),
        });
        entries.retain(|_, value| value.expires_at > Instant::now());
        if entries.len() >= MAX_ENTRIES
            && let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, value)| value.expires_at)
                .map(|(key, _)| key.clone())
        {
            entries.remove(&oldest);
        }
        entries.insert(id.clone(), entry);
        drop(entries);
        if raw != url {
            format!("{local}/index.m3u8")
        } else {
            local
        }
    }
    #[cfg(test)]
    pub async fn register_audio(
        &self,
        track_id: &str,
        bvid: &str,
        cid: i64,
        quality: u32,
        source: super::providers::bilibili::PlaybackSource,
    ) -> String {
        self.register_scoped_audio(track_id, bvid, cid, quality, source, None)
            .await
    }

    pub async fn register_scoped_audio(
        &self,
        track_id: &str,
        bvid: &str,
        cid: i64,
        quality: u32,
        source: super::providers::bilibili::PlaybackSource,
        account_session: Option<&str>,
    ) -> String {
        if self
            .state
            .cache
            .as_ref()
            .is_some_and(|cache| cache.enabled())
        {
            let mut variant = Variant::new(track_id, bvid, cid, quality, &source);
            if let Some(found) = self
                .state
                .cache
                .as_ref()
                .and_then(|c| c.find(track_id, quality))
                .filter(|v| v.key == variant.key)
            {
                variant.total = found.total
            }
            let urls = std::iter::once(source.audio_url)
                .chain(source.backup_urls)
                .collect();
            self.register_cached(variant, urls, account_session).await
        } else {
            self.register_stream(source.audio_url, source.backup_urls, source.mime_type)
                .await
        }
    }
    pub fn backfill_companions(
        &self,
        track: &super::repositories::library::TrackRecord,
        account_session: &str,
    ) {
        if let Some(app) = &self.state.app {
            super::offline_media::schedule(
                app,
                track.id.clone(),
                track.bvid.clone(),
                track.cid,
                account_session.to_owned(),
                self.state
                    .cache
                    .as_ref()
                    .map(|cache| cache.generation.load(std::sync::atomic::Ordering::Acquire)),
            );
        }
    }

    pub async fn platform_cached_url(&self, url: String, duration_seconds: i64) -> String {
        let id = url.rsplit('/').next().unwrap_or_default();
        let codecs = self
            .state
            .entries
            .read()
            .await
            .get(id)
            .and_then(|entry| entry.cached.as_ref())
            .and_then(|audio| audio.variant.fingerprint.rsplit('|').nth(1))
            .unwrap_or("")
            .to_owned();
        self.platform_audio_url(url, duration_seconds, &codecs)
            .await
    }
    pub async fn platform_audio_url(
        &self,
        url: String,
        duration_seconds: i64,
        codecs: &str,
    ) -> String {
        if cfg!(any(target_os = "ios", target_os = "macos"))
            && super::fragmented_mp4::prefer_segmented(duration_seconds, codecs)
        {
            match self.segmented_mp4(&url).await {
                Ok(Some(segmented)) => return segmented,
                Ok(None) => {}
                Err(_) => eprintln!(
                    "[playback] stage=fragment_index unavailable; retaining original source"
                ),
            }
        }
        url
    }
    pub async fn platform_video_url(&self, url: String, codecs: &str) -> String {
        // Audio and video DASH tracks use the same fragmented MP4/SIDX layout.
        self.platform_audio_url(url, 0, codecs).await
    }
    /// Preparing an automatic quality upgrade must not hold up its initial source.
    /// The candidate reads its index only when the native player requests it.
    pub async fn platform_upgrade_url(
        &self,
        url: String,
        duration_seconds: i64,
        codecs: &str,
    ) -> String {
        if cfg!(any(target_os = "ios", target_os = "macos"))
            && super::fragmented_mp4::prefer_segmented(duration_seconds, codecs)
        {
            let id = url.rsplit('/').next().unwrap_or_default();
            let mut entries = self.state.entries.write().await;
            if let Some(entry) = entries.get_mut(id)
                && entry.local_path.is_none()
                && entry.content_type == "audio/mp4"
            {
                if entry.manifest.is_none() {
                    entry.manifest = Some(FragmentManifest::Pending(url.clone()));
                }
                return format!("{url}/index.m3u8");
            }
        }
        url
    }
    /// AVFoundation otherwise scans a long fragmented MP4 to learn its duration.
    /// Reuse SIDX ranges rather than copying/transcoding/downloading the full asset.
    pub async fn segmented_mp4(&self, url: &str) -> Result<Option<String>, String> {
        let id = url.rsplit('/').next().ok_or("本机媒体地址无效")?;
        let entry = self
            .state
            .entries
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or("本机媒体已过期")?;
        if entry.manifest.is_some() {
            return Ok(Some(format!("{url}/index.m3u8")));
        }
        if entry.local_path.is_some()
            || !matches!(entry.content_type.as_str(), "audio/mp4" | "video/mp4")
        {
            return Ok(None);
        }
        let index = tokio::time::timeout(
            Duration::from_secs(8),
            read_fragment_index(&self.state, &entry),
        )
        .await
        .map_err(|_| "媒体分段索引读取超时")??;
        let Some(index) = index else { return Ok(None) };
        let count = index.segments.len();
        let playlist = Arc::new(index.playlist(url));
        let mut entries = self.state.entries.write().await;
        let entry = entries.get_mut(id).ok_or("本机媒体已过期")?;
        entry.manifest = Some(FragmentManifest::Ready(playlist));
        eprintln!("[playback] stage=fragment_index segments={count}");
        Ok(Some(format!("{url}/index.m3u8")))
    }
    async fn register_cached(
        &self,
        mut variant: Variant,
        urls: Vec<String>,
        account_session: Option<&str>,
    ) -> String {
        let cache = self.state.cache.as_ref().unwrap().clone();
        if variant.total == 0 {
            let cache = cache.clone();
            let key = variant.key.clone();
            variant.total = tokio::task::spawn_blocking(move || cache.total(&key))
                .await
                .ok()
                .flatten()
                .unwrap_or_default();
        }
        let audio = CachedAudio {
            preferred: std::sync::atomic::AtomicUsize::new(usize::MAX),
            total: std::sync::atomic::AtomicU64::new(variant.total),
            variant,
            account_session: account_session.map(str::to_owned),
            companion_started: std::sync::atomic::AtomicBool::new(false),
            generation: cache.generation.load(std::sync::atomic::Ordering::Acquire),
            cache,
            urls: tokio::sync::Mutex::new(urls),
            locks: tokio::sync::Mutex::new(HashMap::new()),
            active: tokio::sync::Mutex::new(HashMap::new()),
        };
        let id = Uuid::new_v4().simple().to_string();
        let mut entries = self.state.entries.write().await;
        entries.retain(|_, v| v.expires_at > Instant::now());
        if entries.len() >= MAX_ENTRIES
            && let Some(key) = entries
                .iter()
                .min_by_key(|(_, v)| v.expires_at)
                .map(|(k, _)| k.clone())
        {
            entries.remove(&key);
        }
        entries.insert(
            id.clone(),
            MediaEntry {
                manifest: None,
                upgrade_gate: None,
                upstream_urls: vec![],
                content_type: audio.variant.mime.clone(),
                expires_at: Instant::now() + Duration::from_secs(24 * 3600),
                local_path: None,
                prefix: Arc::new(RwLock::new((vec![], 0))),
                legacy_edit: Default::default(),
                legacy_avc: Default::default(),
                cached: Some(Arc::new(audio)),
            },
        );
        self.local_url(&id).await
    }
}

async fn read_fragment_index(
    state: &ProxyState,
    entry: &MediaEntry,
) -> Result<Option<super::fragmented_mp4::Index>, String> {
    use super::fragmented_mp4::{self, Probe};
    let mut prefix = Vec::new();
    let mut block = 0;
    loop {
        let (mut stream, total): (BlockStream, u64) = if let Some(audio) = &entry.cached {
            let stream = audio
                .stream_block(state, block)
                .await
                .map_err(|_| "音频分段索引暂不可用")?;
            (stream, audio.total.load(Ordering::Acquire))
        } else {
            let range =
                HeaderValue::from_str(&format!("bytes=0-{}", fragmented_mp4::INDEX_LIMIT - 1))
                    .unwrap();
            let client = state.client.read().await.clone();
            let (response, _, first) =
                fetch_playback_range(&client, &entry.upstream_urls, Some(&range))
                    .await
                    .ok_or("音频分段索引暂不可用")?;
            let total = response_span(response.headers())
                .filter(|s| s.0 == 0)
                .map(|s| s.2)
                .ok_or("音频分段索引长度无效")?;
            let stream = futures_util::stream::once(async move { Ok(first) }).chain(
                response
                    .bytes_stream()
                    .map(|r| r.map_err(std::io::Error::other)),
            );
            (Box::pin(stream), total)
        };
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| "音频分段索引读取中断")?;
            let count = chunk.len().min(fragmented_mp4::INDEX_LIMIT - prefix.len());
            prefix.extend_from_slice(&chunk[..count]);
            match fragmented_mp4::probe(&prefix, total) {
                Probe::Ready(index) => return Ok(Some(index)),
                Probe::Unsupported => return Ok(None),
                Probe::More => {}
            }
        }
        if entry.cached.is_none() || prefix.len() >= fragmented_mp4::INDEX_LIMIT {
            return Ok(None);
        }
        block += 1;
    }
}

async fn proxy_manifest(
    State(state): State<ProxyState>,
    Path((token, id)): Path<(String, String)>,
) -> Response<Body> {
    if token != state.access_token {
        return status_response(StatusCode::NOT_FOUND);
    }
    let entry = {
        let mut entries = state.entries.write().await;
        entries.get_mut(&id).map(|entry| {
            entry.expires_at = Instant::now() + ENTRY_LIFETIME;
            entry.clone()
        })
    };
    let Some(entry) = entry else {
        return status_response(StatusCode::GONE);
    };
    if let Some((bandwidth, gate)) = &entry.upgrade_gate
        && !*gate
            .get_or_init(|| upgrade_feasible(&state, &entry, *bandwidth))
            .await
    {
        return status_response(StatusCode::SERVICE_UNAVAILABLE);
    }
    let manifest = match &entry.manifest {
        Some(FragmentManifest::Ready(manifest)) => manifest.clone(),
        Some(FragmentManifest::Pending(source)) => {
            let index =
                tokio::time::timeout(Duration::from_secs(8), read_fragment_index(&state, &entry))
                    .await;
            let Ok(Ok(Some(index))) = index else {
                // Unsupported or unavailable indexes preserve the original source.
                return axum::response::IntoResponse::into_response(
                    axum::response::Redirect::temporary(source),
                );
            };
            let manifest = Arc::new(index.playlist(source));
            if let Some(entry) = state.entries.write().await.get_mut(&id) {
                entry.manifest = Some(FragmentManifest::Ready(manifest.clone()));
            }
            manifest
        }
        None => return status_response(StatusCode::NOT_FOUND),
    };
    Response::builder()
        .status(200)
        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
        .header(header::CONTENT_LENGTH, manifest.len())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(manifest.as_str().to_owned()))
        .unwrap()
}

impl Drop for MediaProxy {
    fn drop(&mut self) {
        if let Some(task) = self.server.get_mut().task.take() {
            task.abort();
        }
    }
}

async fn proxy_health(State(state): State<ProxyState>, Path(token): Path<String>) -> StatusCode {
    if token == state.access_token {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

struct CachedAudio {
    preferred: std::sync::atomic::AtomicUsize,
    variant: Variant,
    total: std::sync::atomic::AtomicU64,
    cache: Arc<PlaybackCache>,
    generation: u64,
    account_session: Option<String>,
    companion_started: std::sync::atomic::AtomicBool,
    urls: tokio::sync::Mutex<Vec<String>>,
    locks: tokio::sync::Mutex<HashMap<u64, std::sync::Weak<tokio::sync::Mutex<()>>>>,
    active: tokio::sync::Mutex<HashMap<u64, BlockReceiver>>,
}
impl CachedAudio {
    async fn invalidate(self: &Arc<Self>, state: &ProxyState) {
        let audio = self.clone();
        if tokio::task::spawn_blocking(move || {
            audio.cache.invalidate(&audio.variant.key, audio.generation)
        })
        .await
        .unwrap_or(false)
            && let Some(app) = &state.app
        {
            super::offline_subtitles::prune_in_background(app);
        }
    }

    fn schedule_companions(&self, app: Option<&tauri::AppHandle>) {
        if let (Some(app), Some(session)) = (app, &self.account_session)
            && !self
                .companion_started
                .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            let variant = &self.variant;
            super::offline_media::schedule(
                app,
                variant.track_id.clone(),
                variant.bvid.clone(),
                variant.cid,
                session.clone(),
                Some(self.generation),
            );
        }
    }

    async fn block(
        self: &Arc<Self>,
        state: &ProxyState,
        index: u64,
    ) -> Result<Vec<u8>, std::io::Error> {
        let stream = self.stream_block(state, index).await?;
        axum::body::to_bytes(Body::from_stream(stream), CHUNK_SIZE as usize)
            .await
            .map(|v| v.to_vec())
            .map_err(std::io::Error::other)
    }
    async fn read_block(self: &Arc<Self>, index: u64) -> Result<Option<Vec<u8>>, std::io::Error> {
        let audio = self.clone();
        tokio::task::spawn_blocking(move || audio.cache.read(&audio.variant.key, index))
            .await
            .map_err(std::io::Error::other)
    }

    async fn stream_block(
        self: &Arc<Self>,
        state: &ProxyState,
        index: u64,
    ) -> Result<BlockStream, std::io::Error> {
        if let Some(bytes) = self.read_block(index).await? {
            self.schedule_companions(state.app.as_ref());
            return Ok(Box::pin(futures_util::stream::once(async move {
                Ok(bytes.into())
            })));
        }
        if let Some(receiver) = self.active.lock().await.get(&index).cloned() {
            return Ok(block_progress_stream(receiver));
        }
        let gate = {
            let mut locks = self.locks.lock().await;
            locks.retain(|_, v| v.strong_count() > 0);
            let gate = locks
                .get(&index)
                .and_then(|v| v.upgrade())
                .unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
            locks.insert(index, Arc::downgrade(&gate));
            gate
        };
        let guard = gate.lock_owned().await;
        if let Some(bytes) = self.read_block(index).await? {
            self.schedule_companions(state.app.as_ref());
            return Ok(Box::pin(futures_util::stream::once(async move {
                Ok(bytes.into())
            })));
        }
        if let Some(receiver) = self.active.lock().await.get(&index).cloned() {
            return Ok(block_progress_stream(receiver));
        }
        let urls = {
            let mut urls = self.urls.lock().await;
            if urls.is_empty() {
                let app = state
                    .app
                    .as_ref()
                    .ok_or_else(|| std::io::Error::other("当前片段尚未缓存，请联网后播放"))?;
                let provider = app.state::<super::providers::bilibili::BilibiliProvider>();
                let source = provider
                    .playback_source_with_quality(
                        &self.variant.bvid,
                        self.variant.cid,
                        self.variant.quality,
                    )
                    .await
                    .map_err(|_| std::io::Error::other("当前片段尚未缓存，请联网后播放"))?;
                let variant = Variant::new(
                    &self.variant.track_id,
                    &self.variant.bvid,
                    self.variant.cid,
                    self.variant.quality,
                    &source,
                );
                if variant.fingerprint != self.variant.fingerprint {
                    self.invalidate(state).await;
                    return Err(std::io::Error::other("音源已更新，请重新播放"));
                }
                *urls = std::iter::once(source.audio_url)
                    .chain(source.backup_urls)
                    .collect();
            }
            urls.clone()
        };
        let total = self.total.load(std::sync::atomic::Ordering::Acquire);
        let start = index
            .checked_mul(CHUNK_SIZE)
            .ok_or_else(|| std::io::Error::other("无效的缓存片段"))?;
        let end = if total > 0 {
            (start + CHUNK_SIZE - 1).min(total - 1)
        } else {
            start + CHUNK_SIZE - 1
        };
        if start > end {
            return Err(std::io::Error::other("缓存片段超出音频范围"));
        }
        let range = HeaderValue::from_str(&format!("bytes={start}-{end}")).unwrap();
        let client = state.client.read().await.clone();
        let began = Instant::now();
        let preferred = self.preferred.load(Ordering::Relaxed);
        let (response, selected, prefix) =
            fetch_playback_range_preferred(&client, &urls, Some(&range), Some(preferred))
                .await
                .ok_or_else(|| std::io::Error::other("当前片段尚未缓存，请联网后播放"))?;
        self.preferred.store(selected, Ordering::Relaxed);
        eprintln!(
            "[playback] stage=first_packet elapsed_ms={} route={} bytes={}",
            began.elapsed().as_millis(),
            selected,
            prefix.len()
        );
        let span = response_span(response.headers())
            .ok_or_else(|| std::io::Error::other("音频服务器未返回有效片段"))?;
        if span.0 != start
            || span.1 != (start + CHUNK_SIZE - 1).min(span.2 - 1)
            || (total > 0 && total != span.2)
        {
            self.invalidate(state).await;
            return Err(std::io::Error::other("音频片段发生变化，请重新播放"));
        }
        self.total
            .store(span.2, std::sync::atomic::Ordering::Release);
        let entry = MediaEntry {
            manifest: None,
            upgrade_gate: None,
            upstream_urls: urls,
            content_type: self.variant.mime.clone(),
            expires_at: Instant::now() + ENTRY_LIFETIME,
            local_path: None,
            prefix: Arc::new(RwLock::new((vec![], 0))),
            legacy_edit: Default::default(),
            legacy_avc: Default::default(),
            cached: None,
        };
        let stream = resumable_media(
            response,
            prefix,
            client,
            entry,
            selected,
            Some(span),
            Duration::from_secs(6),
        );
        // Fetch at most one cache block ahead. The first packet reaches the
        // decoder immediately, including Safari's tiny format probe; finishing
        // this bounded block also coalesces overlapping probes/seeks.
        let (sender, receiver) =
            tokio::sync::watch::channel((Arc::new(Vec::<u8>::new()), false, None::<String>));
        self.active.lock().await.insert(index, receiver.clone());
        // Readers join the live block as soon as its headers are validated.
        // In particular, a second AVPlayer request after its 2-byte probe must
        // not wait for the first request's entire cache block to complete.
        drop(guard);
        let audio = self.clone();
        let app = state.app.clone();
        tokio::spawn(async move {
            futures_util::pin_mut!(stream);
            let mut bytes = Vec::new();
            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(chunk) if bytes.len() + chunk.len() <= CHUNK_SIZE as usize => {
                        bytes.extend_from_slice(&chunk);
                        sender.send_replace((Arc::new(bytes.clone()), false, None));
                    }
                    _ => {
                        sender.send_replace((
                            Arc::new(bytes),
                            true,
                            Some("音频片段下载中断，可重新播放继续".into()),
                        ));
                        audio.active.lock().await.remove(&index);
                        return;
                    }
                }
            }
            if bytes.len() as u64 != span.1 - span.0 + 1 {
                sender.send_replace((Arc::new(bytes), true, Some("音频片段尚未完整缓存".into())));
                audio.active.lock().await.remove(&index);
                return;
            }
            // Persist only complete blocks and respect clear-cache generations.
            let saved = audio
                .cache
                .write(&audio.variant, span.2, index, &bytes, audio.generation);
            sender.send_replace((Arc::new(bytes), true, None));
            audio.active.lock().await.remove(&index);
            if let Ok(saved) = saved {
                if saved.evicted
                    && let Some(app) = &app
                {
                    super::offline_subtitles::prune_in_background(app);
                }
                if saved.stored {
                    audio.schedule_companions(app.as_ref());
                }
            }
        });
        Ok(block_progress_stream(receiver))
    }
}

fn block_progress_stream(receiver: BlockReceiver) -> BlockStream {
    Box::pin(futures_util::stream::unfold(
        (receiver, 0usize),
        |(mut receiver, cursor)| async move {
            loop {
                if cursor == usize::MAX {
                    return None;
                }
                let (bytes, done, error) = receiver.borrow_and_update().clone();
                if cursor < bytes.len() {
                    let chunk = axum::body::Bytes::copy_from_slice(&bytes[cursor..]);
                    return Some((Ok(chunk), (receiver, bytes.len())));
                }
                if let Some(error) = error {
                    return Some((Err(std::io::Error::other(error)), (receiver, usize::MAX)));
                }
                if done || cursor == usize::MAX || receiver.changed().await.is_err() {
                    return None;
                }
            }
        },
    ))
}

async fn serve_cached_audio(
    state: &ProxyState,
    audio: Arc<CachedAudio>,
    headers: &HeaderMap,
) -> Response<Body> {
    // Resolve the response size from headers/first packet, never the entire
    // initial block. Keep the stream for the first requested block.
    let mut initial = if audio.total.load(std::sync::atomic::Ordering::Acquire) == 0 {
        match audio.stream_block(state, 0).await {
            Ok(stream) => Some(stream),
            Err(_) => return status_response(StatusCode::BAD_GATEWAY),
        }
    } else {
        None
    };
    let total = audio.total.load(std::sync::atomic::Ordering::Acquire);
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let Some((start, end)) = byte_range(range, total) else {
        return Response::builder()
            .status(416)
            .header(header::CONTENT_RANGE, format!("bytes */{total}"))
            .body(Body::empty())
            .unwrap();
    };
    // AVFoundation rejects shortened ranges, even with a valid smaller Content-Range.
    // Honor the requested range; body backpressure still fetches each chunk on demand.
    let first = if start / CHUNK_SIZE == 0 && initial.is_some() {
        initial.take().unwrap()
    } else {
        match audio.stream_block(state, start / CHUNK_SIZE).await {
            Ok(stream) => stream,
            Err(_) => return status_response(StatusCode::GATEWAY_TIMEOUT),
        }
    };
    let mime = audio.variant.mime.clone();
    let state = state.clone();
    let body = futures_util::stream::unfold(
        (
            start,
            Some(first),
            start / CHUNK_SIZE * CHUNK_SIZE,
            audio,
            state,
        ),
        move |(cursor, pending, mut offset, audio, state)| async move {
            if cursor > end {
                return None;
            }
            let mut stream = match pending {
                Some(stream) => stream,
                None => match audio.stream_block(&state, cursor / CHUNK_SIZE).await {
                    Ok(stream) => {
                        offset = cursor / CHUNK_SIZE * CHUNK_SIZE;
                        stream
                    }
                    Err(error) => return Some((Err(error), (end + 1, None, offset, audio, state))),
                },
            };
            loop {
                match stream.next().await {
                    Some(Ok(bytes)) => {
                        let from = cursor.saturating_sub(offset) as usize;
                        offset += bytes.len() as u64;
                        if from >= bytes.len() {
                            continue;
                        }
                        let count = (end - cursor + 1).min((bytes.len() - from) as u64) as usize;
                        return Some((
                            Ok(bytes.slice(from..from + count)),
                            (cursor + count as u64, Some(stream), offset, audio, state),
                        ));
                    }
                    Some(Err(error)) => {
                        return Some((Err(error), (end + 1, None, offset, audio, state)));
                    }
                    None if cursor % CHUNK_SIZE == 0 => {
                        return Some((
                            Ok(axum::body::Bytes::new()),
                            (cursor, None, offset, audio, state),
                        ));
                    }
                    None => {
                        return Some((
                            Err(std::io::Error::other("缓存片段不完整")),
                            (end + 1, None, offset, audio, state),
                        ));
                    }
                }
            }
        },
    );
    let mut response = Response::builder()
        .status(if range.is_some() { 206 } else { 200 })
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, end - start + 1)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    if range.is_some() {
        response = response.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    response.body(Body::from_stream(body)).unwrap()
}

async fn proxy_media(
    State(state): State<ProxyState>,
    Path((token, media_id)): Path<(String, String)>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    request_headers: HeaderMap,
) -> Response<Body> {
    if token != state.access_token {
        return status_response(StatusCode::NOT_FOUND);
    }
    let entry = {
        let mut entries = state.entries.write().await;
        // An active long audiobook must not lose its local route after 24 hours.
        if let Some(entry) = entries.get_mut(&media_id).filter(|v| v.cached.is_some()) {
            entry.expires_at = Instant::now() + Duration::from_secs(24 * 3600);
        }
        entries.get(&media_id).cloned()
    };
    let Some(entry) = entry else {
        return status_response(StatusCode::GONE);
    };
    if entry.expires_at <= Instant::now() {
        return status_response(StatusCode::GONE);
    }
    if method == Method::HEAD
        && let Some(path) = &entry.local_path
    {
        return serve_local(path, &entry.content_type, &request_headers, true).await;
    }
    if let Some((bandwidth, gate)) = &entry.upgrade_gate
        && !*gate
            .get_or_init(|| upgrade_feasible(&state, &entry, *bandwidth))
            .await
    {
        return status_response(StatusCode::SERVICE_UNAVAILABLE);
    }
    if uri.query() == Some("legacy_avc=1") && entry.content_type == "video/mp4" {
        match serve_legacy_avc(&state, &media_id, &entry, &request_headers).await {
            Ok(Some(response)) => return response,
            // A complete prefix confirmed that no compatibility patch applies.
            Ok(None) => {}
            Err(status) => return status_response(status),
        }
    }
    let patch = if uri.query() == Some("legacy_mp4=1") && entry.content_type == "audio/mp4" {
        entry
            .legacy_edit
            .get_or_try_init(|| async {
                let (prefix, _) = legacy_mp4_prefix(&state, &media_id, &entry).await?;
                Ok::<_, ()>(super::fragmented_mp4::empty_audio_edit_offset(&prefix))
            })
            .await
            .ok()
            .copied()
            .flatten()
    } else {
        None
    };
    let response = serve_media_entry(&state, &media_id, entry, &request_headers).await;
    match patch {
        Some(offset) => neutralize_legacy_edit(response, offset as u64),
        None => response,
    }
}

const LEGACY_MP4_PREFIX_LIMIT: usize = 64 * 1024;

async fn legacy_mp4_prefix(
    state: &ProxyState,
    id: &str,
    entry: &MediaEntry,
) -> Result<(axum::body::Bytes, u64), ()> {
    let mut headers = HeaderMap::new();
    headers.insert(header::RANGE, HeaderValue::from_static("bytes=0-65535"));
    tokio::time::timeout(Duration::from_secs(3), async {
        let response = serve_media_entry(state, id, entry.clone(), &headers).await;
        let (0, _, total) = response_span(response.headers()).ok_or(())? else {
            return Err(());
        };
        let bytes = axum::body::to_bytes(response.into_body(), LEGACY_MP4_PREFIX_LIMIT)
            .await
            .map_err(|_| ())?;
        Ok((bytes, total))
    })
    .await
    .map_err(|_| ())?
}

async fn serve_legacy_avc(
    state: &ProxyState,
    id: &str,
    entry: &MediaEntry,
    headers: &HeaderMap,
) -> Result<Option<Response<Body>>, StatusCode> {
    let compatibility = entry
        .legacy_avc
        .get_or_try_init(|| async {
            let (prefix, total) = legacy_mp4_prefix(state, id, entry).await?;
            if prefix.len() as u64 != total.min(LEGACY_MP4_PREFIX_LIMIT as u64) {
                return Err(());
            }
            Ok::<_, ()>(AvcPatch::from_init(&prefix).map(|patch| (total, Arc::new(patch))))
        })
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let Some((total, patch)) = compatibility else {
        return Ok(None);
    };
    let range = headers
        .get(header::RANGE)
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
    let (start, end) = byte_range(range, *total).ok_or(StatusCode::RANGE_NOT_SATISFIABLE)?;
    let mut position = start.saturating_sub(patch.context());
    let last = end.saturating_add(patch.context()).min(total - 1);
    let mut request = headers.clone();
    if range.is_some() {
        // Keep enough context to patch an SPS even when a range starts or ends inside it.
        request.insert(
            header::RANGE,
            format!("bytes={position}-{last}")
                .parse()
                .expect("numeric byte range"),
        );
    }
    let response = serve_media_entry(state, id, entry.clone(), &request).await;
    if range.is_some() {
        if response.status() != StatusCode::PARTIAL_CONTENT
            || response_span(response.headers()) != Some((position, last, *total))
        {
            return Err(StatusCode::BAD_GATEWAY);
        }
    } else if response.status() != StatusCode::OK {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let (mut parts, body) = response.into_parts();
    if range.is_some() {
        parts
            .headers
            .insert(header::CONTENT_LENGTH, (end - start + 1).into());
        parts.headers.insert(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}")
                .parse()
                .expect("numeric byte range"),
        );
    }
    let patch = patch.clone();
    let mut pending = Vec::new();
    let chunks = body
        .into_data_stream()
        .map(|chunk| chunk.map(Some))
        .chain(futures_util::stream::once(async { Ok(None) }))
        .map(move |chunk| {
            let bytes = match chunk? {
                Some(bytes) => {
                    pending.extend_from_slice(&bytes);
                    patch.inspect(&mut pending)
                }
                None => std::mem::take(&mut pending),
            };
            let next = position + bytes.len() as u64;
            let first = position.max(start);
            let last = next.min(end + 1);
            let visible = if first < last {
                axum::body::Bytes::from(bytes)
                    .slice((first - position) as usize..(last - position) as usize)
            } else {
                axum::body::Bytes::new()
            };
            position = next;
            Ok::<_, axum::Error>(visible)
        });
    Ok(Some(Response::from_parts(parts, Body::from_stream(chunks))))
}

fn neutralize_legacy_edit(response: Response<Body>, offset: u64) -> Response<Body> {
    let mut position = match response.status() {
        StatusCode::OK => 0,
        StatusCode::PARTIAL_CONTENT => match response_span(response.headers()) {
            Some((start, _, _)) => start,
            None => return response,
        },
        _ => return response,
    };
    let (parts, body) = response.into_parts();
    let data = body.into_data_stream().map(move |chunk| {
        let chunk = chunk?;
        let end = position + chunk.len() as u64;
        let first = position.max(offset);
        let last = end.min(offset + 4);
        let chunk = if first < last {
            let mut replacement = chunk.to_vec();
            replacement[(first - position) as usize..(last - position) as usize]
                .copy_from_slice(&b"free"[(first - offset) as usize..(last - offset) as usize]);
            replacement.into()
        } else {
            chunk
        };
        position = end;
        Ok::<_, axum::Error>(chunk)
    });
    Response::from_parts(parts, Body::from_stream(data))
}

async fn serve_media_entry(
    state: &ProxyState,
    media_id: &str,
    entry: MediaEntry,
    request_headers: &HeaderMap,
) -> Response<Body> {
    if let Some(path) = entry.local_path {
        return serve_local(&path, &entry.content_type, request_headers, false).await;
    }
    if let Some(audio) = &entry.cached {
        return serve_cached_audio(state, audio.clone(), request_headers).await;
    }

    // Only answer fully cached ranges; large or open-ended requests still stream.
    if let Some(range) = request_headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
    {
        let cache = entry.prefix.read().await;
        if let Some((start, end)) = byte_range(Some(range), cache.1)
            && end < cache.0.len() as u64
        {
            return Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, &entry.content_type)
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{}", cache.1),
                )
                .header(header::CONTENT_LENGTH, end - start + 1)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::from(cache.0[start as usize..=end as usize].to_vec()))
                .unwrap();
        }
    }
    let client = state.client.read().await.clone();
    let range = request_headers.get(header::RANGE);
    let Some((upstream, selected, prefix)) =
        fetch_playback_range(&client, &entry.upstream_urls, range).await
    else {
        return status_response(StatusCode::BAD_GATEWAY);
    };
    if selected > 0
        && let Some(stored) = state.entries.write().await.get_mut(media_id)
        && let Some(position) = stored
            .upstream_urls
            .iter()
            .position(|url| url == &entry.upstream_urls[selected])
    {
        stored.upstream_urls.swap(0, position);
    }
    let status = upstream.status();
    let upstream_headers = upstream.headers().clone();
    let mut response = Response::builder().status(status);
    for name in [
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(value) = upstream_headers.get(&name) {
            response = response.header(name, value);
        }
    }
    let content_type = entry.content_type.clone();
    let span = response_span(upstream.headers());
    let body = resumable_media(
        upstream,
        prefix,
        client,
        entry,
        selected,
        span,
        Duration::from_secs(6),
    );
    response
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from_stream(body))
        .unwrap_or_else(|_| status_response(StatusCode::INTERNAL_SERVER_ERROR))
}

fn response_span(headers: &HeaderMap) -> Option<(u64, u64, u64)> {
    let range = headers
        .get(header::CONTENT_RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes ")?;
    let (span, total) = range.split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let (start, end, total) = (
        start.parse::<u64>().ok()?,
        end.parse::<u64>().ok()?,
        total.parse::<u64>().ok()?,
    );
    (start <= end && end < total).then_some((start, end, total))
}

struct Transfer {
    response: reqwest::Response,
    pending: Option<axum::body::Bytes>,
    client: Client,
    entry: MediaEntry,
    span: Option<(u64, u64, u64)>,
    offset: u64,
    selected: usize,
    retries: u8,
    done: bool,
    idle: Duration,
}
fn resumable_media(
    response: reqwest::Response,
    prefix: axum::body::Bytes,
    client: Client,
    entry: MediaEntry,
    selected: usize,
    span: Option<(u64, u64, u64)>,
    idle: Duration,
) -> impl futures_util::Stream<Item = Result<axum::body::Bytes, std::io::Error>> {
    let transfer = Transfer {
        response,
        pending: Some(prefix),
        client,
        entry,
        span,
        offset: span.map(|v| v.0).unwrap_or(0),
        selected,
        retries: 0,
        done: false,
        idle,
    };
    futures_util::stream::unfold(transfer, |mut t| async move {
        if t.done {
            return None;
        }
        loop {
            let result = if let Some(chunk) = t.pending.take() {
                Ok(Ok(Some(chunk)))
            } else {
                tokio::time::timeout(t.idle, t.response.chunk()).await
            };
            if let Ok(Ok(Some(chunk))) = result {
                if let Some((_, end, total)) = t.span {
                    if chunk.len() as u64 > end + 1 - t.offset {
                        t.done = true;
                        return Some((Err(std::io::Error::other("media range overflow")), t));
                    }
                    let mut cache = t.entry.prefix.write().await;
                    if t.offset == cache.0.len() as u64 && cache.0.len() < PREFIX_LIMIT {
                        let count = chunk.len().min(PREFIX_LIMIT - cache.0.len());
                        cache.0.extend_from_slice(&chunk[..count]);
                        cache.1 = total;
                    }
                }
                t.offset += chunk.len() as u64;
                if t.span.is_some_and(|(_, end, _)| t.offset == end + 1) {
                    t.done = true;
                }
                return Some((Ok(chunk), t));
            }
            if matches!(result, Ok(Ok(None))) && t.span.is_none() {
                return None;
            }
            // Never splice different representations or an unvalidated full response.
            if let Some((_, end, total)) = t.span {
                if t.offset > end {
                    return None;
                }
                if t.retries < 2 {
                    t.retries += 1;
                    let urls: Vec<_> = t
                        .entry
                        .upstream_urls
                        .iter()
                        .enumerate()
                        .filter(|(index, _)| *index != t.selected)
                        .map(|(_, url)| url.clone())
                        .collect();
                    let range =
                        HeaderValue::from_str(&format!("bytes={}-{end}", t.offset)).unwrap();
                    if let Some((next, index, prefix)) =
                        fetch_playback_range(&t.client, &urls, Some(&range)).await
                        && response_span(next.headers()) == Some((t.offset, end, total))
                    {
                        t.selected = t
                            .entry
                            .upstream_urls
                            .iter()
                            .position(|url| url == &urls[index])
                            .unwrap();
                        t.response = next;
                        t.pending = Some(prefix);
                        continue;
                    }
                }
            }
            t.done = true;
            return Some((Err(std::io::Error::other("media transfer interrupted")), t));
        }
    })
}

// An open connection can stop delivering after sleep or a network change.
// End the response so the player can rebuild from its position with a fresh source.
#[cfg(test)]
fn bounded_media_stream(
    response: reqwest::Response,
    idle: Duration,
) -> impl futures_util::Stream<Item = Result<axum::body::Bytes, std::io::Error>> {
    futures_util::stream::unfold(Some(response), move |response| async move {
        let mut response = response?;
        match tokio::time::timeout(idle, response.chunk()).await {
            Ok(Ok(Some(chunk))) => Some((Ok(chunk), Some(response))),
            Ok(Ok(None)) => None,
            Ok(Err(error)) => Some((Err(std::io::Error::other(error)), None)),
            Err(_) => Some((
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "media stream stopped delivering data",
                )),
                None,
            )),
        }
    })
}

async fn fetch_playback_range(
    client: &Client,
    urls: &[String],
    range: Option<&HeaderValue>,
) -> Option<(reqwest::Response, usize, axum::body::Bytes)> {
    fetch_playback_range_preferred(client, urls, range, None).await
}

async fn fetch_playback_range_preferred(
    client: &Client,
    urls: &[String],
    range: Option<&HeaderValue>,
    preferred: Option<usize>,
) -> Option<(reqwest::Response, usize, axum::body::Bytes)> {
    let mut attempts = tokio::task::JoinSet::new();
    let mut candidates = playback_candidates(urls);
    if let Some(position) =
        preferred.and_then(|index| candidates.iter().position(|value| *value == index))
    {
        let index = candidates.remove(position);
        candidates.insert(0, index);
    }
    for (order, index) in candidates.into_iter().take(4).enumerate() {
        let client = client.clone();
        let url = urls[index].clone();
        let range = range.cloned();
        attempts.spawn(async move {
            // Give the preferred CDN a short head start, then hedge slow connections.
            tokio::time::sleep(Duration::from_millis(order as u64 * 140)).await;
            let mut request = client
                .get(url)
                .header(header::USER_AGENT, MEDIA_USER_AGENT)
                .header(header::REFERER, "https://www.bilibili.com/")
                .header(header::ACCEPT_ENCODING, "identity");
            if let Some(range) = &range {
                request = request.header(header::RANGE, range);
            }
            tokio::time::timeout(Duration::from_secs(8), async {
                let mut response = request.send().await.ok()?.error_for_status().ok()?;
                if range.is_some()
                    && (response.status() != StatusCode::PARTIAL_CONTENT
                        || !response.headers().contains_key(header::CONTENT_RANGE))
                {
                    return None;
                }
                // Hand the first payload to the decoder immediately. Ongoing
                // transfer health is bounded by resumable_media; startup must
                // not wait for an arbitrary 64 KiB throughput sample.
                let prefix = response.chunk().await.ok()??.to_vec();
                Some((response, index, axum::body::Bytes::from(prefix)))
            })
            .await
            .ok()?
        });
    }
    while let Some(result) = attempts.join_next().await {
        if let Ok(Some(response)) = result {
            attempts.abort_all();
            return Some(response);
        }
    }
    None
}

fn playback_candidates(urls: &[String]) -> Vec<usize> {
    let mut indices: Vec<usize> = (0..urls.len())
        .filter(|index| !urls[..*index].contains(&urls[*index]))
        .collect();
    indices.sort_by_key(|index| {
        let Ok(url) = url::Url::parse(&urls[*index]) else {
            return 3;
        };
        let host = url.host_str().unwrap_or_default();
        // Prefer a regular origin over a peer/CDN relay when the API offers
        // both. Preserve signed URLs byte-for-byte, especially Akamai hdnts.
        if host.contains(".mcdn.")
            || url
                .query_pairs()
                .any(|(key, value)| key == "os" && value == "mcdn")
            || url.path().starts_with("/v1/resource")
        {
            2
        } else if host.contains("-302.") {
            1
        } else {
            0
        }
    });
    indices
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpstreamError {
    pub status: Option<u16>,
    pub timed_out: bool,
    pub message: String,
}

impl std::fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for UpstreamError {}

pub async fn fetch_upstream_detailed(
    client: &Client,
    urls: &[String],
    range: Option<&HeaderValue>,
) -> Result<(reqwest::Response, usize), UpstreamError> {
    let mut failure = UpstreamError {
        status: None,
        timed_out: false,
        message: "没有可用的媒体地址".to_string(),
    };
    for index in playback_candidates(urls) {
        let url = &urls[index];
        let mut request = client
            .get(url)
            .header(header::USER_AGENT, MEDIA_USER_AGENT)
            .header(header::REFERER, "https://www.bilibili.com/")
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some(range) = range {
            request = request.header(header::RANGE, range);
        }
        match request
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
        {
            Ok(response) => return Ok((response, index)),
            Err(error) => {
                if let Some(status) = error.status() {
                    failure = UpstreamError {
                        status: Some(status.as_u16()),
                        timed_out: false,
                        message: format!("媒体服务器返回 {}", status.as_u16()),
                    };
                } else if failure.status.is_none() {
                    let timed_out = error.is_timeout();
                    failure = UpstreamError {
                        status: None,
                        timed_out,
                        message: if timed_out {
                            "媒体服务器连接超时".into()
                        } else {
                            "媒体服务器连接失败".into()
                        },
                    };
                }
            }
        }
    }
    Err(failure)
}

#[cfg_attr(not(test), allow(dead_code))]
pub async fn fetch_upstream(
    client: &Client,
    urls: &[String],
    range: Option<&HeaderValue>,
) -> Result<(reqwest::Response, usize), String> {
    fetch_upstream_detailed(client, urls, range)
        .await
        .map_err(|error| error.message)
}

async fn serve_local(
    path: &std::path::Path,
    mime: &str,
    headers: &HeaderMap,
    head: bool,
) -> Response<Body> {
    let (file, metadata) = if head {
        (None, tokio::fs::metadata(path).await)
    } else {
        let Ok(file) = tokio::fs::File::open(path).await else {
            return status_response(StatusCode::NOT_FOUND);
        };
        let metadata = file.metadata().await;
        (Some(file), metadata)
    };
    let size = match metadata {
        Ok(metadata) if metadata.is_file() => metadata.len(),
        Ok(_) => return status_response(StatusCode::NOT_FOUND),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return status_response(StatusCode::NOT_FOUND);
        }
        Err(_) => return status_response(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let Some((start, end)) = byte_range(range, size) else {
        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{size}"))
            .body(Body::empty())
            .unwrap();
    };
    let length = end - start + 1;
    let body = if let Some(mut file) = file {
        if start != 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return status_response(StatusCode::INTERNAL_SERVER_ERROR);
        }
        let file = file.take(length);
        let stream = tokio_util::io::ReaderStream::with_capacity(file, LOCAL_READ_CAPACITY);
        Body::from_stream(stream)
    } else {
        Body::empty()
    };
    let mut response = Response::builder()
        .status(if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, length)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    if range.is_some() {
        response = response.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    response.body(body).unwrap()
}

// A successful decoder prepare alone does not prove a high bitrate can be
// sustained. Probe 64 KiB once per automatic upgrade (one backup on error), off the startup
// path. Manual quality choices and downloads do not use this gate.
async fn upgrade_feasible(state: &ProxyState, entry: &MediaEntry, bandwidth: u64) -> bool {
    if bandwidth == 0 {
        return true;
    }
    let urls = if let Some(audio) = &entry.cached {
        let cached = audio.clone();
        if tokio::task::spawn_blocking(move || cached.cache.complete(&cached.variant))
            .await
            .unwrap_or(false)
        {
            return true;
        }
        audio.urls.lock().await.clone()
    } else {
        entry.upstream_urls.clone()
    };
    let client = state.client.read().await.clone();
    for url in urls.into_iter().take(2) {
        let probe = tokio::time::timeout(Duration::from_secs(3), async {
            let overall = Instant::now();
            let response = client
                .get(url)
                .header(header::RANGE, "bytes=0-65535")
                .header(header::REFERER, "https://www.bilibili.com/")
                .header(header::USER_AGENT, MEDIA_USER_AGENT)
                .send()
                .await?
                .error_for_status()?;
            let mut stream = response.bytes_stream();
            let mut total = 0usize;
            let mut first = 0usize;
            let mut started = Instant::now();
            while total < 65536 {
                let Some(chunk) = stream.next().await else {
                    break;
                };
                let chunk = chunk?;
                if total == 0 {
                    first = chunk.len();
                    started = Instant::now();
                }
                total += chunk.len();
            }
            let (bytes, elapsed) = if total > first {
                (total - first, started.elapsed())
            } else {
                (total, overall.elapsed())
            };
            Ok::<_, reqwest::Error>(
                bytes >= 16384
                    && bytes as f64 / elapsed.as_secs_f64().max(0.001)
                        >= bandwidth as f64 / 8.0 * 1.35,
            )
        })
        .await;
        if let Ok(Ok(feasible)) = probe {
            return feasible;
        }
    }
    false
}

fn byte_range(range: Option<&str>, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let Some(range) = range else {
        return Some((0, size - 1));
    };
    let (start, end) = range.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = start.parse::<u64>().ok()?;
    let end = if end.is_empty() {
        size - 1
    } else {
        end.parse::<u64>().ok()?.min(size - 1)
    };
    (start <= end && start < size).then_some((start, end))
}

fn status_response(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::empty())
        .expect("status response")
}

// Downloaded Bilibili audio is served locally for offline playback.
pub(crate) fn audio_mime(path: &std::path::Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp3" => Some("audio/mpeg"),
        "m4a" => Some("audio/mp4"),
        "mp4" => Some("video/mp4"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "wav" => Some("audio/wav"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::MediaProxy;

    // Windows refuses to delete a directory while `index.sqlite3` still has an
    // open handle (ERROR_SHARING_VIOLATION); Unix just unlinks open files, so
    // the error only shows up on Windows. Dropping the test's own Arcs is not
    // enough: `MediaProxy::Drop` only aborts the server task asynchronously,
    // and in-flight block/preload tasks can briefly keep their own
    // `Arc<PlaybackCache>` (and therefore the sqlite connection) alive. Wait
    // for them to release it, but still fail if the handle is never released.
    async fn remove_temp_dir(root: &std::path::Path) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            match std::fs::remove_dir_all(root) {
                Ok(()) => return,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
                Err(error) => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "failed to remove temporary directory {}: {error}",
                        root.display()
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    }

    #[tokio::test]
    async fn legacy_avc_route_preserves_byte_ranges_including_splits_inside_the_sps() {
        use super::*;
        use std::sync::atomic::{AtomicBool, Ordering};
        let (mut original, flag) = super::super::legacy_avc::fixture();
        let (_, _, mdat_body) = super::super::fragmented_mp4::boxes(&original)
            .find(|(kind, _, _)| *kind == b"mdat")
            .unwrap();
        // Keep the test SPS outside the proxy's in-memory prefix.
        let media = original.split_off(mdat_body - 8);
        let padding = PREFIX_LIMIT + 4096;
        original.extend_from_slice(&(padding as u32).to_be_bytes());
        original.extend_from_slice(b"free");
        original.resize(original.len() + padding - 8, 0);
        original.extend(media);
        let flag = flag + padding;
        let total = original.len();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream = format!("http://{}/video", listener.local_addr().unwrap());
        let fixture = original.clone();
        let capped = Arc::new(AtomicBool::new(true));
        let upstream_cap = capped.clone();
        let app = Router::new().route(
            "/video",
            get(move |heads: HeaderMap| {
                let bytes = fixture.clone();
                let capped = upstream_cap.load(Ordering::Relaxed);
                async move {
                    let range = heads
                        .get(header::RANGE)
                        .map(|value| value.to_str().unwrap());
                    let (start, mut end) = byte_range(range, bytes.len() as u64).unwrap();
                    let prefix = start == 0 && end == LEGACY_MP4_PREFIX_LIMIT as u64 - 1;
                    let widened = start > 0 && start < flag as u64 && end > flag as u64;
                    if capped && (prefix || widened) {
                        end -= 1;
                    }
                    let mut response = Response::builder()
                        .header(header::CONTENT_LENGTH, end - start + 1)
                        .header(header::ACCEPT_RANGES, "bytes");
                    if range.is_some() {
                        response = response.status(206).header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{end}/{}", bytes.len()),
                        );
                    }
                    response
                        .body(Body::from(bytes[start as usize..=end as usize].to_vec()))
                        .unwrap()
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let proxy = MediaProxy::start().await.unwrap();
        let url = proxy
            .register_stream(upstream, vec![], "video/mp4".into())
            .await;
        let compatibility = format!("{url}?legacy_avc=1");
        let client = reqwest::Client::new();
        let mut expected = original.clone();
        expected[flag] = 0x50;
        let read_flag = || {
            client
                .get(&compatibility)
                .header(header::RANGE, format!("bytes={flag}-{flag}"))
                .send()
        };
        // Neither a partial initialization probe nor a partial widened request
        // may let the original SPS through at the compatibility URL.
        assert_eq!(read_flag().await.unwrap().status(), StatusCode::BAD_GATEWAY);
        capped.store(false, Ordering::Relaxed);
        for (request, start, end) in [
            (format!("bytes={flag}-{flag}"), flag, flag),
            (format!("bytes={}-", flag - 2), flag - 2, total - 1),
            (format!("bytes=-{}", total - flag), flag, total - 1),
        ] {
            let response = client
                .get(&compatibility)
                .header(header::RANGE, request)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                response.headers()[header::CONTENT_RANGE],
                format!("bytes {start}-{end}/{total}")
            );
            assert_eq!(response.content_length(), Some((end - start + 1) as u64));
            assert_eq!(
                response.bytes().await.unwrap().as_ref(),
                &expected[start..=end]
            );
        }
        let response = client.get(&compatibility).send().await.unwrap();
        assert_eq!(response.content_length(), Some(total as u64));
        assert_eq!(response.bytes().await.unwrap().as_ref(), expected);
        capped.store(true, Ordering::Relaxed);
        assert_eq!(read_flag().await.unwrap().status(), StatusCode::BAD_GATEWAY);
        capped.store(false, Ordering::Relaxed);
        assert_eq!(
            read_flag().await.unwrap().bytes().await.unwrap().as_ref(),
            &[0x50]
        );
        assert_eq!(
            client
                .get(&url)
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .as_ref(),
            original
        );
        server.abort();
    }

    #[tokio::test]
    async fn legacy_mp4_repairs_only_the_empty_audio_edit_and_preserves_ranges() {
        use super::*;
        fn atom(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            [(data.len() as u32 + 8).to_be_bytes().as_slice(), kind, data].concat()
        }
        let fixture = |duration: u8| {
            let mut edit = [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0];
            edit[11] = duration;
            let track = [
                atom(b"edts", &atom(b"elst", &edit)),
                atom(b"mdia", &atom(b"hdlr", b"\0\0\0\0\0\0\0\0soun")),
            ]
            .concat();
            [
                atom(b"ftyp", b"iso6"),
                atom(
                    b"moov",
                    &[atom(b"trak", &track), atom(b"mvex", &[])].concat(),
                ),
                atom(b"moof", b"sample"),
            ]
            .concat()
        };
        let path = std::env::temp_dir().join(format!("bilimusic-legacy-{}.m4a", Uuid::new_v4()));
        let original = fixture(0);
        let offset = original
            .windows(4)
            .position(|data| data == b"edts")
            .unwrap();
        std::fs::write(&path, &original).unwrap();
        let proxy = MediaProxy::start().await.unwrap();
        let url = proxy.register_local(path.clone()).await;
        let client = reqwest::Client::new();
        let compat = format!("{url}?legacy_mp4=1");
        let response = client.get(&compat).send().await.unwrap();
        let mut expected = original.clone();
        expected[offset..offset + 4].copy_from_slice(b"free");
        assert_eq!(response.content_length(), Some(original.len() as u64));
        assert_eq!(response.bytes().await.unwrap().as_ref(), expected);
        for range in [offset - 1..offset + 2, offset + 2..offset + 6] {
            let response = client
                .get(&compat)
                .header(
                    header::RANGE,
                    format!("bytes={}-{}", range.start, range.end - 1),
                )
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(response.bytes().await.unwrap().as_ref(), &expected[range]);
        }
        assert_eq!(
            client
                .get(&url)
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .as_ref(),
            original
        );
        assert_eq!(std::fs::read(&path).unwrap(), original);

        let valid_edit = fixture(25);
        std::fs::write(&path, &valid_edit).unwrap();
        let url = proxy.register_local(path.clone()).await;
        let response = client
            .get(format!("{url}?legacy_mp4=1"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), valid_edit);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn progressive_mp4_keeps_mime_and_bytes_across_mirrors_ranges_and_offline_cache() {
        use super::*;
        use crate::infrastructure::providers::bilibili::PlaybackSource;

        let payload = b"\0\0\0\x0cftypisom\0\0\0\x0bmoovabc\0\0\0\x0cmdat0123";
        let total = payload.len();
        let app = Router::new()
            .route("/primary.mp4", get(|| async { StatusCode::NOT_FOUND }))
            .route(
                "/backup.mp4",
                get(move |headers: HeaderMap| async move {
                    let range = headers
                        .get(header::RANGE)
                        .and_then(|value| value.to_str().ok());
                    let (start, end) = byte_range(range, total as u64).unwrap();
                    let mut response = Response::builder()
                        .header(header::CONTENT_TYPE, "application/octet-stream")
                        .header(header::CONTENT_LENGTH, end - start + 1);
                    if range.is_some() {
                        response = response.status(StatusCode::PARTIAL_CONTENT).header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{end}/{total}"),
                        );
                    }
                    response
                        .body(Body::from(&payload[start as usize..=end as usize]))
                        .unwrap()
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let upstream = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let source = PlaybackSource {
            quality_id: 0,
            audio_url: format!("{base}/primary.mp4"),
            backup_urls: vec![format!("{base}/backup.mp4")],
            mime_type: "video/mp4".into(),
            codecs: String::new(),
            bandwidth: 321_907,
        };
        let client = Client::new();
        let (download, selected) = fetch_upstream(
            &client,
            &[source.audio_url.clone(), source.backup_urls[0].clone()],
            None,
        )
        .await
        .unwrap();
        assert_eq!(selected, 1);
        assert_eq!(download.bytes().await.unwrap().as_ref(), payload);

        let direct = MediaProxy::start().await.unwrap();
        let url = direct
            .register_stream(
                source.audio_url.clone(),
                source.backup_urls.clone(),
                source.mime_type.clone(),
            )
            .await;
        assert_eq!(
            direct.platform_video_url(url.clone(), &source.codecs).await,
            url
        );
        let response = client
            .get(&url)
            .header(header::RANGE, "bytes=4-7")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(
            response.headers()[header::CONTENT_RANGE],
            format!("bytes 4-7/{total}")
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"ftyp");

        let root = std::env::temp_dir().join(format!("bilimusic-cache-mp4-{}", Uuid::new_v4()));
        let cache =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let proxy = MediaProxy::start_inner(Some(cache.clone()), None)
            .await
            .unwrap();
        let url = proxy.register_audio("test", "BVtest", 1, 0, source).await;
        assert_eq!(proxy.platform_audio_url(url.clone(), 225, "").await, url);
        let response = client
            .get(format!("{url}?legacy_mp4=1"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(response.bytes().await.unwrap().as_ref(), payload);
        upstream.abort();
        let _ = upstream.await;

        let url = proxy.complete_cached_audio("test", 0).await.unwrap();
        assert_eq!(proxy.platform_cached_url(url.clone(), 225).await, url);
        let response = client
            .get(&url)
            .header(header::RANGE, "bytes=-4")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(
            response.headers()[header::CONTENT_RANGE],
            format!("bytes {}-{}/{total}", total - 4, total - 1)
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"0123");
        drop(proxy);
        drop(cache);
        remove_temp_dir(&root).await;
    }

    #[tokio::test]
    async fn segmented_mp4_manifest_reuses_exact_cached_ranges_and_upgrade_gates() {
        use super::*;
        fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
            [(body.len() as u32 + 8).to_be_bytes().as_slice(), kind, body].concat()
        }
        let mut index = vec![0u8; 4];
        index.extend(2u32.to_be_bytes());
        index.extend(48000u32.to_be_bytes());
        index.extend(0u32.to_be_bytes());
        index.extend(0u32.to_be_bytes());
        index.extend([0, 0, 0, 1]);
        index.extend(100u32.to_be_bytes());
        index.extend(240000u32.to_be_bytes());
        index.extend(0x90000000u32.to_be_bytes());
        let mut bytes = [
            atom(b"ftyp", b"iso6"),
            atom(b"moov", b"mvex"),
            atom(b"sidx", &index),
        ]
        .concat();
        let offset = bytes.len();
        bytes.extend((0..100).map(|n| n as u8));
        let expected = bytes.clone();
        let requests = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let hits = requests.clone();
        let data = Arc::new(bytes);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(
            axum::serve(
                listener,
                Router::new().route(
                    "/audio",
                    get(move |headers: HeaderMap| {
                        let bytes = data.clone();
                        let hits = hits.clone();
                        async move {
                            hits.fetch_add(1, Ordering::Relaxed);
                            let (start, end) = byte_range(
                                headers.get(header::RANGE).and_then(|v| v.to_str().ok()),
                                bytes.len() as u64,
                            )
                            .unwrap();
                            Response::builder()
                                .status(206)
                                .header(
                                    header::CONTENT_RANGE,
                                    format!("bytes {start}-{end}/{}", bytes.len()),
                                )
                                .header(header::CONTENT_LENGTH, end - start + 1)
                                .body(Body::from(bytes[start as usize..=end as usize].to_vec()))
                                .unwrap()
                        }
                    }),
                ),
            )
            .into_future(),
        );
        let root = std::env::temp_dir().join(format!("bilimusic-hls-test-{}", Uuid::new_v4()));
        let cache =
            Arc::new(PlaybackCache::open(root.join("cache"), root.join("config.json")).unwrap());
        let proxy = MediaProxy::start_inner(Some(cache), None).await.unwrap();
        *proxy.state.client.write().await = Client::builder().no_proxy().build().unwrap();
        let source = super::super::providers::bilibili::PlaybackSource {
            quality_id: 30280,
            audio_url: format!("{base}/audio"),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "mp4a.40.2".into(),
            bandwidth: 192000,
        };
        let raw = proxy
            .register_audio("test", "BVtest", 1, 30280, source)
            .await;
        // The quality candidate must not fetch any bytes until requested.
        let upgrade = proxy
            .platform_upgrade_url(raw.clone(), 17325, "mp4a.40.2")
            .await;
        assert_eq!(requests.load(Ordering::Relaxed), 0);
        if cfg!(any(target_os = "ios", target_os = "macos")) {
            assert!(upgrade.ends_with("/index.m3u8"));
            let client = Client::builder().no_proxy().build().unwrap();
            let lazy_guard = proxy.guard_upgrade(&upgrade, 0).await;
            let lazy_text = client
                .get(&lazy_guard)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            assert!(lazy_text.contains(lazy_guard.strip_suffix("/index.m3u8").unwrap()));
            assert!(
                client
                    .get(&upgrade)
                    .send()
                    .await
                    .unwrap()
                    .text()
                    .await
                    .unwrap()
                    .starts_with("#EXTM3U")
            );
        }
        let playlist = proxy.segmented_mp4(&raw).await.unwrap().unwrap();
        assert_eq!(proxy.segmented_mp4(&raw).await.unwrap().unwrap(), playlist);
        let guarded = proxy.guard_upgrade(&playlist, 0).await;
        assert_ne!(guarded, playlist);
        assert!(guarded.ends_with("/index.m3u8"));
        let client = Client::builder().no_proxy().build().unwrap();
        let response = client.get(&guarded).send().await.unwrap();
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "application/vnd.apple.mpegurl"
        );
        let text = response.text().await.unwrap();
        assert!(text.contains(&format!("#EXT-X-BYTERANGE:100@{offset}")));
        assert!(text.contains("BYTERANGE=\"24@0\""));
        let guarded_raw = guarded.strip_suffix("/index.m3u8").unwrap();
        assert!(text.contains(guarded_raw));
        assert!(!text.contains(&raw));
        proxy
            .state
            .entries
            .write()
            .await
            .remove(raw.rsplit('/').next().unwrap());
        let fragment = client
            .get(guarded_raw)
            .header(header::RANGE, format!("bytes={offset}-{}", offset + 99))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(&fragment[..], &expected[offset..offset + 100]);
        let map = client
            .get(guarded_raw)
            .header(header::RANGE, "bytes=0-23")
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(&map[..], &expected[..24]);
        assert_eq!(
            requests.load(Ordering::Relaxed),
            1,
            "index and fragments must share the original cache"
        );
        // Video-only DASH tracks must use exactly the same SIDX byte ranges.
        let movie = proxy
            .register_stream(format!("{base}/audio"), vec![], "video/mp4".into())
            .await;
        let movie_manifest = proxy.platform_video_url(movie.clone(), "avc1.64001f").await;
        if cfg!(any(target_os = "macos", target_os = "ios")) {
            assert!(movie_manifest.ends_with("/index.m3u8"));
            let text = client
                .get(&movie_manifest)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            assert!(text.contains(&format!("#EXT-X-BYTERANGE:100@{offset}")));
            assert!(text.contains("BYTERANGE=\"24@0\""));
            let media = client
                .get(&movie)
                .header(header::RANGE, format!("bytes={offset}-{}", offset + 99))
                .send()
                .await
                .unwrap();
            assert_eq!(media.headers()[header::CONTENT_TYPE], "video/mp4");
            assert_eq!(
                &media.bytes().await.unwrap()[..],
                &expected[offset..offset + 100]
            );
        } else {
            assert_eq!(movie_manifest, movie);
        }
        let wrong = playlist.replacen(&proxy.state.access_token, "wrong", 1);
        assert_eq!(
            client.get(wrong).send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        task.abort();
        drop(proxy);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn lazy_fragment_index_failure_redirects_to_the_original_source() {
        use super::*;
        let proxy = MediaProxy::start().await.unwrap();
        *proxy.state.client.write().await = Client::builder().no_proxy().build().unwrap();
        // Reserve and close a port so index lookup fails without an external request.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream = format!("http://{}/missing", listener.local_addr().unwrap());
        drop(listener);
        let raw = proxy
            .register_stream(upstream, vec![], "audio/mp4".into())
            .await;
        let id = raw.rsplit('/').next().unwrap();
        proxy
            .state
            .entries
            .write()
            .await
            .get_mut(id)
            .unwrap()
            .manifest = Some(FragmentManifest::Pending(raw.clone()));
        let response = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
            .get(format!("{raw}/index.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(response.headers()[header::LOCATION], raw);
    }

    #[tokio::test]
    async fn dead_listener_is_rebuilt_once_without_losing_registered_audio() {
        let proxy = MediaProxy::start().await.unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-listener-{}.m4a", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, b"0123456789").await.unwrap();
        let old = proxy.register_local(path.clone()).await;
        let id = old.rsplit('/').next().unwrap().to_owned();
        let client = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(0)
            .build()
            .unwrap();
        assert_eq!(
            client
                .get(&old)
                .header("Range", "bytes=2-4")
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .as_ref(),
            b"234"
        );
        // Like iOS defuncting: state still owns a task/URL, but new connections fail.
        proxy.server.lock().await.task.as_ref().unwrap().abort();
        assert!(client.get(&old).send().await.is_err());
        let results = futures_util::future::join_all((0..8).map(|_| proxy.ensure_running())).await;
        assert!(results.into_iter().all(|result| result.is_ok()));
        let repaired = proxy.local_url(&id).await;
        assert_ne!(old, repaired);
        proxy.ensure_running().await.unwrap();
        assert_eq!(repaired, proxy.local_url(&id).await);
        assert_eq!(
            client
                .get(&repaired)
                .header("Range", "bytes=4-7")
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .as_ref(),
            b"4567"
        );
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn paused_background_parks_listener_but_stale_callback_cannot_close_new_playback() {
        let proxy = MediaProxy::start().await.unwrap();
        let initial = proxy.local_url("entry").await;
        proxy.set_background_idle(true);
        proxy.park_if_idle().await;
        assert!(proxy.server.lock().await.task.is_none());
        proxy.ensure_running().await.unwrap();
        let restored = proxy.local_url("entry").await;
        assert_ne!(initial, restored);
        // An already queued background handler arrives after the explicit play request.
        proxy.park_if_idle().await;
        assert!(proxy.server.lock().await.task.is_some());
        proxy.ensure_running().await.unwrap();
        assert_eq!(restored, proxy.local_url("entry").await);
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_cached_audio_probe() {
        let provider = crate::infrastructure::providers::bilibili::BilibiliProvider::new().unwrap();
        let detail = provider.video_parts("BV1GJ411x7h7").await.unwrap();
        let part = &detail.parts[0];
        let source = provider
            .playback_source(&detail.bvid, part.cid)
            .await
            .unwrap();
        let root = std::env::temp_dir().join(format!("bili-live-cache-{}", uuid::Uuid::new_v4()));
        let cache = std::sync::Arc::new(
            super::PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap(),
        );
        let proxy = MediaProxy::start_inner(Some(cache), None).await.unwrap();
        let url = proxy
            .register_audio("probe", &detail.bvid, part.cid, 0, source)
            .await;
        let audio = proxy
            .state
            .entries
            .read()
            .await
            .values()
            .next()
            .unwrap()
            .cached
            .clone()
            .unwrap();
        audio
            .block(&proxy.state, 0)
            .await
            .expect("initial cache block");
        let client = reqwest::Client::new();
        for range in ["bytes=0-1", "bytes=-32", "bytes=0-"] {
            let response = client
                .get(&url)
                .header("Range", range)
                .send()
                .await
                .unwrap();
            eprintln!(
                "PROBE {range}: {} {:?}",
                response.status(),
                response.headers()
            );
            assert_eq!(response.status(), 206);
            assert!(!response.bytes().await.unwrap().is_empty());
        }
        if let Ok(probe) = std::env::var("BILIMUSIC_AV_PROBE") {
            let result = tokio::task::spawn_blocking(move || {
                std::process::Command::new(probe).arg(url).output().unwrap()
            })
            .await
            .unwrap();
            eprintln!(
                "AVFOUNDATION: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(result.status.success());
        }
        drop(audio);
        drop(proxy);
        remove_temp_dir(&root).await;
    }

    #[tokio::test]
    async fn preloading_is_bounded_and_removes_startup_network_requests() {
        use super::{CHUNK_SIZE, PlaybackCache};
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap, Response},
            routing::get,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let root =
            std::env::temp_dir().join(format!("bilimusic-prefetch-{}", uuid::Uuid::new_v4()));
        let cache =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let bytes = Arc::new(AtomicUsize::new(0));
        let payload = Arc::new(vec![42u8; CHUNK_SIZE as usize * 10 + 23]);
        let app = Router::new().route(
            "/audio",
            get({
                let hits = hits.clone();
                let bytes = bytes.clone();
                let payload = payload.clone();
                move |headers: HeaderMap| {
                    let hits = hits.clone();
                    let bytes = bytes.clone();
                    let payload = payload.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let (start, end) = super::byte_range(
                            headers.get("range").and_then(|h| h.to_str().ok()),
                            payload.len() as u64,
                        )
                        .unwrap();
                        bytes.fetch_add((end - start + 1) as usize, Ordering::SeqCst);
                        Response::builder()
                            .status(206)
                            .header(
                                "content-range",
                                format!("bytes {start}-{end}/{}", payload.len()),
                            )
                            .header("content-type", "audio/mp4")
                            .body(Body::from(payload[start as usize..=end as usize].to_vec()))
                            .unwrap()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let proxy = MediaProxy::start_inner(Some(cache.clone()), None)
            .await
            .unwrap();
        let source = crate::infrastructure::providers::bilibili::PlaybackSource {
            quality_id: 30280,
            audio_url: format!("http://{address}/audio"),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "mp4a.40.2".into(),
            bandwidth: 128000,
        };
        let url = proxy
            .register_audio("prefetch:1", "BVtest", 1, 0, source.clone())
            .await;
        assert!(proxy.preload_start(&url).await.unwrap());
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert!(bytes.load(Ordering::SeqCst) <= 2 * CHUNK_SIZE as usize);
        assert!(proxy.preload_start(&url).await.unwrap());
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        let response = reqwest::Client::new()
            .get(&url)
            .header("range", "bytes=0-31")
            .send()
            .await
            .unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), &payload[..32]);
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "starting the next track must use the prefetched prefix"
        );
        let uncached = MediaProxy::start_inner(None, None).await.unwrap();
        let url = uncached
            .register_audio("uncached:1", "BVtest", 1, 0, source)
            .await;
        assert!(!uncached.preload_start(&url).await.unwrap());
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        drop(proxy);
        drop(uncached);
        drop(cache);
        upstream.abort();
        let _ = upstream.await;
        remove_temp_dir(&root).await;
    }

    #[tokio::test]
    async fn persistent_chunks_support_ranges_offline_restart_and_coalesced_requests() {
        use super::{CHUNK_SIZE, PlaybackCache};
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap, Response},
            routing::get,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let root =
            std::env::temp_dir().join(format!("bilimusic-proxy-cache-{}", uuid::Uuid::new_v4()));
        let cache =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let payload = Arc::new(
            (0..CHUNK_SIZE as usize * 10 + 23)
                .map(|i| (i % 251) as u8)
                .collect::<Vec<_>>(),
        );
        let hits = Arc::new(AtomicUsize::new(0));
        let router = Router::new().route(
            "/audio.m4s",
            get({
                let payload = payload.clone();
                let hits = hits.clone();
                move |headers: HeaderMap| {
                    let payload = payload.clone();
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let range = headers.get("range").unwrap().to_str().unwrap();
                        let (start, end) =
                            super::byte_range(Some(range), payload.len() as u64).unwrap();
                        Response::builder()
                            .status(206)
                            .header(
                                "content-range",
                                format!("bytes {start}-{end}/{}", payload.len()),
                            )
                            .header("content-type", "audio/mp4")
                            .body(Body::from(payload[start as usize..=end as usize].to_vec()))
                            .unwrap()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let proxy = MediaProxy::start_inner(Some(cache.clone()), None)
            .await
            .unwrap();
        let url = proxy
            .register_audio(
                "test:42",
                "BVtest",
                42,
                0,
                crate::infrastructure::providers::bilibili::PlaybackSource {
                    quality_id: 30280,
                    audio_url: format!("http://{address}/audio.m4s?secret=not-persisted"),
                    backup_urls: vec![],
                    mime_type: "audio/mp4".into(),
                    codecs: "mp4a.40.2".into(),
                    bandwidth: 128000,
                },
            )
            .await;
        let client = reqwest::Client::new();
        let read_start = || async {
            let response = client
                .get(&url)
                .header("range", "bytes=0-31")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 206);
            response.bytes().await.unwrap()
        };
        let (a, b, c) = tokio::join!(read_start(), read_start(), read_start());
        assert_eq!(&a[..], &payload[..32]);
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "same block is fetched once");
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while cache.status().unwrap().used_bytes < CHUNK_SIZE {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("a probe warms only its bounded cache block");
        assert_eq!(
            cache.status().unwrap().used_bytes,
            CHUNK_SIZE,
            "a probe never downloads the whole file"
        );
        let response = client
            .get(&url)
            .header(
                "range",
                format!("bytes={}-{}", CHUNK_SIZE - 17, CHUNK_SIZE + 31),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(
            &response.bytes().await.unwrap()[..],
            &payload[CHUNK_SIZE as usize - 17..CHUNK_SIZE as usize + 32]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        let response = client
            .get(&url)
            .header("range", "bytes=-23")
            .send()
            .await
            .unwrap();
        assert_eq!(
            &response.bytes().await.unwrap()[..],
            &payload[payload.len() - 23..]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        // The streaming response can finish before the last block is on disk.
        let variant = cache.find("test:42", 0).unwrap();
        let last_block = (payload.len() as u64 - 1) / CHUNK_SIZE;
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while cache.read(&variant.key, last_block).is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the requested tail is cached before the offline restart");
        upstream.abort();
        let _ = upstream.await;
        drop(proxy);
        // Open a new index/route with no provider and no upstream URLs, as after an offline restart.
        let reopened =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let proxy = MediaProxy::start_inner(Some(reopened.clone()), None)
            .await
            .unwrap();
        let offline = proxy.cached_audio("test:42", 0).await.unwrap();
        for range in ["bytes=0-31", "bytes=-23"] {
            let response = client
                .get(&offline)
                .header("range", range)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 206);
            assert!(!response.bytes().await.unwrap().is_empty());
        }
        let response = client
            .get(&offline)
            .header(
                "range",
                format!("bytes={}-{}", CHUNK_SIZE * 2, CHUNK_SIZE * 2 + 31),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            504,
            "missing offline data must fail, never fabricate silence"
        );
        let response = client
            .get(&offline)
            .header("range", "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.headers()["content-range"],
            format!("bytes 0-{}/{}", payload.len() - 1, payload.len())
        );
        drop(response);
        assert!(proxy.complete_cached_audio("test:42", 0).await.is_none());
        // A completed track remains seekable from a fresh cache/proxy process
        // after the upstream has been stopped and its signed URL discarded.
        let variant = reopened.find("test:42", 0).unwrap();
        for (index, chunk) in payload.chunks(CHUNK_SIZE as usize).enumerate() {
            reopened
                .write(&variant, payload.len() as u64, index as u64, chunk, 0)
                .unwrap();
        }
        drop(proxy);
        drop(reopened);
        let reopened =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let proxy = MediaProxy::start_inner(Some(reopened.clone()), None)
            .await
            .unwrap();
        let complete = proxy.complete_cached_audio("test:42", 0).await.unwrap();
        let response = client
            .get(&complete)
            .header("range", "bytes=-50")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(
            &response.bytes().await.unwrap()[..],
            &payload[payload.len() - 50..]
        );
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert_eq!(reopened.clear().unwrap().used_bytes, 0);
        drop(proxy);
        drop(reopened);
        drop(cache);
        remove_temp_dir(&root).await;
    }

    #[test]
    fn signed_candidates_are_ranked_without_rewriting_or_duplicate_fetches() {
        let urls = vec![
            "https://a.mcdn.bilivideo.cn/v1/resource?id=1".to_owned(),
            "https://upos-test.bilivideo.com/upgcxcode/a?sig=a%2Fb%3D&os=cos".to_owned(),
            "https://mirror.akamaized.net/upgcxcode/a?hdnts=exp%3D123~hmac%3Dabc".to_owned(),
            "https://upos-test.bilivideo.com/upgcxcode/a?sig=a%2Fb%3D&os=cos".to_owned(),
        ];
        let order = super::playback_candidates(&urls);
        assert_eq!(order, vec![1, 2, 0]);
        assert_eq!(
            urls[order[1]],
            "https://mirror.akamaized.net/upgcxcode/a?hdnts=exp%3D123~hmac%3Dabc"
        );
    }

    #[tokio::test]
    async fn automatic_upgrade_rejects_unsustainable_bandwidth_without_blocking_manual_playback() {
        use super::*;
        let router = Router::new().route(
            "/{delay}",
            get(|Path(delay): Path<u64>| async move {
                let stream = futures_util::stream::unfold(0, move |index| async move {
                    if index == 8 {
                        return None;
                    }
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    Some((
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![1; 8192])),
                        index + 1,
                    ))
                });
                Response::builder()
                    .status(206)
                    .header(header::CONTENT_LENGTH, 65536)
                    .header(header::CONTENT_RANGE, "bytes 0-65535/65536")
                    .body(Body::from_stream(stream))
                    .unwrap()
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let proxy = MediaProxy::start().await.unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let slow = proxy
            .register_stream(format!("http://{address}/80"), vec![], "audio/mp4".into())
            .await;
        let guarded_slow = proxy.guard_upgrade(&slow, 1_300_000).await;
        assert_ne!(slow, guarded_slow);
        assert_eq!(client.get(guarded_slow).send().await.unwrap().status(), 503);
        let fast = proxy
            .register_stream(format!("http://{address}/2"), vec![], "audio/mp4".into())
            .await;
        let fast = proxy.guard_upgrade(&fast, 1_300_000).await;
        assert!(client.get(fast).send().await.unwrap().status().is_success());
        let manual = proxy
            .register_stream(format!("http://{address}/80"), vec![], "audio/mp4".into())
            .await;
        assert_eq!(
            manual, slow,
            "explicit playback may reuse the original CDN route"
        );
        assert!(
            client
                .get(manual)
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        task.abort();
    }

    #[tokio::test]
    async fn decoder_gets_first_packet_before_rest_of_cache_block_arrives() {
        use super::*;
        let root =
            std::env::temp_dir().join(format!("bilimusic-first-packet-{}", uuid::Uuid::new_v4()));
        let cache =
            Arc::new(PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap());
        let release = Arc::new(tokio::sync::Notify::new());
        let signal = release.clone();
        let router = Router::new().route(
            "/audio",
            get(move || {
                let signal = signal.clone();
                async move {
                    let stream = futures_util::stream::once(async {
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![1u8; 1024]))
                    })
                    .chain(futures_util::stream::once(async move {
                        signal.notified().await;
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![
                            2u8;
                            CHUNK_SIZE as usize
                                - 1024
                        ]))
                    }));
                    Response::builder()
                        .status(206)
                        .header(
                            "content-range",
                            format!("bytes 0-{}/{}", CHUNK_SIZE - 1, CHUNK_SIZE),
                        )
                        .header("content-length", CHUNK_SIZE)
                        .body(Body::from_stream(stream))
                        .unwrap()
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let proxy = MediaProxy::start_inner(Some(cache.clone()), None)
            .await
            .unwrap();
        let url = proxy
            .register_audio(
                "test:1",
                "BVtest",
                1,
                0,
                crate::infrastructure::providers::bilibili::PlaybackSource {
                    quality_id: 30280,
                    audio_url: format!("http://{address}/audio"),
                    backup_urls: vec![],
                    mime_type: "audio/mp4".into(),
                    codecs: "mp4a.40.2".into(),
                    bandwidth: 128000,
                },
            )
            .await;
        let client = reqwest::Client::new();
        let probe = tokio::time::timeout(
            Duration::from_secs(2),
            client.get(&url).header("range", "bytes=0-1").send(),
        )
        .await
        .expect("probe headers must not wait for a full block")
        .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), probe.bytes())
                .await
                .unwrap()
                .unwrap()
                .as_ref(),
            &[1u8, 1]
        );
        let mut response = tokio::time::timeout(
            Duration::from_secs(2),
            reqwest::Client::new()
                .get(url)
                .header("range", format!("bytes=0-{}", CHUNK_SIZE - 1))
                .send(),
        )
        .await
        .expect("headers must not await a complete block")
        .unwrap();
        assert_eq!(response.status(), 206);
        let first = tokio::time::timeout(Duration::from_secs(2), response.chunk())
            .await
            .expect("decoder must receive a partial packet")
            .unwrap()
            .unwrap();
        assert!(!first.is_empty());
        assert!(first.iter().all(|v| *v == 1));
        assert_eq!(
            cache.status().unwrap().used_bytes,
            0,
            "partial packets are never persisted as complete blocks"
        );
        release.notify_one();
        let mut size = first.len();
        while let Some(bytes) = response.chunk().await.unwrap() {
            size += bytes.len();
        }
        assert_eq!(size, CHUNK_SIZE as usize);
        assert_eq!(cache.status().unwrap().used_bytes, CHUNK_SIZE);
        drop(response);
        drop(proxy);
        drop(cache);
        upstream.abort();
        let _ = upstream.await;
        remove_temp_dir(&root).await;
    }

    #[tokio::test]
    async fn interrupted_range_resumes_exactly_and_caches_prefix() {
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap, Response},
            routing::get,
        };
        use futures_util::StreamExt;
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let count = Arc::new(AtomicUsize::new(0));
        let requests = count.clone();
        let app = Router::new()
            .route(
                "/backup",
                get(move |headers: HeaderMap| {
                    let count = requests.clone();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(headers["range"], "bytes=3-9");
                        Response::builder()
                            .status(206)
                            .header("Content-Range", "bytes 3-9/10")
                            .header("Content-Length", "7")
                            .body(Body::from("3456789"))
                            .unwrap()
                    }
                }),
            )
            .route(
                "/truncated",
                get(|| async {
                    Response::builder()
                        .status(206)
                        .header("Content-Range", "bytes 0-9/10")
                        .body(Body::from_stream(
                            futures_util::stream::once(async {
                                Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"012"))
                            })
                            .chain(futures_util::stream::pending()),
                        ))
                        .unwrap()
                }),
            );
        let app = app.route(
            "/wrong",
            get(|| async {
                Response::builder()
                    .status(206)
                    .header("Content-Range", "bytes 3-9/11")
                    .body(Body::from("BADBYTES"))
                    .unwrap()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client = reqwest::Client::new();
        let mut response = client
            .get(format!("{base}/truncated"))
            .send()
            .await
            .unwrap();
        let prefix = response.chunk().await.unwrap().unwrap();
        let cache = Arc::new(tokio::sync::RwLock::new((Vec::new(), 0)));
        let entry = super::MediaEntry {
            manifest: None,
            upgrade_gate: None,
            upstream_urls: vec![format!("{base}/truncated"), format!("{base}/backup")],
            content_type: "audio/mp4".into(),
            expires_at: std::time::Instant::now() + std::time::Duration::from_secs(60),
            local_path: None,
            prefix: cache.clone(),
            legacy_edit: Default::default(),
            legacy_avc: Default::default(),
            cached: None,
        };
        let stream = super::resumable_media(
            response,
            prefix,
            client.clone(),
            entry.clone(),
            0,
            Some((0, 9, 10)),
            std::time::Duration::from_millis(50),
        );
        let bytes = axum::body::to_bytes(Body::from_stream(stream), 1024)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"0123456789");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(cache.read().await.0.as_slice(), b"0123456789");
        let mut broken = client
            .get(format!("{base}/truncated"))
            .send()
            .await
            .unwrap();
        let first = broken.chunk().await.unwrap().unwrap();
        let mut wrong = entry.clone();
        wrong.upstream_urls[1] = format!("{base}/wrong");
        wrong.prefix = Arc::new(tokio::sync::RwLock::new((Vec::new(), 0)));
        let stream = super::resumable_media(
            broken,
            first,
            client.clone(),
            wrong,
            0,
            Some((0, 9, 10)),
            std::time::Duration::from_millis(50),
        );
        assert!(
            axum::body::to_bytes(Body::from_stream(stream), 1024)
                .await
                .is_err()
        );
        // Serve a Safari-style repeat probe entirely from the cached prefix.
        let proxy = MediaProxy::start().await.unwrap();
        proxy
            .state
            .entries
            .write()
            .await
            .insert("cached".into(), entry);
        let url = proxy.local_url("cached").await;
        let response = client
            .get(url)
            .header("Range", "bytes=1-2")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["Content-Range"], "bytes 1-2/10");
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"12");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        let first = proxy
            .register_stream(format!("{base}/resource"), vec![], "audio/mp4".into())
            .await;
        let second = proxy
            .register_stream(format!("{base}/resource"), vec![], "audio/mp4".into())
            .await;
        assert_eq!(first, second);
        assert!(super::response_span(&HeaderMap::new()).is_none());
        server.abort();
    }

    #[tokio::test]
    async fn stalled_media_response_ends_instead_of_waiting_forever() {
        use futures_util::StreamExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = axum::Router::new().route(
            "/stall",
            axum::routing::get(|| async {
                axum::body::Body::from_stream(
                    futures_util::stream::once(async {
                        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"first"))
                    })
                    .chain(futures_util::stream::pending()),
                )
            }),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut response = reqwest::get(format!("http://{address}/stall"))
            .await
            .unwrap();
        assert_eq!(response.chunk().await.unwrap().unwrap().as_ref(), b"first");
        let stream = super::bounded_media_stream(response, std::time::Duration::from_millis(50));
        tokio::pin!(stream);
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), stream.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
        assert!(stream.next().await.is_none());
        server.abort();
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili CDN access"]
    async fn live_audio_proxy_supports_avplayer_range_requests() {
        use crate::infrastructure::providers::bilibili::BilibiliProvider;
        let provider = BilibiliProvider::new().unwrap();
        let detail = provider.video_parts("BV1GJ411x7h7").await.unwrap();
        let cid = detail.parts[0].cid;
        for refresh in [false, true] {
            if refresh {
                provider.invalidate_playback(&detail.bvid, cid).await;
            }
            let source = provider.playback_source(&detail.bvid, cid).await.unwrap();
            let proxy = MediaProxy::start().await.unwrap();
            let url = proxy
                .register_stream(source.audio_url, source.backup_urls, source.mime_type)
                .await;
            let response = reqwest::Client::new()
                .get(url)
                .header("Range", "bytes=0-4095")
                .timeout(std::time::Duration::from_secs(15))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            let bytes = response.bytes().await.unwrap();
            assert_eq!(bytes.len(), 4096);
            assert!(bytes.windows(4).any(|part| part == b"ftyp"));
        }
    }

    use crate::infrastructure::providers::bilibili::BilibiliProvider;

    #[test]
    fn local_audio_ranges_support_seeking_and_reject_invalid_offsets() {
        assert_eq!(super::byte_range(None, 100), Some((0, 99)));
        assert_eq!(super::byte_range(Some("bytes=10-19"), 100), Some((10, 19)));
        assert_eq!(super::byte_range(Some("bytes=90-"), 100), Some((90, 99)));
        assert_eq!(super::byte_range(Some("bytes=-20"), 100), Some((80, 99)));
        assert_eq!(super::byte_range(Some("bytes=100-"), 100), None);
        assert_eq!(super::byte_range(Some("bytes=3-2"), 100), None);
        assert_eq!(super::byte_range(Some("bytes=0-2,5-8"), 100), None);
    }

    #[tokio::test]
    async fn local_audio_responds_with_exact_requested_bytes() {
        let path =
            std::env::temp_dir().join(format!("resonance-range-{}.m4a", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, b"0123456789").await.unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(axum::http::header::RANGE, "bytes=3-6".parse().unwrap());
        let response = super::serve_local(&path, "audio/mp4", &headers, false).await;
        assert_eq!(response.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[axum::http::header::CONTENT_RANGE],
            "bytes 3-6/10"
        );
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 1024)
                .await
                .unwrap()
                .as_ref(),
            b"3456"
        );
        tokio::fs::remove_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn local_large_audio_head_and_tail_range_stream_with_bounded_frames() {
        use futures_util::StreamExt;
        let path =
            std::env::temp_dir().join(format!("resonance-large-{}.m4a", uuid::Uuid::new_v4()));
        let size = 500 * 1024 * 1024;
        let capacity = super::LOCAL_READ_CAPACITY;
        let length = 2 * capacity + 13;
        let start = size - length as u64;
        let mut file = tokio::fs::File::create(&path).await.unwrap();
        file.set_len(size).await.unwrap();
        use tokio::io::{AsyncSeekExt, AsyncWriteExt};
        file.seek(std::io::SeekFrom::Start(start)).await.unwrap();
        let payload = vec![17; length];
        file.write_all(&payload).await.unwrap();
        // Windows 上稀疏文件远端写入要显式刷盘，否则新句柄可能先读到零。
        file.sync_all().await.unwrap();
        drop(file);

        let proxy = MediaProxy::start().await.unwrap();
        let url = proxy.register_local(path.clone()).await;
        let client = reqwest::Client::new();
        let head = client.head(&url).send().await.unwrap();
        assert_eq!(head.status(), 200);
        assert_eq!(head.headers()["content-length"], size.to_string());
        assert!(head.bytes().await.unwrap().is_empty());
        let head = client
            .head(&url)
            .header("range", format!("bytes=-{length}"))
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), 206);
        assert_eq!(head.headers()["content-length"], length.to_string());
        assert_eq!(
            head.headers()["content-range"],
            format!("bytes {start}-{}/{size}", size - 1)
        );
        assert!(head.bytes().await.unwrap().is_empty());
        let invalid = client
            .head(&url)
            .header("range", format!("bytes={size}-"))
            .send()
            .await
            .unwrap();
        assert_eq!(invalid.status(), 416);
        assert_eq!(
            invalid.headers()["content-range"],
            format!("bytes */{size}")
        );

        let mut headers = axum::http::HeaderMap::new();
        headers.insert("range", format!("bytes={start}-").parse().unwrap());
        let response = super::serve_local(&path, "audio/mp4", &headers, false).await;
        assert_eq!(response.status(), 206);
        let frames: Vec<_> = response
            .into_body()
            .into_data_stream()
            .map(Result::unwrap)
            .collect()
            .await;
        assert_eq!(
            frames.iter().map(|frame| frame.len()).collect::<Vec<_>>(),
            [capacity, capacity, 13]
        );
        assert_eq!(frames.concat(), payload);
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cached_audio_read_does_not_block_the_async_worker_on_sqlite() {
        use futures_util::StreamExt;
        let root =
            std::env::temp_dir().join(format!("resonance-blocking-{}", uuid::Uuid::new_v4()));
        let cache = std::sync::Arc::new(
            super::PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap(),
        );
        let variant = super::Variant {
            key: "cached".into(),
            track_id: "track".into(),
            bvid: "BVtest".into(),
            cid: 1,
            quality: 0,
            fingerprint: "test".into(),
            mime: "audio/mp4".into(),
            total: 8,
        };
        cache.write(&variant, 8, 0, b"abcdefgh", 0).unwrap();
        let proxy = MediaProxy::start_inner(Some(cache), None).await.unwrap();
        proxy.register_cached(variant, vec![], None).await;
        let audio = proxy
            .state
            .entries
            .read()
            .await
            .values()
            .next()
            .unwrap()
            .cached
            .clone()
            .unwrap();
        let state = proxy.state.clone();

        let writer = rusqlite::Connection::open(root.join("media/index.sqlite3")).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let mut read = tokio::spawn(async move { audio.stream_block(&state, 0).await });
        let yielded = tokio::time::timeout(std::time::Duration::from_millis(30), &mut read)
            .await
            .is_err();
        writer.execute_batch("ROLLBACK").unwrap();
        assert!(
            yielded,
            "the runtime timer must run while SQLite blocks the access update"
        );
        let mut stream = read.await.unwrap().unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap().as_ref(), b"abcdefgh");
        drop(writer);
        drop(proxy);
        remove_temp_dir(&root).await;
    }

    #[tokio::test]
    async fn refreshing_stream_reuses_route_but_replaces_backup_urls_and_renews_expiry() {
        let proxy = super::MediaProxy::start().await.unwrap();
        let url = proxy
            .register_stream(
                "https://cdn.test/main".into(),
                vec!["https://cdn.test/old".into()],
                "video/mp4".into(),
            )
            .await;
        let id = url.rsplit('/').next().unwrap().to_owned();
        proxy
            .state
            .entries
            .write()
            .await
            .get_mut(&id)
            .unwrap()
            .expires_at = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let next = proxy
            .register_stream(
                "https://cdn.test/main".into(),
                vec!["https://cdn.test/new".into()],
                "video/mp4".into(),
            )
            .await;
        assert_eq!(url, next);
        let entries = proxy.state.entries.read().await;
        let entry = &entries[&id];
        assert_eq!(
            entry.upstream_urls,
            ["https://cdn.test/main", "https://cdn.test/new"]
        );
        assert!(entry.expires_at > std::time::Instant::now() + std::time::Duration::from_secs(60));
    }

    #[tokio::test]
    async fn media_proxy_supplies_headers_and_remembers_working_backup() {
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap, Response, StatusCode},
            routing::get,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let rejected = Arc::new(AtomicUsize::new(0));
        let counter = rejected.clone();
        let router = Router::new()
            .route(
                "/primary",
                get(move || {
                    let counter = counter.clone();
                    async move {
                        counter.fetch_add(1, Ordering::SeqCst);
                        StatusCode::FORBIDDEN
                    }
                }),
            )
            .route(
                "/backup",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers["user-agent"], super::MEDIA_USER_AGENT);
                    assert_eq!(headers["referer"], "https://www.bilibili.com/");
                    assert_eq!(headers["range"], "bytes=0-1");
                    Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header("content-type", "application/octet-stream")
                        .header("content-range", "bytes 0-1/20")
                        .header("content-length", "2")
                        .body(Body::from("ab"))
                        .unwrap()
                }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    "slow primary"
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let proxy = MediaProxy::start().await.unwrap();
        let url = proxy
            .register_stream(
                format!("http://{address}/primary"),
                vec![format!("http://{address}/backup")],
                "audio/mp4".into(),
            )
            .await;
        for _ in 0..2 {
            let response = reqwest::Client::new()
                .get(&url)
                .header("Range", "bytes=0-1")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(response.headers()["content-type"], "audio/mp4");
            assert_eq!(response.headers()["content-range"], "bytes 0-1/20");
            assert_eq!(response.text().await.unwrap(), "ab");
        }
        assert_eq!(rejected.load(Ordering::SeqCst), 1);
        for content_type in ["audio/mp4", "video/mp4"] {
            let url = proxy
                .register_stream(
                    format!("http://{address}/slow"),
                    vec![format!("http://{address}/backup")],
                    content_type.into(),
                )
                .await;
            let started = std::time::Instant::now();
            let response = reqwest::Client::new()
                .get(url)
                .header("Range", "bytes=0-1")
                .send()
                .await
                .unwrap();
            assert_eq!(response.headers()["content-type"], content_type);
            // The first chunk consumed during the race must still reach the player.
            assert_eq!(response.text().await.unwrap(), "ab");
            assert!(started.elapsed() < std::time::Duration::from_millis(1500));
        }
        server.abort();
    }

    #[tokio::test]
    #[ignore = "requires live Bilibili network access"]
    async fn live_proxy_forwards_range_requests() {
        let provider = BilibiliProvider::new().expect("provider");
        let bvid = std::env::var("RESONANCE_TEST_BVID").unwrap_or_else(|_| "BV1GJ411x7h7".into());
        let detail = provider.video_parts(&bvid).await.expect("detail");
        let part = detail.parts.first().expect("part");
        let (url, backups, mime, codecs) =
            if std::env::var("RESONANCE_MEDIA_KIND").as_deref() == Ok("video") {
                let source = provider
                    .video_source(&detail.bvid, part.cid)
                    .await
                    .expect("video source");
                (
                    source.video_url,
                    source.backup_urls,
                    source.mime_type,
                    source.codecs,
                )
            } else {
                let source = provider
                    .playback_source(&detail.bvid, part.cid)
                    .await
                    .expect("audio source");
                (
                    source.audio_url,
                    source.backup_urls,
                    source.mime_type,
                    source.codecs,
                )
            };
        let proxy = MediaProxy::start().await.expect("proxy");
        eprintln!("media type={mime} codecs={codecs}");
        let local_url = proxy.register_stream(url, backups, mime).await;
        for range in ["bytes=0-1", "bytes=0-1023", "bytes=1024-2047"] {
            let response = reqwest::Client::new()
                .get(&local_url)
                .header("Range", range)
                .send()
                .await
                .expect("range response");
            assert!(
                response.status().is_success(),
                "proxy status was {}",
                response.status()
            );
            eprintln!(
                "range={range} status={} type={:?} content-range={:?}",
                response.status(),
                response.headers().get("content-type"),
                response.headers().get("content-range")
            );
            let body = response.bytes().await.expect("media bytes");
            assert!(!body.is_empty());
        }
        if let Ok(probe_file) = std::env::var("RESONANCE_MEDIA_PROBE_FILE") {
            let payload = if std::env::var("RESONANCE_MEDIA_KIND").as_deref() == Ok("video") {
                serde_json::json!({"videoUrl":local_url}).to_string()
            } else {
                local_url.clone()
            };
            tokio::fs::write(probe_file, payload)
                .await
                .expect("probe URL file");
            eprintln!("browser media probe ready for 60 seconds");
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        }
    }
}
