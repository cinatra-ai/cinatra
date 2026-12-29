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
// An answer that fails or is malformed reads "not connected". The log names the
// package only: what a connector throws may carry a secret.

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness } from "@/lib/connectors-registry.server";
import { resolveActiveInstallForActor } from "@/lib/extension-install-resolution";
import {
  ignoreLateFailure,
  readVersionKeyedReadiness,
} from "@/lib/extension-version-keyed-serving";

/** The version this person uses, when that is not the default one and a version registered an answer. */
async function versionThatMayAnswer(
  packageId: string,
  actor: ActorContext | null | undefined,
): Promise<string | null> {
  // Without a version that registered an answer the installations are not read.
  if (readVersionKeyedReadiness(packageId).size === 0) return null;
  let install: Awaited<ReturnType<typeof resolveActiveInstallForActor>>;
  try {
    install = await resolveActiveInstallForActor(packageId, actor);
  } catch {
    console.warn('[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', packageId);
    return null;
  }
  return install?.version && !install.isDefault ? install.version : null;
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
  try {
    const answer = (await own({ userId: ctx.userId })) as { connected: unknown; connectedLabel?: unknown };
    const connected = answer.connected;
    ignoreLateFailure(connected);
    const connectedLabel = answer.connectedLabel;
    ignoreLateFailure(connectedLabel);
    if (typeof connected === "boolean" && (connectedLabel === undefined || typeof connectedLabel === "string")) {
      return { connected, connectedLabel };
    }
  } catch {
    // Read below, together with a malformed answer.
  }
  console.warn('[connector-readiness] "%s": its own answer failed, so it reads not connected', packageId);
  return { connected: false, unknown: true };
}
