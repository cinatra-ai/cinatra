// The values the rules compare a package with, written in. Their source is the
// SDK of this repository; scripts/extensions/__tests__/extension-check-package.test.mjs
// fails when one of them differs from it.

const VALUES = {
  hostPortNames: ["db", "settings", "secrets", "nango", "authSession", "mcp", "objects", "jobs", "notifications", "ui", "logger", "runtime", "capabilities", "telemetry"],
  artifactAllowedCinatraKeys: ["kind", "apiVersion", "artifact", "dependencies", "roles", "displayName", "vendor", "logo", "views", "fieldRenderers", "dashboardContribution", "declaredTables"],
  connectorAccessConfigFormatVersion: 1,
  connectorAccessScopes: ["user", "project", "team", "organization", "workspace", "admin"],
  artifactUiSlots: ["detail", "preview", "listRow"],
  artifactUiReservedSlots: ["card", "inline"],
  artifactUiAbiVersion: 1,
  artifactUiRegistryItemTypes: ["registry:ui", "registry:lib"],
  artifactUiSdkAbiRange: "^2.31.0",
  sdkAbiVersion: "2.31.0",
  artifactWritingHostPorts: ["objects"],
  artifactCreatingRoads: ["@cinatra-ai/host:email-routing", "artifact_materialize", "artifact_authoring_emit"],
  sdkExtensionsExports: [".", "./internal", "./host-context", "./test-host-context", "./email-contract", "./register", "./manifest", "./access-config", "./assistant-declaration", "./extension-protection", "./dependencies", "./consumes", "./flash-href", "./social-contract", "./blog-contract", "./mcp-contract", "./artifact-contract", "./chat-views-contract", "./llm-provider-contract", "./llm-provider-adapter-contract", "./dashboard-contribution-contract", "./registry-contract", "./artifact-client-bundle", "./design-primitives-contract", "./artifact-renderer-props", "./artifact-content-channel", "./artifact-edit-channel", "./markdown-sanitizer", "./read-only-compositions", "./objects-contract", "./objects-provider", "./project-template-contract", "./config-hydration"],
  sdkUiExports: [".", "./field-renderer-props", "./prompt-field", "./widget", "./artifacts/pdf-detail-shell", "./marketplace", "./connect", "./connect-window", "./connector-setup-page", "./connector-setup-columns", "./setup-page", "./setup-page-nodes", "./connection-status-badge", "./connection-status-card", "./connections-list", "./permissions-panel", "./access-combobox", "./access/scope", "./access/containment", "./icons", "./tabs", "./section-header", "./form-actions", "./nango", "./toast", "./use-mode", "./search-param-toast", "./lib/utils", "./lib/access-visibility", "./lib/extension-accent", "./lib/user-avatar"],
  hostDesignPrimitivesModule: "@cinatra-ai/design-primitives",
  hostDashboardCompositionModule: "@cinatra-ai/sdk-dashboard/components",
  chatViewsAbiVersion: 1,
  llmProviderAbiVersion: 2,
  llmProviderIdPattern: "^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$",
  llmCapabilities: ["media_input", "function_tools", "native_mcp"],
  nativeMcpStatuses: ["native", "unsupported", "dormant"],
  mcpApprovalModes: ["auto_execute", "approval_required", "unsupported"],
  llmSkillDeliveryTransports: ["hosted_shell", "system_prompt_inline", "provider_container"],
};

// The values the rules look up in a set.
const SETS = ["hostPortNames", "artifactAllowedCinatraKeys", "artifactUiSlots", "artifactUiReservedSlots", "artifactUiRegistryItemTypes", "nativeMcpStatuses", "mcpApprovalModes", "llmSkillDeliveryTransports"];

/** The written values, in the shape the rules read them; a new copy on each call. */
export function builtInRules() {
  return Object.fromEntries(
    Object.entries(VALUES).map(([name, value]) => [name, SETS.includes(name) ? new Set(value) : Array.isArray(value) ? [...value] : value]),
  );
}

/**
 * The setup surface a manifest declares (`cinatra.uiSurface`), or null. A
 * "bundled-react" page is built with the application: a connector that declares
 * it is refused at an installation from the registry (cinatra#7704).
 * @param {unknown} manifest
 * @returns {"schema-config" | "bundled-react" | null}
 */
export function declaredUiSurface(manifest) {
  const surface = /** @type {any} */ (manifest)?.cinatra?.uiSurface;
  return surface === "schema-config" || surface === "bundled-react" ? surface : null;
}
