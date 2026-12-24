// The connector-owned DEVELOPMENT SERVICES declaration (cinatra#5374).
//
// A connector MAY declare `cinatra.devServices`: the package-relative path of
// ONE compose file (recommended `./dev-services/compose.yml`) that starts the
// demo copy of the outside system the connector talks to. The host's demo setup
// (`scripts/dev-services.mjs`, called by `scripts/setup.sh`) reads it from the
// cloned connectors, checks the file and starts it. Core names no system; the
// connector owns the services.
//
// Development only: the loaders, the install roads and a production deployment
// never read the field. Distinct from `cinatra.devSetup` (`./dev-setup`), which
// CONNECTS to a service that already runs; this field STARTS one.
//
// NOT part of the frozen `register(ctx)` ABI, exactly as `devSetup` is not.
//
// This module imports nothing, so plain Node can load it before a build.

/** Why one declared path is refused, or `null` when it is admissible. */
function devServicesPathIssue(value: unknown): string | null {
  if (typeof value !== "string") return "must be a string: the path of one compose file";
  if (value.trim() === "") return "must not be empty";
  if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    return "must not carry surrounding spaces or control characters";
  }
  if (value.includes("\\")) return "must use forward slashes";
  if (value.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    return "must be relative to the package, not an absolute path or a URL";
  }
  const segments = (value.startsWith("./") ? value.slice(2) : value).split("/");
  if (segments.includes("..")) return "must stay inside the package: no parent-directory segment";
  if (segments.some((segment) => segment === "" || segment === ".")) {
    return 'must not carry an empty or "." path segment';
  }
  if (!/[^/]\.ya?ml$/.test(value)) return "must name a compose file (.yml or .yaml)";
  return null;
}

/**
 * Parse `cinatra.devServices` for one package. Fail-closed: a value that is not
 * one package-relative compose path throws with the reason. `undefined` (the
 * common case) parses to `null`. The path is returned as declared.
 */
export function parseDevServices(raw: unknown, packageName: string): string | null {
  if (raw === undefined) return null;
  const issue = devServicesPathIssue(raw);
  if (issue !== null) {
    throw new Error(
      `[dev-services] ${packageName}: cinatra.devServices ${issue} (got ${JSON.stringify(raw)})`,
    );
  }
  return raw as string;
}
