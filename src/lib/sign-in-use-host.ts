import "server-only";

// How many people would lose access if an installation or package went away?
// We count people whose account has only the lost sign-in method and no password.
// We name no package or method and use stored rows because this process's
// registry may lack a connector that another process restored.
//
// Another package takes over only if a live row declares the same method
// and this process has a complete client registered for it.

import { sql } from "drizzle-orm";
import type { SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

type Supplier = { packageName: string; signInId: string; readClient: SignInClientProvider["readClient"] };

function listSuppliers(): Supplier[] {
  return resolveCapabilityProviders(SIGN_IN_CLIENT_CAPABILITY).flatMap(({ packageName, impl }) => {
    if (typeof impl !== "object" || impl === null) return [];
    const provider = impl as Partial<SignInClientProvider>;
    if (typeof provider.signInId !== "string" || typeof provider.readClient !== "function") return [];
    return [{ packageName, signInId: provider.signInId, readClient: () => provider.readClient!() }];
  });
}

/** Does this package supply a client now? Null when that cannot be read. */
async function suppliesClient(supplier: Supplier): Promise<boolean | null> {
  try {
    const client = await supplier.readClient();
    return Boolean(client?.clientId && client.clientSecret);
  } catch {
    return null;
  }
}

async function removedMethods(packageName: string, installationId?: string): Promise<string[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const removed = new Set<string>();
  const remaining = new Map<string, Set<string>>();
  for (const row of await listInstalledExtensions()) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const declaration = row.connectorConnectionDeclaration;
    if (declaration == null || !Object.hasOwn(declaration, "signInMethods")) continue;
    const goes = row.packageName === packageName && (installationId === undefined || row.id === installationId);
    const methods = declaration.signInMethods;
    if (
      !Array.isArray(methods) ||
      methods.length === 0 ||
      methods.some((id) => typeof id !== "string" || !id.trim())
    ) {
      if (goes) throw new Error(`Invalid signInMethods on installation ${row.id}`);
      continue;
    }
    for (const method of methods) {
      if (goes) removed.add(method);
      else {
        const packages = remaining.get(method) ?? new Set<string>();
        packages.add(row.packageName);
        remaining.set(method, packages);
      }
    }
  }

  if (!removed.size) return [];
  const suppliers = listSuppliers();
  const lost: string[] = [];
  for (const method of removed) {
    const survivors = remaining.get(method);
    if (survivors?.has(packageName)) continue;
    const matching = suppliers.filter((supplier) => supplier.signInId === method);
    const own = matching.find((supplier) => supplier.packageName === packageName);
    // Only a successful read can rule out dependence or confirm a replacement.
    if (own && (await suppliesClient(own)) === false) continue;
    const others = matching.filter((supplier) => survivors?.has(supplier.packageName));
    if (!(await Promise.all(others.map(suppliesClient))).includes(true)) lost.push(method);
  }
  return lost;
}

export async function countPeopleWhoOnlySignInThrough(packageName: string, installationId?: string): Promise<number> {
  const methods = await removedMethods(packageName, installationId);
  if (methods.length === 0) return 0;

  const { betterAuthDb } = await import("@/lib/better-auth-db");
  // Better Auth keeps a password in a row of its own, with the provider "credential".
  const result = await betterAuthDb.execute<{ people: number }>(sql`
    SELECT count(DISTINCT a."userId")::int AS people
    FROM public."account" a
    WHERE a."providerId" IN (${sql.join(methods.map((method) => sql`${method}`), sql`, `)})
      AND NOT EXISTS (
        SELECT 1 FROM public."account" p
        WHERE p."userId" = a."userId" AND p."providerId" = 'credential' AND p."password" IS NOT NULL
      )
  `);
  const people = result.rows[0]?.people;
  if (typeof people !== "number" || !Number.isSafeInteger(people) || people < 0) {
    throw new Error("Invalid sign-in account count");
  }
  return people;
}
