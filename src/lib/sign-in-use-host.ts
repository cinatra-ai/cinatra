import "server-only";

// How many people could no longer sign in if a package went away.
//
// An OAuth connector supplies the client of a sign-in method under the
// `sign-in-client` capability. A person whose account has only that method, and
// no password, depends on the package. This is the host's reader behind
// `@cinatra-ai/extensions/sign-in-use`; it names no package and no method.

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

async function anySupplies(suppliers: Supplier[]): Promise<boolean> {
  if (suppliers.length === 0) return false;
  const { readEffectiveStatusByPackageNames } = await import("@cinatra-ai/extensions/canonical-store");
  const status = await readEffectiveStatusByPackageNames(suppliers.map((supplier) => supplier.packageName));
  const active = suppliers.filter((supplier) => status.get(supplier.packageName) === "active");
  return (await Promise.all(active.map(suppliesClient))).includes(true);
}

/**
 * The sign-in methods that only this package offers now. A client that cannot be
 * read counts as offered: the package may be what these people need.
 *
 * The same method of another package takes over only when its client can be read
 * and its stored status is active. This process may still have a package
 * registered that another process has archived.
 */
async function methodsOnlyThisPackageOffers(packageName: string): Promise<string[]> {
  const suppliers = listSuppliers();
  const methods: string[] = [];
  for (const own of suppliers.filter((supplier) => supplier.packageName === packageName)) {
    if ((await suppliesClient(own)) === false) continue;
    const others = suppliers.filter(
      (supplier) => supplier.packageName !== packageName && supplier.signInId === own.signInId,
    );
    if (!(await anySupplies(others))) methods.push(own.signInId);
  }
  return methods;
}

/** Rejects when the accounts cannot be read, so that the caller removes nothing. */
export async function countPeopleWhoOnlySignInThrough(packageName: string): Promise<number> {
  const methods = await methodsOnlyThisPackageOffers(packageName);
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
  return result.rows[0].people;
}
