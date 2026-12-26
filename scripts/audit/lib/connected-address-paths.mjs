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

const origin = "http://core.invalid";

function pathname(text, joined = false) {
  try {
    if (joined) return text.startsWith("/") ? new URL(origin + text).pathname : undefined;
    const url = new URL(text, origin + "/");
    if (url.origin === origin) return url.pathname;
  } catch {
    return undefined;
  }
}

function tablePaths(obj, name, report, unwrap) {
  const strings = [];
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const value = unwrap(p.initializer);
    if (ts.isObjectLiteralExpression(value)) tablePaths(value, name, report, unwrap);
    if (!ts.isStringLiteralLike(value)) continue;
    const path = value.text.startsWith("/") && pathname(value.text);
    strings.push({ p, path: path && segments(path).length >= 2 ? path : undefined });
  }
  const all = strings.every(({ path }) => path);
  for (const { p, path } of strings) {
    if (path && (all || /^(path|.*Path)$/.test(nameOf(p)))) report(p, path, name);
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

// Only descend the left spine. A right-hand addition is a separate join.
function operands(e, unwrap, leftSpine) {
  const parts = [];
  while (addition(e)) {
    parts.push(unwrap(e.right));
    e = unwrap(e.left);
    if (addition(e)) leftSpine.add(e);
  }
  parts.push(e);
  return parts.reverse();
}

function pieces(e) {
  if (!ts.isTemplateExpression(e)) return [literal(e) ?? e];
  const parts = [e.head.text];
  for (const span of e.templateSpans) parts.push(span.expression, span.literal.text);
  return parts;
}

function readPath(parts, joined) {
  // Keep the marker distinct from literal text, including across operands.
  const literals = parts.filter((part) => typeof part === "string").join("");
  let marker = "__dynamic__";
  while (literals.includes(marker)) marker += "_";
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") text += part;
    else if (text.endsWith("/")) text += marker;
    else break;
  }
  const path = pathname(text, joined);
  const first = path && segments(path)[0];
  if (first && !first.startsWith(marker)) return path.replaceAll(marker, "${}");
}

export function readPaths(sf, fields, serves, unwrap, enclosingName) {
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path, name) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name: name ?? enclosingName(n), path });
  }
  walk(sf, (n) => {
    if (ts.isTemplateExpression(n) && !n.head.text && n.parent.template !== n &&
        savedAddress(n.templateSpans[0].expression, fields, unwrap)) {
      report(n, readPath(pieces(n).slice(2), true));
    } else if (addition(n) && !leftSpine.has(n)) {
      const [first, ...rest] = operands(n, unwrap, leftSpine);
      if (savedAddress(first, fields, unwrap)) report(n, readPath(rest.flatMap(pieces), true));
    } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "URL" &&
        savedAddress(n.arguments?.[1], fields, unwrap)) {
      const arg = unwrap(n.arguments[0]);
      report(n, readPath(operands(arg, unwrap, leftSpine).flatMap(pieces), false));
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (n.parent.flags & ts.NodeFlags.Const)) {
      const init = unwrap(n.initializer);
      if (init && ts.isObjectLiteralExpression(init)) tablePaths(init, n.name.text, report, unwrap);
    }
  });
  return findings;
}
