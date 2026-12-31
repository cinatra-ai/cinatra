import "server-only";

// Whether a connector is ready for a person, as its card on the Connectors page
// says it.
//
// A connector can answer that itself, with the SDK capability
// `connector-readiness`. Its answer counts in TWO cases, in which it is certain
// which installation it belongs to:
//   - The installation this person uses is not the default version of the package.
//     What such a version registered is kept under the package and the version.
//   - The copy that is part of the image is the only installation of the package,
//     this person can use it, and it is the copy that runs in this process. The
//     loader knows that only where the image recorded a digest of the copy, so
//     never in development.
//
// In every other case the caller's built-in answer is read, as before. That
// includes a version that is not loaded or registered no answer, a default
// version from any other source, and installations that cannot be read.
//
// What a connector registered is taken over once, at the registration. Of its
// answer, each field is read once and checked. The label is drawn on the card, so
// only a count is taken over, as the built-in answers give one. Any other text is
// left out, and the card says "connected".
//
// An answer that fails or is malformed reads "not connected". The log names the
// package only: what a connector throws may carry a secret.

import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { isStaticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness } from "@/lib/connectors-registry.server";
import { readImageCopyReadiness } from "@/lib/extension-capabilities-registry";
import { buildActorScopeForPick, pickActiveInstall } from "@/lib/extension-install-resolution";
import { readVersionKeyedReadiness } from "@/lib/extension-version-keyed-serving";
import { canWaitFor, lookAfter, take, type RegisteredReadiness } from "@/lib/foreign-value";

/** The installation whose own answer counts: a version that is not the default one, or the image's copy by its row. */
type Asked = { version: string } | { imageCopy: string };

/**
 * The installation this person uses, when its own answer counts. A default counts whenever this person can use it,
 * whatever its source and the order of the stored rows. Beside the image's copy, a row in any status but `archived`
 * is a second installation, whoever can use it.
 */
async function installationThatMayAnswer(
  packageId: string,
  actor: ActorContext | null | undefined,
): Promise<Asked | null> {
  // Without a registered answer the installations are not read.
  if (!actor || (readVersionKeyedReadiness(packageId).size === 0 && !readImageCopyReadiness(packageId))) return null;
  let rows: Awaited<ReturnType<typeof readInstalledExtensionsByPackageName>>;
  try {
    rows = await readInstalledExtensionsByPackageName(packageId);
  } catch {
    console.warn('[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', packageId);
    return null;
  }
  const scope = buildActorScopeForPick(actor);
  // Each default is asked by itself, so no other row decides whether this person can use it.
  const usableDefault = rows.find((row) => row.isDefault !== false && pickActiveInstall([row], scope));
  if (usableDefault) {
    const onlyOne = rows.filter((row) => row.status !== "archived").length === 1;
    return onlyOne && isStaticBundleAnchorSource(usableDefault.source) ? { imageCopy: usableDefault.id } : null;
  }
  const version = pickActiveInstall(rows, scope)?.version;
  return version ? { version } : null;
}

/** What that installation has registered now. */
function registeredBy(packageId: string, asked: Asked): RegisteredReadiness | undefined {
  if ("version" in asked) return readVersionKeyedReadiness(packageId).get(asked.version);
  const copy = readImageCopyReadiness(packageId);
  return copy?.installId === asked.imageCopy ? copy.registered : undefined;
}

/** A whole number above zero, of at most six digits. */
const COUNT = /^[1-9][0-9]{0,5}$/;

/** Asks what a connector registered, and copies its answer. A promise in place of a value is never one. */
async function plainAnswer(
  { impl, read, isPromise }: RegisteredReadiness,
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
    if (lookAfter(answer)) {
      if (!canWaitFor(answer)) return "malformed";
      answer = await answer;
    }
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
  const asked = await installationThatMayAnswer(packageId, ctx.actor);
  // Looked up right before the call: it can be replaced or taken down while the installations are read.
  const own = asked === null ? undefined : registeredBy(packageId, asked);
  if (own === undefined) return builtIn();
  const answer = await plainAnswer(own, ctx.userId);
  if (answer !== "malformed") return answer;
  console.warn('[connector-readiness] "%s": its own answer failed, so it reads not connected', packageId);
  return { connected: false, unknown: true };
}
