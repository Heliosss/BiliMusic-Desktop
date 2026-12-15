//! `bm.tool_search` built-in tool (MCP-07).
//!
//! Search returns the same descriptor shape as `tools/list` for tools the
//! caller may see, so a client can discover tools without listing everything.
//! Hidden tools are filtered before matching and pagination: a disabled
//! plugin, or one whose permission was revoked, contributes neither names nor
//! schemas. Pages use the registry cursor, so results stay stable while the
//! registry changes.

use super::{
    policy::{GrantLookup, ToolExecutor},
    registry::{MAX_PAGE_SIZE, RegisteredTool, ToolRegistry},
    transport::mcp_tool,
};
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResponse, CallToolResult, ContentBlock},
};
use serde_json::{Map, Value, json};
use std::{future::Future, pin::Pin, sync::Arc};
use tokio_util::sync::CancellationToken;

pub(crate) const TOOL_SEARCH_NAME: &str = "bm.tool_search";

/// Executes `bm.tool_search` against the live registry.
pub(crate) struct ToolSearch {
    tools: Arc<ToolRegistry>,
    grants: Arc<dyn GrantLookup>,
}

impl ToolSearch {
    pub(crate) fn new(tools: Arc<ToolRegistry>, grants: Arc<dyn GrantLookup>) -> Self {
        Self { tools, grants }
    }

    fn search(&self, arguments: Option<Map<String, Value>>) -> Result<CallToolResponse, McpError> {
        let arguments = arguments.unwrap_or_default();
        for key in arguments.keys() {
            if !matches!(key.as_str(), "query" | "cursor" | "limit") {
                return Err(McpError::invalid_params(format!("未知参数：{key}"), None));
            }
        }
        let query = match arguments.get("query") {
            None => "",
            Some(Value::String(query)) => query.trim(),
            Some(_) => return Err(McpError::invalid_params("query 必须是字符串", None)),
        };
        let limit = match arguments.get("limit") {
            None => MAX_PAGE_SIZE,
            Some(value) => value
                .as_u64()
                .filter(|limit| *limit > 0)
                // Clamp before the cast so 32-bit targets cannot truncate.
                .map(|limit| limit.min(MAX_PAGE_SIZE as u64) as usize)
                .ok_or_else(|| McpError::invalid_params("limit 必须是正整数", None))?,
        };
        let cursor = match arguments.get("cursor") {
            None => None,
            Some(Value::String(cursor)) => Some(cursor.as_str()),
            Some(_) => return Err(McpError::invalid_params("cursor 必须是字符串", None)),
        };

        let needle = query.to_lowercase();
        let visible =
            |tool: &RegisteredTool| self.grants.visible(tool) && matches_query(tool, &needle);
        let page = self.tools.list(visible, cursor, limit);
        let tools = page
            .tools
            .iter()
            .map(mcp_tool)
            .map(serde_json::to_value)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| McpError::internal_error(error.to_string(), None))?;
        let mut payload = json!({ "tools": tools });
        if let Some(next) = page.next {
            payload["nextCursor"] = Value::from(next);
        }
        let mut result = CallToolResult::success(vec![ContentBlock::text(payload.to_string())]);
        result.structured_content = Some(payload);
        Ok(result.into())
    }
}

impl ToolExecutor for ToolSearch {
    fn execute<'a>(
        &'a self,
        _tool: RegisteredTool,
        arguments: Option<Map<String, Value>>,
        _cancellation: CancellationToken,
    ) -> Pin<Box<dyn Future<Output = Result<CallToolResponse, McpError>> + Send + 'a>> {
        Box::pin(std::future::ready(self.search(arguments)))
    }
}

fn matches_query(tool: &RegisteredTool, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let descriptor = tool.descriptor();
    descriptor.name.to_lowercase().contains(needle)
        || descriptor.description.to_lowercase().contains(needle)
        || descriptor
            .title
            .as_deref()
            .is_some_and(|title| title.to_lowercase().contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::bmmcp::test_support::descriptor;

    struct Grants {
        enabled: Vec<String>,
        granted: Vec<(String, String)>,
    }

    impl GrantLookup for Grants {
        fn enabled(&self, plugin_id: &str) -> bool {
            self.enabled.iter().any(|item| item == plugin_id)
        }

        fn granted(&self, plugin_id: &str, permission: &str) -> bool {
            self.granted
                .iter()
                .any(|(owner, item)| owner == plugin_id && item == permission)
        }
    }

    fn search(tools: &Arc<ToolRegistry>, grants: Grants, arguments: Value) -> CallToolResponse {
        let invoker = ToolSearch::new(tools.clone(), Arc::new(grants));
        let arguments: Map<String, Value> = serde_json::from_value(arguments).unwrap();
        invoker.search(Some(arguments)).unwrap()
    }

    fn names(response: &CallToolResponse) -> Vec<String> {
        let CallToolResponse::Complete(result) = response else {
            panic!("expected a completed result");
        };
        let payload = result.structured_content.as_ref().unwrap();
        payload["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    }

    #[tokio::test]
    async fn hidden_tools_are_filtered_before_matching() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor(TOOL_SEARCH_NAME))
            .unwrap();
        let mut know = descriptor("sunsy30.know.search");
        know.required_permissions = vec!["library.read".to_owned()];
        tools
            .register_plugin(
                "sunsy30.know",
                "one",
                &["library.read".to_owned()],
                know,
                || true,
            )
            .unwrap();
        tools
            .register_plugin(
                "sunsy30.notes",
                "one",
                &[],
                descriptor("sunsy30.notes.search"),
                || true,
            )
            .unwrap();

        let grants = Grants {
            enabled: vec!["sunsy30.know".to_owned()],
            granted: vec![("sunsy30.know".to_owned(), "library.read".to_owned())],
        };
        let response = search(&tools, grants, json!({"query": "search"}));
        assert_eq!(
            names(&response),
            [
                TOOL_SEARCH_NAME.to_owned(),
                "sunsy30.know.search".to_owned()
            ]
        );

        let revoked = Grants {
            enabled: vec!["sunsy30.know".to_owned()],
            granted: Vec::new(),
        };
        let response = search(&tools, revoked, json!({"query": "search"}));
        assert_eq!(names(&response), [TOOL_SEARCH_NAME.to_owned()]);
    }

    #[tokio::test]
    async fn pages_use_the_registry_cursor() {
        let tools = Arc::new(ToolRegistry::new());
        for name in ["bm.tool_a", "bm.tool_b", "bm.tool_c"] {
            tools.register_builtin(descriptor(name)).unwrap();
        }
        let grants = Grants {
            enabled: Vec::new(),
            granted: Vec::new(),
        };
        let first = search(&tools, grants, json!({"limit": 2}));
        assert_eq!(names(&first), ["bm.tool_a", "bm.tool_b"]);
        let CallToolResponse::Complete(result) = &first else {
            panic!("expected a completed result");
        };
        let cursor = result.structured_content.as_ref().unwrap()["nextCursor"]
            .as_str()
            .unwrap()
            .to_owned();

        let grants = Grants {
            enabled: Vec::new(),
            granted: Vec::new(),
        };
        let second = search(&tools, grants, json!({"limit": 2, "cursor": cursor}));
        assert_eq!(names(&second), ["bm.tool_c"]);
        let CallToolResponse::Complete(result) = &second else {
            panic!("expected a completed result");
        };
        assert!(result.structured_content.as_ref().unwrap()["nextCursor"].is_null());
    }

    #[tokio::test]
    async fn descriptors_match_the_tools_list_shape() {
        let tools = Arc::new(ToolRegistry::new());
        tools
            .register_builtin(descriptor(TOOL_SEARCH_NAME))
            .unwrap();
        let response = search(
            &tools,
            Grants {
                enabled: Vec::new(),
                granted: Vec::new(),
            },
            json!({"query": "tool_search"}),
        );
        let CallToolResponse::Complete(result) = &response else {
            panic!("expected a completed result");
        };
        let tool = &result.structured_content.as_ref().unwrap()["tools"][0];
        assert_eq!(tool["name"], TOOL_SEARCH_NAME);
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert!(tool.get("risk").is_none());
        assert!(tool.get("confirm").is_none());
    }

    #[test]
    fn invalid_arguments_are_rejected() {
        let tools = Arc::new(ToolRegistry::new());
        let invoker = ToolSearch::new(
            tools,
            Arc::new(Grants {
                enabled: Vec::new(),
                granted: Vec::new(),
            }),
        );
        let arguments = Map::from_iter([("query".to_owned(), Value::from(3))]);
        assert_eq!(invoker.search(Some(arguments)).unwrap_err().code.0, -32602);
        let arguments = Map::from_iter([("q".to_owned(), Value::from("x"))]);
        assert_eq!(invoker.search(Some(arguments)).unwrap_err().code.0, -32602);
        let arguments = Map::from_iter([("limit".to_owned(), Value::from(0))]);
        assert_eq!(invoker.search(Some(arguments)).unwrap_err().code.0, -32602);
    }
}
