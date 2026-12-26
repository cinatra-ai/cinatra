import ts from "typescript";

const K = ts.SyntaxKind;
const nameOf = (n) => n?.name?.text ?? n?.text;
const literal = (n) => n && ts.isStringLiteralLike(n) ? n.text : undefined;
const strict = (n) => ts.isBinaryExpression(n) &&
  [K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken].includes(n.operatorToken.kind);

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
        if (!parts[i] || !(s.startsWith("[") || parts[i].includes("${}") || parts[i] === s)) return false;
      }
      return route.length === parts.length;
    });
  };
}

function tablePaths(obj, name, report, unwrap, serves) {
  const strings = [];
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const value = unwrap(p.initializer);
    if (ts.isObjectLiteralExpression(value)) tablePaths(value, name, report, unwrap, serves);
    if (ts.isStringLiteralLike(value)) strings.push(p);
  }
  const absolute = (p) => {
    const path = unwrap(p.initializer).text.split(/[?#]/)[0];
    return /^\/[^/]/.test(path) && segments(path).length >= 2 && !serves(path);
  };
  const all = strings.every(absolute);
  for (const p of strings) {
    if (absolute(p) && (all || /^(path|.+Path)$/.test(nameOf(p)))) report(p, unwrap(p.initializer).text, name);
  }
}

// Index lexical bindings so equally named locals in different functions stay separate.
function bindings(nodes) {
  const scopes = new Map();
  function declare(scope, id, declaration) {
    if (!ts.isIdentifier(id)) {
      for (const e of id.elements) if (ts.isBindingElement(e)) declare(scope, e.name, e);
      return;
    }
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(id.text, declaration);
  }
  for (const n of nodes) {
    if (ts.isParameter(n)) declare(n.parent, n.name, n);
    if (ts.isVariableDeclaration(n) || (ts.isFunctionDeclaration(n) && n.name)) {
      let scope = n.parent;
      while (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isFunctionLike(scope)) scope = scope.parent;
      declare(scope, n.name, n);
    }
  }
  return (id) => {
    for (let scope = id.parent; scope; scope = scope.parent) {
      const decl = scopes.get(scope)?.get(id.text);
      if (decl) return decl;
    }
    return id;
  };
}

const ADDRESS = 1;
const PATH = 2;

function trace(nodes, fields, unwrap) {
  const binding = bindings(nodes);
  const facts = new Map();
  const properties = new Map();
  let changed;
  function mark(key, bits) {
    const old = facts.get(key) ?? 0;
    if ((old | bits) === old) return;
    facts.set(key, old | bits);
    changed = true;
  }
  function callee(n) {
    const expr = unwrap(n.expression);
    if (!ts.isIdentifier(expr)) return expr;
    const decl = binding(expr);
    return ts.isVariableDeclaration(decl) ? unwrap(decl.initializer) ?? decl : decl;
  }
  function owner(expr) {
    const e = unwrap(expr);
    if (!e) return undefined;
    if (ts.isAwaitExpression(e)) return owner(e.expression);
    if (ts.isIdentifier(e)) return binding(e);
    return ts.isCallExpression(e) ? callee(e) : e;
  }
  function markProperty(obj, key, bits) {
    if (!properties.has(obj)) properties.set(obj, new Map());
    const keys = properties.get(obj);
    const next = keys.get(key) | bits;
    if (keys.get(key) !== next) {
      keys.set(key, next);
      changed = true;
    }
  }
  function copyProperties(target, source) {
    for (const [key, bits] of properties.get(owner(source)) ?? []) {
      markProperty(target, key, bits);
    }
  }
  function value(expr) {
    const e = unwrap(expr);
    if (!e) return 0;
    if (ts.isIdentifier(e)) return fields.has(e.text) ? ADDRESS : facts.get(binding(e)) ?? 0;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const key = e.name?.text ?? literal(e.argumentExpression);
      if (fields.has(key)) return ADDRESS;
      const base = value(e.expression);
      if (key === "pathname" && base) return PATH;
      if (key === "origin" || key === "href") return base && ADDRESS;
      return properties.get(owner(e.expression))?.get(key) ?? facts.get(e) ?? 0;
    }
    if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
      const fn = callee(e);
      if (properties.has(fn)) return facts.get(fn) ?? 0;
      const receiver = ts.isPropertyAccessExpression(e.expression) ? value(e.expression.expression) : 0;
      return (e.arguments ?? []).reduce((bits, a) => bits | value(a), receiver | (facts.get(fn) ?? 0));
    }
    if (ts.isAwaitExpression(e)) return value(e.expression);
    if (ts.isConditionalExpression(e)) return value(e.whenTrue) | value(e.whenFalse);
    if (ts.isBinaryExpression(e) && [K.PlusToken, K.QuestionQuestionToken, K.BarBarToken, K.AmpersandAmpersandToken].includes(e.operatorToken.kind))
      return value(e.left) | value(e.right);
    if (ts.isTemplateExpression(e)) return e.templateSpans.reduce((bits, s) => bits | value(s.expression), 0);
    return facts.get(e) ?? 0;
  }
  function assign(target, bits, source) {
    if (ts.isIdentifier(target)) {
      mark(binding(target), bits);
      copyProperties(binding(target), source);
    } else if (ts.isPropertyAccessExpression(target)) {
      markProperty(owner(target.expression), target.name.text, bits);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const p of target.properties) {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
        const key = nameOf(p);
        assign(p.initializer ?? p.name, memberValue(source, key, bits));
      }
    } else if (ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target)) {
      for (const el of target.elements) {
        if (!ts.isBindingElement(el)) continue;
        const key = nameOf(el.propertyName ?? el.name);
        assign(el.name, memberValue(source, key, bits) | value(el.initializer), el.initializer);
      }
    } else mark(target, bits);
  }
  function memberValue(source, key, bits) {
    if (fields.has(key)) return ADDRESS;
    if (key === "pathname" && bits) return PATH;
    return properties.get(owner(source))?.get(key) ?? bits;
  }
  const operations = nodes.filter((n) => ts.isVariableDeclaration(n) || ts.isParameter(n) ||
    ts.isCallExpression(n) || ts.isReturnStatement(n) || ts.isArrowFunction(n) || ts.isBinaryExpression(n) ||
    ts.isObjectLiteralExpression(n));
  // Register object shapes before callers can inherit every argument on the first pass.
  const returns = new Map();
  for (const n of operations) {
    if (!ts.isReturnStatement(n) && !ts.isArrowFunction(n)) continue;
    let fn = n;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    const result = unwrap(n.expression ?? n.body);
    if (!fn || !result || ts.isBlock(result)) continue;
    returns.set(n, { fn, result });
    if (ts.isObjectLiteralExpression(result)) properties.set(fn, new Map());
  }
  for (let pass = 0; pass < 32; pass++) {
    changed = false;
    for (const n of operations) {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) {
          if (p.name) markProperty(n, nameOf(p), value(p.initializer ?? p.name));
        }
      }
      if (ts.isVariableDeclaration(n) || ts.isParameter(n)) assign(n.name, value(n.initializer), n.initializer);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) assign(unwrap(n.left), value(n.right), n.right);
      if (strict(n)) {
        const a = unwrap(n.left), b = unwrap(n.right);
        if (ts.isPropertyAccessExpression(a) && ts.isPropertyAccessExpression(b) &&
            a.name.text === "origin" && b.name.text === "origin") {
          if (value(a)) assign(unwrap(b.expression), ADDRESS);
          if (value(b)) assign(unwrap(a.expression), ADDRESS);
        }
      }
      if (ts.isCallExpression(n)) {
        const fn = callee(n);
        fn?.parameters?.forEach((p, i) => assign(p.name, value(n.arguments[i]), n.arguments[i]));
      }
      if (returns.has(n)) {
        const { fn, result } = returns.get(n);
        copyProperties(fn, result);
        mark(fn, value(result));
      }
    }
    if (!changed) break;
  }
  return value;
}

function pathText(e, joined = false) {
  if (!e || !ts.isTemplateExpression(e)) return literal(e);
  let path = joined ? e.templateSpans[0].literal.text : e.head.text;
  for (const span of e.templateSpans.slice(joined ? 1 : 0)) {
    // A substitution appended to a literal segment can be an entire suffix.
    if (!path.endsWith("/")) break;
    path += "${}" + span.literal.text;
  }
  return path;
}

export function readPaths(sf, fields, serves, unwrap, enclosingName) {
  const findings = [];
  function report(n, text, name = enclosingName(n)) {
    const path = text?.split(/[?#]/)[0];
    if (!path || !/^\/[^/$]/.test(path) || serves(path)) return;
    findings.push({ file: sf.fileName, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, name, path });
  }
  const nodes = [];
  let seeded = false;
  walk(sf, (n) => {
    nodes.push(n);
    if (fields.has(n.text)) seeded = true;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (n.parent.flags & ts.NodeFlags.Const)) {
      const init = unwrap(n.initializer);
      if (init && ts.isObjectLiteralExpression(init)) tablePaths(init, n.name.text, report, unwrap, serves);
    }
  });
  if (!seeded) return findings;
  const value = trace(nodes, fields, unwrap);
  for (const n of nodes) {
    if (ts.isTemplateExpression(n) && !n.head.text && value(n.templateSpans[0].expression)) {
      report(n, pathText(n, true));
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.PlusToken && value(n.left))
      report(n, pathText(unwrap(n.right)));
    if (ts.isNewExpression(n) && nameOf(n.expression) === "URL" && value(n.arguments?.[1]))
      report(n, pathText(unwrap(n.arguments[0])));
    if (strict(n)) {
      if (value(n.left) & PATH) report(n, literal(unwrap(n.right)));
      if (value(n.right) & PATH) report(n, literal(unwrap(n.left)));
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
        ["startsWith", "endsWith", "includes"].includes(n.expression.name.text) && (value(n.expression.expression) & PATH))
      report(n, literal(unwrap(n.arguments[0])));
  }
  return findings;
}
