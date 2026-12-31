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
  artifactUiSdkAbiRange: "^2.28.0",
  sdkAbiVersion: "2.28.0",
  artifactWritingHostPorts: ["objects"],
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
