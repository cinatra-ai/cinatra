// cinatra#7772. Share the gate's parsed tree and per-file occurrence numbering.
import typescript from "typescript";

const ts = typescript;

export const ADDRESS_SHORT_NAME_RULE = "connector-short-name-in-core-address";

export function addressContext({ combined, shortNames, routes, occurrenceDetail }) {
  const names = new Set(combined.keys());
  for (const [name, owners] of shortNames) {
    if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(name) && owners.some((p) => p.endsWith("-connector"))) names.add(name);
  }
  // routeEntryFiles also returns layouts, error boundaries and other framework entries.
  const folders = routes
    .filter((file) => /\/(?:page|route)\.[^.]+$/.test(file))
    .map((file) => file.split("/").slice(2, -1).filter((part) => !part.startsWith("@") && !/^\(.*\)$/.test(part)));
  return { names, folders, occurrenceDetail };
}

function served(folders, segments, index) {
  return folders.some((route) =>
    route[index] === segments[index] &&
    segments.slice(0, index).every((part, i) => route[i] === part || /^\[.+\]$/.test(route[i])),
  );
}

function isModuleName(node) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return parent.parent.argument === parent;
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) return false;
  const callee = parent.expression;
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");
}

// Keep a substitution inside the segment or value it touches. Its spelling can never
// equal a short name. An origin belongs in the detail but takes no route folder.
function address(node) {
  const parts = ts.isTemplateExpression(node)
    ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)]
    : [node.text];
  const start = parts[0] || parts[1];
  if (!start || !/^\/(?!\/)/.test(start)) return null;
  const [whole] = parts.join("${}").split("#", 1);
  const mark = whole.indexOf("?");
  const path = mark < 0 ? whole : whole.slice(0, mark);
  const [origin, ...segments] = path.split("/");
  return { path, origin, segments, query: mark < 0 ? "" : whole.slice(mark + 1) };
}

export function scanAddressShortNames(source, { names, folders, occurrenceDetail }) {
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
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && !isModuleName(node)) read(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}
