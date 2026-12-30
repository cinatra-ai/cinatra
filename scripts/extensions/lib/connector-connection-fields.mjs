// The optional fields a connector declares about its tools, its connection
// (cinatra#5317), its category (cinatra#7137), the outside system it connects to
// and who owns its settings (cinatra#7175), and the ONE rule that judges them:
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
//   cinatra.connectionKeys              a list of unique non-empty strings: the keys
//                                       under which the host stores this connector's
//                                       connections (such as ["exampleMail"]). Core
//                                       does not read it yet (cinatra#5317, step 4b).
//   cinatra.category                    which category the connector belongs to:
//                                       `is` (with `label` and, optionally,
//                                       `needsProvider`) for the category connector,
//                                       `provides` (a list) for a provider. Leaving
//                                       the field out means no category. The install
//                                       record keeps it; core does not use it yet
//                                       (cinatra#7137).
//   cinatra.outsideSystem               the name of the outside system this connector
//                                       connects to. `ordinaryWord` says the name is
//                                       also an ordinary word (default false).
//                                       The host checks and records it. No product
//                                       code reads it. A later border check will.
//   cinatra.settingsOwner               who owns the settings, keys and connections.
//                                       Use person, organization or installation,
//                                       or a list of at least two distinct owners
//                                       when each stored row states its owner.
//   cinatra.signInMethods               a non-empty list of unique sign-in method ids
//                                       for which this connector supplies the OAuth
//                                       client under the sign-in-client capability.
//
// Read by the manifest generator (a source checkout and the packages built into
// the image), by the install road (src/lib/extension-kind-role-install-gate.ts)
// and by the check that runs in a connector's own repository
// (scripts/extensions/conformance-gate.mjs, rule manifest.connector-connection-fields),
// so all three refuse the same value with the same sentence.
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
// The rule's code stands in conformance-rules.mjs, the one file of rules the
// check in a connector's own repository loads (its workflow fetches only that
// file); this module names it for the generator, the install road and the store.
// Both are plain JavaScript with no imports but Node's own: the generator runs
// before any install.

import { secretSettingsProblems } from "../../../packages/extensions/check/src/conformance-rules.mjs";

export {
  conflictingSecretPath,
  CONNECTOR_CONNECTION_FIELDS,
  connectorConnectionDeclarationOf,
  connectorConnectionProblems,
} from "../../../packages/extensions/check/src/conformance-rules.mjs";

/**
 * Check all settings paths before publishing any of them.
 * @param {string} packageName
 * @param {unknown} kind
 * @param {unknown} declaration
 * @returns {[string, string[]][]}
 */
export function secretSettingsEntries(packageName, kind, declaration) {
  const [problem] = secretSettingsProblems(kind, declaration);
  if (problem) throw new Error(`${packageName} ${problem}`);
  return Object.entries(/** @type {Record<string, string[]>} */ (declaration));
}
