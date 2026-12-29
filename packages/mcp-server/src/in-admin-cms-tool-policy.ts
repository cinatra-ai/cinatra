// ---------------------------------------------------------------------------
// In-admin CMS content-editor MCP tool policy (#1214).
//
// The in-admin CMS assistants — the embedded WordPress and Drupal admin widgets
// — dispatch a content-editor agent run (`@cinatra-ai/wordpress-agent` /
// `@cinatra-ai/drupal-agent`). The ratified #1214 invariant is that the in-admin
// assistant reaches the CMS ONLY through the CMS's MCP integration, never a
// direct REST / JSON:API call with a stored credential.
//
// WordPress's in-admin editing reroute went through two stages
// (cinatra-ai/cinatra#2022 S7). It first rerouted the named
// `wordpress_post_get` / `wordpress_post_update` tools onto the plugin MCP
// content server (connector #66), then onto the governed
// connector-instance invoker (the community "Enable Abilities for MCP"
// catalog's `ewpa/get-post` / `ewpa/update-post` abilities, same tool names).
// Both named tools were then DELETED once that retarget soaked: every
// WordPress in-admin call now goes through the two generic, already-governed
// primitives, `wordpress_site_tool_call` / `wordpress_site_tools_list`, which
// forward to whatever ability the connected site's own MCP catalog exposes.
// The connector later split the forwarding primitive (cinatra#3745):
// `wordpress_site_tool_call` forwards reads only, and the outward-declared
// `wordpress_site_tool_write` forwards every other ability.
// Drupal's two in-admin editing primitives went through one stage
// (`drupal_node_*` via `drupal/mcp_tools` — connector #64) and were never
// renamed or deleted. In both cases the dispatched content-editor agent gets
// the cinatra self-MCP tool with `allowedTools: null` (unrestricted) by
// default, so it could still REACH any other cinatra-mcp tool present. That
// residual reach is the boundary gap this policy closes fail-closed: the
// content-editor agent's cinatra self-MCP access is pinned to exactly the
// tools its own agent configuration actually uses.
//
// Enforcement tier: an explicit `allowedTools` allowlist on the agent-run
// cinatra self-MCP tool, applied at dispatch (the /api/llm-bridge tool build),
// exactly mirroring how the first-party external-MCP toolboxes already pin their
// injected servers (see the Drupal external toolbox `DRUPAL_MCP_ALLOWED_TOOLS`:
// an open `allowedTools: null` "would expose every present AND future server
// tool"). Non-allowlisted tools are not advertised to the provider and a call to
// one is rejected by the hosted-MCP relay — a structured denial, not a silent
// pass-through.
//
// WHERE THE LIST COMES FROM (cinatra#4530): the pinned tool list is the union of
// the declared `cinatra.consumes` of the content-editor agents that are active on
// this instance (a "required" and an "optional" entry both count): the
// build-time ones and the ones installed and approved at run time. The HOST
// reads each through its existing reader of declared consumes
// (src/lib/extension-declared-consumes.ts: the generated map for a build-time
// agent, the store record of its install for a runtime one) and passes the
// union in; this module keeps no tool list of its own. On the build-time agents
// that union is exactly the list this module carried before (proven by
// src/lib/__tests__/in-admin-cms-declared-tools.test.ts).
//
// FAIL-CLOSED BY CONSTRUCTION: the allowlist is the explicit declared set. Any
// tool no active content-editor agent declares is excluded. An agent whose
// declaration the host cannot read adds nothing; no readable declaration at all
// gives NO tools, never all tools: the host passes an empty list, and an
// omitted list is an empty list here.
//
// Dependency-free on purpose: imported by both packages/mcp-server and
// app-layer code/tests (the bridge), so it must not pull in DB or Next deps.
//
// TRUE-IoC (core→extension instance-coupling ban): this policy's code names
// NO extension package and NO extension tool. WHICH dispatched agent runs
// are in-admin CMS content editors is resolved by the HOST from the generated and recorded
// `relayAgentPackage` bindings — the same manifest-driven source
// (`cinatra.widgetStream.relayAgentPackage`) the widget-stream relay already
// uses (see src/lib/widget-stream-agents.server.ts,
// `contentEditorToolOffer`), and the tool list from those agents'
// declarations (`inAdminCmsContentEditorDeclaredTools`, same file). The host
// passes both into {@link resolveAgentRunCinatraMcpAllowedTools}.
// ---------------------------------------------------------------------------

/**
 * Resolve the cinatra self-MCP `allowedTools` value for a dispatched agent run.
 * `isInAdminCmsContentEditor` is decided by the HOST from the generated and recorded
 * `relayAgentPackage` bindings (no extension package is named here — see the
 * module header). For an in-admin CMS content-editor run the result is
 * `contentEditorTools` (a fresh mutable copy for the
 * `LlmMcpServerTool.allowedTools` field): the tools the content-editor agents
 * declare, as the host read them. Any other run gets `null` (unrestricted —
 * unchanged behavior).
 *
 * `contentEditorTools` defaults to no tool: a content-editor run for which the
 * host passes no list gets no tool, never all tools.
 *
 * cinatra#4150: `servedToolNames` is the tool list the server serves this run,
 * passed for a step that declares its tools (a step's offer filter keeps a
 * server only with a known list). With it, the result is that list, narrowed
 * to the in-admin allowlist for a content-editor run: never wider than either.
 */
export function resolveAgentRunCinatraMcpAllowedTools(
  isInAdminCmsContentEditor: boolean,
  servedToolNames: readonly string[] | null = null,
  contentEditorTools: readonly string[] = [],
): string[] | null {
  const pinned = isInAdminCmsContentEditor ? [...new Set(contentEditorTools)] : null;
  if (servedToolNames === null) return pinned;
  const served = [...new Set(servedToolNames)];
  return pinned === null ? served : pinned.filter((name) => served.includes(name));
}
