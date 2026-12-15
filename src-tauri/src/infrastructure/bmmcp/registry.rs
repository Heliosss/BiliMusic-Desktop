//! Host tool registry (MCP-02a).
//!
//! Exactly one registry holds built-in `bm.*` tools and plugin
//! `<pluginId>.<tool>` tools; `tools/list` reads it directly, so the list
//! reflects registrations and removals immediately (D-02).
//!
//! Registration validates, in order: the owner and name shape (plugin tools
//! are prefixed by their plugin id and may not use the reserved `bm.` prefix),
//! the descriptor (non-empty description, object schemas without remote
//! `$ref`), the required permissions (known names, and for plugins a subset of
//! what the plugin was granted) and finally conflicts. Duplicate names are
//! rejected with `tool_conflict`; nothing overwrites silently (Q-05 ①).
//!
//! Listing takes a visibility predicate and paginates by tool name. Ordering
//! is stable while the registry changes between requests: the cursor is the
//! last returned name, so removed tools never shift later pages.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::watch;

use crate::infrastructure::plugins;

/// Reserved namespace for host built-in tools; plugins may not register here.
pub(crate) const BUILTIN_PREFIX: &str = "bm.";

/// Upper bound for one `tools/list` page.
pub(crate) const MAX_PAGE_SIZE: usize = 100;

/// Tool side effects, as declared by the owner (D-22).
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolRisk {
    Read,
    Write,
    Destructive,
    External,
}

/// When the host asks the user before a call (D-22).
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ToolConfirm {
    Never,
    Always,
    Risk,
}

/// The eight-field tool descriptor plugins register at runtime (D-22).
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolDescriptor {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub description: String,
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    pub risk: ToolRisk,
    pub confirm: ToolConfirm,
    #[serde(default)]
    pub required_permissions: Vec<String>,
}

/// Who registered a tool. Ownership is stored, never inferred from the name,
/// so plugin ids that contain dots stay unambiguous (D-22).
///
/// Plugin ownership carries the instance generation that registered the tool:
/// a request that arrives after that instance stopped can neither add a tool
/// nor remove the tool of the generation that replaced it (MCP-03).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum ToolOwner {
    Builtin,
    Plugin { id: String, instance: String },
}

impl ToolOwner {
    pub(crate) fn plugin(id: &str, instance: &str) -> Self {
        Self::Plugin {
            id: id.to_owned(),
            instance: instance.to_owned(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RegisteredTool {
    owner: ToolOwner,
    descriptor: Arc<ToolDescriptor>,
}

impl RegisteredTool {
    // Each registration owns a fresh descriptor allocation. Only snapshots
    // of that registration share it, even if a replacement has identical fields.
    pub(crate) fn same_registration(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.descriptor, &other.descriptor)
    }

    pub(crate) fn owner(&self) -> &ToolOwner {
        &self.owner
    }

    pub(crate) fn descriptor(&self) -> &ToolDescriptor {
        &self.descriptor
    }

    pub(crate) fn name(&self) -> &str {
        &self.descriptor.name
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum ToolRegistryError {
    #[error("plugin id {plugin_id:?} is not a valid plugin id")]
    InvalidOwner { plugin_id: String },
    #[error("tool name {name:?} does not match its owner")]
    InvalidName { name: String },
    #[error("tool name {name:?} uses the reserved {BUILTIN_PREFIX} prefix")]
    ReservedPrefix { name: String },
    #[error("tool name {name:?} is already registered")]
    Conflict { name: String },
    #[error("tool {name:?} was registered by a plugin instance that already stopped")]
    Stale { name: String },
    #[error("tool {name:?} requires unknown permission {permission:?}")]
    UnknownPermission { name: String, permission: String },
    #[error(
        "tool {name:?} requires permission {permission:?} that the plugin has not been granted"
    )]
    PermissionNotGranted { name: String, permission: String },
    #[error("tool {name:?} has an invalid descriptor: {reason}")]
    InvalidDescriptor { name: String, reason: &'static str },
}

impl ToolRegistryError {
    /// Contract error code the registration bridge (MCP-03) reports.
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Conflict { .. } => "tool_conflict",
            Self::PermissionNotGranted { .. } => "permission_denied",
            Self::Stale { .. } => "cancelled",
            Self::InvalidOwner { .. }
            | Self::InvalidName { .. }
            | Self::ReservedPrefix { .. }
            | Self::UnknownPermission { .. }
            | Self::InvalidDescriptor { .. } => "invalid_argument",
        }
    }
}

/// One page of `tools/list`. `next` is the cursor for the following page and
/// is only set when at least one more visible tool exists.
#[derive(Debug)]
pub(crate) struct ToolPage {
    pub tools: Vec<RegisteredTool>,
    pub next: Option<String>,
}

/// The single host tool registry. Cheap to share: `Arc<ToolRegistry>`.
#[derive(Debug)]
pub(crate) struct ToolRegistry {
    tools: RwLock<BTreeMap<String, RegisteredTool>>,
    revision: AtomicU64,
    changes: watch::Sender<u64>,
}

impl Default for ToolRegistry {
    fn default() -> Self {
        Self {
            tools: RwLock::default(),
            revision: AtomicU64::new(0),
            changes: watch::channel(0).0,
        }
    }
}

impl ToolRegistry {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Registers a host built-in tool; built-ins may use `bm.*` and are not
    /// limited by a plugin grant.
    pub(crate) fn register_builtin(
        &self,
        descriptor: ToolDescriptor,
    ) -> Result<(), ToolRegistryError> {
        self.register(ToolOwner::Builtin, None, descriptor, || true)
    }

    /// Registers a plugin tool for the instance generation that asked for it.
    /// `granted` is the plugin's current permission set; `requiredPermissions`
    /// must be a subset of it. `is_current` reports whether that instance is
    /// still active and is checked under the registry lock, so a late
    /// registration is refused instead of outliving its instance: a stop
    /// clears activity before it releases the instance's tools.
    pub(crate) fn register_plugin(
        &self,
        plugin_id: &str,
        instance: &str,
        granted: &[String],
        descriptor: ToolDescriptor,
        is_current: impl Fn() -> bool,
    ) -> Result<(), ToolRegistryError> {
        self.register(
            ToolOwner::plugin(plugin_id, instance),
            Some(granted),
            descriptor,
            is_current,
        )
    }

    fn register(
        &self,
        owner: ToolOwner,
        granted: Option<&[String]>,
        descriptor: ToolDescriptor,
        is_current: impl Fn() -> bool,
    ) -> Result<(), ToolRegistryError> {
        validate_owner_and_name(&owner, &descriptor.name)?;
        validate_descriptor(&descriptor)?;
        let granted = granted.unwrap_or_default();
        for permission in &descriptor.required_permissions {
            if !plugins::known_permission(permission) {
                return Err(ToolRegistryError::UnknownPermission {
                    name: descriptor.name.clone(),
                    permission: permission.clone(),
                });
            }
            if matches!(owner, ToolOwner::Plugin { .. })
                && !granted.iter().any(|item| item == permission)
            {
                return Err(ToolRegistryError::PermissionNotGranted {
                    name: descriptor.name.clone(),
                    permission: permission.clone(),
                });
            }
        }

        let mut tools = self
            .tools
            .write()
            .unwrap_or_else(|error| error.into_inner());
        // Checked while holding the write lock: the stop path clears activity
        // before it takes the same lock to release the instance's tools, so a
        // registration either lands before that release and is removed with it
        // or observes the stopped instance and is refused.
        if !is_current() {
            return Err(ToolRegistryError::Stale {
                name: descriptor.name,
            });
        }
        if tools.contains_key(&descriptor.name) {
            return Err(ToolRegistryError::Conflict {
                name: descriptor.name,
            });
        }
        let name = descriptor.name.clone();
        tools.insert(
            name,
            RegisteredTool {
                owner,
                descriptor: Arc::new(descriptor),
            },
        );
        self.bump();
        Ok(())
    }

    /// Removes one tool if `owner` still holds it. Idempotent: disposing a
    /// registration twice returns `false` the second time.
    pub(crate) fn unregister(&self, owner: &ToolOwner, name: &str) -> bool {
        let mut tools = self
            .tools
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let held = tools.get(name).is_some_and(|tool| &tool.owner == owner);
        if held {
            tools.remove(name);
            self.bump();
        }
        held
    }

    /// Removes every tool one plugin instance registered (disable, uninstall,
    /// update, permission revocation or account switch) and returns how many
    /// were removed. A replacement instance keeps its own tools.
    pub(crate) fn unregister_instance(&self, plugin_id: &str, instance: &str) -> usize {
        self.retain(|owner| {
            !matches!(owner, ToolOwner::Plugin { id, instance: current } if id == plugin_id && current == instance)
        })
    }

    /// Removes every tool of a plugin regardless of generation; called before
    /// a fresh instance starts so a crashed generation cannot leave any behind.
    pub(crate) fn unregister_plugin(&self, plugin_id: &str) -> usize {
        self.retain(|owner| !matches!(owner, ToolOwner::Plugin { id, .. } if id == plugin_id))
    }

    fn retain(&self, keep: impl Fn(&ToolOwner) -> bool) -> usize {
        let mut tools = self
            .tools
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let before = tools.len();
        tools.retain(|_, tool| keep(&tool.owner));
        let removed = before - tools.len();
        if removed > 0 {
            self.bump();
        }
        removed
    }

    pub(crate) fn get(&self, name: &str) -> Option<RegisteredTool> {
        self.tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .get(name)
            .cloned()
    }

    /// Lists visible tools in name order. `visible` decides what the caller
    /// may see (plugin enabled, platform match, client permissions); it runs
    /// before pagination so pages never contain hidden entries.
    pub(crate) fn list(
        &self,
        visible: impl Fn(&RegisteredTool) -> bool,
        after: Option<&str>,
        limit: usize,
    ) -> ToolPage {
        let limit = limit.clamp(1, MAX_PAGE_SIZE);
        let tools = self.tools.read().unwrap_or_else(|error| error.into_inner());
        let mut selected = Vec::new();
        let mut next = None;
        for (name, tool) in tools.iter() {
            if after.is_some_and(|after| name.as_str() <= after) || !visible(tool) {
                continue;
            }
            if selected.len() == limit {
                next = selected
                    .last()
                    .map(|tool: &RegisteredTool| tool.name().to_owned());
                break;
            }
            selected.push(tool.clone());
        }
        ToolPage {
            tools: selected,
            next,
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .len()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Increments on every effective change; the transport uses it to emit
    /// `list_changed` only when the visible set may have moved.
    pub(crate) fn revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }

    /// Notifies on every effective change. The transport keeps one receiver
    /// and broadcasts `notifications/tools/list_changed` when it wakes, so
    /// sessions never miss a registration or a lifecycle removal (MCP-02b).
    pub(crate) fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn bump(&self) {
        let revision = self.revision.fetch_add(1, Ordering::Relaxed) + 1;
        let _ = self.changes.send(revision);
    }
}

fn validate_owner_and_name(owner: &ToolOwner, name: &str) -> Result<(), ToolRegistryError> {
    match owner {
        ToolOwner::Builtin => {
            let segment = name.strip_prefix(BUILTIN_PREFIX).ok_or_else(|| {
                ToolRegistryError::InvalidName {
                    name: name.to_owned(),
                }
            })?;
            if !valid_tool_segment(segment) {
                return Err(ToolRegistryError::InvalidName {
                    name: name.to_owned(),
                });
            }
        }
        ToolOwner::Plugin {
            id: plugin_id,
            instance: _,
        } => {
            if !plugins::valid_plugin_id(plugin_id) {
                return Err(ToolRegistryError::InvalidOwner {
                    plugin_id: plugin_id.clone(),
                });
            }
            if name.starts_with(BUILTIN_PREFIX) {
                return Err(ToolRegistryError::ReservedPrefix {
                    name: name.to_owned(),
                });
            }
            let segment = name
                .strip_prefix(plugin_id)
                .and_then(|rest| rest.strip_prefix('.'))
                .ok_or_else(|| ToolRegistryError::InvalidName {
                    name: name.to_owned(),
                })?;
            if !valid_tool_segment(segment) {
                return Err(ToolRegistryError::InvalidName {
                    name: name.to_owned(),
                });
            }
        }
    }
    Ok(())
}

/// The `<tool>` segment rules stay provisional until Q-05 closes; keep them
/// narrow and case-sensitive so widening later cannot break existing names.
fn valid_tool_segment(segment: &str) -> bool {
    (1..=48).contains(&segment.len())
        && segment
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && segment.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
        })
}

fn validate_descriptor(descriptor: &ToolDescriptor) -> Result<(), ToolRegistryError> {
    if descriptor.description.trim().is_empty() {
        return Err(ToolRegistryError::InvalidDescriptor {
            name: descriptor.name.clone(),
            reason: "description is empty",
        });
    }
    validate_schema(&descriptor.name, &descriptor.input_schema, "inputSchema")?;
    if let Some(output) = &descriptor.output_schema {
        validate_schema(&descriptor.name, output, "outputSchema")?;
    }
    Ok(())
}

fn validate_schema(
    name: &str,
    schema: &Value,
    field: &'static str,
) -> Result<(), ToolRegistryError> {
    let reason = if !schema.is_object() {
        match field {
            "inputSchema" => "inputSchema must be a JSON object",
            _ => "outputSchema must be a JSON object",
        }
    } else if has_remote_ref(schema) {
        "remote $ref is not allowed"
    } else {
        return Ok(());
    };
    Err(ToolRegistryError::InvalidDescriptor {
        name: name.to_owned(),
        reason,
    })
}

fn has_remote_ref(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(key, value)| {
            (key == "$ref"
                && value.as_str().is_some_and(|reference| {
                    reference.starts_with("http://") || reference.starts_with("https://")
                }))
                || has_remote_ref(value)
        }),
        Value::Array(items) => items.iter().any(has_remote_ref),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

    fn names(page: &ToolPage) -> Vec<&str> {
        page.tools.iter().map(RegisteredTool::name).collect()
    }

    #[test]
    fn builtin_and_plugin_tools_share_one_registry() {
        let registry = ToolRegistry::new();
        registry
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();

        let page = registry.list(|_| true, None, MAX_PAGE_SIZE);
        assert_eq!(names(&page), ["bm.tool_search", "sunsy30.know.search"]);
        assert_eq!(page.next, None);
        assert_eq!(registry.len(), 2);
        assert!(!registry.is_empty());
        let tool = registry.get("sunsy30.know.search").unwrap();
        assert_eq!(tool.owner(), &ToolOwner::plugin("sunsy30.know", "one"));
        assert_eq!(tool.descriptor().description, "测试工具");
    }

    #[test]
    fn plugin_names_must_be_prefixed_by_their_owner() {
        let registry = ToolRegistry::new();
        let error = registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.other.search"),
                || true,
            )
            .unwrap_err();
        assert_eq!(error.code(), "invalid_argument");
        assert!(matches!(error, ToolRegistryError::InvalidName { .. }));

        let error = registry
            .register_plugin("sunsy30.know", "one", &[], descriptor("search"), || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidName { .. }));

        let error = registry
            .register_plugin(
                "not a plugin id",
                "one",
                &[],
                descriptor("not a plugin id.search"),
                || true,
            )
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidOwner { .. }));
    }

    #[test]
    fn reserved_prefix_and_builtin_shape_are_enforced() {
        let registry = ToolRegistry::new();
        let error = registry
            .register_plugin("bm.know", "one", &[], descriptor("bm.know.search"), || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::ReservedPrefix { .. }));

        let error = registry
            .register_builtin(descriptor("know.search"))
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidName { .. }));
    }

    #[test]
    fn duplicate_names_are_rejected_with_tool_conflict() {
        let registry = ToolRegistry::new();
        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        let error = registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap_err();
        assert_eq!(error.code(), "tool_conflict");
        assert!(matches!(error, ToolRegistryError::Conflict { .. }));

        let error = registry
            .register_builtin(descriptor("bm.tool_search"))
            .and_then(|_| registry.register_builtin(descriptor("bm.tool_search")))
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::Conflict { .. }));
    }

    #[test]
    fn plugin_permissions_must_be_known_and_granted() {
        let registry = ToolRegistry::new();
        let mut tool = descriptor("sunsy30.know.search");
        tool.required_permissions = vec!["library.read".to_owned()];

        let error = registry
            .register_plugin("sunsy30.know", "one", &[], tool.clone(), || true)
            .unwrap_err();
        assert_eq!(error.code(), "permission_denied");
        assert!(matches!(
            error,
            ToolRegistryError::PermissionNotGranted { .. }
        ));

        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                tool.clone(),
                || true,
            )
            .unwrap();

        let mut unknown = descriptor("sunsy30.know.other");
        unknown.required_permissions = vec!["not.a.permission".to_owned()];
        let error = registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &["not.a.permission".to_owned()],
                unknown,
                || true,
            )
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::UnknownPermission { .. }));
    }

    #[test]
    fn builtin_tools_are_not_limited_by_plugin_grants() {
        let registry = ToolRegistry::new();
        let mut tool = descriptor("bm.tool_search");
        tool.required_permissions = vec!["library.read".to_owned()];
        registry.register_builtin(tool).unwrap();
    }

    #[test]
    fn schemas_must_be_objects_without_remote_refs() {
        let registry = ToolRegistry::new();

        let mut tool = descriptor("sunsy30.know.search");
        tool.input_schema = json!("not an object");
        let error = registry
            .register_plugin("sunsy30.know", "one", &[], tool, || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidDescriptor { .. }));

        let mut tool = descriptor("sunsy30.know.search");
        tool.input_schema = json!({"$ref": "https://example.com/schema.json"});
        let error = registry
            .register_plugin("sunsy30.know", "one", &[], tool, || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidDescriptor { .. }));

        let mut tool = descriptor("sunsy30.know.search");
        tool.output_schema =
            Some(json!({"properties": {"item": {"$ref": "http://example.com/x"}}}));
        let error = registry
            .register_plugin("sunsy30.know", "one", &[], tool, || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidDescriptor { .. }));

        let mut tool = descriptor("sunsy30.know.search");
        tool.description = "   ".to_owned();
        let error = registry
            .register_plugin("sunsy30.know", "one", &[], tool, || true)
            .unwrap_err();
        assert!(matches!(error, ToolRegistryError::InvalidDescriptor { .. }));
    }

    #[test]
    fn listing_paginates_by_name_without_shifting_hidden_tools() {
        let registry = ToolRegistry::new();
        for name in ["alpha", "bravo", "charlie", "delta", "echo"] {
            registry
                .register_plugin(
                    "sunsy30.know",
                    "one",
                    &[],
                    descriptor(&format!("sunsy30.know.{name}")),
                    || true,
                )
                .unwrap();
        }
        registry
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();

        let first = registry.list(|tool| tool.name().starts_with("sunsy30."), None, 2);
        assert_eq!(names(&first), ["sunsy30.know.alpha", "sunsy30.know.bravo"]);
        let cursor = first.next.clone().unwrap();
        assert_eq!(cursor, "sunsy30.know.bravo");

        // Hiding an earlier tool between requests must not shift the cursor.
        assert!(registry.unregister(
            &ToolOwner::plugin("sunsy30.know", "one"),
            "sunsy30.know.alpha"
        ));
        let second = registry.list(|tool| tool.name().starts_with("sunsy30."), Some(&cursor), 2);
        assert_eq!(
            names(&second),
            ["sunsy30.know.charlie", "sunsy30.know.delta"]
        );

        let third = registry.list(
            |tool| tool.name().starts_with("sunsy30."),
            second.next.as_deref(),
            2,
        );
        assert_eq!(names(&third), ["sunsy30.know.echo"]);
        assert_eq!(third.next, None);
    }

    #[test]
    fn listing_clamps_page_size() {
        let registry = ToolRegistry::new();
        registry.register_builtin(descriptor("bm.one")).unwrap();
        registry.register_builtin(descriptor("bm.two")).unwrap();

        let page = registry.list(|_| true, None, 0);
        assert_eq!(names(&page), ["bm.one"]);
        assert_eq!(page.next.as_deref(), Some("bm.one"));

        let page = registry.list(|_| true, None, MAX_PAGE_SIZE + 1);
        assert_eq!(names(&page), ["bm.one", "bm.two"]);
    }

    #[test]
    fn disposal_is_idempotent_and_owner_scoped() {
        let registry = ToolRegistry::new();
        let owner = ToolOwner::plugin("sunsy30.know", "one");
        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.read"),
                || true,
            )
            .unwrap();
        registry
            .register_builtin(descriptor("bm.tool_search"))
            .unwrap();
        let revision = registry.revision();

        assert!(registry.unregister(&owner, "sunsy30.know.search"));
        assert!(!registry.unregister(&owner, "sunsy30.know.search"));
        assert_eq!(registry.revision(), revision + 1);

        // Another owner cannot dispose the tool.
        assert!(!registry.unregister(
            &ToolOwner::plugin("sunsy30.other", "one"),
            "sunsy30.know.read"
        ));
        assert_eq!(registry.unregister_instance("sunsy30.know", "one"), 1);
        assert_eq!(registry.unregister_instance("sunsy30.know", "one"), 0);
        assert_eq!(registry.revision(), revision + 2);
        assert_eq!(registry.len(), 1);
    }

    #[test]
    fn changes_notify_only_on_effective_mutations() {
        let registry = ToolRegistry::new();
        let mut changes = registry.changes();
        assert!(!changes.has_changed().unwrap());

        registry
            .register_plugin(
                "sunsy30.know",
                "one",
                &[],
                descriptor("sunsy30.know.search"),
                || true,
            )
            .unwrap();
        assert!(changes.has_changed().unwrap());
        assert_eq!(*changes.borrow_and_update(), registry.revision());

        // A rejected registration leaves the revision be, so sessions are not
        // woken for nothing.
        assert!(
            registry
                .register_plugin(
                    "sunsy30.know",
                    "one",
                    &[],
                    descriptor("sunsy30.know.search"),
                    || true
                )
                .is_err()
        );
        changes.borrow_and_update();
        assert!(!changes.has_changed().unwrap());

        registry.unregister_instance("sunsy30.know", "one");
        assert!(changes.has_changed().unwrap());
    }

    #[test]
    fn descriptor_serializes_with_the_contract_shape() {
        let mut tool = descriptor("sunsy30.know.search");
        tool.title = Some("搜索".to_owned());
        tool.risk = ToolRisk::Destructive;
        tool.confirm = ToolConfirm::Always;
        tool.required_permissions = vec!["library.read".to_owned()];
        let value = serde_json::to_value(&tool).unwrap();
        assert_eq!(value["inputSchema"], json!({"type": "object"}));
        assert_eq!(value["requiredPermissions"], json!(["library.read"]));
        assert_eq!(value["risk"], "destructive");
        assert_eq!(value["confirm"], "always");
        assert_eq!(value["title"], "搜索");
    }
}
