import "server-only";

import { sql } from "drizzle-orm";
import type { SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

function listSuppliers() {
  return resolveCapabilityProviders(SIGN_IN_CLIENT_CAPABILITY).flatMap(({ packageName, impl }) => {
    if (typeof impl !== "object" || impl === null) return [];
    const provider = impl as Partial<SignInClientProvider>;
    if (typeof provider.signInId !== "string" || typeof provider.readClient !== "function") return [];
    return [{ packageName, signInId: provider.signInId, readClient: provider.readClient.bind(provider) }];
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function suppliesClient(
  supplier: Pick<SignInClientProvider, "readClient"> & { packageName: string },
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Sign-in client read timed out")), 10_000);
      timer.unref?.();
    });
    const client = await Promise.race([supplier.readClient(), deadline]);
    if (client === null) return false;
    if (typeof client !== "object" || Array.isArray(client)) throw new Error("Invalid sign-in client");
    const { clientId, clientSecret } = client;
    if ([clientId, clientSecret].some((value) => value !== undefined && typeof value !== "string")) {
      throw new Error("Invalid sign-in credentials");
    }
    return Boolean(clientId?.trim() && clientSecret?.trim());
  } catch (error) {
    console.warn("[sign-in-use]", "read client", supplier.packageName, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function removedMethods(packageName: string, installationId?: string): Promise<string[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const removed = new Set<string>();
  const remaining = new Map<string, Set<string>>();
  // Another process may have restored a package missing from our registry.
  for (const row of await listInstalledExtensions()) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const declaration = row.connectorConnectionDeclaration;
    if (declaration == null) continue;
    const goes = row.packageName === packageName && (installationId === undefined || row.id === installationId);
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
  // Better Auth can never sign anyone in with a password hash outside this format.
  const result = await betterAuthDb.execute<{ people: number }>(sql`
    SELECT count(DISTINCT a."userId")::int AS people
    FROM public."account" a
    WHERE a."providerId" IN (${sql.join(methods.map((method) => sql`${method}`), sql`, `)})
      AND NOT EXISTS (
        SELECT 1 FROM public."account" p
        WHERE p."userId" = a."userId" AND p."providerId" = 'credential'
          AND p."password" ~ '^[^:]+:[0-9a-f]{128}(:|$)'
      )
  `);
  const people = result.rows[0]?.people;
  if (typeof people !== "number" || !Number.isSafeInteger(people) || people < 0) {
    throw new Error("Invalid sign-in account count");
  }
  return people;
}
