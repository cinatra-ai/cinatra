import "server-only";

// What the card on the Connectors page says about a connector: ready or not.
//
// A connector can answer that itself, with the SDK capability
// `connector-readiness`. Its answer is asked in ONE case only: the image's copy
// of the package is its only installation, and that copy is what runs. In every
// other case the card reads the built-in answer, as before.
//
// An answer is registered under the package name, without its installation. So
// both sides are read, the registration last and without a pause before the call:
//   - the stored rows: the one row that is not archived is the image's copy;
//   - this process: the image's copy started without a failure, no load of another
//     installation of the package was tried, and nothing of it was taken down. An
//     archived or deleted installation can still be registered for a moment, after
//     its row says it is gone.
//
// An answer that fails or is malformed reads "not connected". The log names the
// package and the kind of the error only: a message or a name that the thrown
// error states itself may carry a secret.

import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { isStaticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";
import type { ConnectorReadinessProvider } from "@cinatra-ai/sdk-extensions";
import type {
  ConnectorReadiness,
  ConnectorReadinessContext,
  ConnectorReadinessProbe,
} from "@/lib/connectors-registry.server";
import {
  imageCopyIsInService,
  resolveCapabilityProviderOf,
} from "@/lib/extension-capabilities-registry";

const FAILED: ConnectorReadiness = { connected: false, unknown: true };

const registeredAnswer = (packageId: string) => resolveCapabilityProviderOf("connector-readiness", packageId);

function warn(packageId: string, what: string, detail: string): void {
  console.warn('[connector-readiness] "%s": %s (%s)', packageId, what, detail);
}

const KNOWN_ERRORS = [TypeError, RangeError, ReferenceError, SyntaxError, Error];

/** The kind of what was thrown, by its class; never a text it carries. */
function errorKind(err: unknown): string {
  try {
    return KNOWN_ERRORS.find((known) => err instanceof known)?.name ?? typeof err;
  } catch {
    return "unknown";
  }
}

/** Every status but `archived` counts as an installation, an unknown one too. */
async function onlyImageCopyIsInstalled(packageId: string): Promise<boolean> {
  try {
    const rows = await readInstalledExtensionsByPackageName(packageId);
    const [own, ...others] = rows.filter((row) => row.status !== "archived");
    return (
      own !== undefined &&
      others.length === 0 &&
      isStaticBundleAnchorSource(own.source) &&
      (own.status === "active" || own.status === "locked")
    );
  } catch (err) {
    warn(packageId, "its installations could not be read, so its own answer is not asked", errorKind(err));
    return false;
  }
}

export async function readConnectorCardReadiness(
  packageId: string,
  ctx: ConnectorReadinessContext,
  builtIn: ConnectorReadinessProbe,
): Promise<ConnectorReadiness> {
  // Without a registered answer of an image copy in service the rows are not read at all.
  if (!registeredAnswer(packageId) || !imageCopyIsInService(packageId)) return builtIn(ctx);
  if (!(await onlyImageCopyIsInstalled(packageId))) return builtIn(ctx);
  // Both are read again: they can change while the rows are read.
  const registered = registeredAnswer(packageId);
  if (!registered || !imageCopyIsInService(packageId)) return builtIn(ctx);
  try {
    const answer: unknown = await (registered.impl as ConnectorReadinessProvider).read({ userId: ctx.userId });
    const { connected, connectedLabel } = answer as { connected: unknown; connectedLabel?: unknown };
    if (typeof connected !== "boolean" || (connectedLabel !== undefined && typeof connectedLabel !== "string")) {
      throw new TypeError("malformed answer");
    }
    return { connected, connectedLabel };
  } catch (err) {
    warn(packageId, "its own answer failed, so it reads not connected", errorKind(err));
    return FAILED;
  }
}
