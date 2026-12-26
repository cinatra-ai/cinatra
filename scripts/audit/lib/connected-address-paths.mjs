import ts from "typescript";

const K = ts.SyntaxKind;
const nameOf = (n) => n?.name?.text ?? n?.text;
const literal = (n) => n && ts.isStringLiteralLike(n) ? n.text : undefined;

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function stringType(t) {
  if (!t) return false;
  if (ts.isParenthesizedTypeNode(t)) return stringType(t.type);
  return t.kind === K.StringKeyword || (ts.isUnionTypeNode(t) && t.types.some(stringType));
}

export function deriveFields(sf, fields, unwrap) {
  const add = (name) => {
    if (/^.+(?:Url|Uri|Origin)$/.test(name)) fields.add(name);
  };
  function members(t) {
    if (ts.isParenthesizedTypeNode(t)) return members(t.type);
    if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.forEach(members);
    for (const p of t.members ?? []) {
      if (ts.isPropertySignature(p) && stringType(p.type)) add(nameOf(p));
    }
  }
  walk(sf, (n) => {
    if ((ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) &&
        /(Instance|Connection|Server).*(Row|Record|State)$/.test(n.name.text)) {
      members(n.type ?? n);
    }
    if (!ts.isCallExpression(n) || !/table$/i.test(nameOf(n.expression))) return;
    const [table, columns] = n.arguments;
    if (!/instance|connection|server/i.test(literal(table)) || !columns || !ts.isObjectLiteralExpression(columns)) return;
    for (const p of columns.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      let e = unwrap(p.initializer);
      while (ts.isCallExpression(e)) {
        if (nameOf(e.expression) === "text") add(nameOf(p));
        if (!ts.isPropertyAccessExpression(e.expression)) break;
        e = e.expression.expression;
      }
    }
  });
}

const segments = (path) => path.split("/").filter(Boolean);
export function coreRoutes(files) {
  const routes = files.filter((f) => /^src\/app\/(?:.*\/)?(page|route)\.(tsx?|jsx?)$/.test(f))
    .map((f) => f.split("/").slice(2, -1).filter((s) => !/^\(.*\)$|^@/.test(s)));
  return (path) => {
    const parts = segments(path);
    return routes.some((route) => {
      for (const [i, s] of route.entries()) {
        if (s.startsWith("[[...")) return true;
        if (s.startsWith("[...")) return i < parts.length;
        const part = parts[i];
        if (!part || (!s.startsWith("[") && (part.includes("${}") || part !== s))) return false;
      }
      return route.length === parts.length;
    });
  };
}

function tablePaths(obj, name, report, unwrap) {
  const strings = [];
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const value = unwrap(p.initializer);
    if (ts.isObjectLiteralExpression(value)) tablePaths(value, name, report, unwrap);
    if (ts.isStringLiteralLike(value)) strings.push(p);
  }
  const absolute = (p) => {
    const path = unwrap(p.initializer).text.split(/[?#]/)[0];
    return /^\/[^/]/.test(path) && segments(path).length >= 2;
  };
  const all = strings.every(absolute);
  for (const p of strings) {
    if (absolute(p) && (all || /^(path|.*Path)$/.test(nameOf(p)))) report(p, unwrap(p.initializer).text, name);
  }
}

function savedAddress(expr, fields, unwrap) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return fields.has(e.text);
  if (ts.isPropertyAccessExpression(e)) return fields.has(e.name.text);
  if (ts.isElementAccessExpression(e)) return fields.has(literal(unwrap(e.argumentExpression)));
  return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) &&
    ["replace", "replaceAll", "trim", "trimEnd"].includes(e.expression.name.text) &&
    savedAddress(e.expression.expression, fields, unwrap);
}

const addition = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;

// Keep substitutions as expressions. Only + operands and template text are flattened.
function collectParts(e, parts, inner, unwrap) {
  if (addition(e) || ts.isTemplateExpression(e)) inner.push(e);
  if (addition(e)) {
    collectParts(unwrap(e.left), parts, inner, unwrap);
    collectParts(unwrap(e.right), parts, inner, unwrap);
  } else if (ts.isTemplateExpression(e)) {
    if (e.head.text) parts.push(e.head.text);
    for (const span of e.templateSpans) parts.push(span.expression, span.literal.text);
  } else {
    parts.push(literal(e) ?? e);
  }
}

function pathText(parts) {
  let path = "";
  for (const part of parts) {
    if (typeof part === "string") path += part;
    else if (path.endsWith("/")) path += "${}";
    else break;
  }
  return path;
}

export function readPaths(sf, fields, serves, unwrap, enclosingName) {
  const findings = [];
  const consumed = new WeakSet();
  function report(n, text, name = enclosingName(n)) {
    const path = text.split(/[?#]/)[0];
    // The first segment is literal: `address + "/" + id` names no path.
    if (!/^\/[^/$]/.test(path) || serves(path)) return;
    findings.push({ file: sf.fileName, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, name, path });
  }
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (n.parent.flags & ts.NodeFlags.Const)) {
      const init = unwrap(n.initializer);
      if (init && ts.isObjectLiteralExpression(init)) tablePaths(init, n.name.text, report, unwrap);
    }
    if (consumed.has(n)) return;
    if (addition(n) || (ts.isTemplateExpression(n) && !ts.isTaggedTemplateExpression(n.parent))) {
      const parts = [], inner = [];
      collectParts(n, parts, inner, unwrap);
      const first = parts.shift();
      if (typeof first !== "string" && savedAddress(first, fields, unwrap)) {
        // One join, one finding. Without an address in front, the inner parts are read on their own.
        for (const part of inner) consumed.add(part);
        report(n, pathText(parts));
      }
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "URL" &&
        savedAddress(n.arguments?.[1], fields, unwrap)) {
      const arg = unwrap(n.arguments[0]);
      if (!ts.isStringLiteralLike(arg) && !(ts.isTemplateExpression(arg) && arg.head.text)) return;
      const parts = [], inner = [];
      collectParts(arg, parts, inner, unwrap);
      for (const part of inner) consumed.add(part);
      const path = pathText(parts);
      if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/|[?#]|\.\.)/i.test(path)) return;
      report(n, path.startsWith("/") ? path : "/" + path.replace(/^\.\//, ""));
    }
  });
  return findings;
}
