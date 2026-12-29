// cinatra#8164. A role or a finding source in core that is made of the words of one package's name.
import typescript from "typescript";
import { KIND_SUFFIX_RE } from "./pack-leaf-reading.mjs";

const ts = typescript;

export const ROLE_NAME_RULE = "role-named-after-pack";

/** The same name written as a value. Its own rule id, because the base guard never lets a rule gain entries. */
export const ROLE_VALUE_RULE = "role-value-named-after-pack";

/** The types that list core's roles and finding sources. */
const LISTS = new Set(["KnownAgentRole", "CoreFindingSource", "OptionalExtensionRole", "ReviewFindingSource", "ReviewLaneSource"]);

/** A variable that lists roles or finding sources as values, such as `CORE_REPAIRABLE_PRODUCED_ROLES`. */
const LIST_NAME_RE = /(?:^|_)(ROLES|SOURCES)$/;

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

/** The packages whose own words `name` consists of: the words of the short name without the last one, the word for its kind.
 *  An earlier word that is the same stays: `skill-maple-draft`, not `maple-draft`, for `skill-maple-draft-skill`.
 *  They have to be two at least, and `name` must have no other word: `maple-notes` for `maple-notes-agent`. */
export function packagesOfRoleNameWithoutKind(name, packs) {
  const held = new Set(wordsOf(name));
  return [...packs].filter((pack) => {
    const kind = KIND_SUFFIX_RE.exec(pack)?.[1];
    const own = new Set(wordsOf(pack.replace(/^@[^/]+\//, "").replace(KIND_SUFFIX_RE, "")));
    return kind !== undefined && own.size > 1 && own.size === held.size && [...own].every((word) => held.has(word));
  });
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

/** Whether an import or a taken apart object gives a name another one: `{ findAgentRole as find }`, `{ findAgentRole: find }`. */
const isRenaming = (node) => (ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.propertyName !== undefined && ts.isIdentifier(node.name);

/** A reader of the name that a plain name has where it comes from. Each name is looked up in its own scope by
 *  TypeScript's checker, which is made only for a file that renames to or from a function that is read here. */
function originReader(source, checkerOf) {
  const isRead = (name) => CALLS.has(name) || name === "restampLaneSource";
  const names = new Set();
  (function visit(node) {
    if (isRenaming(node) && (isRead(node.propertyName.text) || isRead(node.name.text))) names.add(node.name.text);
    ts.forEachChild(node, visit);
  })(source);
  return (id) => {
    const declaration = names.has(id.text) ? checkerOf(source).getSymbolAtLocation(id)?.declarations?.find(isRenaming) : undefined;
    return declaration?.propertyName.text ?? id.text;
  };
}

/** The name of the function that a call names, plainly, under another name or as a method. */
function calleeName(call, originOf) {
  const callee = plain(call.expression);
  if (ts.isIdentifier(callee)) return originOf(callee);
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
}

/** The names that one node writes in a type of LISTS or hands to a function of CALLS. */
function roleNames(node, originOf) {
  if (ts.isTypeAliasDeclaration(node)) return LISTS.has(node.name.text) ? stringMembers(node.type) : [];
  return ts.isCallExpression(node) && CALLS.has(calleeName(node, originOf)) ? plainString(node.arguments[0]) : [];
}

/** The names that one node writes as a value in a list of roles. */
function listedRoles(node) {
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) && LIST_NAME_RE.exec(node.name.text)?.[1] === "ROLES" ? listedStrings(node.initializer) : [];
  return propertyName(node) === "producedTypes" ? listedStrings(node.initializer) : [];
}

/** The names that one node writes as a finding source: in a list, as a property, or handed to `restampLaneSource`. */
function sourceValues(node, originOf) {
  if (ts.isCallExpression(node)) return calleeName(node, originOf) === "restampLaneSource" ? plainString(node.arguments[1]) : [];
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) && LIST_NAME_RE.exec(node.name.text)?.[1] === "SOURCES" ? listedStrings(node.initializer) : [];
  return propertyName(node) === "source" ? plainString(node.initializer) : [];
}

/** The name of a property with a value, unless it stands in brackets. */
function propertyName(node) {
  return ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) ? node.name.text : undefined;
}

/** Every role and finding source of one file that is made of the words of a package of `packs`. `checkerOf` gives
 *  the TypeScript checker of a parsed file. */
export function scanRoleNames(source, { packs, occurrenceDetail, checkerOf }) {
  const counts = new Map();
  const findings = [];
  const originOf = originReader(source, checkerOf);
  function visit(node) {
    // A value that says where something came from is often plain words, so it is read with the kind only.
    const names = [
      ...roleNames(node, originOf).map((at) => [ROLE_NAME_RULE, at, true]),
      ...listedRoles(node).map((at) => [ROLE_VALUE_RULE, at, true]),
      ...sourceValues(node, originOf).map((at) => [ROLE_VALUE_RULE, at, false]),
    ];
    for (const [rule, at, isRole] of names) {
      const owners = [...new Set([...packagesOfRoleName(at.text, packs), ...(isRole ? packagesOfRoleNameWithoutKind(at.text, packs) : [])])].sort();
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
