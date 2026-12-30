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

import { types } from "node:util";

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness } from "@/lib/connectors-registry.server";
import { resolveActiveInstallForActor } from "@/lib/extension-install-resolution";
import { readVersionKeyedReadiness } from "@/lib/extension-version-keyed-serving";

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

/** Asks what a version registered, and copies its answer. A promise in place of a value is never one. */
async function plainAnswer(impl: unknown, userId: string | null): Promise<ConnectorReadiness | "malformed"> {
  const read = field(impl, "read");
  if (typeof read !== "function" || typeof field(impl, "then") === "function") {
    ignoreLateFailure(impl);
    return "malformed";
  }
  let answer: unknown;
  try {
    answer = await Reflect.apply(read, impl, [{ userId }]);
  } catch {
    return "malformed";
  }
  const connected = field(answer, "connected");
  const connectedLabel = field(answer, "connectedLabel");
  return typeof connected === "boolean" && (connectedLabel === undefined || typeof connectedLabel === "string")
    ? { connected, connectedLabel }
    : "malformed";
}

/** Reads one field once. A field that cannot be read is null, which is no valid value of any of them. */
function field(holder: unknown, name: string): unknown {
  try {
    const value = (holder as Record<string, unknown>)[name];
    ignoreLateFailure(value);
    return value;
  } catch {
    return null;
  }
}

/** A promise that nobody waits for may fail later without an unhandled error. */
function ignoreLateFailure(value: unknown): void {
  try {
    if (types.isPromise(value)) Promise.prototype.then.call(value, undefined, () => undefined);
  } catch {
    // This promise takes no handler.
  }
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
  const answer = await plainAnswer(own.impl, ctx.userId);
  if (answer !== "malformed") return answer;
  console.warn('[connector-readiness] "%s": its own answer failed, so it reads not connected', packageId);
  return { connected: false, unknown: true };
}
