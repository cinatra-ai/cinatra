// The ONE grammar of an `agent_run` start key. It lives in a module of its own,
// with no imports, so that the tool schema (./mcp/schemas) and the handler
// (./agent-run-start-key) both read it without one loading the other.
export const AGENT_RUN_START_KEY_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
export const AGENT_RUN_START_KEY_GRAMMAR = "1 to 200 characters: letters, digits and . _ : / -";
