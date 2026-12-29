import "server-only";

// The one answer to "is this connector ready for this person". The callers move
// to it one by one; the card on the Connectors page is the first.
//
// A connector states its own readiness through the SDK capability
// `connector-readiness` (ConnectorReadinessProvider). The provider of the
// version installed for the person answers. A connector without one keeps its
// built-in probe where there is one, else it reads "not connected". Where the
// person has no installation it can use, only a bundled connector is read
// further: another scope's installation never answers. The installations are
// read once, and that one reading decides all of this.
//
// A provider fails closed: whatever goes wrong reads "not connected" with
// `unknown` (the check failed). The log names the package and the error name or
// refusal code only, because a provider may put a secret into a message.

import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import type { ConnectorReadinessProvider } from "@cinatra-ai/sdk-extensions";
import type { ActorContext } from "@/lib/authz/actor-context";
import {
  getConnectorReadinessProbe,
  isConnectorInstalled,
  type ConnectorReadiness,
} from "@/lib/connectors-registry.server";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { pickSingleLiveRowAcrossOrgs } from "@/lib/extension-install-anchor";
import {
  buildActorScopeForPick,
  isInstallRowAddressableByActor,
  pickActiveInstall,
} from "@/lib/extension-install-resolution";
import { resolveVersionKeyedCapabilityProviders } from "@/lib/extension-version-keyed-serving";

export const CONNECTOR_READINESS_CAPABILITY_ID = "connector-readiness";

const FAILED_CHECK: ConnectorReadiness = { connected: false, unknown: true };

function errorName(err: unknown): string {
  try {
    return err instanceof Error ? String(err.name) : typeof err;
  } catch {
    return "unknown";
  }
}

type InstallRow = Awaited<ReturnType<typeof readInstalledExtensionsByPackageName>>[number];

/** Whether this row's version can be the one registered under the package name. */
function mayBeRegistered(row: InstallRow): boolean {
  return row.isDefault !== false && (row.status === "active" || row.status === "locked");
}

function warn(packageId: string, what: string, detail = ""): void {
  console.warn("[connector-readiness] \"%s\": %s (reading not connected)", packageId, what, detail);
}

function registeredForEveryone(packageId: string): unknown {
  return resolveCapabilityProviders(CONNECTOR_READINESS_CAPABILITY_ID).find(
    (candidate) => candidate.packageName === packageId,
  );
}

/** Only `connected` and `connectedLabel` of an answer are kept. */
async function readProvider(
  packageId: string,
  provider: unknown,
  userId: string | null,
): Promise<ConnectorReadiness> {
  const impl = (provider as { impl?: Partial<ConnectorReadinessProvider> }).impl;
  const read = impl?.read;
  if (typeof read !== "function") {
    warn(packageId, "its provider has no read function");
    return FAILED_CHECK;
  }
  const answer = (await read.call(impl, { userId })) as unknown;
  const { connected, connectedLabel } = (answer ?? {}) as Record<string, unknown>;
  if (
    typeof connected !== "boolean" ||
    (connectedLabel !== undefined && typeof connectedLabel !== "string")
  ) {
    warn(packageId, "its provider returned a malformed value");
    return FAILED_CHECK;
  }
  return connectedLabel === undefined ? { connected } : { connected, connectedLabel };
}

export async function readConnectorReadiness(
  packageId: string,
  ctx: { userId: string | null; actor: ActorContext | null | undefined },
): Promise<ConnectorReadiness> {
  const builtIn = () => getConnectorReadinessProbe(packageId)({ userId: ctx.userId });
  try {
    let rows: InstallRow[];
    try {
      rows = await readInstalledExtensionsByPackageName(packageId);
    } catch (err) {
      // Which version answers cannot be said, nor whether the person has the
      // connector at all. Only one bundled in the image is known to be there,
      // and only its built-in answer does not depend on the installations.
      if (!isConnectorInstalled(packageId)) {
        warn(packageId, "its installation could not be read", errorName(err));
        return FAILED_CHECK;
      }
      console.warn("[connector-readiness] \"%s\": %s", packageId, "its installation could not be read", errorName(err));
      return await builtIn();
    }
    const scope = ctx.actor ? buildActorScopeForPick(ctx.actor) : null;
    const install = scope && pickActiveInstall(rows, scope);
    if (!install) {
      // A row of the person's own that is not in force turns the connector off.
      const turnedOff = rows.some(
        (row) => row.isDefault !== false && scope !== null && isInstallRowAddressableByActor(row, scope),
      );
      if (turnedOff || !isConnectorInstalled(packageId)) return { connected: false };
    }

    let provider: unknown;
    if (install?.isDefault === false) {
      const served = resolveVersionKeyedCapabilityProviders(
        packageId,
        install.version ?? null,
        CONNECTOR_READINESS_CAPABILITY_ID,
      );
      if (served.kind === "refuse" && served.code !== "NO_SUCH_HANDLER") {
        warn(packageId, "the installed version cannot be served", served.code);
        return FAILED_CHECK;
      }
      provider = served.kind === "serve" ? served.value[0] : undefined;
    } else {
      // One version is registered under the package name, and the loader's pick
      // says of which installation. It answers only for that installation. With
      // no installation, it is the bundled copy's while no other can hold it.
      const isTheirs = install
        ? pickSingleLiveRowAcrossOrgs(rows)?.id === install.id
        : !rows.some(mayBeRegistered);
      provider = isTheirs ? registeredForEveryone(packageId) : undefined;
    }
    return provider ? await readProvider(packageId, provider, ctx.userId) : await builtIn();
  } catch (err) {
    warn(packageId, "the check failed", errorName(err));
    return FAILED_CHECK;
  }
}
