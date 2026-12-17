// The three optional fields a connector declares about its tools and its
// connection (cinatra#5317), and the ONE rule that judges them:
//
//   cinatra.mcpPrimitivePrefixes        a list of non-empty strings: the starts of
//                                       the names of the tools this connector owns.
//                                       `[]` says "no tools of its own"; leaving the
//                                       field out says nothing.
//   cinatra.consumesConnectionFrom      the full package name of the connector whose
//                                       connection this one uses, for a connector
//                                       that holds no connection of its own.
//   cinatra.connectionConfigurationOnly a boolean: the setup configures an OAuth
//                                       client and connects no account.
//
// Read by the manifest generator (a source checkout and the packages built into
// the image) and by the install road (src/lib/extension-kind-role-install-gate.ts),
// so both refuse the same value with the same sentence. Not yet read by the check
// that runs in a connector's own repository (conformance-rules.mjs).
//
// WHAT A PREFIX LOOKS LIKE. The rule asks only for non-empty strings, but what
// reads prefixes relies on more:
//   - every reader compares with `startsWith`, the longest prefix winning
//     (`buildCapabilityKeyResolver` in src/lib/connector-inventory.server.ts,
//     `oasConnectorCandidates` in scripts/extensions/inventory.mjs). Without a
//     trailing underscore, "example" would also claim the tool "examples_list";
//   - an empty prefix would claim every tool, so the readers drop it and the rule
//     refuses it;
//   - the inventory looks only at names of the form `[a-z][a-z0-9]*_[a-z0-9_]+`,
//     so a prefix with a capital letter never matches there.
// So write it in lower case with a trailing underscore: "example_".
//
// Plain JavaScript without imports: the generator runs before any install.

/** The fields, in the order they are read and reported. */
export const CONNECTOR_CONNECTION_FIELDS = Object.freeze(["mcpPrimitivePrefixes", "consumesConnectionFrom", "connectionConfigurationOnly"]);

// The scoped shape the connector handler requires of a connector's own package
// name (SCOPED_PACKAGE_NAME_RE in packages/extensions/src/connector-handler.ts).
const SCOPED_PACKAGE_NAME_RE = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/**
 * The fields of one `cinatra` block that are present, values as written, or
 * `undefined` when the package is no connector or declares none of them.
 * @param {unknown} kind the kind the product treats the package as
 * @param {unknown} cin the `cinatra` block
 * @returns {Record<string, unknown> | undefined}
 */
export function connectorConnectionDeclarationOf(kind, cin) {
  if (kind !== "connector" || cin === null || typeof cin !== "object" || Array.isArray(cin)) return undefined;
  const block = /** @type {Record<string, unknown>} */ (cin);
  const declared = CONNECTOR_CONNECTION_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(block, field));
  return declared.length === 0 ? undefined : Object.fromEntries(declared.map((field) => [field, block[field]]));
}

/**
 * The problems of a declaration (`connectorConnectionDeclarationOf`), one full
 * sentence each; empty when it is sound or absent.
 * @param {Record<string, unknown> | undefined} declaration
 * @param {unknown} ownName the package's own name
 * @returns {string[]}
 */
export function connectorConnectionProblems(declaration, ownName) {
  if (declaration === undefined) return [];
  /** @param {string} field */
  const has = (field) => Object.prototype.hasOwnProperty.call(declaration, field);
  /** @type {string[]} */
  const problems = [];
  if (has("mcpPrimitivePrefixes")) {
    const prefixes = declaration.mcpPrimitivePrefixes;
    if (!Array.isArray(prefixes) || !prefixes.every((p) => typeof p === "string" && p.length > 0)) {
      problems.push(`cinatra.mcpPrimitivePrefixes must be a list of non-empty strings, such as ["example_"], or [] for a connector without tools; it is ${JSON.stringify(prefixes)}.`);
    }
  }
  if (has("consumesConnectionFrom")) {
    const from = declaration.consumesConnectionFrom;
    if (typeof from !== "string" || !SCOPED_PACKAGE_NAME_RE.test(from)) {
      problems.push(`cinatra.consumesConnectionFrom must be the full package name of a connector, such as "@example/mail-connector"; it is ${JSON.stringify(from)}.`);
    } else if (from === ownName) {
      problems.push(`cinatra.consumesConnectionFrom must name another connector; ${JSON.stringify(from)} is this package itself.`);
    }
  }
  if (has("connectionConfigurationOnly") && typeof declaration.connectionConfigurationOnly !== "boolean") {
    problems.push(`cinatra.connectionConfigurationOnly must be true or false; it is ${JSON.stringify(declaration.connectionConfigurationOnly)}.`);
  }
  return problems;
}
