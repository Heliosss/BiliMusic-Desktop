//! Host-side registration bridge for plugin MCP tools (MCP-03).
//!
//! Plugins call `sdk.mcp.registerTool`; the SDK validates the descriptor shape,
//! then this command resolves the pending call to its running instance and
//! registers into the one host tool registry (MCP-02). The bridge re-checks
//! the instance grant, so a descriptor cannot borrow a permission the plugin
//! does not hold, and removals are scoped to the caller's own tools.

use super::plugin_platform::{PluginHost, main_window};
use crate::{
    infrastructure::bmmcp::registry::{ToolDescriptor, ToolOwner, ToolRegistry, ToolRegistryError},
    plugin_runtime::PluginFailure,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{Manager, WebviewWindow};

/// The runtime registration methods the SDK can invoke.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ToolOperation {
    Register { descriptor: ToolDescriptor },
    Unregister { name: String },
}

impl ToolOperation {
    fn method(&self) -> &'static str {
        match self {
            Self::Register { .. } => "mcp.registerTool",
            Self::Unregister { .. } => "mcp.unregisterTool",
        }
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_tool(
    window: WebviewWindow,
    request: String,
    operation: ToolOperation,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<PluginHost>();
    let owner = host.pending_owner(&request, operation.method())?;
    let granted: Vec<String> = owner
        .grants()
        .iter()
        .map(|grant| grant.name.clone())
        .collect();
    if !granted.iter().any(|name| name == "mcp.serve") {
        return Err(PluginFailure::new(
            "permission_denied",
            "插件没有 mcp.serve 授权，不能注册工具",
        ));
    }
    // Registration and removal are bound to the instance that issued the
    // request, not just its plugin id: a request that arrives after that
    // instance stopped cannot leave a stale tool behind or remove one the
    // replacement instance registered with the same name.
    apply(
        &host.tools(),
        &owner.id,
        &owner.instance,
        || owner.is_active(),
        &granted,
        operation,
    )
}

/// Applies one registration operation for one instance generation. Split from
/// the command so the permission and ownership rules are unit-tested without a
/// window.
fn apply(
    tools: &ToolRegistry,
    plugin_id: &str,
    instance: &str,
    is_current: impl Fn() -> bool,
    granted: &[String],
    operation: ToolOperation,
) -> Result<Value, PluginFailure> {
    match operation {
        ToolOperation::Register { descriptor } => {
            let name = descriptor.name.clone();
            tools
                .register_plugin(plugin_id, instance, granted, descriptor, is_current)
                .map_err(failure)?;
            Ok(json!({ "name": name }))
        }
        ToolOperation::Unregister { name } => {
            // Idempotent: disposing a registration twice is not an error, and
            // only the instance that registered a tool can remove it.
            tools.unregister(&ToolOwner::plugin(plugin_id, instance), &name);
            Ok(Value::Null)
        }
    }
}

fn failure(error: ToolRegistryError) -> PluginFailure {
    PluginFailure::new(error.code(), error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::registry::{ToolConfirm, ToolRisk};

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

    fn register(tools: &ToolRegistry, instance: &str) -> Result<Value, PluginFailure> {
        apply(
            tools,
            "sunsy30.know",
            instance,
            || true,
            &["mcp.serve".to_owned()],
            ToolOperation::Register {
                descriptor: descriptor("sunsy30.know.search"),
            },
        )
    }

    fn unregister(
        tools: &ToolRegistry,
        plugin: &str,
        instance: &str,
    ) -> Result<Value, PluginFailure> {
        apply(
            tools,
            plugin,
            instance,
            || true,
            &["mcp.serve".to_owned()],
            ToolOperation::Unregister {
                name: "sunsy30.know.search".to_owned(),
            },
        )
    }

    #[test]
    fn registration_is_scoped_to_the_caller_and_idempotent_to_dispose() {
        let tools = ToolRegistry::new();
        register(&tools, "one").unwrap();
        assert!(tools.get("sunsy30.know.search").is_some());

        // Another plugin cannot dispose the tool.
        unregister(&tools, "sunsy30.other", "one").unwrap();
        assert!(tools.get("sunsy30.know.search").is_some());

        unregister(&tools, "sunsy30.know", "one").unwrap();
        unregister(&tools, "sunsy30.know", "one").unwrap();
        assert!(tools.get("sunsy30.know.search").is_none());
    }

    #[test]
    fn a_stale_instance_cannot_register_or_remove_the_replacement_tool() {
        let tools = ToolRegistry::new();
        register(&tools, "one").unwrap();
        // The first instance stops and releases its tools.
        assert_eq!(tools.unregister_instance("sunsy30.know", "one"), 1);

        // A request that arrives after the stop is refused, so it cannot race
        // the replacement's registration into a conflict or leave a tool.
        let stale = apply(
            &tools,
            "sunsy30.know",
            "one",
            || false,
            &["mcp.serve".to_owned()],
            ToolOperation::Register {
                descriptor: descriptor("sunsy30.know.search"),
            },
        )
        .unwrap_err();
        assert_eq!(stale.code, "cancelled");
        assert!(tools.get("sunsy30.know.search").is_none());

        // The replacement registers the same name; the old instance's late
        // removal does not touch it.
        register(&tools, "two").unwrap();
        unregister(&tools, "sunsy30.know", "one").unwrap();
        assert!(tools.get("sunsy30.know.search").is_some());
    }

    #[test]
    fn conflicts_and_borrowed_permissions_are_structured_errors() {
        let tools = ToolRegistry::new();
        let granted = vec!["mcp.serve".to_owned()];
        let operation = || ToolOperation::Register {
            descriptor: descriptor("sunsy30.know.search"),
        };
        let current = || true;

        apply(
            &tools,
            "sunsy30.know",
            "one",
            current,
            &granted,
            operation(),
        )
        .unwrap();
        assert_eq!(
            apply(
                &tools,
                "sunsy30.know",
                "one",
                current,
                &granted,
                operation()
            )
            .unwrap_err()
            .code,
            "tool_conflict"
        );

        let mut borrowed = descriptor("sunsy30.know.read");
        borrowed.required_permissions = vec!["library.read".to_owned()];
        assert_eq!(
            apply(
                &tools,
                "sunsy30.know",
                "one",
                current,
                &granted,
                ToolOperation::Register {
                    descriptor: borrowed
                },
            )
            .unwrap_err()
            .code,
            "permission_denied"
        );
    }
}
