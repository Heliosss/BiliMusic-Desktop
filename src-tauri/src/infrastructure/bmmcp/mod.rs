//! Host MCP subsystem (L0).
//!
//! The host owns the MCP listener, the single tool registry and the call
//! dispatch; plugins only register tool descriptors at runtime (D-02).
//! MCP-02a lands the registry core with its validation and pagination; the
//! runtime registration bridge follows with MCP-03 and the Streamable HTTP
//! transport with MCP-04.

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod registry;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod transport;
