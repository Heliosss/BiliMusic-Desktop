use super::schema::Platform;
use std::collections::BTreeMap;
use std::fmt;

pub const DESKTOP_WINDOW_PROBE: &str = "desktop.window_probe";
pub const DESKTOP_WINDOW_PROBE_PERMISSION: &str = "desktop.window.probe";

/// Declares a platform-exclusive capability that a build can register for one
/// target OS. Other targets ship no compiled probe and register no method.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlatformCapabilitySpec {
    pub method: &'static str,
    pub permission: &'static str,
    pub platform: Platform,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlatformAdapterError {
    UnsupportedPlatform,
    UnregisteredMethod,
    PermissionDenied,
    StaleHandle,
    UnknownInstance,
}

impl fmt::Display for PlatformAdapterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::UnsupportedPlatform => "capability is not available on this platform",
            Self::UnregisteredMethod => "capability method is not registered",
            Self::PermissionDenied => "capability permission has not been granted",
            Self::StaleHandle => "capability handle is no longer valid",
            Self::UnknownInstance => "capability instance was not found",
        };
        formatter.write_str(message)
    }
}

impl std::error::Error for PlatformAdapterError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct InstanceId(u64);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CapabilityHandle {
    id: u64,
    instance: InstanceId,
    permission: &'static str,
    grant_revision: u64,
}

impl CapabilityHandle {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn instance(&self) -> InstanceId {
        self.instance
    }

    pub fn permission(&self) -> &'static str {
        self.permission
    }

    /// Revision of the authorization that created this handle. Revoking or
    /// re-granting the permission produces a new revision, so an old handle
    /// cannot become valid again.
    pub fn grant_revision(&self) -> u64 {
        self.grant_revision
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ListenerId(u64);

#[derive(Clone, Copy)]
struct HandleRecord {
    instance: InstanceId,
    platform: Platform,
    permission: &'static str,
    grant_revision: u64,
}

#[derive(Clone, Copy)]
struct ListenerRecord {
    instance: InstanceId,
    permission: &'static str,
}

struct InstanceState {
    platform: Platform,
    stopped: bool,
    revision: u64,
    grants: BTreeMap<&'static str, u64>,
}

/// Test-only platform capability registry used to verify that exclusive
/// capabilities are conditionally compiled, explicitly granted, and released
/// with their instance and authorization revision.
pub struct TestPlatformAdapterRegistry {
    methods: Vec<PlatformCapabilitySpec>,
    instances: BTreeMap<u64, InstanceState>,
    handles: BTreeMap<u64, HandleRecord>,
    listeners: BTreeMap<u64, ListenerRecord>,
    next_id: u64,
}

impl Default for TestPlatformAdapterRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl TestPlatformAdapterRegistry {
    pub fn new() -> Self {
        let mut methods = Vec::new();
        if let Some(platform) = target_platform() {
            methods.push(PlatformCapabilitySpec {
                method: DESKTOP_WINDOW_PROBE,
                permission: DESKTOP_WINDOW_PROBE_PERMISSION,
                platform,
            });
        }
        Self {
            methods,
            instances: BTreeMap::new(),
            handles: BTreeMap::new(),
            listeners: BTreeMap::new(),
            next_id: 1,
        }
    }

    pub fn registered_methods(&self, platform: Platform) -> Vec<&'static str> {
        self.methods
            .iter()
            .filter(|spec| spec.platform == platform)
            .map(|spec| spec.method)
            .collect()
    }

    pub fn capability_spec(&self, method: &str) -> Option<PlatformCapabilitySpec> {
        self.methods
            .iter()
            .find(|spec| spec.method == method)
            .copied()
    }

    pub fn start_instance(&mut self, platform: Platform) -> InstanceId {
        let id = self.allocate_id();
        self.instances.insert(
            id,
            InstanceState {
                platform,
                stopped: false,
                revision: 0,
                grants: BTreeMap::new(),
            },
        );
        InstanceId(id)
    }

    pub fn authorize(
        &mut self,
        instance: InstanceId,
        permission: &str,
    ) -> Result<u64, PlatformAdapterError> {
        let platform = self.active_platform(instance)?;
        let Some(spec) = self.permission_spec(platform, permission) else {
            return Err(PlatformAdapterError::UnsupportedPlatform);
        };
        let state = self
            .instances
            .get_mut(&instance.0)
            .ok_or(PlatformAdapterError::UnknownInstance)?;
        state.revision = state.revision.saturating_add(1);
        let revision = state.revision;
        state.grants.insert(spec.permission, revision);
        Ok(revision)
    }

    pub fn revoke(
        &mut self,
        instance: InstanceId,
        permission: &str,
    ) -> Result<(), PlatformAdapterError> {
        let state = self
            .instances
            .get_mut(&instance.0)
            .ok_or(PlatformAdapterError::UnknownInstance)?;
        state.revision = state.revision.saturating_add(1);
        state.grants.retain(|name, _| *name != permission);
        self.handles
            .retain(|_, record| record.instance != instance || record.permission != permission);
        self.listeners
            .retain(|_, record| record.instance != instance || record.permission != permission);
        Ok(())
    }

    pub fn stop_instance(&mut self, instance: InstanceId) -> Result<(), PlatformAdapterError> {
        let state = self
            .instances
            .get_mut(&instance.0)
            .ok_or(PlatformAdapterError::UnknownInstance)?;
        state.stopped = true;
        state.revision = state.revision.saturating_add(1);
        state.grants.clear();
        self.handles.retain(|_, record| record.instance != instance);
        self.listeners
            .retain(|_, record| record.instance != instance);
        Ok(())
    }

    pub fn create_handle(
        &mut self,
        instance: InstanceId,
        method: &str,
    ) -> Result<CapabilityHandle, PlatformAdapterError> {
        let platform = self.active_platform(instance)?;
        let Some(spec) = self.method_spec(platform, method) else {
            return Err(if self.registered_methods(platform).is_empty() {
                PlatformAdapterError::UnsupportedPlatform
            } else {
                PlatformAdapterError::UnregisteredMethod
            });
        };
        let Some(state) = self.instances.get(&instance.0) else {
            return Err(PlatformAdapterError::UnknownInstance);
        };
        let Some(&grant_revision) = state.grants.get(spec.permission) else {
            return Err(PlatformAdapterError::PermissionDenied);
        };
        let id = self.allocate_id();
        self.handles.insert(
            id,
            HandleRecord {
                instance,
                platform,
                permission: spec.permission,
                grant_revision,
            },
        );
        Ok(CapabilityHandle {
            id,
            instance,
            permission: spec.permission,
            grant_revision,
        })
    }

    pub fn subscribe(
        &mut self,
        handle: CapabilityHandle,
    ) -> Result<ListenerId, PlatformAdapterError> {
        let record = self.active_handle(handle)?;
        let id = self.allocate_id();
        self.listeners.insert(
            id,
            ListenerRecord {
                instance: record.instance,
                permission: record.permission,
            },
        );
        Ok(ListenerId(id))
    }

    pub fn unsubscribe(&mut self, listener: ListenerId) -> bool {
        self.listeners.remove(&listener.0).is_some()
    }

    pub fn invoke(
        &self,
        handle: CapabilityHandle,
        selector: &str,
    ) -> Result<String, PlatformAdapterError> {
        let record = self.active_handle(handle)?;
        window_probe(record.platform, selector)
    }

    pub fn active_handles(&self) -> usize {
        self.handles.len()
    }

    pub fn active_listeners(&self) -> usize {
        self.listeners.len()
    }

    fn allocate_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        id
    }

    fn active_platform(&self, instance: InstanceId) -> Result<Platform, PlatformAdapterError> {
        let state = self
            .instances
            .get(&instance.0)
            .ok_or(PlatformAdapterError::UnknownInstance)?;
        if state.stopped {
            return Err(PlatformAdapterError::StaleHandle);
        }
        Ok(state.platform)
    }

    fn method_spec(&self, platform: Platform, method: &str) -> Option<PlatformCapabilitySpec> {
        self.methods
            .iter()
            .find(|spec| spec.platform == platform && spec.method == method)
            .copied()
    }

    fn permission_spec(
        &self,
        platform: Platform,
        permission: &str,
    ) -> Option<PlatformCapabilitySpec> {
        self.methods
            .iter()
            .find(|spec| spec.platform == platform && spec.permission == permission)
            .copied()
    }

    fn active_handle(
        &self,
        handle: CapabilityHandle,
    ) -> Result<HandleRecord, PlatformAdapterError> {
        let record = self
            .handles
            .get(&handle.id)
            .filter(|record| {
                record.instance == handle.instance
                    && record.permission == handle.permission
                    && record.grant_revision == handle.grant_revision
            })
            .copied()
            .ok_or(PlatformAdapterError::StaleHandle)?;
        let state = self
            .instances
            .get(&record.instance.0)
            .ok_or(PlatformAdapterError::StaleHandle)?;
        if state.stopped || state.grants.get(record.permission) != Some(&record.grant_revision) {
            return Err(PlatformAdapterError::StaleHandle);
        }
        Ok(record)
    }
}

#[cfg(target_os = "macos")]
pub const fn target_platform() -> Option<Platform> {
    Some(Platform::Macos)
}

#[cfg(target_os = "windows")]
pub const fn target_platform() -> Option<Platform> {
    Some(Platform::Windows)
}

#[cfg(target_os = "linux")]
pub const fn target_platform() -> Option<Platform> {
    Some(Platform::Linux)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub const fn target_platform() -> Option<Platform> {
    None
}

#[cfg(target_os = "macos")]
fn window_probe(platform: Platform, selector: &str) -> Result<String, PlatformAdapterError> {
    if platform != Platform::Macos {
        return Err(PlatformAdapterError::UnsupportedPlatform);
    }
    Ok(format!("macos-window:{selector}"))
}

#[cfg(target_os = "windows")]
fn window_probe(platform: Platform, selector: &str) -> Result<String, PlatformAdapterError> {
    if platform != Platform::Windows {
        return Err(PlatformAdapterError::UnsupportedPlatform);
    }
    Ok(format!("windows-window:{selector}"))
}

#[cfg(target_os = "linux")]
fn window_probe(platform: Platform, selector: &str) -> Result<String, PlatformAdapterError> {
    if platform != Platform::Linux {
        return Err(PlatformAdapterError::UnsupportedPlatform);
    }
    Ok(format!("linux-window:{selector}"))
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn window_probe(_platform: Platform, _selector: &str) -> Result<String, PlatformAdapterError> {
    Err(PlatformAdapterError::UnsupportedPlatform)
}

#[cfg(test)]
mod tests {
    use super::target_platform;
    use crate::infrastructure::plugins::executable_package::{DesktopRelease, ExecutableManifest};
    use crate::infrastructure::plugins::{
        DESKTOP_WINDOW_PROBE, DESKTOP_WINDOW_PROBE_PERMISSION, Platform, PlatformAdapterError,
        PlatformCapabilitySpec, TestPlatformAdapterRegistry, known_permission,
    };
    use semver::Version;
    use serde_json::{Value, json};

    fn desktop_release(
        version: &str,
        min_app_version: &str,
        platforms: Value,
        permissions: Value,
    ) -> DesktopRelease {
        serde_json::from_value(json!({
            "format": "bmplugin/1",
            "hostApiVersion": 2,
            "version": version,
            "minAppVersion": min_app_version,
            "platforms": platforms,
            "permissions": permissions,
            "changelog": ["compatibility sample"],
            "sha256": "a".repeat(64),
            "size": 100,
        }))
        .unwrap()
    }

    fn executable_manifest(version: &str, permissions: Value) -> ExecutableManifest {
        serde_json::from_value(json!({
            "format": "bmplugin/1",
            "id": "fixture.platform-probe",
            "version": version,
            "hostApiVersion": 2,
            "minAppVersion": "0.6.0",
            "platforms": ["macos", "windows", "linux", "ios", "android", "car", "harmony"],
            "entry": null,
            "permissions": permissions,
        }))
        .unwrap()
    }

    fn select_compatible<'a>(
        releases: &'a [DesktopRelease],
        platform: Platform,
        app_version: &Version,
    ) -> Option<&'a DesktopRelease> {
        releases
            .iter()
            .filter(|release| release.compatible(platform, app_version, None))
            .max_by(|left, right| left.version.cmp(&right.version))
    }

    #[test]
    fn target_platform_registers_requires_grant_and_revokes_handles_and_listeners() {
        let Some(target) = target_platform() else {
            return;
        };
        let mut registry = TestPlatformAdapterRegistry::new();
        assert_eq!(
            registry.registered_methods(target),
            vec![DESKTOP_WINDOW_PROBE]
        );
        assert_eq!(
            registry.capability_spec(DESKTOP_WINDOW_PROBE),
            Some(PlatformCapabilitySpec {
                method: DESKTOP_WINDOW_PROBE,
                permission: DESKTOP_WINDOW_PROBE_PERMISSION,
                platform: target,
            })
        );

        let instance = registry.start_instance(target);
        assert_eq!(
            registry.create_handle(instance, DESKTOP_WINDOW_PROBE),
            Err(PlatformAdapterError::PermissionDenied)
        );
        assert_eq!(
            registry.create_handle(instance, "desktop.unknown_probe"),
            Err(PlatformAdapterError::UnregisteredMethod)
        );
        let revision = registry
            .authorize(instance, DESKTOP_WINDOW_PROBE_PERMISSION)
            .unwrap();
        let handle = registry
            .create_handle(instance, DESKTOP_WINDOW_PROBE)
            .unwrap();
        assert!(handle.id() > 0);
        assert_eq!(handle.instance(), instance);
        assert_eq!(handle.permission(), DESKTOP_WINDOW_PROBE_PERMISSION);
        assert_eq!(handle.grant_revision(), revision);
        assert_eq!(registry.active_handles(), 1);
        assert!(
            registry
                .invoke(handle, "title")
                .unwrap()
                .ends_with(":title")
        );

        let listener = registry.subscribe(handle).unwrap();
        assert_eq!(registry.active_listeners(), 1);
        assert!(registry.unsubscribe(listener));
        assert_eq!(registry.active_listeners(), 0);
        let _listener = registry.subscribe(handle).unwrap();
        let _second_listener = registry.subscribe(handle).unwrap();
        assert_eq!(registry.active_listeners(), 2);

        registry
            .revoke(instance, DESKTOP_WINDOW_PROBE_PERMISSION)
            .unwrap();
        assert_eq!(registry.active_handles(), 0);
        assert_eq!(registry.active_listeners(), 0);
        assert_eq!(
            registry.invoke(handle, "title"),
            Err(PlatformAdapterError::StaleHandle)
        );
        assert_eq!(
            registry.subscribe(handle),
            Err(PlatformAdapterError::StaleHandle)
        );
        assert_eq!(
            registry.create_handle(instance, DESKTOP_WINDOW_PROBE),
            Err(PlatformAdapterError::PermissionDenied)
        );

        let new_revision = registry
            .authorize(instance, DESKTOP_WINDOW_PROBE_PERMISSION)
            .unwrap();
        assert!(new_revision > revision);
        assert_eq!(
            registry.invoke(handle, "title"),
            Err(PlatformAdapterError::StaleHandle),
            "a handle from an older grant revision must stay stale after re-granting"
        );
        let renewed = registry
            .create_handle(instance, DESKTOP_WINDOW_PROBE)
            .unwrap();
        assert_eq!(renewed.grant_revision(), new_revision);
        assert_eq!(registry.active_handles(), 1);
        let listener = registry.subscribe(renewed).unwrap();
        assert_eq!(registry.active_listeners(), 1);

        registry.stop_instance(instance).unwrap();
        assert_eq!(registry.active_handles(), 0);
        assert_eq!(registry.active_listeners(), 0);
        assert_eq!(
            registry.invoke(renewed, "title"),
            Err(PlatformAdapterError::StaleHandle)
        );
        assert_eq!(
            registry.create_handle(instance, DESKTOP_WINDOW_PROBE),
            Err(PlatformAdapterError::StaleHandle)
        );
        assert!(!registry.unsubscribe(listener));
    }

    #[test]
    fn other_platforms_register_no_methods_and_keep_portable_capabilities() {
        let mut registry = TestPlatformAdapterRegistry::new();
        let target = target_platform();
        let platforms = [
            Platform::Macos,
            Platform::Windows,
            Platform::Linux,
            Platform::Ios,
            Platform::Android,
            Platform::Car,
            Platform::Harmony,
        ];
        for platform in platforms {
            if Some(platform) == target {
                continue;
            }
            assert!(
                registry.registered_methods(platform).is_empty(),
                "{platform:?} must not register desktop-only methods"
            );
        }

        let android = registry.start_instance(Platform::Android);
        assert_eq!(
            registry.create_handle(android, DESKTOP_WINDOW_PROBE),
            Err(PlatformAdapterError::UnsupportedPlatform)
        );
        assert_eq!(
            registry.authorize(android, DESKTOP_WINDOW_PROBE_PERMISSION),
            Err(PlatformAdapterError::UnsupportedPlatform)
        );
        assert_eq!(registry.active_handles(), 0);

        let version = Version::new(0, 6, 2);
        let optional = desktop_release(
            "1.1.0",
            "0.6.0",
            json!(["android"]),
            json!([
                {"name": "files.read"},
                {"name": "files.write", "required": false}
            ]),
        );
        assert!(optional.valid());
        assert!(optional.compatible(Platform::Android, &version, None));
        let manifest = executable_manifest(
            "1.1.0",
            json!([
                {"name": "files.read"},
                {"name": "files.write", "required": false}
            ]),
        );
        assert!(manifest.permissions == optional.permission_requests().unwrap());
        assert!(
            manifest
                .permissions
                .iter()
                .any(|permission| permission.name == "files.write" && !permission.required)
        );
    }

    #[test]
    fn required_capabilities_select_older_compatible_release_or_reject_install() {
        let version = Version::new(0, 6, 2);
        let platform = Platform::Harmony;
        let capable = desktop_release(
            "2.0.0",
            "0.6.0",
            json!(["harmony"]),
            json!([{"name": "notifications.send", "required": true}]),
        );
        let legacy = desktop_release(
            "1.0.0",
            "0.6.0",
            json!(["harmony"]),
            json!([{"name": "files.read"}]),
        );
        assert!(capable.valid());
        assert!(legacy.valid());
        assert!(!capable.compatible(platform, &version, None));
        assert!(legacy.compatible(platform, &version, None));

        let releases = [capable.clone(), legacy.clone()];
        let fallback = select_compatible(&releases, platform, &version);
        assert_eq!(
            fallback.map(|release| release.version.clone()),
            Some(Version::new(1, 0, 0))
        );
        assert!(
            select_compatible(std::slice::from_ref(&capable), platform, &version).is_none(),
            "without a compatible release the installer must reject the directory selection"
        );

        let optional = desktop_release(
            "2.0.0",
            "0.6.0",
            json!(["harmony"]),
            json!([{"name": "notifications.send", "required": false}]),
        );
        assert!(optional.valid());
        assert!(optional.compatible(platform, &version, None));
        assert_eq!(
            select_compatible(&[optional, legacy], platform, &version)
                .map(|release| release.version.clone()),
            Some(Version::new(2, 0, 0))
        );
    }

    #[test]
    fn old_clients_reject_packages_with_unrecognized_permissions_without_crashing() {
        let version = Version::new(0, 6, 2);
        let platform = target_platform().unwrap_or(Platform::Macos);
        assert!(!known_permission("future.unknown"));
        let release = desktop_release(
            "3.0.0",
            "0.6.0",
            json!([
                "macos", "windows", "linux", "ios", "android", "car", "harmony"
            ]),
            json!([{"name": "future.unknown", "required": true}]),
        );
        assert!(release.valid());
        for candidate in [
            Platform::Macos,
            Platform::Windows,
            Platform::Linux,
            Platform::Ios,
            Platform::Android,
            Platform::Car,
            Platform::Harmony,
        ] {
            assert!(
                !release.compatible(candidate, &version, None),
                "unrecognized required permission must not pass on {candidate:?}"
            );
        }
        assert!(select_compatible(std::slice::from_ref(&release), platform, &version).is_none());
        let manifest = executable_manifest(
            "3.0.0",
            json!([{"name": "future.unknown", "required": true}]),
        );
        assert!(manifest.permissions == release.permission_requests().unwrap());
        assert!(
            manifest
                .permissions
                .iter()
                .all(|permission| !permission.supported(platform))
        );
    }
}
