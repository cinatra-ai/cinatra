import "server-only";

// cinatra#6316 — the instance's own record of what IT published to its local
// registry: package name + version → the sha512 SRI of the tarball it sent.
//
// The install pipeline admits an unsigned package from the instance's local
// registry only when the bytes it resolved carry exactly the integrity this
// instance recorded for that name and version. That admission therefore does
// not rest on who else can publish to the registry: the shipped registry lets
// any authenticated account publish under any scope (and does not record who
// published — a publisher field in the packument is whatever the client sent),
// and it proxies unknown names from a public registry. A version someone else
// published, or a proxied one, carries no record here, so it stays refused.
//
// The record is written once per version (insert-if-absent): a published
// version is immutable, so a second write never replaces the first.

import {
  readMetadataValueFromDatabase,
  writeMetadataValueIfAbsentToDatabase,
} from "@/lib/database";

const KEY_PREFIX = "instance_local_publish:";

function keyOf(packageName: string, version: string): string {
  return `${KEY_PREFIX}${packageName}@${version}`;
}

/** Record a publish this instance made to its own local registry. */
export function recordInstanceLocalPublish(input: {
  packageName: string;
  version: string;
  integrity: string;
}): void {
  if (!/^sha512-/.test(input.integrity)) {
    throw new Error(`[instance-local-publishes] not a sha512 SRI for ${input.packageName}@${input.version}`);
  }
  writeMetadataValueIfAbsentToDatabase(keyOf(input.packageName, input.version), {
    integrity: input.integrity,
    recordedAt: new Date().toISOString(),
  });
}

/** The integrity this instance recorded for its own publish of name@version, or null. */
export function readInstanceLocalPublishIntegrity(packageName: string, version: string): string | null {
  const row = readMetadataValueFromDatabase<{ integrity?: unknown } | null>(keyOf(packageName, version), null);
  return typeof row?.integrity === "string" ? row.integrity : null;
}
