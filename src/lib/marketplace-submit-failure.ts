import { isExactVersion } from "@cinatra-ai/registries/src/version-compare";

// The marketplace takes at most 32 direct dependencies (its submit ability's
// `MAX_DIRECT_DEPS`). It sets no length per entry; 512 is this route's bound,
// above any "@scope/name@version" the marketplace accepts.
export const MAX_DEPS = 32;
export const MAX_DEP_LENGTH = 512;

const refusalMessages = new Map([
  ["cinatra.license_missing", "The package.json of this extension names no license. Add one and submit again."],
  ["cinatra.license_unclear", "The license of this extension is not stated clearly. Correct the license field in package.json."],
  ["cinatra.license_too_long", "The license field in package.json is too long."],
  ["cinatra.license_text_missing", "The file with the license text is missing or empty. Add it to the package."],
  ["cinatra.license_text_too_large", "The file with the license text is too large."],
  ["cinatra.target_already_promoted", "This version exists already. Raise the version and submit again."],
  ["cinatra.target_promotion_in_flight", "This version is approved and not yet published. Wait until that has ended."],
  ["cinatra.target_differs_in_letter_case", "A submission that differs only in upper and lower case waits for approval. Use the same spelling."],
  ["cinatra.deps_manifest_mismatch", "The needed extensions that were sent do not match the package.json of this extension."],
  ["cinatra.deps_cycle", "The needed extensions would form a circle."],
  ["cinatra.deps_too_many", "This extension names too many needed extensions."],
  ["cinatra.package_is_another", "The name or version in package.json differs from the submitted one."],
  ["cinatra.extension_kind_unknown", "The package.json of this extension names no known kind."],
  ["cinatra.manifest_unreadable", "The package.json of this extension could not be read."],
  ["cinatra.manifest_not_install_conformant", "The package.json of this extension lacks fields that installing needs."],
  ["cinatra.vendor_publish_cap_required", "This marketplace login may not publish extensions."],
  ["cinatra.tarball_too_large", "The package is too large."],
]);

function dependencyFailure(deps: unknown): string {
  const missing: string[] = [];
  let self = false;
  let malformed = false;
  if (Array.isArray(deps) && deps.length <= MAX_DEPS) {
    for (const entry of deps) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { dep, reason } = entry;
      if (typeof dep !== "string" || dep.length > MAX_DEP_LENGTH) continue;
      if (reason === "self_reference") self = true;
      if (reason === "malformed_identity") malformed = true;
      if (reason !== "not_published_or_submitted") continue;
      const match = /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)@([0-9][^\s]*)$/.exec(dep);
      if (match && match[1].length <= 214 && isExactVersion(match[2])) missing.push(dep);
    }
  }
  if (missing.length) {
    return `Needed extensions that are neither published nor submitted: ${missing.join(", ")}. Submit them first.`;
  }
  if (self) return "This extension names itself as a needed extension.";
  if (malformed) return "A needed extension is not named as an exact version.";
  return "A needed extension is neither published nor submitted. Submit the needed extensions first.";
}

function refusalMessage(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { code, deps } = value as Record<string, unknown>;
  if (typeof code !== "string") return;
  return code === "cinatra.deps_invalid" ? dependencyFailure(deps) : refusalMessages.get(code);
}

/** Remote error text may echo a request header. */
export function projectSubmitFailure(error: unknown) {
  const fields: Record<string, unknown> =
    error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const { httpStatus, refusal } = fields;
  const status = typeof httpStatus === "number" && Number.isInteger(httpStatus) ? httpStatus : null;
  const message =
    refusalMessage(refusal) ??
    (status === null
      ? "The marketplace submit failed."
      : `The marketplace refused the submission (HTTP ${status}).`);
  return { status, message };
}
