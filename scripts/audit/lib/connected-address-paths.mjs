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

/** The name that a value stands under: itself, or `base` in `this.base`. */
function idOf(e) {
  if (ts.isIdentifier(e)) return e;
  if (ts.isPropertyAccessExpression(e) && e.expression.kind === K.ThisKeyword) return e.name;
}

/** The text of a name that is written: `base`, `"base"` or `#base`. */
const keyText = (name) => name && (ts.isMemberName(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;

/** The parameter that `function open({ siteUrl: base })` takes a name out of. */
function takenFrom(decl) {
  const pattern = ts.isBindingElement(decl) && !decl.dotDotDotToken ? decl.parent : undefined;
  return pattern && ts.isObjectBindingPattern(pattern) && ts.isParameter(pattern.parent) ? pattern.parent : undefined;
}

const addition = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;
// A template that holds values only, no text.
const valuesOnly = (e) => ts.isTemplateExpression(e) && !e.head.text && e.templateSpans.every((s) => !s.literal.text);

/** The argument of `Object.freeze(argument)`. */
function frozenValue(e, unwrap) {
  const frozen = e && ts.isCallExpression(e) && nameOf(e.expression, unwrap) === "freeze" &&
    unwrap(e.expression.expression).getText() === "Object";
  return frozen ? e.arguments[0] : undefined;
}

/**
 * What stands behind the forms that leave a value as it is: brackets, `as`, `satisfies`,
 * `<T>`, `!`, `Object.freeze` and the name of a `const` of the file, in any order and depth.
 */
function valueBehind(expr, unwrap, constantValue) {
  const seen = new Set(); // Stop circles.
  let e = expr;
  while (e && !seen.has(e)) {
    seen.add(e);
    e = unwrap(e);
    e = frozenValue(e, unwrap) ?? constantValue(e) ?? e;
  }
  return e;
}

/** A text in its parts: what is written as strings, every other part as its expression. */
function textParts(expr, unwrap, constantValue, held = new Set()) {
  const e = valueBehind(expr, unwrap, constantValue);
  if (!e || held.has(e)) return [expr]; // Stop circles.
  const read = (part) => textParts(part, unwrap, constantValue, new Set(held).add(e));
  if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.flatMap((s) => [...read(s.expression), s.literal.text])];
  if (addition(e)) return [...read(e.left), ...read(e.right)];
  return [literal(e) ?? e];
}

/** The text of an expression when all of it is written. */
function writtenText(expr, unwrap, constantValue) {
  const parts = textParts(expr, unwrap, constantValue);
  if (parts.every((part) => typeof part === "string")) return parts.join("");
}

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
  // Set while the sides of the origin comparisons are judged: no parameter takes the arguments of its calls then.
  let inPlace = false;
  const symbolOf = (id) => ts.isShorthandPropertyAssignment(id.parent)
    ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
  /** The values a template of values only, or a `+` chain, holds. An empty text adds nothing. */
  const summed = (e) => (addition(e) ? [e.left, e.right] : e.templateSpans.map((s) => s.expression))
    .filter((value) => writtenText(value, unwrap, constantValue) !== "");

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

  /** Marks each name that a list or an object taken apart sets: `[path] = row`, `({ view: { path } } = row)`. */
  function markTaken(target) {
    let e = unwrap(target);
    if (ts.isBinaryExpression(e)) e = unwrap(e.left); // A default.
    if (ts.isIdentifier(e)) given.taken.add(symbolOf(e));
    else if (ts.isArrayLiteralExpression(e)) e.elements.forEach(markTaken);
    else if (ts.isObjectLiteralExpression(e)) for (const p of e.properties) markTaken(p.initializer ?? p.expression ?? p.name);
    else if (ts.isSpreadElement(e)) markTaken(e.expression);
  }

  /**
   * Is the value built from the name itself: `path = path + "/view"`, also over other names of the file, as in
   * `const next = path + "/view"; path = next`? What is only handed on is not built: `const old = path; path = old`.
   * A member read (`page.next`) and an awaited value are new values, whatever was sent to get them.
   */
  function builtFrom(value, name, built = false, asked = new Set()) {
    const whole = unwrap(value);
    let found = false;
    walk(whole, (n) => {
      if (found || !ts.isIdentifier(n)) return;
      const inside = built || n !== whole;
      const symbol = symbolOf(n);
      if (!symbol || symbol === name) return void (found = inside && symbol === name);
      const reader = n.parent;
      if (ts.isPropertyAccessExpression(reader) && !(ts.isCallExpression(reader.parent) && reader.parent.expression === reader)) return;
      const decl = symbol.valueDeclaration;
      const once = inside ? decl : symbol; // Stop circles: each name once for either answer.
      if (!decl || asked.has(once)) return;
      asked.add(once);
      const values = [decl.initializer, ...(given.assigned.get(symbol) ?? [])]
        .filter((v) => v?.kind && !ts.isAwaitExpression(unwrap(v)));
      found = values.some((v) => builtFrom(v, name, inside, asked));
    });
    return found;
  }

  /** For each name of the file: the values assigned to it, and the calls of it. */
  function collect() {
    checker = fileChecker(sf);
    given = { assigned: new Map(), taken: new Set(), changed: new Set(), calls: new Map(), methodCalls: new Map(), listCalls: new Map(), sameOrigin: new Map() };
    const add = (map, symbol, value) => {
      if (symbol) map.set(symbol, [...(map.get(symbol) ?? []), value]);
    };
    const compared = [];
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) {
        const left = unwrap(n.left);
        if (idOf(left)) add(given.assigned, symbolOf(idOf(left)), n.right);
        if (ts.isObjectLiteralExpression(left)) for (const [symbol, value] of taken(left, n.right)) add(given.assigned, symbol, value);
        if (!idOf(left)) markTaken(left);
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstCompoundAssignment && n.operatorToken.kind <= K.LastCompoundAssignment) {
        if (idOf(unwrap(n.left))) given.changed.add(symbolOf(idOf(unwrap(n.left)))); // path += "/view", path ||= "/view"
      } else if (ts.isForOfStatement(n) && !ts.isVariableDeclarationList(n.initializer)) {
        markTaken(n.initializer);
      } else if (ts.isCallExpression(n) && ts.isIdentifier(unwrap(n.expression))) {
        add(given.calls, symbolOf(unwrap(n.expression)), n);
      } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression))) {
        add(given.calls, symbolOf(unwrap(n.expression)), n);
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(unwrap(n.expression))) {
        // Kept by name: what a method belongs to is looked up only when one of its parameters is followed.
        const callee = unwrap(n.expression);
        add(given.methodCalls, callee.name.text, n);
        const handed = n.arguments[0] && unwrap(n.arguments[0]);
        if (listMethods.has(callee.name.text) && handed && ts.isIdentifier(handed)) add(given.listCalls, symbolOf(handed), callee.expression);
      } else if (equality(n)) {
        compared.push([unwrap(n.left), unwrap(n.right)]);
      }
    });
    // Read after the walk, so that a name has every value the file gives to it.
    for (const [symbol, values] of given.assigned) {
      if (values.some((value) => value?.kind && builtFrom(value, symbol))) given.changed.add(symbol);
    }
    // `if (pasted.origin !== site.origin)`: what follows reads `pasted` as of the same system.
    // Read after the walk, so that a name has every value the file gives to it. Every side is judged before the
    // first name takes anything, so that one comparison adds nothing to another: a side passes on what it is
    // without any comparison of origins.
    const outer = seen;
    inPlace = true;
    const own = compared.map((sides) => sides.map((side) => {
      seen = new Set();
      return isAddress(side);
    }));
    inPlace = false;
    seen = outer;
    for (const [at, sides] of compared.entries()) {
      for (const [i, side] of sides.entries()) {
        if (!own[at][1 - i]) continue;
        for (const url of originSources(side, new Set())) add(given.sameOrigin, symbolOf(url), sides[1 - i]);
      }
    }
  }

  const madeUrl = (e) => {
    if (!ts.isNewExpression(e) || e.arguments?.length !== 1) return;
    const made = unwrap(e.expression);
    return ts.isIdentifier(made) && made.text === "URL" ? e.arguments[0] : undefined;
  };

  // A comparison of origins counts for what is written in place. A parameter is followed neither to the arguments
  // of its calls nor to its default: one call's comparison says nothing about what another call passes.
  const ofParameter = (decl) => ts.isParameter(decl) || takenFrom(decl) !== undefined;
  const writtenHere = (symbol, decl) => {
    if (!ofParameter(decl)) return valuesOf(symbol, decl, []);
    const named = ts.isBindingElement(decl) && fields.has(keyText(decl.propertyName ?? decl.name)) ? [ADDRESS] : [];
    return [...named, ...(given.assigned.get(symbol) ?? [])];
  };
  /** The one value a name holds, `null` and an empty text aside. A name with several holds none of them for sure. */
  const onlyValue = (symbol, decl) => {
    const values = writtenHere(symbol, decl).map(unwrap).filter((value) => value && value.kind !== K.NullKeyword &&
      !(ts.isIdentifier(value) && value.text === "undefined") && literal(value) !== "");
    return values.length === 1 ? values : [];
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
    for (const value of onlyValue(symbol, decl)) yield* holders(value, names);
  }

  /** The names whose origin a value is: `url.origin`, also under the names and forms that keep an origin. */
  function* originSources(expr, names) {
    if (!expr || typeof expr === "symbol") return;
    if (expr.originOf) return yield* holders(expr.originOf, names);
    const e = unwrap(expr);
    if (!e) return;
    const property = nameOf(e, unwrap);
    if (property === "origin") return yield* holders(e.expression, names);
    // What keeps an address for this reader keeps the origin on either side: `href` and a change of case
    // count for comparisons and not for joins.
    if (keeping.properties.has(property)) return yield* originSources(e.expression, names);
    if ((addition(e) || valuesOnly(e)) && summed(e).length === 1) return yield* originSources(summed(e)[0], names);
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
      else if (keeping.methods.has(method)) yield* originSources(callee.expression, names);
      return;
    }
    if (!ts.isIdentifier(e)) return;
    const symbol = symbolOf(e);
    const decl = symbol?.valueDeclaration;
    if (!decl || names.has(decl)) return;
    names.add(decl);
    for (const value of onlyValue(symbol, decl)) yield* originSources(value, names);
  }

  /** Where a function or a class expression stands, behind brackets and type wrappers. */
  function outerOf(fn) {
    let outer = fn.parent;
    while (unwrap(outer) === fn) outer = outer.parent;
    return outer;
  }

  /** The names under which a function or a class is called: its own, and the variable that holds it. */
  function namesOf(fn) {
    const names = [fn.name];
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isClassExpression(fn)) {
      const outer = outerOf(fn);
      if (ts.isVariableDeclaration(outer)) names.push(outer.name);
    }
    return names.filter((name) => name && ts.isIdentifier(name));
  }

  /** The arguments that calls in this file pass to a parameter. */
  function passed(param) {
    if (param.dotDotDotToken) return [];
    const fn = param.parent;
    const calls = [];
    // `new Kite(address)` reaches the constructor under the name of the class.
    const callee = ts.isConstructorDeclaration(fn) ? fn.parent : fn;
    const names = ts.isMethodDeclaration(fn) ? [] : namesOf(callee);
    let method = ts.isMethodDeclaration(fn) ? fn : undefined;
    if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee) || ts.isClassExpression(callee)) {
      const outer = outerOf(callee);
      if (ts.isPropertyAssignment(outer) || ts.isPropertyDeclaration(outer)) method = outer;
      // (function open(base) { ... })(address)
      if (ts.isCallExpression(outer) && unwrap(outer.expression) === callee) calls.push(outer);
    }
    for (const name of names) calls.push(...(given.calls.get(symbolOf(name)) ?? []));
    for (const call of (method && given.methodCalls.get(keyText(method.name))) ?? []) {
      if (symbolOf(unwrap(call.expression).name)?.valueDeclaration === method) calls.push(call);
    }
    const at = fn.parameters.filter((p) => p.name.getText() !== "this").indexOf(param);
    // Behind a spread the place of an argument is not known.
    return calls.map((call) => call.arguments?.slice(0, at + 1)).filter((args) => args && !args.some(ts.isSpreadElement))
      .map((args) => args[at]);
  }

  /** What `{ key: name }` takes out of an argument: from an object literal the value under the key. */
  function argumentPart(key, argument) {
    const object = argument && valueBehind(argument, unwrap, constantValue);
    if (!object || !ts.isObjectLiteralExpression(object) || fields.has(keyText(key))) return partOf(key, argument);
    return entriesOf(object).find((entry) => entry.sure && entry.key === keyText(key))?.value;
  }

  /** Every value that this file gives to a name. */
  function valuesOf(symbol, decl, sameOrigin = given.sameOrigin.get(symbol) ?? []) {
    const assigned = [...(given.assigned.get(symbol) ?? []), ...sameOrigin];
    if (ts.isParameter(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...passed(decl), ...assigned];
    if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) return [decl.initializer, ...assigned];
    if (ts.isPropertyDeclaration(decl)) return [decl.initializer, ...assigned];
    // function open({ siteUrl: base }), and open({ base: address })
    const param = takenFrom(decl);
    if (param) {
      const key = decl.propertyName ?? decl.name;
      return [...[param.initializer, ...passed(param)].map((value) => argumentPart(key, value)), decl.initializer, ...assigned];
    }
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
    const values = inPlace && ofParameter(decl) ? writtenHere(symbol, decl) : valuesOf(symbol, decl);
    if (!values.some(isAddress)) return false;
    known.add(decl);
    return true;
  }

  function isAddress(expr) {
    if (expr === ADDRESS) return true;
    if (expr?.originOf) return isAddress(expr.originOf);
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) return fields.has(e.text) || followed(e);
    if (addition(e) || valuesOnly(e)) {
      const values = summed(e);
      return values.length > 0 && values.every(isAddress);
    }
    if (ts.isBinaryExpression(e)) {
      if ([K.QuestionQuestionToken, K.BarBarToken].includes(e.operatorToken.kind)) return isAddress(e.left);
      if (e.operatorToken.kind === K.EqualsToken) return isAddress(e.right); // a = b = address
      return false;
    }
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
    if (idOf(e) && !fields.has(property) && followed(idOf(e))) return true; // this.base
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
    if (addition(e) || valuesOnly(e)) return summed(e).length === 1 && isOrigin(summed(e)[0], names);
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
    if (!idOf(e)) return false;
    if (!checker) collect();
    const symbol = symbolOf(idOf(e));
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

  /** The text of a key that is written: a text, or a number as its digits. */
  const literalKey = (expr) => {
    const e = unwrap(expr);
    return e && ts.isNumericLiteral(e) ? e.text : literal(e);
  };

  /** The declaration of a name, if that is what an expression is. */
  function declarationOf(expr) {
    const e = unwrap(expr);
    if (!e || !ts.isIdentifier(e)) return;
    if (!checker) collect();
    return symbolOf(e)?.valueDeclaration;
  }

  /** The texts of a list that holds written keys only, at least one. It stands there or is the start value of a `const`. */
  function keyList(expr) {
    const decl = declarationOf(expr);
    const list = unwrap(decl && ts.isVariableDeclaration(decl) && isConst(decl) ? decl.initializer : expr);
    const texts = list && ts.isArrayLiteralExpression(list) ? list.elements.map(literalKey) : [undefined];
    return texts.length === 0 || texts.includes(undefined) ? undefined : texts;
  }

  /**
   * The texts that a key can be, known only for a written key, a `const` with a written key as its start value, the
   * variable of `for (const key of X)`, and the first parameter of a function written in a list method on X. X is a
   * list of written keys. For any other key `undefined`: it can be every key.
   */
  function keysOf(expr) {
    const written = literalKey(expr);
    if (written !== undefined) return [written];
    const decl = declarationOf(expr);
    if (!decl) return;
    if (ts.isVariableDeclaration(decl) && isConst(decl)) {
      const loop = decl.parent.parent;
      if (ts.isForOfStatement(loop)) return keyList(loop.expression);
      const start = literalKey(decl.initializer);
      return start === undefined ? undefined : [start];
    }
    return ts.isParameter(decl) ? keyList(callbackList(decl)) : undefined;
  }

  /**
   * The values of an object literal, each with its key. A value is `sure` of its key when it stands under a name,
   * a text, a number, a `[key]` that this file shows, or in the short form `{ view }`. A value under another key,
   * or in a table of this file behind `...`, is not. A sure key takes the place of the same key before it.
   */
  function entriesOf(object, held = new Set()) {
    const inside = new Set(held).add(object);
    let entries = [];
    for (const p of object.properties) {
      if (ts.isSpreadAssignment(p)) {
        const tables = members(p.expression, inside).filter(ts.isObjectLiteralExpression);
        entries.push(...tables.flatMap((table) => entriesOf(table, inside)).map((entry) => ({ ...entry, sure: false })));
        continue;
      }
      const keys = ts.isComputedPropertyName(p.name) ? keysOf(p.name.expression)
        : [ts.isNumericLiteral(p.name) ? p.name.text : keyText(p.name)];
      const key = keys?.length === 1 ? keys[0] : undefined;
      if (key !== undefined) entries = entries.filter((entry) => entry.key !== key);
      entries.push({ key, value: ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer, sure: key !== undefined });
    }
    return entries;
  }

  /** The values that can stand under one of the keys: the one that is sure of it, and those behind it that are sure of none. */
  function valuesUnder(object, keys, held) {
    const entries = entriesOf(object, held);
    const places = keys?.map((key) => entries.findIndex((entry) => entry.sure && entry.key === key));
    return entries.filter((entry, i) => !places || places.some((at) => i === at || (i > at && !entry.sure))).map((entry) => entry.value);
  }

  /** The elements of an array literal, with those of each list of this file that `...` can stand for. */
  function elementsOf(array, held = new Set()) {
    const inside = new Set(held).add(array);
    return array.elements.flatMap((element) => ts.isSpreadElement(element)
      ? members(element.expression, inside).filter(ts.isArrayLiteralExpression).flatMap((list) => elementsOf(list, inside))
      : [element]);
  }

  /** The elements that can stand at one of the places: in front of the first `...` the one there, from it on each of the rest. */
  function elementsAt(array, keys, held) {
    const elements = elementsOf(array, held);
    if (!keys) return elements;
    const places = keys.filter((key) => /^\d+$/.test(key)).map(Number);
    const spread = array.elements.findIndex(ts.isSpreadElement);
    const first = spread < 0 ? elements.length : spread;
    return elements.filter((_, i) => (i < first ? places.includes(i) : places.some((place) => place >= first)));
  }

  /** The list of `LIST.some((name) => ...)`, if the name is the first parameter of a function written there. */
  function callbackList(param) {
    const fn = param.parent;
    if (param.dotDotDotToken || fn.parameters[0] !== param) return;
    const call = outerOf(fn);
    if (!ts.isCallExpression(call) || !call.arguments[0] || unwrap(call.arguments[0]) !== fn) return;
    const callee = unwrap(call.expression);
    return listMethods.has(nameOf(callee, unwrap)) ? callee.expression : undefined;
  }

  /**
   * The lists whose members a name stands for one by one: `for (const name of LIST)`, `for (name of LIST)` in the body
   * of the loop, and the first parameter of a function that a list method takes, written there or given by its name.
   */
  function listsOf(id) {
    const decl = declarationOf(id);
    if (!decl) return [];
    for (let at = id.parent, from = id; at; from = at, at = at.parent) {
      if (ts.isForOfStatement(at) && at.statement === from && declarationOf(at.initializer) === decl) return [at.expression];
    }
    if (ts.isVariableDeclaration(decl)) {
      const loop = decl.parent.parent;
      return ts.isForOfStatement(loop) ? [loop.expression] : [];
    }
    if (!ts.isParameter(decl) || decl.dotDotDotToken || decl.parent.parameters[0] !== decl) return [];
    const list = callbackList(decl);
    return [...(list ? [list] : []), ...namesOf(decl.parent).flatMap((name) => given.listCalls.get(symbolOf(name)) ?? [])];
  }

  /**
   * What an expression can stand for: the member of a table or a list of this file that it names, all of
   * them when the key is not known, or each member in turn. Any other expression stands for itself.
   */
  function members(expr, held = new Set()) {
    const e = valueBehind(expr, unwrap, constantValue);
    if (!e || held.has(e)) return []; // Stop circles.
    const inside = new Set(held).add(e);
    const read = (value) => (value ? members(value, inside) : []);
    let found = [];
    if (ts.isIdentifier(e)) {
      found = listsOf(e).flatMap(read).filter(ts.isArrayLiteralExpression).flatMap((list) => elementsOf(list, inside)).flatMap(read);
    } else if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const keys = ts.isElementAccessExpression(e) ? keysOf(e.argumentExpression) : [nameOf(e, unwrap)];
      found = read(e.expression).flatMap((value) => {
        if (ts.isObjectLiteralExpression(value)) return valuesUnder(value, keys, inside);
        return ts.isArrayLiteralExpression(value) ? elementsAt(value, keys, inside) : [];
      }).flatMap(read);
    }
    return found.length > 0 ? found : [e];
  }

  /**
   * The values that this file gives to a name: by the default of a parameter, from the start or by an assignment. A
   * value that is no written text is `undefined`. A name that comes out of a list or an object taken apart has no
   * text here, whatever else it gets (next stage). The same holds for a name whose value is built from the name
   * itself, for then none of its texts stands for it alone.
   */
  function givenValues(expr, names = new Set()) {
    const e = valueBehind(expr, unwrap, constantValue);
    if (!e) return [];
    if (literal(e) !== undefined) return [literal(e)];
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === K.EqualsToken) return givenValues(e.right, names); // a = b = "/kites"
    const decl = declarationOf(e);
    if (names.has(decl)) return []; // Stop circles.
    if (!decl || ts.isBindingElement(decl) || given.taken.has(symbolOf(e)) || given.changed.has(symbolOf(e))) return [undefined];
    names.add(decl);
    const values = [decl.initializer, ...(given.assigned.get(symbolOf(e)) ?? [])].flatMap((value) => givenValues(value, names));
    return values.length === 0 || (ts.isParameter(decl) && !decl.initializer) ? [...values, undefined] : values;
  }

  return {
    members,
    givenValues,
    listed: (expr) => members(expr).filter(ts.isArrayLiteralExpression).flatMap((list) => elementsOf(list)),
    savedAddress(expr) {
      seen = new Set();
      return isAddress(expr);
    },
    isOrigin,
    constantValue,
    // The text a name stands for, as a join reads it: a text in a substitution stays what it is there.
    constantText: (expr) => ts.isIdentifier(unwrap(expr)) ? literal(valueBehind(expr, unwrap, constantValue)) : undefined,
    written: (expr) => writtenText(expr, unwrap, constantValue),
    parts: (expr) => textParts(expr, unwrap, constantValue),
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

function pieces(e, textOf) {
  if (!ts.isTemplateExpression(e)) return [literal(e) ?? textOf(e) ?? e];
  const parts = [e.head.text];
  for (const span of e.templateSpans) parts.push(textOf(span.expression) ?? span.expression, span.literal.text);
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

// A regular expression is read only when its path is plain text from start to
// end: characters that stand for themselves, also `/`, `.`, `-`, `_` and `~`
// behind a `\`, after an optional `^` and in front of an optional `$`. What an
// expression with a group, a choice, an optional or repeated part, a class or a
// wildcard can match is not read (a stated limit).
const plainExpression = /^(\^?)((?:[A-Za-z0-9_~%/-]|\\[/._~-])*)\$?$/;

/** The path a plain regular expression names. `beginning` says that it stands right after `^`. */
function regexPaths(source) {
  const read = plainExpression.exec(source);
  const text = read?.[2].replaceAll("\\", "");
  return text?.startsWith("/") ? [{ parts: [text], beginning: read[1] === "^" }] : [];
}

/** The source of a regular expression written there, built with `RegExp` or kept in a `const`. */
function regexSource(expr, unwrap, constantValue) {
  const e = valueBehind(expr, unwrap, constantValue);
  if (!e) return;
  if (e.kind === K.RegularExpressionLiteral) return e.text.slice(1, e.text.lastIndexOf("/"));
  const made = (ts.isNewExpression(e) || ts.isCallExpression(e)) && unwrap(e.expression);
  if (made && ts.isIdentifier(made) && made.text === "RegExp") {
    return e.arguments?.[0] && writtenText(e.arguments[0], unwrap, constantValue);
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

// The list methods that hand each member to their first argument.
const listMethods = new Set(["every", "filter", "find", "findIndex", "findLast", "findLastIndex", "flatMap", "forEach", "map", "some"]);

const textTests = new Set(["endsWith", "includes", "indexOf", "lastIndexOf", "replace", "replaceAll", "split", "startsWith"]);
const regexTests = new Set(["match", "matchAll", "replace", "replaceAll", "search", "split"]);

/**
 * The comparisons at one node: `[value, compared]`, where `compared` is
 * `{ text: expression, beginning }` or `{ regex: source }`.
 */
function comparisons(n, unwrap, constantValue, listed) {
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
  if (method === "includes" || method === "indexOf") {
    for (const element of listed(value)) found.push([first, text(element)]);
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
  // The sandbox containers: SANDBOX_WORKSPACE_DIR.
  "workspace",
]);

/** The path tables of one file: `[node, name, path]` for each path text in the object of a const. */
function tablePaths(n, unwrap, constantValue) {
  if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !isConst(n)) return [];
  const found = [];
  // A table is read where it is written: a name that holds it again adds nothing.
  const written = (expr) => valueBehind(expr, unwrap, () => undefined);
  const read = (expr) => {
    const e = written(expr);
    if (e && ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) if (ts.isPropertyAssignment(p)) read(p.initializer);
      return;
    }
    const text = writtenText(expr, unwrap, constantValue);
    if (!text?.startsWith("/") || /\s/.test(text)) return;
    const path = pathname(text, false);
    if (path && !FILE_FOLDERS.has(segments(path)[0]) && segments(path).length > 1) found.push([expr, n.name.text, path]);
  };
  const table = written(n.initializer);
  if (table && ts.isObjectLiteralExpression(table)) read(table);
  return found;
}

export function readPaths(sf, serves, unwrap, enclosingName) {
  const { savedAddress, constantText, givenValues, constantValue, listed, members, written, parts: partsOf } = addressReader(sf, unwrap);
  const { savedAddress: comparedAddress, isOrigin } = addressReader(sf, unwrap, compared);
  /**
   * The paths of a join: as it stands, and with the texts that the file gives to the names in it, all of them filled
   * in at once. What the join gives as it stands stays a finding: another call can pass a parameter another text.
   * When more than one name has several values, their texts are not read, for no one knows which belong together (a
   * stated limit). `held` says that the first text is itself one of several values of a name. Then the join has a
   * path only with every other text filled in.
   */
  function joinedPaths(parts, joined, held = false) {
    const names = new Map();
    for (const part of parts) {
      const values = [...new Set(nameValues(part))];
      if (values.some((text) => text !== undefined)) names.set(unwrap(part).text, values);
    }
    const reads = held && names.size > 0 ? [] : [parts];
    const several = [...names.values()].filter((values) => values.length > 1).length + (held ? 1 : 0);
    const texts = new Map([...names].map(([name, values]) => [name, values.filter((text) => text !== undefined)]));
    const most = several > 1 ? 0 : Math.max(0, ...[...texts.values()].map((list) => list.length));
    for (let turn = 0; turn < most; turn++) {
      let before = "";
      reads.push(parts.map((part) => {
        const list = typeof part !== "string" && ts.isIdentifier(unwrap(part)) ? texts.get(unwrap(part).text) : undefined;
        const text = list?.[turn % list.length];
        // An empty text in the place of a segment, as in `/agents/${id}`, only says that the name is not set yet.
        const now = text === undefined || (text === "" && before.endsWith("/")) ? part : text;
        before = typeof now === "string" ? before + now : "";
        return now;
      }));
    }
    return new Set(reads.map((read) => readPath(read, joined)));
  }
  const empty = (part) => part === "" || (typeof part !== "string" && written(part) === "");
  // A text that begins with `&` goes on with a query, so it is no path.
  const nameValues = (part) => (typeof part !== "string" && ts.isIdentifier(unwrap(part)) ? givenValues(part) : [])
    .map((text) => (text?.startsWith("&") ? undefined : text));
  /**
   * What can follow the address of a join, as `[parts, held]` (see `joinedPaths`). The address can stand in parts:
   * `${url.origin}${url.pathname}/kites/view`.
   * Behind its first part, a name that holds a part of an address and also a text ends the address with that text.
   */
  function afterAddress(operands) {
    // A template of values only, as in `${path}`, counts as the values in it.
    const split = (part) => (typeof part !== "string" && valuesOnly(unwrap(part))
      ? pieces(unwrap(part), () => undefined).flatMap(split) : [part]);
    const parts = operands.flatMap(split);
    const rests = [];
    let begun = false;
    for (const [i, part] of parts.entries()) {
      if (empty(part)) continue;
      if (typeof part === "string" || !savedAddress(part)) return [...rests, [parts.slice(i), false]];
      if (begun) rests.push(...nameValues(part).filter(Boolean).map((text) => [[text, ...parts.slice(i + 1)], true]));
      begun = true;
    }
    return rests;
  }
  const findings = [];
  const leftSpine = new WeakSet();
  function report(n, path, name = enclosingName(n)) {
    if (!path || serves(path)) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    findings.push({ file: sf.fileName, line, name, path });
  }
  /** Does the join of these parts begin with an address? Empty texts in front add nothing. */
  function beginsWithAddress(parts) {
    const first = parts.find((part) => !empty(part));
    return first !== undefined && typeof first !== "string" && savedAddress(first);
  }
  /** The paths a value is compared with, each with whether it only has to begin the value. */
  function comparedPaths(against) {
    // What starts with `//` names a host, as in `https://www.`, and no path.
    const pathOf = (parts) => {
      const at = parts.findIndex((part) => typeof part !== "string");
      return parts.slice(0, at < 0 ? parts.length : at).join("").startsWith("//") ? undefined : readPath(parts, true);
    };
    if ("regex" in against) {
      return regexPaths(against.regex).map(({ parts, beginning }) => [pathOf(parts), beginning]);
    }
    return members(against.text).map((text) => [pathOf(partsOf(text)), against.beginning]);
  }
  walk(sf, (n) => {
    for (const [value, against] of comparisons(n, unwrap, constantValue, listed)) {
      for (const [path, beginning] of comparedPaths(against)) {
        // The path comes first: most comparisons name none, and then no address is followed.
        // An origin has no path, so comparing it says nothing about one.
        if (path && !(beginning && serves(path, true)) &&
            !isOrigin(value) && comparedAddress(value)) report(n, path);
      }
    }
    for (const [text, name, path] of tablePaths(n, unwrap, constantValue)) if (!serves(path, true)) report(text, path, name);
    // Find the end of the address first: the name of an address can be a constant with a text.
    const template = ts.isTemplateExpression(n) && n.parent.template !== n ? pieces(n, () => undefined) : undefined;
    if (template && beginsWithAddress(template)) {
      const read = (part) => (typeof part === "string" ? part : constantText(part) ?? part);
      for (const path of new Set(afterAddress(template).flatMap(([rest, held]) => [...joinedPaths(rest.map(read), true, held)]))) report(n, path);
    } else if (addition(n) && !leftSpine.has(n)) {
      const parts = operands(n, unwrap, leftSpine);
      if (!beginsWithAddress(parts)) return;
      const read = (part) => (typeof part === "string" ? [part] : pieces(part, constantText));
      for (const path of new Set(afterAddress(parts).flatMap(([rest, held]) => [...joinedPaths(rest.flatMap(read), true, held)]))) report(n, path);
    } else if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === "URL" &&
        savedAddress(n.arguments?.[1])) {
      const parts = operands(unwrap(n.arguments[0]), unwrap, leftSpine);
      for (const path of joinedPaths(parts.flatMap((e) => pieces(e, constantText)), false)) report(n, path);
    }
  });
  return findings;
}
