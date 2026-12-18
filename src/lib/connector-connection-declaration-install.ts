import "server-only";

// The declared connection fields of a connector on its install record
// (cinatra#5317, step 1) — the reading from a materialized package and the
// install pipeline's finalize-seam write with its rollback.
//
// What a connector's own manifest declares about its tools and its connection
// (`cinatra.mcpPrimitivePrefixes`, `cinatra.consumesConnectionFrom`,
// `cinatra.connectionConfigurationOnly`, and any further field the one shared
// rule names, scripts/extensions/lib/connector-connection-fields.mjs) is stamped
// on the installed_extension row where the access declaration is stamped: the
// install finalize seam (here), the boot registration of the built-in connectors
// (static-bundle-lifecycle.ts) and the dev setup (dev-auto-setup.ts). The writer
// is the lifecycle primitive's `recordExtensionConnectorConnectionDeclaration`,
// which judges the value again. No reader uses the column yet.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { connectorConnectionDeclarationOf } from "../../scripts/extensions/lib/connector-connection-fields.mjs";

/**
 * The declared connection fields of the package materialized at `storeDir`:
 * `undefined` when it is no connector (or has no readable manifest), `null` for
 * a connector that declares none of the fields, else the fields as written.
 * The kind is the manifest's own `cinatra.kind`.
 */
export async function readConnectorConnectionDeclarationFromStore(
  storeDir: string,
): Promise<Record<string, unknown> | null | undefined> {
  let manifest: { cinatra?: { kind?: unknown } } | null;
  try {
    manifest = JSON.parse(await readFile(path.join(storeDir, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const cinatra = manifest?.cinatra;
  if (!cinatra || cinatra.kind !== "connector") return undefined;
  return connectorConnectionDeclarationOf("connector", cinatra) ?? null;
}

/** The install pipeline deps of the declared connection fields (all optional: a no-op when unwired). */
export type ConnectorConnectionDeclarationInstallDeps = {
  /** Read the declared fields of the materialized package (see readConnectorConnectionDeclarationFromStore). */
  readConnectorConnectionDeclaration?: (storeDir: string) => Promise<Record<string, unknown> | null | undefined>;
  /** Stamp the fields on the SAME (package, org) row the provenance write binds. */
  persistConnectorConnectionDeclaration?: (input: {
    packageName: string;
    orgId: string | null;
    declaration: Record<string, unknown> | null;
  }) => Promise<void>;
  /** The row's CURRENT value, captured before the finalize seam overwrites it. */
  readCurrentConnectorConnectionDeclaration?: (
    packageName: string,
    orgId: string | null,
  ) => Promise<Record<string, unknown> | null>;
};

export type ConnectorConnectionDeclarationAtInstall = {
  /** Stamp the NEW declaration at the finalize seam (no-op for another kind or when unwired). */
  persist(): Promise<void>;
  /** On a failed UPDATE, put the captured prior value back; a failure reports through `onFailure`, never throws. */
  restore(onFailure: (reason: string) => void): Promise<void>;
};

/**
 * Read the NEW declaration of the materialized package and, for an update,
 * capture the row's prior value — BEFORE the finalize seam writes. The result
 * carries the finalize-seam write and the rollback, so the pipeline holds one
 * value for both.
 */
export async function captureConnectorConnectionDeclaration(
  deps: object,
  input: { packageName: string; orgId: string | null; storeDir: string; isUpdate: boolean },
): Promise<ConnectorConnectionDeclarationAtInstall> {
  const d = deps as ConnectorConnectionDeclarationInstallDeps;
  const read = d.readConnectorConnectionDeclaration ?? readConnectorConnectionDeclarationFromStore;
  const declaration = d.persistConnectorConnectionDeclaration ? await read(input.storeDir) : undefined;
  const prior =
    declaration !== undefined && input.isUpdate
      ? ((await d.readCurrentConnectorConnectionDeclaration?.(input.packageName, input.orgId)) ?? null)
      : null;
  let written = false;
  return {
    async persist() {
      if (declaration === undefined || !d.persistConnectorConnectionDeclaration) return;
      await d.persistConnectorConnectionDeclaration({ packageName: input.packageName, orgId: input.orgId, declaration });
      written = true;
    },
    async restore(onFailure) {
      if (!written || !input.isUpdate || !d.persistConnectorConnectionDeclaration) return;
      try {
        await d.persistConnectorConnectionDeclaration({
          packageName: input.packageName,
          orgId: input.orgId,
          declaration: prior,
        });
      } catch (err) {
        onFailure(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
