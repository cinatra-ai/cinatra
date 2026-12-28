// cinatra#8164. A role or a finding source in core that is made of the words of one package's name.
import typescript from "typescript";

const ts = typescript;

export const ROLE_NAME_RULE = "role-named-after-pack";

/** The types that list core's roles and finding sources. */
const LISTS = new Set(["KnownAgentRole", "OptionalExtensionRole", "ReviewFindingSource", "ReviewLaneSource"]);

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

/** The role that a call of a function of CALLS hands over as a plain string. */
function calledRole(call) {
  const callee = plain(call.expression);
  const name = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : null;
  const role = name && CALLS.has(name.text) ? plain(call.arguments[0]) : null;
  return role && ts.isStringLiteralLike(role) ? [role] : [];
}

/** Every role and finding source of one file that is made of the words of a package of `packs`. */
export function scanRoleNames(source, { packs, occurrenceDetail }) {
  const counts = new Map();
  const findings = [];
  function visit(node) {
    const names = ts.isTypeAliasDeclaration(node) && LISTS.has(node.name.text) ? stringMembers(node.type) : ts.isCallExpression(node) ? calledRole(node) : [];
    for (const at of names) {
      const owners = packagesOfRoleName(at.text, packs);
      if (owners.length === 0) continue;
      findings.push({
        rule: ROLE_NAME_RULE,
        file: source.fileName,
        line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
        detail: occurrenceDetail(counts, ROLE_NAME_RULE, `${at.text} (${owners.join(", ")})`),
        message: `Core names a role or a finding source with the words of ${owners.join(", ")}, so name it after the duty.`,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
