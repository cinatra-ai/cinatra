// cinatra#7772. Share the gate's parsed tree and per-file occurrence numbering.
import typescript from "typescript";

const ts = typescript;

export const ADDRESS_SHORT_NAME_RULE = "connector-short-name-in-core-address";

export function addressContext({ literals, shortNames, routes, occurrenceDetail, unwrap }) {
  const names = new Set(literals.keys());
  for (const [name, owners] of shortNames) {
    if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(name) && owners.some((p) => p.endsWith("-connector"))) names.add(name);
  }
  // routeEntryFiles also returns layouts, error boundaries and other framework entries.
  const folders = routes
    .filter((file) => /\/(?:page|route)\.[^.]+$/.test(file))
    .map((file) => file.split("/").slice(2, -1).filter((part) => !part.startsWith("@") && !/^\(.*\)$/.test(part)));
  return { names, folders, occurrenceDetail, unwrap };
}

function served(folders, segments, index) {
  return folders.some((route) =>
    route[index] === segments[index] &&
    segments.slice(0, index).every((part, i) => route[i] === part || /^\[.+\]$/.test(route[i])),
  );
}

// The loaders of a module by its name: import(), require, module.require and each `.resolve`.
// The gate's `unwrap` takes brackets, casts and `!` off each part of the callee.
function isLoader(expression, unwrap) {
  const callee = unwrap(expression);
  const load = ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" ? unwrap(callee.expression) : callee;
  if (load.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(load) && load.text === "require")) return true;
  if (ts.isMetaProperty(load)) return load !== callee;
  if (!ts.isPropertyAccessExpression(load) || load.name.text !== "require") return false;
  const owner = unwrap(load.expression);
  return ts.isIdentifier(owner) && owner.text === "module";
}

const CHOICES = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);

// Whether `parent` passes the value of `node` on: brackets, a cast, a branch of a choice.
function passesOn(parent, node) {
  if (ts.isConditionalExpression(parent)) return parent.condition !== node;
  if (ts.isBinaryExpression(parent)) return CHOICES.has(parent.operatorToken.kind);
  return ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) ||
    ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent);
}

function isModuleName(literal, unwrap) {
  let node = literal;
  while (passesOn(node.parent, node)) node = node.parent;
  const { parent } = node;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isModuleDeclaration(parent)) return parent.name === node;
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return parent.parent.argument === parent;
  return ts.isCallExpression(parent) && parent.arguments[0] === node && isLoader(parent.expression, unwrap);
}

// Every written form the rule reads. JSX text counts only when it is all its element holds.
function isRead(node, unwrap) {
  if (ts.isJsxText(node)) return node.parent.children.length === 1;
  return (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isTemplateLiteralTypeNode(node)) && !isModuleName(node, unwrap);
}

// Keep a substitution inside the segment or value it touches. Its spelling can never
// equal a short name. An origin belongs in the detail but takes no route folder.
function address(node) {
  const parts = node.templateSpans
    ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)]
    : [ts.isJsxText(node) ? node.text.trim() : node.text];
  const start = parts[0] || parts[1];
  if (!start || !/^\/(?!\/)/.test(start)) return null;
  const [whole] = parts.join("${}").split("#", 1);
  const mark = whole.indexOf("?");
  const path = mark < 0 ? whole : whole.slice(0, mark);
  const [origin, ...segments] = path.split("/");
  return { path, origin, segments, query: mark < 0 ? "" : whole.slice(mark + 1) };
}

export function scanAddressShortNames(source, { names, folders, occurrenceDetail, unwrap }) {
  const rule = ADDRESS_SHORT_NAME_RULE;
  const counts = new Map();
  const findings = [];
  function read(node) {
    const value = address(node);
    if (!value) return;
    const { path, origin, segments, query } = value;
    const report = (prefix, name) => {
      findings.push({
        rule,
        file: source.fileName,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        detail: occurrenceDetail(counts, rule, `address ${prefix} names ${name}`),
        message: "Core writes one connector's name into an address, so read the address from the connector registry or the connector's declaration.",
      });
    };
    let prefix = origin;
    for (const [i, part] of segments.entries()) {
      prefix += "/" + part;
      if (names.has(part) && !served(folders, segments, i)) report(prefix, part);
    }
    for (const pair of query.split("&")) {
      const equals = pair.indexOf("=");
      if (equals < 0) continue;
      const name = pair.slice(equals + 1);
      if (names.has(name)) report(`${path}?${pair}`, name);
    }
  }
  function visit(node) {
    if (isRead(node, unwrap)) read(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
