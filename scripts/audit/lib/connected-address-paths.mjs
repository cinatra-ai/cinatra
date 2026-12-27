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

function pathname(text, joined, base) {
  try {
    if (joined) return text.startsWith("/") ? new URL(origin + text).pathname : undefined;
    const url = new URL(text, origin + (base || "/"));
    if (url.origin === origin) return url.pathname;
  } catch {
    return undefined;
  }
}

const fields = new Set(["instanceUrl", "serverUrl", "siteUrl"]);

const addition = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;
const helper = /^(?:trim|strip|normali[sz]e|canonicali[sz]e|parse|resolve|String$)/;

function fileChecker(sf) {
  const host = {
    getSourceFile: (name) => (name === sf.fileName ? sf : undefined),
    fileExists: (name) => name === sf.fileName,
    readFile: (name) => (name === sf.fileName ? sf.text : undefined),
    getDefaultLibFileName: () => "no-library",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const options = { noLib: true, noResolve: true, allowJs: true, jsx: ts.JsxEmit.Preserve, types: [] };
  return ts.createProgram([sf.fileName], options, host).getTypeChecker();
}

// Undefined means no address. Null means an address whose path is incomplete.
// Keep the original pieces so a later join can distinguish expressions from text.
function addressReader(sf, unwrap) {
  let checker;
  const values = new WeakMap();
  function constant(id) {
    checker ??= fileChecker(sf);
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
        !ts.isVariableDeclarationList(decl.parent) || (decl.flags & ts.NodeFlags.Ambient) ||
        (decl.parent.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || !decl.initializer) return;
    const init = unwrap(decl.initializer);
    if (values.has(init)) return values.get(init);
    values.set(init, undefined); // Stop cycles.
    const [first, parts] = splitJoin(init, unwrap);
    let result = savedAddress(first);
    if (result && parts.length) {
      result = result.concat(parts);
      if (pathText(result, "${}", true) === undefined) result = null;
    }
    values.set(init, result);
    return result;
  }
  function savedAddress(expr) {
    const e = unwrap(expr);
    if (!e) return;
    if (ts.isIdentifier(e)) return fields.has(e.text) ? [] : constant(e);
    if (ts.isBinaryExpression(e)) {
      if ([K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind)) return savedAddress(e.left);
      return;
    }
    if (ts.isNewExpression(e)) {
      const ctor = unwrap(e.expression);
      if (ts.isIdentifier(ctor) && ctor.text === "URL" && e.arguments?.length === 1) return savedAddress(e.arguments[0]);
      return;
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      if (name && helper.test(name)) {
        const address = savedAddress(e.arguments[0]);
        if (address !== undefined) return address;
      }
      if (["replace", "replaceAll", "trim", "trimEnd"].includes(method) ||
          (method === "toString" && !e.arguments.length)) return savedAddress(callee.expression);
      return;
    }
    const field = nameOf(e, unwrap);
    if (fields.has(field)) return [];
    if (["href", "pathname"].includes(field)) return savedAddress(e.expression);
    if (field === "origin" && savedAddress(e.expression) !== undefined) return [];
  }
  return savedAddress;
}

// Only descend the left spine. A right-hand addition is a separate join.
function operands(e, unwrap, leftSpine) {
  const parts = [];
  while (addition(e)) {
    parts.push(unwrap(e.right));
    e = unwrap(e.left);
    if (addition(e)) leftSpine?.add(e);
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

function splitJoin(e, unwrap, leftSpine) {
  if (ts.isTemplateExpression(e) && !e.head.text) return [e.templateSpans[0].expression, pieces(e).slice(2)];
  const [first, ...rest] = operands(e, unwrap, leftSpine);
  return [first, rest.flatMap(pieces)];
}

function pathText(parts, marker, requireFull, text = "") {
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      if (/[?#]/.test(part)) break;
    } else if (text.endsWith("/")) text += marker;
    else return requireFull ? undefined : text;
  }
  return text;
}

function readPath(base, parts, joined) {
  if (base === undefined) return;
  if (base === null) {
    if (joined || !pathText(parts, "", false).startsWith("/")) return;
    base = [];
  }
  // Keep the marker distinct from literal text, including across operands.
  const literals = base.concat(parts).filter((part) => typeof part === "string").join("");
  let marker = "__dynamic__";
  while (literals.includes(marker)) marker += "_";
  const own = pathText(base, marker, true);
  const prefix = joined ? own : "";
  if (/[?#]/.test(prefix)) return;
  const text = pathText(parts, marker, false, prefix);
  if (!text.slice(prefix.length).split(/[?#]/)[0]) return;
  const path = pathname(text, joined, own);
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
    if ((ts.isTemplateExpression(n) && !n.head.text && n.parent.template !== n) ||
        (addition(n) && !leftSpine.has(n))) {
      const [first, parts] = splitJoin(n, unwrap, leftSpine);
      report(n, readPath(savedAddress(first), parts, true));
    } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === "URL") {
      const base = savedAddress(n.arguments?.[1]);
      if (base === undefined) return;
      const arg = unwrap(n.arguments[0]);
      report(n, readPath(base, operands(arg, unwrap, leftSpine).flatMap(pieces), false));
    }
  });
  return findings;
}
