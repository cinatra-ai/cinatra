import ts from "typescript";

const K = ts.SyntaxKind;
const literal = (n) => n && ts.isStringLiteralLike(n) ? n.text : undefined;

function nameOf(n, unwrap) {
  if (ts.isElementAccessExpression(n)) return literal(unwrap(n.argumentExpression));
  if (!ts.isPropertyAssignment(n) && !ts.isPropertyAccessExpression(n)) return undefined;
  const key = n.name;
  if (ts.isComputedPropertyName(key)) return literal(unwrap(key.expression));
  return ts.isIdentifier(key) ? key.text : literal(key);
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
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
    if (path && (all || /(?:^path|Path)$/.test(nameOf(p, unwrap)))) report(p, path, name);
  }
}

const fields = new Set(["instanceUrl", "serverUrl", "siteUrl"]);

function savedAddress(expr, unwrap) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return fields.has(e.text);
  if (!ts.isCallExpression(e)) return fields.has(nameOf(e, unwrap));
  const callee = unwrap(e.expression);
  return ["replace", "replaceAll", "trim", "trimEnd"].includes(nameOf(callee, unwrap)) &&
    savedAddress(callee.expression, unwrap);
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
  // A standalone template still belongs to the URL reader and gets its own visit.
  if (parts.length && ts.isTemplateExpression(e)) return [];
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

export function readPaths(sf, serves, unwrap, enclosingName) {
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path, name) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name: name ?? enclosingName(n), path });
  }
  walk(sf, (n) => {
    if (ts.isTemplateExpression(n) && !n.head.text && n.parent.template !== n &&
        savedAddress(n.templateSpans[0].expression, unwrap)) {
      report(n, readPath(pieces(n).slice(2), true));
    } else if (addition(n) && !leftSpine.has(n)) {
      const [first, ...rest] = operands(n, unwrap, leftSpine);
      if (savedAddress(first, unwrap)) report(n, readPath(rest.flatMap(pieces), true));
    } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === "URL" &&
        savedAddress(n.arguments?.[1], unwrap)) {
      const arg = unwrap(n.arguments[0]);
      report(n, readPath(operands(arg, unwrap, leftSpine).flatMap(pieces), false));
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (n.parent.flags & ts.NodeFlags.Const)) {
      const init = unwrap(n.initializer);
      if (init && ts.isObjectLiteralExpression(init)) tablePaths(init, n.name.text, report, unwrap);
    }
  });
  return findings;
}
