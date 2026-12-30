// What a connector's own manifest declares about its tools and its connection
// (cinatra#5317): `cinatra.mcpPrimitivePrefixes`, `cinatra.consumesConnectionFrom`
// and `cinatra.connectionConfigurationOnly`. The fields and their rule are stated
// in scripts/extensions/lib/connector-connection-fields.mjs.
//
// Where the declaration comes from (as for `cinatra.consumes`,
// src/lib/extension-declared-consumes.ts):
//   - a compiled-in connector: the generated map
//     `GENERATED_CONNECTOR_CONNECTION_DECLARATIONS`
//     (src/lib/generated/extensions.server.ts), written by the manifest generator;
//   - a connector of the runtime package store: the store record's
//     `connectorConnectionDeclaration`, read from the materialized manifest at
//     discovery (src/lib/extension-store-io.ts).
//
// `readDeclaredConnectorConnection` HAS NO CALLER IN THE PRODUCT YET: the connector
// list takes the fields from the catalog (packages/connectors-catalog), to which the
// build adds the connectors that need no hand entry
// (scripts/extensions/lib/built-in-connectors.mjs). The state of a connector without
// a check in core, and the start of a run that requires it, read the declaration on
// the install record (src/lib/connector-stored-connection.server.ts). A field that
// is not declared is `null` here, which is not the same as an empty prefix list, so
// a later reader can tell "no tools" from "nothing said".

import { connectorConnectionProblems } from "../../scripts/extensions/lib/connector-connection-fields.mjs";

export type DeclaredConnectorConnection = {
  /** The starts of the names of the tools this connector owns; `[]` = no tools. */
  mcpPrimitivePrefixes: readonly string[] | null;
  /** The connector whose connection this one uses. */
  consumesConnectionFrom: { packageName: string; connectorKey: string } | null;
  connectionConfigurationOnly: boolean | null;
};

/**
 * `@scope/slug` → `slug`, the key a connector has in core. It reads the name
 * after the scope, whatever the scope is.
 */
export function connectorKeyFromPackageName(packageName: string): string {
  const slash = packageName.lastIndexOf("/");
  return slash >= 0 ? packageName.slice(slash + 1) : packageName;
}

/**
 * What the connector declares, or `null` when it declares none of the fields.
 *
 * `record` is the store record of the installed version, when there is one: its
 * own manifest decides, also when it declares nothing, so the version built into
 * the image never answers for it. Without a record the generated map answers.
 *
 * A declaration that breaks the rule is refused by the install and by the
 * generator; one that stands in the store from before is reported and read as
 * not declared.
 */
export async function readDeclaredConnectorConnection(
  packageName: string,
  record?: object,
): Promise<DeclaredConnectorConnection | null> {
  let raw: Record<string, unknown> | undefined;
  if (record !== undefined) {
    raw = (record as { connectorConnectionDeclaration?: Record<string, unknown> }).connectorConnectionDeclaration;
  } else {
    const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
    raw = Object.hasOwn(generated, packageName) ? generated[packageName] : undefined;
  }
  if (raw === undefined) return null;
  const problems = connectorConnectionProblems(raw, packageName);
  if (problems.length > 0) {
    console.warn(`[connector-connection-declaration] ${packageName}: not read. ${problems.join(" ")}`);
    return null;
  }
  const prefixes = raw.mcpPrimitivePrefixes as string[] | undefined;
  const from = raw.consumesConnectionFrom as string | undefined;
  return {
    // A copy: the caller never holds the list of the record or of the generated map.
    mcpPrimitivePrefixes: prefixes === undefined ? null : [...prefixes],
    consumesConnectionFrom:
      from === undefined ? null : { packageName: from, connectorKey: connectorKeyFromPackageName(from) },
    connectionConfigurationOnly: (raw.connectionConfigurationOnly as boolean | undefined) ?? null,
  };
}
