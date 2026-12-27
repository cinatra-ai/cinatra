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
  // `start` also accepts a path that is the beginning of a route.
  return (path, start = false) => {
    const parts = segments(path);
    return routes.some((route) => {
      for (const [i, s] of route.entries()) {
        if (start && i === parts.length) return true;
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

// A record of a connected system holds its connection or its key beside its address.
const recordMark = /(?:connectionId|apiKey)$/i;

function isText(type) {
  if (!type) return false;
  if (ts.isParenthesizedTypeNode(type)) return isText(type.type);
  if (ts.isUnionTypeNode(type)) {
    return type.types.some(isText) && type.types.every((t) => isText(t) || t.kind === K.UndefinedKeyword ||
      (ts.isLiteralTypeNode(t) && t.literal.kind === K.NullKeyword));
  }
  return type.kind === K.StringKeyword;
}

/** The names of saved addresses that the record types of one file declare. */
export function recordAddressNames(sf) {
  const names = new Set();
  walk(sf, (n) => {
    if (!ts.isInterfaceDeclaration(n) && !ts.isTypeLiteralNode(n)) return;
    const members = n.members.filter((m) => ts.isPropertySignature(m) &&
      (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)));
    if (!members.some((m) => recordMark.test(m.name.text))) return;
    for (const m of members) if (m.name.text.endsWith("Url") && isText(m.type)) names.add(m.name.text);
  });
  return names;
}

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

function addressReader(sf, unwrap, names) {
  let checker;
  const values = new WeakMap();
  function constant(id) {
    checker ??= fileChecker(sf);
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
        !ts.isVariableDeclarationList(decl.parent) || (decl.flags & ts.NodeFlags.Ambient) ||
        (decl.parent.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || !decl.initializer) return false;
    const init = unwrap(decl.initializer);
    if (values.has(init)) return values.get(init);
    values.set(init, false); // Stop cycles.
    const result = savedAddress(init);
    values.set(init, result);
    return result;
  }
  function savedAddress(expr) {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) return names.has(e.text) || constant(e);
    if (ts.isBinaryExpression(e)) {
      if ([K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind)) return savedAddress(e.left);
      return false;
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      if (name && helper.test(name) && savedAddress(e.arguments[0])) return true;
      return ["replace", "replaceAll", "trim", "trimEnd"].includes(method) &&
        savedAddress(callee.expression);
    }
    const property = nameOf(e, unwrap);
    if (property === "origin" || property === "pathname") return savedAddress(e.expression);
    return names.has(property);
  }
  return savedAddress;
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

// Folders of the operating system. A text below one of them is a file path.
const systemFolder = /^\/(?:dev|etc|home|opt|proc|root|run|srv|sys|tmp|usr|var)\//;

/** The path tables of one file: `[node, name, path]` for each path text in the object of a const. */
function tablePaths(n, unwrap) {
  if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !ts.isVariableDeclarationList(n.parent) ||
      (n.parent.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) return [];
  const found = [];
  const read = (expr) => {
    const e = unwrap(expr);
    if (e && ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) if (ts.isPropertyAssignment(p)) read(p.initializer);
      return;
    }
    const text = literal(e);
    if (!text?.startsWith("/") || /\s/.test(text)) return;
    const path = pathname(text, false);
    if (path && !systemFolder.test(path) && segments(path).length > 1) found.push([e, n.name.text, path]);
  };
  const init = unwrap(n.initializer);
  const frozen = init && ts.isCallExpression(init) && nameOf(init.expression, unwrap) === "freeze" &&
    init.expression.expression.getText() === "Object";
  const table = frozen ? unwrap(init.arguments[0]) : init;
  if (table && ts.isObjectLiteralExpression(table)) read(table);
  return found;
}

export function readPaths(sf, serves, unwrap, enclosingName, recordNames = []) {
  const savedAddress = addressReader(sf, unwrap, new Set([...fields, ...recordNames]));
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path, name = enclosingName(n)) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name, path });
  }
  walk(sf, (n) => {
    for (const [text, name, path] of tablePaths(n, unwrap)) if (!serves(path, true)) report(text, path, name);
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
