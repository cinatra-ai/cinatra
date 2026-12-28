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

// `string`, also with `null` or `undefined`.
function isText(type) {
  const parts = type && ts.isUnionTypeNode(type) ? type.types : [type];
  const empty = (t) => t.kind === K.UndefinedKeyword || (ts.isLiteralTypeNode(t) && t.literal.kind === K.NullKeyword);
  return parts.some((t) => t?.kind === K.StringKeyword) && parts.every((t) => t.kind === K.StringKeyword || empty(t));
}

/** The names of saved addresses that the record types of one file declare. */
export function recordAddressNames(sf) {
  const names = [];
  walk(sf, (n) => {
    if (!ts.isInterfaceDeclaration(n) && !ts.isTypeLiteralNode(n)) return;
    const members = n.members.filter((m) => ts.isPropertySignature(m) &&
      (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)));
    if (!members.some((m) => recordMark.test(m.name.text))) return;
    for (const m of members) if (m.name.text.endsWith("Url") && isText(m.type)) names.push(m.name.text);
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

const addition = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;
// A template that holds values only, no text.
const valuesOnly = (e) => ts.isTemplateExpression(e) && !e.head.text && e.templateSpans.every((s) => !s.literal.text);

const isConst = (decl) => ts.isVariableDeclarationList(decl.parent) &&
  (decl.parent.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;

function addressReader(sf, unwrap, names) {
  let checker;
  let given;
  const known = new Set();
  let seen = new Set();
  const symbolOf = (id) => checker.getSymbolAtLocation(id);

  /** The names that `({ a, b: c, d = e } = value)` sets, each with a value. */
  function* taken(pattern, value) {
    for (const p of pattern.properties) {
      if (ts.isShorthandPropertyAssignment(p)) {
        const symbol = checker.getShorthandAssignmentValueSymbol(p);
        yield [symbol, value];
        yield [symbol, p.objectAssignmentInitializer];
      } else if (ts.isPropertyAssignment(p)) {
        // The walk visits the default in `b: c = e` as an assignment of its own.
        const target = unwrap(p.initializer);
        const name = ts.isBinaryExpression(target) ? unwrap(target.left) : target;
        if (ts.isIdentifier(name)) yield [symbolOf(name), value];
      }
    }
  }

  /** For each name of the file: the values assigned to it, and the calls of it. */
  function collect() {
    checker = fileChecker(sf);
    given = { assigned: new Map(), calls: new Map() };
    const add = (map, symbol, value) => {
      if (symbol) map.set(symbol, [...(map.get(symbol) ?? []), value]);
    };
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) {
        const left = unwrap(n.left);
        if (ts.isIdentifier(left)) add(given.assigned, symbolOf(left), n.right);
        if (ts.isObjectLiteralExpression(left)) for (const [symbol, value] of taken(left, n.right)) add(given.assigned, symbol, value);
      } else if (ts.isCallExpression(n) && ts.isIdentifier(unwrap(n.expression))) {
        add(given.calls, symbolOf(unwrap(n.expression)), n);
      }
    });
  }

  /** The arguments that calls in this file pass to a parameter. */
  function passed(param) {
    const fn = param.parent;
    const calls = [];
    const names = [fn.name];
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
      let outer = fn.parent;
      while (unwrap(outer) === fn) outer = outer.parent;
      if (ts.isVariableDeclaration(outer)) names.push(outer.name);
      // (function open(base) { ... })(address)
      if (ts.isCallExpression(outer) && unwrap(outer.expression) === fn) calls.push(outer);
    } else if (!ts.isFunctionDeclaration(fn)) return [];
    if (param.dotDotDotToken) return [];
    for (const name of names) if (name && ts.isIdentifier(name)) calls.push(...(given.calls.get(symbolOf(name)) ?? []));
    const at = fn.parameters.filter((p) => p.name.getText() !== "this").indexOf(param);
    return calls.map((call) => call.arguments[at]);
  }

  /** Every value that this file gives to a name. */
  function valuesOf(symbol, decl) {
    const assigned = given.assigned.get(symbol) ?? [];
    if (ts.isParameter(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...passed(decl), ...assigned];
    if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...assigned];
    // const { base } = parseAddress(address)
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && !decl.dotDotDotToken &&
        ts.isVariableDeclaration(decl.parent.parent)) {
      return [decl.parent.parent.initializer, decl.initializer, ...assigned];
    }
    return assigned;
  }

  function followed(id) {
    if (!checker) collect();
    const symbol = symbolOf(id);
    const decl = symbol?.valueDeclaration;
    if (!decl) return false;
    if (known.has(decl)) return true;
    if (seen.has(decl)) return false; // Stop cycles.
    seen.add(decl);
    if (!valuesOf(symbol, decl).some(isAddress)) return false;
    known.add(decl);
    return true;
  }

  function isAddress(expr) {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) return names.has(e.text) || followed(e);
    if (ts.isBinaryExpression(e)) {
      if ([K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind)) return isAddress(e.left);
      if (e.operatorToken.kind === K.EqualsToken) return isAddress(e.right); // a = b = address
      return addition(e) && isAddress(e.left) && isAddress(e.right);
    }
    if (valuesOnly(e)) return e.templateSpans.every((s) => isAddress(s.expression));
    if (ts.isNewExpression(e)) {
      const made = unwrap(e.expression);
      return ts.isIdentifier(made) && made.text === "URL" && e.arguments?.length === 1 && isAddress(e.arguments[0]);
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      if (name && helper.test(name) && isAddress(e.arguments[0])) return true;
      return ["replace", "replaceAll", "trim", "trimEnd", "slice"].includes(method) && isAddress(callee.expression);
    }
    const property = nameOf(e, unwrap);
    if (property === "origin" || property === "pathname") return isAddress(e.expression);
    return names.has(property);
  }

  return {
    savedAddress(expr) {
      seen = new Set();
      return isAddress(expr);
    },
    /** The text that a `const` of this file gives to a plain name. */
    constantText(expr) {
      const e = unwrap(expr);
      if (!ts.isIdentifier(e)) return;
      if (!checker) collect();
      const decl = symbolOf(e)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && isConst(decl)) return literal(unwrap(decl.initializer));
    },
  };
}

const equality = [K.EqualsEqualsToken, K.EqualsEqualsEqualsToken, K.ExclamationEqualsToken, K.ExclamationEqualsEqualsToken];

/** A comparison with a text: `{ value, text, start, end }`, or undefined. */
function comparison(n, unwrap) {
  if (ts.isBinaryExpression(n) && equality.includes(n.operatorToken.kind)) {
    const [left, right] = [unwrap(n.left), unwrap(n.right)];
    if (literal(right) !== undefined) return { value: left, text: right };
    if (literal(left) !== undefined) return { value: right, text: left };
  }
  if (!ts.isCallExpression(n)) return;
  const callee = unwrap(n.expression);
  const method = nameOf(callee, unwrap);
  const text = unwrap(n.arguments[0]);
  if (!["startsWith", "endsWith"].includes(method) || literal(text) === undefined) return;
  return { value: unwrap(callee.expression), text, start: method === "startsWith", end: method === "endsWith" };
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
  if (parts.length && ts.isTemplateExpression(e) && !valuesOnly(e)) return [];
  parts.push(e);
  return parts.reverse();
}

function pieces(e, constantText) {
  if (!ts.isTemplateExpression(e)) return [literal(e) ?? constantText(e) ?? e];
  const parts = [e.head.text];
  for (const span of e.templateSpans) parts.push(constantText(span.expression) ?? span.expression, span.literal.text);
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

// Top folders of a file system. A text below one of them is a file path.
export const FILE_FOLDERS = new Set([
  // Filesystem Hierarchy Standard 3.0, sections 3 and 6.1 (`/lib<qual>` with its usual names).
  "bin", "boot", "dev", "etc", "home", "lib", "lib32", "lib64", "libx32", "media", "mnt", "opt", "proc", "root", "run", "sbin",
  "srv", "sys", "tmp", "usr", "var",
  // macOS, File System Programming Guide.
  "Applications", "Library", "Network", "System", "Users", "Volumes", "cores", "private",
  // The application's own container: `WORKDIR /app` in the Dockerfile, DEFAULT_EXTENSION_DATA_ROOT below `/data`.
  "app", "data",
]);

/** The path tables of one file: `[node, name, path]` for each path text in the object of a const. */
function tablePaths(n, unwrap) {
  if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !isConst(n)) return [];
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
    if (path && !FILE_FOLDERS.has(segments(path)[0]) && segments(path).length > 1) found.push([e, n.name.text, path]);
  };
  const init = unwrap(n.initializer);
  const frozen = init && ts.isCallExpression(init) && nameOf(init.expression, unwrap) === "freeze" &&
    init.expression.expression.getText() === "Object";
  const table = frozen ? unwrap(init.arguments[0]) : init;
  if (table && ts.isObjectLiteralExpression(table)) read(table);
  return found;
}

// `/\/$/` and `/\/+$/`: the slashes at the end of a text.
const endSlash = /^\/\\\/[+*]?\$\/g?$/;

/** `x.pathname`, except of `nextUrl`: that is the address of a request to core. */
function foreignPathname(value, unwrap) {
  let e = value;
  // url.pathname.replace(/\/+$/, "") is still the whole path name.
  if (ts.isCallExpression(e) && nameOf(unwrap(e.expression), unwrap) === "replace" &&
      e.arguments[0] && endSlash.test(e.arguments[0].getText()) && literal(unwrap(e.arguments[1])) === "") {
    e = unwrap(unwrap(e.expression).expression);
  }
  if (nameOf(e, unwrap) !== "pathname") return false;
  const url = unwrap(e.expression);
  return (ts.isIdentifier(url) ? url.text : nameOf(url, unwrap)) !== "nextUrl";
}

export function readPaths(sf, serves, unwrap, enclosingName, recordNames) {
  const { savedAddress, constantText } = addressReader(sf, unwrap, new Set([...fields, ...recordNames]));
  const read = (e) => pieces(e, constantText);
  /** What follows the address of a join. The address can stand in parts: `${url.origin}${url.pathname}/kites/view`. */
  function afterAddress(parts) {
    const at = parts.findIndex((part) => part !== "" && (typeof part === "string" || !savedAddress(part)));
    return at < 0 ? [] : parts.slice(at);
  }
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path, name = enclosingName(n)) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name, path });
  }
  walk(sf, (n) => {
    for (const [text, name, path] of tablePaths(n, unwrap)) if (!serves(path, true)) report(text, path, name);
    const compared = comparison(n, unwrap);
    // A path name of an unknown URL is read too. Its end says nothing about who serves it.
    if (compared && literal(compared.text).startsWith("/") &&
        (savedAddress(compared.value) || (!compared.end && foreignPathname(compared.value, unwrap)))) {
      const path = readPath([literal(compared.text)], true);
      if (path && !(compared.start && serves(path, true))) report(compared.text, path);
    }
    if (ts.isTemplateExpression(n) && !n.head.text && n.parent.template !== n &&
        savedAddress(n.templateSpans[0].expression)) {
      // Find the end of the address first: the name of an address can be a constant with a text.
      const parts = afterAddress(pieces(n, () => undefined));
      report(n, readPath(parts.map((part) => (typeof part === "string" ? part : constantText(part) ?? part)), true));
    } else if (addition(n) && !leftSpine.has(n)) {
      const parts = operands(n, unwrap, leftSpine);
      if (savedAddress(parts[0])) report(n, readPath(afterAddress(parts).flatMap(read), true));
    } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === "URL" &&
        savedAddress(n.arguments?.[1])) {
      const arg = unwrap(n.arguments[0]);
      report(n, readPath(operands(arg, unwrap, leftSpine).flatMap(read), false));
    }
  });
  return findings;
}
