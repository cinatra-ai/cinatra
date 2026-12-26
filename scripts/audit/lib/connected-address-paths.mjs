import ts from "typescript";

const K = ts.SyntaxKind;
const literal = (n) => n && ts.isStringLiteralLike(n) ? n.text : undefined;

function nameOf(n, unwrap) {
  if (ts.isElementAccessExpression(n)) return literal(unwrap(n.argumentExpression));
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.name)) return n.name.text;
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

function pathname(text, joined) {
  try {
    if (joined) return text.startsWith("/") ? new URL(origin + text).pathname : undefined;
    const url = new URL(text, origin + "/");
    if (url.origin === origin) return url.pathname;
  } catch {
    return undefined;
  }
}

const fields = new Set(["instanceUrl", "serverUrl", "siteUrl"]);

const addition = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;
const helper = /^(?:trim|strip|normali[sz]e|canonicali[sz]e|parse|resolve|String$)/;

// Index declarations before looking up uses, including names declared later.
// Only a simple const supplies a value. Other bindings stop the lookup.
function bindingsIn(sf) {
  const scopes = new WeakMap();
  function bind(scope, name, value) {
    if (!ts.isIdentifier(name)) {
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) bind(scope, element.name);
      }
      return;
    }
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(name.text, value);
  }
  function scopeOf(node, hoisted = false) {
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isClassStaticBlockDeclaration(p)) return p;
      if (hoisted) {
        // A var belongs to the function body, outside the nested blocks
        // but out of scope in the function's parameter defaults.
        if (ts.isFunctionLike(p)) return p.body;
      } else if (ts.isBlock(p) || ts.isCaseBlock(p) || ts.isForStatement(p) ||
        ts.isForInStatement(p) || ts.isForOfStatement(p)) return p;
    }
  }
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n)) {
      const list = n.parent;
      if (ts.isCatchClause(list)) bind(list, n.name);
      else if (ts.isVariableDeclarationList(list)) {
        const scope = scopeOf(list, !(list.flags & ts.NodeFlags.BlockScoped));
        bind(scope, n.name, list.flags & ts.NodeFlags.Const ? n.initializer : undefined);
      }
    } else if (ts.isParameter(n)) bind(n.parent, n.name);
    else if (n.name && (ts.isFunctionExpression(n) || ts.isClassExpression(n))) bind(n, n.name);
    else if (n.name && (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) ||
      ts.isImportClause(n) || ts.isImportSpecifier(n) || ts.isNamespaceImport(n) ||
      ts.isImportEqualsDeclaration(n))) bind(scopeOf(n), n.name);
  });
  return (id) => {
    for (let p = id.parent; p; p = p.parent) {
      const scope = scopes.get(p);
      if (scope?.has(id.text)) return scope.get(id.text);
    }
  };
}

function addressReader(sf, unwrap) {
  let lookup;
  const values = new WeakMap();
  function constant(init) {
    if (!init) return false;
    if (values.has(init)) return values.get(init);
    values.set(init, false); // A reference back to this initializer closes a cycle.
    let first = unwrap(init);
    if (ts.isTemplateExpression(first) && !first.head.text) first = first.templateSpans[0].expression;
    else {
      while (addition(first)) first = unwrap(first.left);
    }
    const result = savedAddress(first);
    values.set(init, result);
    return result;
  }
  function savedAddress(expr) {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) {
      if (fields.has(e.text)) return true;
      lookup ??= bindingsIn(sf);
      return constant(lookup(e));
    }
    if (ts.isBinaryExpression(e)) {
      return [K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind) && savedAddress(e.left);
    }
    if (ts.isNewExpression(e)) {
      const ctor = unwrap(e.expression);
      return ts.isIdentifier(ctor) && ctor.text === "URL" && e.arguments?.length === 1 && savedAddress(e.arguments[0]);
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      if (name && helper.test(name) && savedAddress(e.arguments[0])) return true;
      return (["replace", "replaceAll", "trim", "trimEnd"].includes(method) ||
        (method === "toString" && !e.arguments.length)) && savedAddress(callee.expression);
    }
    const field = nameOf(e, unwrap);
    return fields.has(field) || (["origin", "href", "pathname"].includes(field) && savedAddress(e.expression));
  }
  return savedAddress;
}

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
  const savedAddress = addressReader(sf, unwrap);
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name: enclosingName(n), path });
  }
  walk(sf, (n) => {
    if (ts.isTemplateExpression(n) && !n.head.text && n.parent.template !== n &&
        savedAddress(n.templateSpans[0].expression)) {
      report(n, readPath(pieces(n).slice(2), true));
    } else if (addition(n) && !leftSpine.has(n)) {
      const [first, ...rest] = operands(n, unwrap, leftSpine);
      if (savedAddress(first)) report(n, readPath(rest.flatMap(pieces), true));
    } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === "URL" &&
        savedAddress(n.arguments?.[1])) {
      const arg = unwrap(n.arguments[0]);
      report(n, readPath(operands(arg, unwrap, leftSpine).flatMap(pieces), false));
    }
  });
  return findings;
}
