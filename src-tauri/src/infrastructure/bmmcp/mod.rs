//! Host MCP subsystem (L0).
//!
//! The host owns the MCP listener, the single tool registry and the call
//! dispatch; plugins only register tool descriptors at runtime (D-02).
//! MCP-02a lands the registry core with its validation and pagination, MCP-03
//! the runtime registration bridge, MCP-04 the Streamable HTTP transport and
//! MCP-05 the local access boundary (Bearer token, rate limit, origin
//! validation) and MCP-06 the call-time policy and redacted audit. Binding
//! and the service state machine follow with MCP-11.

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod registry;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod transport;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod audit;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod gateway;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod lifecycle;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod policy;

#[cfg_attr(not(test), expect(dead_code))]
pub(crate) mod search;

#[cfg(test)]
pub(crate) mod test_support;
