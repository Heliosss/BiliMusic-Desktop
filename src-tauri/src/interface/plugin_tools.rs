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
    apply(&host.tools(), &owner.id, &granted, operation)
}

/// Applies one registration operation for `plugin_id`. Split from the command
/// so the permission and ownership rules are unit-tested without a window.
fn apply(
    tools: &ToolRegistry,
    plugin_id: &str,
    granted: &[String],
    operation: ToolOperation,
) -> Result<Value, PluginFailure> {
    match operation {
        ToolOperation::Register { descriptor } => {
            let name = descriptor.name.clone();
            tools
                .register_plugin(plugin_id, granted, descriptor)
                .map_err(failure)?;
            Ok(json!({ "name": name }))
        }
        ToolOperation::Unregister { name } => {
            // Idempotent: disposing a registration twice is not an error, and
            // a plugin can only remove tools it owns.
            tools.unregister(&ToolOwner::Plugin(plugin_id.to_owned()), &name);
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

    #[test]
    fn registration_is_scoped_to_the_caller_and_idempotent_to_dispose() {
        let tools = ToolRegistry::new();
        let granted = vec!["mcp.serve".to_owned()];

        apply(
            &tools,
            "sunsy30.know",
            &granted,
            ToolOperation::Register {
                descriptor: descriptor("sunsy30.know.search"),
            },
        )
        .unwrap();
        assert!(tools.get("sunsy30.know.search").is_some());

        // Another plugin cannot dispose the tool.
        apply(
            &tools,
            "sunsy30.other",
            &granted,
            ToolOperation::Unregister {
                name: "sunsy30.know.search".to_owned(),
            },
        )
        .unwrap();
        assert!(tools.get("sunsy30.know.search").is_some());

        apply(
            &tools,
            "sunsy30.know",
            &granted,
            ToolOperation::Unregister {
                name: "sunsy30.know.search".to_owned(),
            },
        )
        .unwrap();
        apply(
            &tools,
            "sunsy30.know",
            &granted,
            ToolOperation::Unregister {
                name: "sunsy30.know.search".to_owned(),
            },
        )
        .unwrap();
        assert!(tools.get("sunsy30.know.search").is_none());
    }

    #[test]
    fn conflicts_and_borrowed_permissions_are_structured_errors() {
        let tools = ToolRegistry::new();
        let granted = vec!["mcp.serve".to_owned()];
        let operation = || ToolOperation::Register {
            descriptor: descriptor("sunsy30.know.search"),
        };

        apply(&tools, "sunsy30.know", &granted, operation()).unwrap();
        assert_eq!(
            apply(&tools, "sunsy30.know", &granted, operation())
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
