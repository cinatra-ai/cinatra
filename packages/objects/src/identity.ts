import "server-only";
import { createHash } from "node:crypto";
import { objectTypeRegistry } from "./registry";

/**
 * Layered identity resolution:
 *
 * 1. external_id field on the data object (strongest — explicit external key).
 *    When the data also names where the id comes from (`external_source`, and
 *    `external_workspace` when that source has workspaces), the identity is all
 *    three: the same id in another source, or in another workspace of the same
 *    source, is another record. The three are opaque and compared exactly as
 *    given, because an id may differ from another one only by its case.
 * 2. identityKey function on the type definition (canonical field extraction),
 *    compared exactly when the definition says so (`identityKeyIsExact`)
 * 3. Returns null if neither is available (caller falls through to insert-new)
 *
 * The resulting hash is used as an attribute filter against Graphiti
 * `/retrieve/search` to locate an existing entity before insert (dedup).
 */
export function resolveIdentity(
  type: string,
  data: unknown,
  // The definition a caller holds; without one the registered one is asked.
  held?: Pick<NonNullable<ReturnType<typeof objectTypeRegistry.resolve>>, "identityKey" | "identityKeyIsExact">,
): string | null {
  // Layer 1: explicit external_id wins over everything
  const dataObj = data as Record<string, unknown> | null;
  if (dataObj && typeof dataObj === "object") {
    const externalId = dataObj["external_id"] ?? dataObj["externalId"];
    if (typeof externalId === "string" && externalId.trim() !== "") {
      const source = dataObj["external_source"];
      if (typeof source === "string" && source.trim() !== "") {
        const value = dataObj["external_workspace"];
        const workspace = typeof value === "string" && value.trim() !== "" ? value : null;
        return createHash("sha256")
          .update(JSON.stringify([type, source, workspace, externalId]))
          .digest("base64url");
      }
      return hashIdentity(type, `external:${externalId.trim()}`);
    }
  }

  // Layer 2: canonical key extraction via type's identityKey function
  const def = held ?? objectTypeRegistry.resolve(type);
  if (!def || !def.identityKey) return null;
  let raw: string | null;
  try {
    raw = def.identityKey(data as never);
  } catch {
    return null;
  }
  if (raw == null || raw.trim() === "") return null;
  if (def.identityKeyIsExact) {
    return createHash("sha256").update(JSON.stringify([type, raw])).digest("base64url");
  }
  return hashIdentity(type, raw);
}

/**
 * Exported for tests and diagnostics. Production code should call
 * `resolveIdentity` which also normalizes the type + data pair.
 */
export function hashIdentity(type: string, key: string): string {
  return createHash("sha256")
    .update(`${type} ${key.trim().toLowerCase()}`)
    .digest("base64url");
}
