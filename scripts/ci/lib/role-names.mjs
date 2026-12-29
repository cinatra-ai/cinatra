// cinatra#8164. A role or a finding source in core that is made of the words of one package's name.
import typescript from "typescript";

const ts = typescript;

export const ROLE_NAME_RULE = "role-named-after-pack";

/** The same name written as a value. Its own rule id, because the base guard never lets a rule gain entries. */
export const ROLE_VALUE_RULE = "role-value-named-after-pack";

/** The types that list core's roles and finding sources. */
const LISTS = new Set(["KnownAgentRole", "CoreFindingSource", "OptionalExtensionRole", "ReviewFindingSource", "ReviewLaneSource"]);

/** A variable that lists roles or finding sources as values, such as `CORE_REPAIRABLE_PRODUCED_ROLES`. */
const LIST_NAME_RE = /(?:^|_)(?:ROLES|SOURCES)$/;

/** The functions that find an extension by a role, which is their first argument. */
const CALLS = new Set([
  "requireAgentRole",
  "findAgentRole",
  "agentRoleDirSlug",
  "requireExtensionRole",
  "resolveExtensionRole",
  "resolveExtensionRoleArtifactType",
]);

const wordsOf = (name) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The packages whose name `name` is made of: every word of the short name stands in it, in any order.
 *  A word that the short name holds twice has to stand once: `skill-maple-draft` is made of the words
 *  of `skill-maple-draft-skill`.
 *  A short name of two words, such as `maple-agent`, is one ordinary word and a kind, so there
 *  `name` must have no other word. */
export function packagesOfRoleName(name, packs) {
  const held = wordsOf(name);
  return [...packs]
    .filter((pack) => {
      const words = wordsOf(pack.replace(/^@[^/]+\//, ""));
      return words.every((word) => held.includes(word)) && (words.length > 2 || held.length === words.length);
    })
    .sort();
}

/** The value without parentheses, `as`, `satisfies`, `<T>` and `!`. */
function plain(node) {
  let at = node;
  while (at && (ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isTypeAssertionExpression(at) || ts.isNonNullExpression(at))) at = at.expression;
  return at;
}

/** The string members of a type: the type itself, or a member of a union. */
export function stringMembers(type) {
  if (ts.isParenthesizedTypeNode(type)) return stringMembers(type.type);
  if (ts.isUnionTypeNode(type)) return type.types.flatMap(stringMembers);
  return ts.isLiteralTypeNode(type) && ts.isStringLiteralLike(type.literal) ? [type.literal] : [];
}

/** The value itself, if it is a plain string. */
function plainString(value) {
  const at = plain(value);
  return at && ts.isStringLiteralLike(at) ? [at] : [];
}

/** The plain strings of a list as written: `[…]`, `new Set([…])` or `Object.freeze([…])`. */
function listedStrings(value) {
  const at = plain(value);
  if (!at) return [];
  if (ts.isArrayLiteralExpression(at)) return at.elements.flatMap(plainString);
  const wraps = ts.isNewExpression(at) ? at.expression.getText() === "Set" : ts.isCallExpression(at) && at.expression.getText() === "Object.freeze";
  return wraps ? listedStrings(at.arguments?.[0]) : [];
}

/** The name of the function that a call names, plainly or as a method. */
function calleeName(call) {
  const callee = plain(call.expression);
  return (ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : null)?.text;
}

/** The names that one node writes in a type of LISTS or hands to a function of CALLS. */
function roleNames(node) {
  if (ts.isTypeAliasDeclaration(node)) return LISTS.has(node.name.text) ? stringMembers(node.type) : [];
  return ts.isCallExpression(node) && CALLS.has(calleeName(node)) ? plainString(node.arguments[0]) : [];
}

/** The names that one node writes as a value: in a list, as a source, or handed to `restampLaneSource`. */
function roleValues(node) {
  if (ts.isCallExpression(node)) return calleeName(node) === "restampLaneSource" ? plainString(node.arguments[1]) : [];
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) && LIST_NAME_RE.test(node.name.text) ? listedStrings(node.initializer) : [];
  if (!ts.isPropertyAssignment(node) || !(ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) return [];
  if (node.name.text === "source") return plainString(node.initializer);
  return node.name.text === "producedTypes" ? listedStrings(node.initializer) : [];
}

/** Every role and finding source of one file that is made of the words of a package of `packs`. */
export function scanRoleNames(source, { packs, occurrenceDetail }) {
  const counts = new Map();
  const findings = [];
  function visit(node) {
    const names = [...roleNames(node).map((at) => [ROLE_NAME_RULE, at]), ...roleValues(node).map((at) => [ROLE_VALUE_RULE, at])];
    for (const [rule, at] of names) {
      const owners = packagesOfRoleName(at.text, packs);
      if (owners.length === 0) continue;
      findings.push({
        rule,
        file: source.fileName,
        line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
        detail: occurrenceDetail(counts, rule, `${at.text} (${owners.join(", ")})`),
        message: `Core names a role or a finding source with the words of ${owners.join(", ")}, so name it after the duty.`,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
