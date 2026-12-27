import "server-only";

import { sql } from "drizzle-orm";
import type { InstallTrustAnchor } from "@/lib/extension-package-store";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function removedMethods(packageName: string, installationId?: string): Promise<string[]> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const removed = new Set<string>();
  const remaining = new Set<string>();
  const anchorsByOrg = new Map<string | null, InstallTrustAnchor[]>();
  for (const row of await readInstalledExtensionsByPackageName(packageName)) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const declaration = row.connectorConnectionDeclaration;
    if (declaration == null) continue;
    const goes = installationId === undefined || row.id === installationId;
    const valid = isPlainObject(declaration);
    if (valid && !Object.hasOwn(declaration, "signInMethods")) continue;
    const methods = valid ? declaration.signInMethods : undefined;
    if (
      !Array.isArray(methods) ||
      methods.length === 0 ||
      methods.some((id) => typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id))
    ) {
      if (goes) throw new Error(`Invalid signInMethods on installation ${row.id}`);
      continue;
    }
    // A method stays only if the runtime accepts that installation.
    if (!goes) {
      const orgId = row.organizationId ?? null;
      let anchors = anchorsByOrg.get(orgId);
      if (!anchors) {
        const { makeDefaultInstallAnchorsResolver } = await import("@/lib/extension-install-anchor");
        const resolve = await makeDefaultInstallAnchorsResolver(orgId, "exact-org");
        anchors = await resolve(packageName);
        anchorsByOrg.set(orgId, anchors);
      }
      if (!anchors.some((anchor) => anchor.installId === row.id)) continue;
    }
    const target = goes ? removed : remaining;
    for (const method of methods) target.add(method);
  }
  return [...removed].filter((method) => !remaining.has(method));
}

export async function countPeopleWhoOnlySignInThrough(packageName: string, installationId?: string): Promise<number> {
  const methods = await removedMethods(packageName, installationId);
  if (methods.length === 0) return 0;

  const { betterAuthDb } = await import("@/lib/better-auth-db");
  // Better Auth checks the first credential row in database order, so every row must be usable.
  const result = await betterAuthDb.execute<{ people: number }>(sql`
    SELECT count(DISTINCT a."userId")::int AS people
    FROM public."account" a
    WHERE a."providerId" IN (${sql.join(methods.map((method) => sql`${method}`), sql`, `)})
      AND NOT EXISTS (
        SELECT 1 FROM public."account" p
        WHERE p."userId" = a."userId" AND p."providerId" = 'credential'
        HAVING count(*) > 0
          AND count(*) FILTER (WHERE p."password" ~ '^[^:]+:[0-9a-f]{128}(:|$)') = count(*)
      )
  `);
  const people = result.rows[0]?.people;
  if (typeof people !== "number" || !Number.isSafeInteger(people) || people < 0) {
    throw new Error("Invalid sign-in account count");
  }
  return people;
}
