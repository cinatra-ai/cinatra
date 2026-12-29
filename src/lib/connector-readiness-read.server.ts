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

import type { ConnectorReadinessProvider } from "@cinatra-ai/sdk-extensions";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness } from "@/lib/connectors-registry.server";
import { resolveActiveInstallForActor } from "@/lib/extension-install-resolution";
import {
  hasVersionKeyedCapabilityProvider,
  resolveVersionKeyedCapabilityProviders,
} from "@/lib/extension-version-keyed-serving";

const CAPABILITY = "connector-readiness";

/** The answer of the version this person uses, when that is not the default one. */
async function ownAnswerOfVersion(
  packageId: string,
  actor: ActorContext | null | undefined,
): Promise<ConnectorReadinessProvider | null> {
  // Without a version that registered an answer the installations are not read.
  if (!hasVersionKeyedCapabilityProvider(packageId, CAPABILITY)) return null;
  let install: Awaited<ReturnType<typeof resolveActiveInstallForActor>>;
  try {
    install = await resolveActiveInstallForActor(packageId, actor);
  } catch {
    console.warn('[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', packageId);
    return null;
  }
  if (!install || install.isDefault) return null;
  const served = resolveVersionKeyedCapabilityProviders(packageId, install.version, CAPABILITY);
  return served.kind === "serve" ? (served.value[0]?.impl as ConnectorReadinessProvider) : null;
}

export async function readConnectorReadiness(
  packageId: string,
  ctx: { userId: string | null; actor: ActorContext | null | undefined },
  builtIn: () => ConnectorReadiness | Promise<ConnectorReadiness>,
): Promise<ConnectorReadiness> {
  const own = await ownAnswerOfVersion(packageId, ctx.actor);
  if (own === null) return builtIn();
  try {
    const answer: unknown = await own.read({ userId: ctx.userId });
    const { connected, connectedLabel } = answer as { connected: unknown; connectedLabel?: unknown };
    if (typeof connected === "boolean" && (connectedLabel === undefined || typeof connectedLabel === "string")) {
      return { connected, connectedLabel };
    }
  } catch {
    // Read below, together with a malformed answer.
  }
  console.warn('[connector-readiness] "%s": its own answer failed, so it reads not connected', packageId);
  return { connected: false, unknown: true };
}
