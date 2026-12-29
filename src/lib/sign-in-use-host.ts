import "server-only";

import { sql } from "drizzle-orm";
import type { StoredConnectionDeclaration } from "@cinatra-ai/extensions/canonical-store";

import { connectorConnectionProblems } from "../../scripts/extensions/lib/connector-connection-fields.mjs";

/** The methods an installation offers. A declaration that cannot be read stops the removal. */
function signInMethods(id: string, packageName: string, stored?: StoredConnectionDeclaration): string[] {
  if (stored?.state === "absent") return [];
  if (stored?.state !== "object") throw new Error(`Invalid connection declaration on installation ${id}`);
  if (!Object.hasOwn(stored.declaration, "signInMethods")) return [];
  // The rule that the install applies. The other fields have no say in a removal.
  const { signInMethods: methods } = stored.declaration;
  const problems = connectorConnectionProblems({ signInMethods: methods }, packageName);
  if (problems.length > 0) {
    throw new Error(`Invalid signInMethods on installation ${id}: ${problems.join(" ")}`);
  }
  return methods as string[];
}

async function removedMethods(packageName: string, installationId?: string): Promise<string[]> {
  const { readInstalledExtensionsByPackageName, readStoredConnectionDeclarations } =
    await import("@cinatra-ai/extensions/canonical-store");
  // Only a default version can offer a sign-in method.
  const rows = (await readInstalledExtensionsByPackageName(packageName)).filter(
    (row) => (row.status === "active" || row.status === "locked") && row.isDefault !== false,
  );
  const stored = await readStoredConnectionDeclarations(packageName);
  const methodsOf = ({ id }: { id: string }) => signInMethods(id, packageName, stored.get(id));
  const own = rows
    .filter((row) => installationId === undefined || row.id === installationId)
    .flatMap(methodsOf);
  if (own.length === 0 || installationId === undefined) return own;

  // A method stays when the installation that the next start takes offers it too.
  const { makeDefaultInstallAnchorsResolver, pickSingleLiveRowAcrossOrgs } =
    await import("@/lib/extension-install-anchor");
  const next = pickSingleLiveRowAcrossOrgs(rows.filter((row) => row.id !== installationId));
  const removed = next ? own.filter((method) => !methodsOf(next).includes(method)) : own;
  if (!next || removed.length === own.length) return own;
  const resolveAnchors = await makeDefaultInstallAnchorsResolver(next.organizationId, "exact-org");
  const accepted = (await resolveAnchors(packageName)).some((anchor) => anchor.installId === next.id);
  return accepted ? removed : own;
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
