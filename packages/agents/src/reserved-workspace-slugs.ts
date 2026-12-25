// Reserved workspace package slugs.
//
// NOTE: intentionally NO `import "server-only"`. This module is imported by
// ensure-agent-package.ts, which is a pure-Node module loaded from
// instrumentation.node.ts at boot — a server-only guard would throw there.
// The module is pure data + string logic anyway (no server APIs).
//
// Workspace TS packages and on-disk agent/extension packages share the exact
// npm scope `@cinatra-ai`. No current agent slug collides with a workspace
// slug, but a FUTURE authored agent named e.g. `@cinatra-ai/skills` would be
// structurally indistinguishable from the `@cinatra-ai/skills` workspace
// package in registries, dependency resolution, and any
// `agent_templates.package_name`-keyed lookup — and the agent-only resolvers
// (input-schema-resolver, oas-compiler) would derive
// `extensions/cinatra-ai/skills/...` for it. The structural truth is the disk
// location: `packages/<slug>` is a workspace TS package;
// `extensions/cinatra-ai/<slug>` is an agent/extension package. packageName
// alone is not sufficient, so agent-identity acceptance points reject any
// agent whose slug is a reserved workspace slug.

/**
 * Every `@cinatra-ai/<slug>` reserved by a workspace TS package. Sourced
 * from `packages/*` package.json names (+ the `asset-transcript` tsconfig
 * sub-entry alias); a few names no longer have a directory under `packages/`
 * and stay reserved. An agent package may NOT take any of these slugs. The
 * names of the connectors are not listed here: they are reserved by shape (see
 * `isConnectorShapedSlug`).
 */
export const RESERVED_WORKSPACE_PACKAGE_SLUGS: ReadonlySet<string> = new Set([
  "a2a",
  "agent-ui-protocol",
  "agents",
  "asset-blog",
  "asset-email",
  "asset-transcript",
  "assets",
  "chat",
  "cli",
  "connectors",
  "copilotkit",
  "dashboards",
  "entity-accounts",
  "entity-contacts",
  "extension-types",
  "extensions",
  "google-oauth-connection",
  "lists",
  "llm",
  "mcp-client",
  "mcp-server",
  "metric-cost-api",
  "metric-usage-api",
  "objects",
  "permissions",
  "projects",
  "registries",
  "sdk-dashboard",
  "sdk-extensions",
  "sdk-ui",
  "skills",
  "trigger",
  "trigger-email-send",
]);

// The shape of a connector package name. An extension directory name ends in
// the suffix of its kind (`-agent`, `-connector`, `-artifact`, `-skill`, ...), so
// a slug that ends in `-connector` can only be a connector. The older
// kind-at-start form `connector-<stem>` is reserved too, unless the slug ends
// in the suffix of another kind: that is an agent, a skill, an artifact or a
// workflow that is about connectors, and its author may name it so. (The
// suffix `-assistant` is not in that list: a connector stem may end in it.)
const CONNECTOR_SUFFIX_RE = /^[a-z0-9][a-z0-9-]*-connector$/;
const CONNECTOR_PREFIX_RE = /^connector-[a-z0-9-]+$/;
const OTHER_KIND_SUFFIX_RE = /-(agent|artifacts?|skill|workflow)$/;

/**
 * True if `slug` has the shape of a connector package name, whatever
 * connectors exist. Read from the shape, never from a list, so that the
 * reservation is the same in every build (an image that carries only some
 * of the extensions reserves the same names as one that carries all).
 */
function isConnectorShapedSlug(slug: string): boolean {
  if (CONNECTOR_SUFFIX_RE.test(slug)) return true;
  return CONNECTOR_PREFIX_RE.test(slug) && !OTHER_KIND_SUFFIX_RE.test(slug);
}

/**
 * True if `slug` cannot name an agent of ANY vendor (cinatra#6332): a slug a
 * workspace package reserves, the shape of a connector name, or the suffix of
 * another kind (`-artifact(s)`, `-skill`, `-workflow`; the workspace globs pick
 * up `extensions/<vendor>/<slug>-connector` and `-workflow` directories). Read
 * from the same shapes as the checks above, never from a list of extensions.
 */
export function isSlugOfAnotherKind(slug: string): boolean {
  if (RESERVED_WORKSPACE_PACKAGE_SLUGS.has(slug) || isConnectorShapedSlug(slug)) return true;
  return OTHER_KIND_SUFFIX_RE.test(slug) && !slug.endsWith("-agent");
}

const CANONICAL_AGENT_NAME_RE = /^@cinatra-ai\/([a-z0-9][a-z0-9-]*)$/;

/**
 * True if `packageName` is a canonical-scope agent identity whose slug is
 * reserved by a workspace TS package or has the shape of a connector name.
 * Only the exact `@cinatra-ai/<slug>` shape is checked — third-party /
 * operator-vendor scopes are not the collision class this guards.
 */
export function isReservedWorkspaceSlug(packageName: string): boolean {
  const m = CANONICAL_AGENT_NAME_RE.exec(packageName);
  return m !== null && (RESERVED_WORKSPACE_PACKAGE_SLUGS.has(m[1]) || isConnectorShapedSlug(m[1]));
}

/**
 * Throws if `packageName` is an `@cinatra-ai/<reserved-workspace-slug>`
 * agent identity. Call at agent-identity acceptance points that should fail
 * loudly (authoring/publish), where a silent skip would hide the conflict.
 */
export function assertNotReservedAgentPackageName(packageName: string): void {
  if (isReservedWorkspaceSlug(packageName)) {
    throw new Error(
      `Agent package name "${packageName}" collides with a reserved workspace package slug. Agent packages live under extensions/cinatra-ai/<slug>/ and must not reuse a packages/<slug>/ workspace name. Names that end in "-connector" or start with "connector-" belong to connectors. Choose a different slug (agent slugs conventionally end in "-agent").`,
    );
  }
}
