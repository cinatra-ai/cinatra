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

// The parts of a URL that are no address.
const otherParts = new Set(["hash", "host", "hostname", "password", "port", "protocol", "search", "searchParams", "username"]);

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

const ADDRESS = Symbol("address");

const equalities = new Set([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken]);
const equality = (e) => ts.isBinaryExpression(e) && equalities.has(e.operatorToken.kind);

/** What a name stands for that `{ key: name } = value` takes out of a value. */
function partOf(key, value) {
  const name = key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;
  if (fields.has(name)) return ADDRESS;
  if (name === "origin") return value && { originOf: value };
  return otherParts.has(name) ? undefined : value;
}

// What leaves an address an address. A join reads fewer of them than a comparison:
// text added behind `href` can stand behind a query, a comparison reads the path all the same.
const joined = { methods: new Set(["replace", "replaceAll", "slice", "trim", "trimEnd"]), properties: new Set(["origin", "pathname"]) };
const compared = {
  methods: new Set([...joined.methods, "toLowerCase", "toString", "toUpperCase"]),
  properties: new Set([...joined.properties, "href"]),
};

function addressReader(sf, unwrap, keeping = joined) {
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
        yield [symbol, partOf(p.name, value)];
        yield [symbol, p.objectAssignmentInitializer];
      } else if (ts.isPropertyAssignment(p)) {
        // The walk visits the default in `b: c = e` as an assignment of its own.
        const target = unwrap(p.initializer);
        const name = ts.isBinaryExpression(target) ? unwrap(target.left) : target;
        if (ts.isIdentifier(name)) yield [symbolOf(name), partOf(p.name, value)];
      }
    }
  }

  /** For each name of the file: the values assigned to it, and the calls of it. */
  function collect() {
    checker = fileChecker(sf);
    given = { assigned: new Map(), calls: new Map(), sameOrigin: new Map() };
    const add = (map, symbol, value) => {
      if (symbol) map.set(symbol, [...(map.get(symbol) ?? []), value]);
    };
    const compared = [];
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) {
        const left = unwrap(n.left);
        if (ts.isIdentifier(left)) add(given.assigned, symbolOf(left), n.right);
        if (ts.isObjectLiteralExpression(left)) for (const [symbol, value] of taken(left, n.right)) add(given.assigned, symbol, value);
      } else if (ts.isCallExpression(n) && ts.isIdentifier(unwrap(n.expression))) {
        add(given.calls, symbolOf(unwrap(n.expression)), n);
      } else if (equality(n)) {
        compared.push([unwrap(n.left), unwrap(n.right)]);
      }
    });
    // `if (pasted.origin !== site.origin)`: what follows reads `pasted` as of the same system.
    // Read after the walk, so that a name has every value the file gives to it.
    for (const sides of compared) {
      for (const [i, side] of sides.entries()) {
        for (const url of originSources(side, new Set())) add(given.sameOrigin, symbolOf(url), sides[1 - i]);
      }
    }
  }

  const madeUrl = (e) => {
    if (!ts.isNewExpression(e) || e.arguments?.length !== 1) return;
    const made = unwrap(e.expression);
    return ts.isIdentifier(made) && made.text === "URL" ? e.arguments[0] : undefined;
  };

  /** The names that hold a URL: `url`, and what the file makes it from, as in `new URL(raw)`. */
  function* holders(expr, names) {
    if (!expr || typeof expr === "symbol" || expr.originOf) return;
    const e = unwrap(expr);
    if (!e) return;
    if (madeUrl(e)) return yield* holders(madeUrl(e), names);
    if (!ts.isIdentifier(e)) return;
    const symbol = symbolOf(e);
    const decl = symbol?.valueDeclaration;
    if (!decl || names.has(decl)) return;
    names.add(decl);
    yield e;
    if (!ts.isVariableDeclaration(decl) && !ts.isParameter(decl)) return;
    for (const value of valuesOf(symbol, decl, [])) yield* holders(value, names);
  }

  /** The names whose origin a value is: `url.origin`, also under the names and forms that keep an origin. */
  function* originSources(expr, names) {
    if (!expr || typeof expr === "symbol") return;
    if (expr.originOf) return yield* holders(expr.originOf, names);
    const e = bare(expr, unwrap);
    if (!e) return;
    if (nameOf(e, unwrap) === "origin") return yield* holders(e.expression, names);
    if (valuesOnly(e) && e.templateSpans.length === 1) return yield* originSources(e.templateSpans[0].expression, names);
    if (ts.isBinaryExpression(e)) {
      if (e.operatorToken.kind === K.EqualsToken) return yield* originSources(e.right, names);
      if ([K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind)) yield* originSources(e.left, names);
      return;
    }
    if (madeUrl(e)) return yield* originSources(madeUrl(e), names);
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      if (name && helper.test(name) && e.arguments.length === 1) yield* originSources(e.arguments[0], names);
      else if (joined.methods.has(method)) yield* originSources(callee.expression, names);
      return;
    }
    if (!ts.isIdentifier(e)) return;
    const symbol = symbolOf(e);
    const decl = symbol?.valueDeclaration;
    if (!decl || names.has(decl)) return;
    names.add(decl);
    for (const value of valuesOf(symbol, decl, [])) yield* originSources(value, names);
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
  function valuesOf(symbol, decl, sameOrigin = given.sameOrigin.get(symbol) ?? []) {
    const assigned = [...(given.assigned.get(symbol) ?? []), ...sameOrigin];
    if (ts.isParameter(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...passed(decl), ...assigned];
    if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...assigned];
    // const { base } = parseAddress(address)
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && !decl.dotDotDotToken &&
        ts.isVariableDeclaration(decl.parent.parent)) {
      return [partOf(decl.propertyName ?? decl.name, decl.parent.parent.initializer), decl.initializer, ...assigned];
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
    if (expr === ADDRESS) return true;
    if (expr?.originOf) return isAddress(expr.originOf);
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) return fields.has(e.text) || followed(e);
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
      return keeping.methods.has(method) && isAddress(callee.expression);
    }
    const property = nameOf(e, unwrap);
    if (keeping.properties.has(property)) return isAddress(e.expression);
    return fields.has(property);
  }

  /**
   * Is the value an origin, written as one or under a name that is given one
   * anywhere? An origin has no path. A comparison of origins gives a name no value.
   */
  function isOrigin(expr, names = new Set()) {
    if (typeof expr === "symbol") return false;
    if (expr?.originOf) return true;
    const e = expr && bare(expr, unwrap);
    if (!e) return false;
    if (nameOf(e, unwrap) === "origin") return true;
    if (valuesOnly(e)) return e.templateSpans.length === 1 && isOrigin(e.templateSpans[0].expression, names);
    if (ts.isBinaryExpression(e)) {
      if (e.operatorToken.kind === K.EqualsToken) return isOrigin(e.right, names); // a = b = origin
      return [K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind) && isOrigin(e.left, names);
    }
    // `new URL(origin)` and a helper that keeps an address keep an origin too.
    if (ts.isNewExpression(e)) {
      const made = unwrap(e.expression);
      return ts.isIdentifier(made) && made.text === "URL" && e.arguments?.length === 1 && isOrigin(e.arguments[0], names);
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrap(e.expression);
      const method = nameOf(callee, unwrap);
      const name = ts.isIdentifier(callee) ? callee.text : method;
      // With a second argument a helper can add a path.
      if (name && helper.test(name) && e.arguments.length === 1 && isOrigin(e.arguments[0], names)) return true;
      return joined.methods.has(method) && isOrigin(callee.expression, names);
    }
    if (!ts.isIdentifier(e)) return false;
    if (!checker) collect();
    const symbol = symbolOf(e);
    const decl = symbol?.valueDeclaration;
    if (!decl || names.has(decl)) return false;
    names.add(decl);
    // `const { origin } = url` and `function f({ origin })`.
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
      const key = decl.propertyName ?? decl.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "origin") return true;
    }
    return valuesOf(symbol, decl, []).some((value) => isOrigin(value, names));
  }

  /** The value that a `const` of this file gives to a plain name. */
  function constantValue(expr) {
    const e = unwrap(expr);
    if (!e || !ts.isIdentifier(e)) return;
    if (!checker) collect();
    const decl = symbolOf(e)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && isConst(decl)) return unwrap(decl.initializer);
  }

  return {
    savedAddress(expr) {
      seen = new Set();
      return isAddress(expr);
    },
    isOrigin,
    constantValue,
    constantText: (expr) => literal(constantValue(expr)),
  };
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

// In the source of a regular expression: a part of its text that is not known.
const UNKNOWN = "\u0000";

// The text a token of a regular expression stands for, if it is a plain character.
const plainText = (token) => (/^(?:\\[/.~_-]|\[\\?\/\]|[A-Za-z0-9/_~%-])$/.test(token) ? token.replace(/[\\[\]]/g, "") : "");
const quantifier = /^[?*+{]/;

/**
 * Where the text goes on behind a segment that is not written: the index of the
 * `/` after classes, escapes such as `\d`, `.`, groups without a `/` and unknown
 * parts, each with its quantifiers. Otherwise nothing.
 */
function behindSegment(tokens, from) {
  let i = from;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === UNKNOWN || token === "." || /^\\[dwsDWS]$/.test(token) || (token.startsWith("[") && token.length > 1 && !plainText(token))) continue;
    if (i > from && quantifier.test(token)) continue;
    if (token !== "(") break;
    for (let depth = 0; i < tokens.length; i++) {
      if (plainText(tokens[i]) === "/") return;
      if (tokens[i] === "(") depth += 1;
      else if (tokens[i] === ")" && --depth === 0) break;
    }
  }
  return i > from && plainText(tokens[i] ?? "") === "/" ? i : undefined;
}

// In a reading of a regular expression: a part that is not written.
const ANY = "\u0001";

/**
 * The ways of reading a regular expression from the token `from` on: each branch
 * of a group, ANY for a part that is not written, a character with `?` or `*`
 * both ways. `used` names the tokens a reading takes, `end` what closed it.
 */
function readings(tokens, from) {
  let at = from;
  const nothing = (end = "") => [{ text: "", used: [], end }];
  const behind = (list, next) => list.flatMap((a) => (a.end ? [a]
    : next.map((b) => ({ text: a.text + b.text, used: [...a.used, ...b.used], end: b.end })))).slice(0, 128);
  const sequence = () => {
    let list = nothing();
    while (at < tokens.length && tokens[at] !== "|" && tokens[at] !== ")") list = behind(list, atom());
    return list;
  };
  const choice = () => {
    let list = sequence();
    while (tokens[at] === "|") {
      at += 1;
      list = [...list, ...sequence()].slice(0, 128);
    }
    return list;
  };
  const atom = () => {
    const i = at++;
    const token = tokens[i];
    let read;
    if (token === "(") {
      let look = false; // `(?=`, `(?!`, `(?<=`, `(?<!` take no text
      if (tokens[at] === "?") {
        at += 1;
        if (tokens[at] === "<" && !"=!".includes(tokens[at + 1])) {
          while (at < tokens.length && tokens[at] !== ">") at += 1; // `(?<name>`
          at += 1;
        } else {
          if (tokens[at] === "<") at += 1;
          look = tokens[at] !== ":";
          at += 1;
        }
      }
      read = choice();
      at += 1; // `)`
      if (look) read = nothing();
    } else if (token === "$") read = nothing("end");
    else if (token === "\\?" || token === "#") read = nothing("query");
    else if (token === "^" || token === "\\b") read = nothing();
    else read = [{ text: plainText(token) || ANY, used: [i], end: "" }];
    if (quantifier.test(tokens[at] ?? "")) {
      const times = tokens[at++];
      if (tokens[at] === "?") at += 1; // lazy
      if (times === "?" || times === "*" || /^\{0[,}]/.test(times)) read = [...read, ...nothing()];
    }
    return read;
  };
  return choice();
}

// The literal paths a regular expression names: each run of plain characters that
// starts with "/". `beginning` says that the run stands right after `^`, and
// `matched` gives the readings of the expression that take the run.
function regexPaths(source) {
  const found = [];
  const tokens = source.match(/\\.|\[(?:\\.|[^\]\\])*\]|\{\d+(?:,\d*)?\}|[\s\S]/g) ?? [];
  // The top-level alternative each token stands in, and the first path of each.
  let depth = 0;
  let alternative = 0;
  const alternatives = tokens.map((token) => {
    if (token === "(") depth += 1;
    else if (token === ")") depth -= 1;
    else if (token === "|" && !depth) alternative += 1;
    return alternative;
  });
  const firsts = new Map();
  // Whether a token stands right after `^`, also as the first of a branch of a group that opens there.
  const groups = [];
  let after = false;
  const anchored = tokens.map((token, i) => {
    const here = after;
    if (token === "(") groups.push(after);
    if (token === "^") after = true;
    else if (token === "|") after = groups.at(-1) ?? false;
    else if (token !== "(" && !(/^[?:]$/.test(token) && /^[(?]$/.test(tokens[i - 1] ?? ""))) after = false;
    if (token === ")") groups.pop();
    return here;
  });
  let parts = []; // the earlier runs of one path, each with an unknown segment behind it
  let run = "";
  let beginning = false;
  let from = 0; // the token the path starts at
  // `open`: an unknown part follows the run, as a substitution follows a text.
  const end = (open = false) => {
    if ((parts[0] ?? run).startsWith("/")) {
      const start = from;
      if (!firsts.has(alternatives[start])) firsts.set(alternatives[start], start);
      const first = firsts.get(alternatives[start]);
      // From the start of the expression too: a group can hold the slash a path begins with.
      const whole = beginning || (tokens[0] === "^" && !alternative);
      const matched = () => [...new Set([0, first, start])]
        .flatMap((at) => readings(tokens, at).map((reading) => ({ ...reading, beginning: at ? beginning : whole })))
        .filter((reading) => reading.used.includes(start));
      found.push({ parts: open ? [...parts, run, {}] : [...parts, run], beginning, matched });
    }
    parts = [];
    run = "";
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const plain = plainText(token);
    if (plain) {
      if (!run && !parts.length) {
        beginning = anchored[i];
        from = i;
      }
      run += plain;
    } else {
      // `/a/[^/]+/b` and `/a/${id}/b` are each one path. A host is no path, so what
      // stands behind it is read anew. Behind a bare first `/` only a part of a text
      // is taken for a segment: `.*` there can take any number of them.
      const joins = run.endsWith("/") && !(parts[0] ?? run).startsWith("//") &&
        (run !== "/" || parts.length > 0 || token === UNKNOWN);
      const next = joins ? behindSegment(tokens, i) : undefined;
      if (next !== undefined) {
        parts.push(run, {});
        run = "";
        i = next - 1;
      } else {
        // A quantifier applies to the character before it, which need not be there.
        if (quantifier.test(token)) run = run.slice(0, -1);
        end(token === UNKNOWN);
      }
    }
  }
  end();
  return found;
}

/** The text a `RegExp` is made from: written whole, a template or a `+` chain. */
function madeFrom(expr, unwrap, constantValue) {
  const e = constantValue(expr) ?? expr;
  const written = literal(e);
  if (written !== undefined) return written;
  const constantText = (part) => literal(constantValue(part));
  const flat = (x) => (addition(x) ? [...flat(unwrap(x.left)), ...flat(unwrap(x.right))] : pieces(x, constantText));
  if (!ts.isTemplateExpression(e) && !addition(e)) return;
  return flat(e).map((part) => (typeof part === "string" ? part : UNKNOWN)).join("");
}

/** The source of a regular expression written there, built with `RegExp` or kept in a `const`. */
function regexSource(expr, unwrap, constantValue) {
  let e = unwrap(expr);
  e = (e && constantValue(e)) ?? e;
  if (!e) return;
  if (e.kind === K.RegularExpressionLiteral) return e.text.slice(1, e.text.lastIndexOf("/"));
  if ((ts.isNewExpression(e) || ts.isCallExpression(e)) && ts.isIdentifier(e.expression) && e.expression.text === "RegExp") {
    const first = e.arguments?.[0] && unwrap(e.arguments[0]);
    return first && madeFrom(first, unwrap, constantValue);
  }
}

// The value without `href`, `toString()` or a case method: `url.origin.toLowerCase()` is an origin.
function bare(expr, unwrap) {
  let e = unwrap(expr);
  for (;;) {
    const callee = e && ts.isCallExpression(e) ? unwrap(e.expression) : undefined;
    if (callee && ["toLowerCase", "toString", "toUpperCase"].includes(nameOf(callee, unwrap))) e = unwrap(callee.expression);
    else if (e && nameOf(e, unwrap) === "href") e = unwrap(e.expression);
    else return e;
  }
}

const textTests = new Set(["endsWith", "includes", "indexOf", "lastIndexOf", "replace", "replaceAll", "split", "startsWith"]);
const regexTests = new Set(["match", "matchAll", "replace", "replaceAll", "search", "split"]);

/**
 * The comparisons at one node: `[value, compared]`, where `compared` is
 * `{ text: expression, beginning }` or `{ regex: source }`.
 */
function comparisons(n, unwrap, constantValue) {
  const text = (expr, beginning = false) => ({ text: expr, beginning });
  if (equality(n)) return [[n.left, text(n.right)], [n.right, text(n.left)]];
  if (ts.isCaseClause(n)) return [[n.parent.parent.expression, text(n.expression)]];
  if (!ts.isCallExpression(n)) return [];
  const callee = unwrap(n.expression);
  const method = nameOf(callee, unwrap);
  const first = n.arguments[0];
  if (!method || !first) return [];
  const value = callee.expression;
  if (method === "test" || method === "exec") {
    const regex = regexSource(value, unwrap, constantValue);
    return regex === undefined ? [] : [[first, { regex }]];
  }
  const found = [];
  const regex = regexTests.has(method) ? regexSource(first, unwrap, constantValue) : undefined;
  if (regex !== undefined) found.push([value, { regex }]);
  else if (textTests.has(method)) found.push([value, text(first, method === "startsWith")]);
  // ["/a", "/b"].includes(pathname)
  const receiver = unwrap(value);
  const list = (receiver && constantValue(receiver)) ?? receiver;
  if ((method === "includes" || method === "indexOf") && list && ts.isArrayLiteralExpression(list)) {
    for (const element of list.elements) found.push([first, text(element)]);
  }
  return found;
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

export function readPaths(sf, serves, unwrap, enclosingName) {
  const { savedAddress, constantText, constantValue } = addressReader(sf, unwrap);
  const { savedAddress: comparedAddress, isOrigin } = addressReader(sf, unwrap, compared);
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
  /** Does a reading of a regular expression name a route that core serves? */
  function servedReading({ text, end, beginning }) {
    let read = text.replace(/\u0001+/g, ANY);
    // Without `$`, the expression takes more behind a last `/`. Right after `^` the
    // beginning of a route is enough, so nothing is added there.
    if (!end && !beginning && read.endsWith("/")) read += ANY;
    if (!read.startsWith("/") || read.startsWith("//")) return false;
    const marker = "__dynamic__";
    const path = pathname(read.replaceAll(ANY, marker), true);
    if (!path || segments(path)[0]?.startsWith(marker)) return false;
    return serves(path.replaceAll(marker, "${}"), beginning && !end);
  }
  /** The paths a value is compared with, each with whether it only has to begin the value. */
  function comparedPaths(against) {
    // What starts with `//` names a host, as in `https://www.`, and no path.
    const pathOf = (parts) => (typeof parts[0] === "string" && parts[0].startsWith("//") ? undefined : readPath(parts, true));
    if ("regex" in against) {
      return regexPaths(against.regex).map(({ parts, beginning, matched }) =>
        [pathOf(parts), beginning, () => matched().some(servedReading)]);
    }
    const parts = operands(unwrap(against.text), unwrap, new WeakSet()).flatMap(read);
    return [[pathOf(parts), against.beginning]];
  }
  walk(sf, (n) => {
    for (const [value, against] of comparisons(n, unwrap, constantValue)) {
      for (const [path, beginning, matches] of comparedPaths(against)) {
        // The path comes first: most comparisons name none, and then no address is followed.
        // An origin has no path, so comparing it says nothing about one.
        if (path && !(beginning && serves(path, true)) && !matches?.() &&
            !isOrigin(value) && comparedAddress(value)) report(n, path);
      }
    }
    for (const [text, name, path] of tablePaths(n, unwrap)) if (!serves(path, true)) report(text, path, name);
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
