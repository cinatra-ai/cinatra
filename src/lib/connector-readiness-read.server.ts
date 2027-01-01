import "server-only";

// Whether a connector is ready for a person, as its card on the Connectors page
// says it.
//
// A connector can answer that itself, with the SDK capability
// `connector-readiness`. Its answer counts in ONE case: the installation this
// person uses is not the default version of the package. What such a version
// registered is kept under the package and the version, so it is certain that
// the answer is its own.
//
// In every other case the caller's built-in answer is read, as before. That
// includes a version that is not loaded or registered no answer, and
// installations that cannot be read. An answer registered under the package name
// alone is never asked here: it does not say which installation it belongs to.
//
// The label is drawn on the card, so only a count is taken over, as the built-in
// answers give one. Any other text is left out, and the card says "connected".
//
// An answer that fails or is malformed reads "not connected". The log names the
// package only: what a connector throws may carry a secret.

import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness } from "@/lib/connectors-registry.server";
import { buildActorScopeForPick, pickActiveInstall } from "@/lib/extension-install-resolution";
import { readVersionKeyedReadiness, type VersionKeyedReadiness } from "@/lib/extension-version-keyed-serving";
import { lookAfter, take } from "@/lib/foreign-value";

/**
 * The version this person uses, when that is not the default one and a version registered an answer. The default
 * counts whenever this person can use it, whatever its source and the order of the stored rows.
 */
async function versionThatMayAnswer(
  packageId: string,
  actor: ActorContext | null | undefined,
): Promise<string | null> {
  // Without a version that registered an answer the installations are not read.
  if (!actor || readVersionKeyedReadiness(packageId).size === 0) return null;
  let rows: Awaited<ReturnType<typeof readInstalledExtensionsByPackageName>>;
  try {
    rows = await readInstalledExtensionsByPackageName(packageId);
  } catch {
    console.warn('[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', packageId);
    return null;
  }
  const scope = buildActorScopeForPick(actor);
  // Each default is asked by itself, so no other row decides whether this person can use it.
  if (rows.some((row) => row.isDefault !== false && pickActiveInstall([row], scope))) return null;
  return pickActiveInstall(rows, scope)?.version ?? null;
}

/** A whole number above zero, of at most six digits. */
const COUNT = /^[1-9][0-9]{0,5}$/;

/** Asks what a version registered, and copies its answer. A promise in place of a value is never one. */
async function plainAnswer(
  { impl, read, isPromise }: VersionKeyedReadiness,
  userId: string | null,
): Promise<ConnectorReadiness | "malformed"> {
  if (isPromise || typeof read !== "function") return "malformed";
  let answer = take(() => Reflect.apply(read, impl, [{ userId }])) as {
    connected: unknown;
    connectedLabel: unknown;
    then?: unknown;
  };
  try {
    // Only a real promise is waited for. `await` would call the `then` of any other object, and drop what it throws.
    if (lookAfter(answer)) answer = await answer;
  } catch (thrown) {
    lookAfter(thrown);
    return "malformed";
  }
  // Both fields are taken before the answer is judged, so a promise in one is looked after in any case.
  const connected = take(() => answer.connected);
  const connectedLabel = take(() => answer.connectedLabel);
  // `await` leaves a promise without a usable `then` as it is.
  if (lookAfter(answer) || take(() => answer.then) !== undefined) return "malformed";
  if (typeof connected !== "boolean") return "malformed";
  if (connectedLabel === undefined) return { connected };
  if (typeof connectedLabel !== "string") return "malformed";
  return COUNT.test(connectedLabel) ? { connected, connectedLabel } : { connected };
}

export async function readConnectorReadiness(
  packageId: string,
  ctx: { userId: string | null; actor: ActorContext | null | undefined },
  builtIn: () => ConnectorReadiness | Promise<ConnectorReadiness>,
): Promise<ConnectorReadiness> {
  const version = await versionThatMayAnswer(packageId, ctx.actor);
  // Looked up right before the call: the version can be replaced or removed while the installations are read.
  const own = version === null ? undefined : readVersionKeyedReadiness(packageId).get(version);
  if (own === undefined) return builtIn();
  const answer = await plainAnswer(own, ctx.userId);
  if (answer !== "malformed") return answer;
  console.warn('[connector-readiness] "%s": its own answer failed, so it reads not connected', packageId);
  return { connected: false, unknown: true };
}
