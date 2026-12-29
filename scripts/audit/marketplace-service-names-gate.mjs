#!/usr/bin/env node
/**
 * Core talks to the marketplace only through a recorded list of names
 * (cinatra#7998). What it reads, what it refuses, what it does not read and what
 * to do when it fails: scripts/audit/marketplace-service-names-gate.md.
 *
 * It runs in the root vitest suite through its test of record
 * (scripts/audit/__tests__/marketplace-service-names-gate.test.mjs) and on its
 * own: `node scripts/audit/marketplace-service-names-gate.mjs`.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { PRODUCT_ROOTS, walkProductFiles } from "../ci/core-extension-border-gate.mjs";
import { compareFloorWithBase, introducesList, isPermitReason } from "./lib/floor-base-guard.mjs";

const GATE = "marketplace-service-names";
const GATE_REL = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED_REL = "scripts/audit/marketplace-service-names-gate.recorded.json";
const CLIENT_DIR = "packages/marketplace-mcp-client/";
const INTERFACE_REL = "packages/marketplace-mcp-client/src/client.ts";
const CALLS_REL = "packages/marketplace-mcp-client/src/http-client.ts";
const TYPES_REL = "packages/marketplace-mcp-client/src/types.ts";
const INTERFACE = "MarketplaceMcpClient";
const SENDER = "callMarketplaceTool";
const TAG = `[${GATE}]`;
const WHAT_TO_DO =
  "Prices, products and the approval of an extension belong on the marketplace; core submits an extension and shows the state, the date and a link. " +
  "See scripts/audit/marketplace-service-names-gate.md";

/** Never part of what a call calls: a type, and an inner call, constructor or function, whose own calls are read for themselves. */
const isApart = (n) => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isFunctionLike(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n));
/** Members of a function that call it. */
const CALLS_IT = new Set(["call", "apply", "bind"]);
const memberName = (n) => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined);
/** Whether a call calls the sender: its name stands in the called expression, in any shape. Of a member access only the name counts, and what stands before `.call`, `.apply` or `.bind`. */
const isCalled = (n) => {
  if (ts.isIdentifier(n)) return n.text === SENDER;
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return memberName(n) === SENDER || (CALLS_IT.has(memberName(n)) && isCalled(n.expression));
  return !isApart(n) && Boolean(ts.forEachChild(n, isCalled));
};

/** The names written in the three places, and what cannot be read as a name. */
function readNames(repoRoot) {
  const members = new Set();
  const services = new Set();
  const fields = new Map(); // by function
  const refused = new Set(); // a type that two functions name is refused once
  const parse = (rel) => ts.createSourceFile(rel, readFileSync(join(repoRoot, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const refuse = (node, why) => {
    const sf = node.getSourceFile();
    refused.add(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${why}`);
  };

  // A name counts as written when it is an identifier or a text in quotes.
  const writtenName = (m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : undefined);
  const readFields = (owner, list, into) => {
    for (const f of list) {
      const name = writtenName(f);
      if (name === undefined) refuse(f, `a field of ${owner} has no written name (give each field its own name)`);
      else into.add(name);
    }
  };

  // A parameter names an interface or writes its fields in place. The fields belong to the function, also when it shares the type.
  const inputTypes = parse(TYPES_REL).statements.filter(ts.isInterfaceDeclaration);
  const readParameter = (owner, p) => {
    const { type } = p;
    const own = fields.get(owner) ?? new Set();
    fields.set(owner, own);
    const isPlainName = type && ts.isTypeReferenceNode(type) && !type.typeArguments && ts.isIdentifier(type.typeName);
    const bodies = isPlainName ? inputTypes.filter((s) => s.name.text === type.typeName.text) : [];
    if (type && ts.isTypeLiteralNode(type)) readFields(owner, type.members, own);
    else if (!bodies.length) refuse(p, `a parameter of ${owner} is neither an interface of ${TYPES_REL} nor written in place (write its fields into such an interface)`);
    for (const s of bodies) {
      if (s.heritageClauses) refuse(s, `${s.name.text} extends another type (write its fields into its own body)`);
      readFields(s.name.text, s.members, own);
    }
  };

  const declared = parse(INTERFACE_REL).statements.filter((s) => ts.isInterfaceDeclaration(s) && s.name.text === INTERFACE);
  if (!declared.length) refused.add(`${INTERFACE_REL} holds no interface ${INTERFACE}`);
  for (const node of declared) {
    if (node.heritageClauses) refuse(node, `the interface ${INTERFACE} extends another type (write its functions into its own body)`);
    for (const m of node.members) {
      const name = writtenName(m);
      if (name === undefined) {
        refuse(m, `a member of ${INTERFACE} has no written name (give each function its own name)`);
        continue;
      }
      members.add(name);
      // Only these two are a function: a constructor type and a getter are not.
      const signature = ts.isMethodSignature(m) ? m : ts.isPropertySignature(m) && m.type && ts.isFunctionTypeNode(m.type) ? m.type : undefined;
      if (signature) for (const p of signature.parameters) readParameter(name, p);
      else refuse(m, `${name} is not written out as a function (write its parameters in ${INTERFACE})`);
    }
  }

  // One form of call is read: the sender by its plain name. Any other call of it is refused.
  const visit = (node) => {
    if (ts.isCallExpression(node) && isCalled(node.expression)) {
      const [service] = node.arguments;
      if (!ts.isIdentifier(node.expression)) refuse(node, `${SENDER} is called in another form than by its plain name (write ${SENDER}("service", …))`);
      else if (service && ts.isStringLiteralLike(service)) services.add(service.text);
      else refuse(node, `a call of ${SENDER} does not name its service (write the name out as its first argument)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(CALLS_REL));
  return { members, services, fields, refused: [...refused] };
}

/** Where one of these names stands in the files of core: as a name in the code or as a whole text in quotes. By `<name> in <file>`, the lines. */
const placeOf = (name, file) => `${name} in ${file}`;
const isWritten = (names) => (n) => (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && names.has(n.text);
function readPlaces(files, names, countsIn = () => () => true) {
  const places = new Map();
  const isPlace = isWritten(names);
  for (const { file, text, parse } of files) {
    // A name can be written with an escape, so a text that has one is read too.
    if (!names.size || (!/\\[ux]/.test(text) && ![...names].some((name) => text.includes(name)))) continue;
    const sf = parse();
    const counts = countsIn(sf, file);
    const visit = (node) => {
      if (isPlace(node) && counts(node)) {
        const key = placeOf(node.text, file);
        places.set(key, [...(places.get(key) ?? []), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return places;
}

/** The declarations that a name in one file stands for, by the scopes of the language. No other file is looked at. */
function declarationsIn(sf) {
  const host = {
    getSourceFile: (name) => (name === sf.fileName ? sf : undefined), fileExists: (name) => name === sf.fileName, readFile: () => undefined, writeFile: () => {},
    getDefaultLibFileName: () => "lib.d.ts", getCurrentDirectory: () => "", getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    // An import is never followed, also when it could mean this file itself.
    resolveModuleNameLiterals: (names) => names.map(() => ({ resolvedModule: undefined })),
  };
  const checker = ts.createProgram([sf.fileName], { noLib: true, noResolve: true, allowJs: true, types: [], jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest }, host).getTypeChecker();
  return (n) => {
    const listed = ts.isExportSpecifier(n) ? n : ts.isExportSpecifier(n.parent) ? n.parent : undefined;
    const symbol = listed ? checker.getExportSpecifierLocalTargetSymbol(listed) : ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return symbol?.declarations ?? [];
  };
}

/** What stands in a type only never runs. */
const isType = (n) => (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ImplementsKeyword) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || (ts.isImportDeclaration(n) && Boolean(n.importClause?.isTypeOnly)) || (ts.isExportDeclaration(n) && n.isTypeOnly) || ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && n.isTypeOnly);
/** The value without brackets, a cast or an assertion around it. */
const bare = (n) => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) ? bare(n.expression) : n);
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
const isMemberAccess = (n) => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const contains = (node, test) => test(node) || Boolean(ts.forEachChild(node, (n) => contains(n, test)));
/** The names in a declaration: its own, or each one that it takes out of a value. */
const namesOf = (d) => (ts.isIdentifier(d.name) ? [d] : d.name.elements.filter((e) => ts.isBindingElement(e)).flatMap(namesOf));

/** What is given to a name, or to a member of it, after its declaration. `name` is the field that is taken out of the value, `isPart` any other part of it. */
function givenIn(sf, declarationsOf) {
  const given = [];
  const give = (target, value, name, isPart = false) => {
    const to = bare(target);
    if (ts.isBinaryExpression(to)) {
      give(to.left, to.right);
      give(to.left, value, name, isPart);
    } else if (ts.isArrayLiteralExpression(to)) {
      for (const e of to.elements) give(ts.isSpreadElement(e) ? e.expression : e, value, undefined, true);
    } else if (ts.isObjectLiteralExpression(to)) {
      // Of an object in an object the whole value counts.
      const isTop = name === undefined && !isPart;
      for (const p of to.properties) {
        if (ts.isSpreadAssignment(p)) give(p.expression, value, undefined, true);
        else if (isTop && !ts.isComputedPropertyName(p.name)) give(ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer, value, p.name.text);
        else give(ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer, value, undefined, true);
        if (p.objectAssignmentInitializer) give(p.name, p.objectAssignmentInitializer);
      }
    } else {
      let owner = to;
      while (isMemberAccess(owner)) owner = bare(owner.expression);
      if (ts.isIdentifier(owner)) given.push({ to: declarationsOf(owner), value, name, isPart: isPart || owner !== to });
    }
  };
  const visit = (n) => {
    if (ts.isBinaryExpression(n) && GIVES.has(n.operatorToken.kind)) give(n.left, n.right);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return given;
}

/** The names that a file exports and whose code uses one of these functions, in itself or through a helper of the file. */
function exportedWays(sf, functions) {
  const declarationsOf = declarationsIn(sf);
  const declared = sf.statements.flatMap((s) => (ts.isVariableStatement(s) ? s.declarationList.declarations.flatMap(namesOf) : (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name ? [s] : []));
  const isUse = isWritten(functions);
  const reached = new Set();
  const open = new Set(); // what is being read, so that two that name each other end

  const given = givenIn(sf, declarationsOf);

  /** The member of that name in the object that is written in this file; undefined when it cannot be told apart. */
  const memberOf = (value, name) => {
    const object = value && writtenValue(value);
    if (name === undefined || !object || !ts.isObjectLiteralExpression(object)) return undefined;
    const found = object.properties.filter((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name);
    // A spread behind it can put another one in its place, and a member that uses `this` needs the whole object.
    const isCertain = found.length === 1 && object.properties.findLastIndex(ts.isSpreadAssignment) < object.properties.indexOf(found[0]) && !contains(found[0], (n) => n.kind === ts.SyntaxKind.ThisKeyword);
    return isCertain ? found[0] : undefined;
  };
  /** The value that a name or a member has where it is declared; undefined when it gets another one later. */
  const writtenValue = (node) => {
    const value = bare(node);
    if (!ts.isIdentifier(value) && !isMemberAccess(value)) return value;
    if (open.has(value)) return undefined;
    open.add(value);
    const from = ts.isIdentifier(value) ? declarationsOf(value)[0] : memberOf(value.expression, memberName(value));
    const isPlain = from && !given.some(({ to }) => to.includes(from)) && ((ts.isVariableDeclaration(from) && ts.isIdentifier(from.name)) || ts.isPropertyAssignment(from));
    const result = isPlain && from.initializer ? writtenValue(from.initializer) : undefined;
    open.delete(value);
    return result;
  };
  const memberReaches = (member) => {
    if (open.has(member)) return false;
    open.add(member);
    const result = ts.isShorthandPropertyAssignment(member) ? reaches(member.name) : isUse(member.name) || reaches(ts.isPropertyAssignment(member) ? member.initializer : member);
    open.delete(member);
    return result;
  };
  /** Whether a name that is taken out of a value reaches a use: through its own member when that is written here, or else through the whole value. */
  const takenReaches = (element) => {
    if (element.initializer && reaches(element.initializer)) return true;
    const path = [];
    let top = element;
    for (; ts.isBindingElement(top); top = top.parent.parent) path.unshift(top.dotDotDotToken || ts.isArrayBindingPattern(top.parent) ? undefined : (top.propertyName ?? top.name).text);
    if (path.some((name) => functions.has(name))) return true;
    if (!ts.isVariableDeclaration(top) || !top.initializer) return false;
    let member;
    let value = top.initializer;
    for (const name of path) {
      member = memberOf(value, name);
      if (!member) return reaches(top.initializer);
      value = ts.isPropertyAssignment(member) ? member.initializer : ts.isShorthandPropertyAssignment(member) ? member.name : undefined;
    }
    return memberReaches(member);
  };
  function reaches(node) {
    if (isType(node)) return false;
    if (isUse(node)) return true;
    if (ts.isIdentifier(node)) return declarationsOf(node).some((d) => reached.has(d));
    if (isMemberAccess(node)) {
      if (functions.has(memberName(node))) return true;
      const member = memberOf(node.expression, memberName(node));
      if (member) return memberReaches(member);
      return reaches(node.expression) || (ts.isElementAccessExpression(node) && reaches(node.argumentExpression));
    }
    // What gets another value is not read.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && !contains(node.left, ts.isCallExpression)) return reaches(node.right);
    if (ts.isVariableDeclaration(node) && !ts.isIdentifier(node.name)) return namesOf(node).some(takenReaches);
    if (ts.isPropertyAssignment(node)) return memberReaches(node);
    return Boolean(ts.forEachChild(node, reaches));
  }

  for (let before = -1; before !== reached.size; ) {
    before = reached.size;
    for (const d of declared) if (ts.isBindingElement(d) ? takenReaches(d) : reaches(d)) reached.add(d);
    for (const { to, value, name } of given) if (to.some((d) => declared.includes(d)) && (functions.has(name) || reaches(memberOf(value, name) ?? value))) for (const d of to) reached.add(d);
  }

  const isExported = (n) => (ts.getCombinedModifierFlags(n) & (ts.ModifierFlags.Export | ts.ModifierFlags.Default)) === ts.ModifierFlags.Export;
  const inLists = sf.statements.flatMap((s) => (ts.isExportDeclaration(s) && !s.isTypeOnly && !s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause) ? [...s.exportClause.elements] : []));
  return [
    ...declared.filter((d) => isExported(d) && reached.has(d)).map((d) => d.name.text),
    ...inLists.filter((e) => !e.isTypeOnly && e.name.text !== "default" && declarationsOf(e).some((d) => reached.has(d))).map((e) => e.name.text),
  ];
}

/** The file's own functions that return what `isWanted` takes: written as a function, or handed to a call that wraps it. */
const isFunction = (n) => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const returnsOne = (fn, isWanted) => {
  if (!fn.body || !ts.isBlock(fn.body)) return Boolean(fn.body) && isWanted(fn.body);
  const visit = (n) => (ts.isReturnStatement(n) ? Boolean(n.expression) && isWanted(n.expression) : !ts.isFunctionLike(n) && Boolean(ts.forEachChild(n, visit)));
  return visit(fn.body);
};

/**
 * Whether a name in a file reads, at run time, what a module gives out under that
 * name. These places do, and no other: the name in an import and in an export
 * from a file, a member of a whole module or a name that is taken out of one, and
 * every read of a name that came in by one of these. A whole module is
 * `import * as m`, `import(…)`, `require(…)`, and a name of the file that holds one.
 */
function readsOfModules(sf) {
  const declarationsOf = declarationsIn(sf);
  const given = givenIn(sf, declarationsOf);
  const open = new Set(); // what is being read, so that two that name each other end

  const isModule = (expression) => {
    const value = expression && bare(expression);
    if (!value || open.has(value)) return false;
    open.add(value);
    const result = isModuleValue(value);
    open.delete(value);
    return result;
  };
  const isModuleValue = (value) => {
    if (ts.isAwaitExpression(value)) return isModule(value.expression);
    if (ts.isBinaryExpression(value)) return isModule(value.left) || isModule(value.right);
    if (ts.isConditionalExpression(value)) return isModule(value.whenTrue) || isModule(value.whenFalse);
    if (ts.isIdentifier(value)) return declarationsOf(value).some(holdsModule);
    if (!ts.isCallExpression(value)) return false;
    const { expression: called } = value;
    if (called.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (isMemberAccess(called)) return ["catch", "finally"].includes(memberName(called)) && isModule(called.expression);
    if (!ts.isIdentifier(called)) return false;
    if (called.text === "require") return true;
    return declarationsOf(called).some((d) => {
      const written = ts.isVariableDeclaration(d) && d.initializer ? bare(d.initializer) : d;
      return (ts.isCallExpression(written) ? written.arguments.map(bare) : [written]).some((fn) => isFunction(fn) && returnsOne(fn, isModule));
    });
  };
  /** The value whose answer a function gets as its first parameter: `value.then((parameter) => …)`. */
  const answered = (parameter) => {
    const call = parameter.parent.parent;
    const isFirst = ts.isCallExpression(call) && call.arguments[0] === parameter.parent && parameter.parent.parameters[0] === parameter;
    return isFirst && isMemberAccess(call.expression) && memberName(call.expression) === "then" ? call.expression.expression : undefined;
  };
  const valueOf = (d) => (ts.isParameter(d) ? answered(d) : ts.isVariableDeclaration(d) ? d.initializer : undefined);
  /** The value that an entry of `const [a, b] = await Promise.all([…])` gets. */
  const entryOf = (element) => {
    let value = ts.isArrayBindingPattern(element.parent) && !element.dotDotDotToken ? valueOf(element.parent.parent) : undefined;
    while (value && (ts.isAwaitExpression(value) || bare(value) !== value)) value = ts.isAwaitExpression(value) ? value.expression : bare(value);
    const isAll = value && ts.isCallExpression(value) && isMemberAccess(value.expression) && memberName(value.expression) === "all";
    const list = isAll && value.arguments[0] ? bare(value.arguments[0]) : undefined;
    return list && ts.isArrayLiteralExpression(list) ? list.elements[element.parent.elements.indexOf(element)] : undefined;
  };
  const holdsModule = (d) => {
    if (ts.isNamespaceImport(d)) return true;
    if (ts.isImportEqualsDeclaration(d)) return ts.isExternalModuleReference(d.moduleReference);
    if (ts.isBindingElement(d)) return isModule(entryOf(d));
    return isModule(valueOf(d)) || given.some(({ to, value, name, isPart }) => name === undefined && !isPart && to.includes(d) && isModule(value));
  };
  /** Whether names are taken out of a whole module: `const { x } = await import(…)`. */
  const isModulePattern = (pattern) => ts.isObjectBindingPattern(pattern) && isModule(ts.isBindingElement(pattern.parent) ? entryOf(pattern.parent) : valueOf(pattern.parent));
  /** The name that a part of a list takes: `x` in `{ x }`, `{ x as y }` and `{ x: y }`. */
  const isTakenName = (part, node) => (part.propertyName ?? part.name) === node && !part.dotDotDotToken;
  /** The module that an assignment takes names out of: `({ x } = await import(…))`. */
  const isGivenPattern = (object) => {
    const outer = ts.isParenthesizedExpression(object.parent) ? object.parent.parent : object.parent;
    return ts.isBinaryExpression(outer) && GIVES.has(outer.operatorToken.kind) && bare(outer.left) === object ? isModule(outer.right) : undefined;
  };
  const cameIn = (node) =>
    declarationsOf(node).some((d) => (ts.isImportSpecifier(d) && (d.propertyName ?? d.name).text === node.text) || (ts.isBindingElement(d) && isTakenName(d, d.name) && isModulePattern(d.parent)));

  return (node) => {
    for (let n = node; n; n = n.parent) if (isType(n) || ts.isJsxClosingElement(n)) return false;
    const { parent } = node;
    if (ts.isImportSpecifier(parent)) return isTakenName(parent, node);
    if (ts.isExportSpecifier(parent)) return isTakenName(parent, node) && (Boolean(parent.parent.parent.moduleSpecifier) || cameIn(node));
    if (ts.isBindingElement(parent) && node !== parent.initializer) return isTakenName(parent, node) && isModulePattern(parent.parent);
    if (parent.name === node ? ts.isPropertyAccessExpression(parent) : ts.isElementAccessExpression(parent) && !ts.isIdentifier(node)) return isModule(parent.expression);
    if ((ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) && parent.name === node) {
      const isGiven = isGivenPattern(parent.parent);
      if (isGiven !== undefined || ts.isPropertyAssignment(parent)) return isGiven === true;
    }
    return ts.isIdentifier(node) && cameIn(node);
  };
}

/** Where core uses one of these functions, and where it reaches one through a file that uses it. */
function readUses(repoRoot, functions) {
  const files = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(repoRoot, dir), [], repoRoot))
    .map((abs) => ({ file: relative(repoRoot, abs).split(sep).join("/"), text: readFileSync(abs, "utf8") }))
    .filter(({ file }) => !file.startsWith(CLIENT_DIR))
    .map((f) => ({ ...f, parse: () => ts.createSourceFile(f.file, f.text, ts.ScriptTarget.Latest, true) }));
  const uses = readPlaces(files, functions);
  const ways = new Map(); // the files that export it, by name
  for (const { file, parse } of files.filter((f) => [...functions].some((name) => uses.has(placeOf(name, f.file))))) {
    for (const name of exportedWays(parse(), functions)) if (!functions.has(name)) ways.set(name, new Set(ways.get(name)).add(file));
  }
  const through = readPlaces(files, new Set(ways.keys()), (sf, file) => {
    const isRead = readsOfModules(sf);
    return (node) => !ways.get(node.text).has(file) && isRead(node);
  });
  return { uses, through };
}
/** The recorded places of a list, by the same line, each with its number. */
const recordedPlaces = (list) => new Map(list.flatMap((e) => Object.entries(e.functions).map(([name, n]) => [placeOf(name, e.file), n])));

const isText = (v) => typeof v === "string" && v.trim() !== "";
/** The input fields that an entry names. A function that has to leave records only how many it has. */
const fieldNames = (e) => (typeof e.fields === "number" ? [] : Object.keys(e.fields ?? {}));
/** A field and its function, each in quotes, so that no sign in a name joins two of them to one. */
const fieldLine = (owner, field) => `field ${JSON.stringify(field)} of ${JSON.stringify(owner)}`;
/** The names of a list, as lines: a function of the client, a service of the marketplace, or an input field of a function. */
const keys = (list) => list.flatMap((e) => [...(e.name === undefined ? [] : [`function ${e.name}`]), ...(e.service === undefined ? [] : [`service ${e.service}`]), ...fieldNames(e).map((f) => fieldLine(e.name, f))]);

const NEEDS_LISTS = 'it needs the lists "stays" and "leaving"';
/** The lists of places in core, each with what core does not do when the list is empty. */
const PLACE_LISTS = { uses: "uses no function that has to leave", through: "reaches none through a file that uses it" };
const hasLists = (recorded) => Array.isArray(recorded?.stays) && Array.isArray(recorded?.leaving);

function recordProblems(recorded) {
  if (!hasLists(recorded)) return [NEEDS_LISTS];
  const out = [];
  const entry = (e, list, ok, needs) => {
    const named = [e?.name, e?.service].filter((v) => v !== undefined);
    if (!named.length || !named.every(isText) || !ok) out.push(`${list}: ${JSON.stringify(e)} needs a name or a service, and ${needs}`);
  };
  for (const e of recorded.stays) entry(e, "stays", isPermitReason(e?.reason), "a reason that says why core needs it");
  for (const e of recorded.leaving) entry(e, "leaving", /^cinatra#\d+$/.test(e?.issue ?? ""), "the issue that removes it (cinatra#123)");
  for (const e of recorded.stays) {
    const { fields = {} } = e ?? {};
    if (fields === null || typeof fields !== "object" || Array.isArray(fields) || !Object.values(fields).every(isText)) out.push(`stays: ${JSON.stringify(e)} needs in "fields" what each field says`);
    else if (e?.name === undefined && e?.fields !== undefined) out.push(`stays: ${JSON.stringify(e)} has fields and names no function`);
  }
  for (const e of recorded.leaving) {
    const { name, fields } = e ?? {};
    if (name !== undefined && !(Number.isInteger(fields) && fields >= 0)) out.push(`leaving: ${JSON.stringify(e)} needs in "fields" how many input fields it has (0 when it has none)`);
  }
  for (const [list, holds] of Object.entries(PLACE_LISTS)) {
    if (!Array.isArray(recorded[list])) out.push(`it needs the list "${list}" (empty when core ${holds})`);
    else for (const e of recorded[list]) {
      const counts = Object.values(e?.functions ?? {});
      if (!isText(e?.file) || !/^cinatra#\d+$/.test(e?.issue ?? "") || !counts.length || !counts.every((n) => Number.isInteger(n) && n > 0)) out.push(`${list}: ${JSON.stringify(e)} needs a file, the issue that removes it (cinatra#123), and in "functions" how often it uses each function`);
    }
  }
  if (out.length) return out;
  const twice = Object.keys(PLACE_LISTS).flatMap((list) => {
    const files = recorded[list].map((e) => e.file);
    return files.filter((f, i) => files.indexOf(f) !== i).map((f) => `${list}: ${f} is recorded twice`);
  });
  if (twice.length) return twice;
  const all = keys([...recorded.stays, ...recorded.leaving]);
  return all.filter((k, i) => all.indexOf(k) !== i).map((k) => `${k} is recorded twice`);
}

/** What has to leave can only get less, and nothing of it moves to what stays. */
function recordedGrowth(base, head) {
  const leaving = new Set(keys(base.leaving));
  // Compared by the function, wherever its fields stand. Only the change that brings the fields has a base without any, in both lists.
  const before = new Map(base.leaving.map((e) => [e.name, e.fields ?? 0]));
  const hasFields = [...base.stays, ...base.leaving].some((e) => e.fields !== undefined);
  const grown = hasFields ? head.leaving.filter((e) => before.has(e.name) && e.fields > before.get(e.name)) : [];
  // Only the change that brings a list of places has a base without it.
  const more = (list, what) => {
    if (!base[list]) return [];
    const before = recordedPlaces(base[list]);
    return [...recordedPlaces(head[list])].filter(([place, n]) => n > (before.get(place) ?? 0)).map(([place, n]) => `${what} ${place} (${before.get(place) ?? 0} before, ${n} now)`);
  };
  return [
    ...more("uses", "use of"),
    ...more("through", "way through"),
    ...keys(head.leaving).filter((k) => !leaving.has(k)).map((k) => `leaving ${k} (new)`),
    ...grown.map((e) => `leaving fields of ${e.name} (${before.get(e.name)} before, ${e.fields} now)`),
    ...keys(head.stays).filter((k) => leaving.has(k)).map((k) => `stays ${k} (moved from what has to leave)`),
  ].sort();
}

/** Run the check. Returns `{ ok, lines }`; a failure line starts with the tag and `FAIL`. */
export function runCheck({ repoRoot, env }) {
  const lines = [];
  let failed = false;
  const fail = (title, items) => {
    if (!items.length) return;
    failed = true;
    lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`));
  };
  let recorded;
  let found;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
    found = readNames(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — a file cannot be read (never a pass): ${e?.message ?? e}`] };
  }
  const problems = recordProblems(recorded);
  if (problems.length) {
    fail(`${RECORDED_REL} is not well formed`, problems);
    return { ok: false, lines };
  }

  const leaving = new Set(recorded.leaving.map((e) => e.name).filter(isText));
  let placesNow;
  try {
    placesNow = readUses(repoRoot, leaving);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — a file cannot be read (never a pass): ${e?.message ?? e}`] };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: "MARKETPLACE_SERVICE_NAMES_BASE",
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => {
      // Only the lists are asked for, so a later change can ask more of an entry than the base did.
      const base = JSON.parse(text);
      if (!hasLists(base)) throw new Error(NEEDS_LISTS);
      return base;
    },
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  // Only the change that brings the check has a base with neither the check nor its record.
  const introduces = guard.status === "unreadable" && Boolean(guard.ref) && introducesList(repoRoot, guard.ref, { list: RECORDED_REL, script: GATE_REL });
  if (introduces) lines.push(`${TAG} floor base guard: the base "${guard.ref}" does not hold this check yet, so the record is not compared.`);
  else lines.push(...guard.lines);

  const listed = new Set(keys([...recorded.stays, ...recorded.leaving]));
  const written = new Set([...[...found.members].map((n) => `function ${n}`), ...[...found.services].map((n) => `service ${n}`), ...[...found.fields].filter(([owner]) => !leaving.has(owner)).flatMap(([owner, names]) => [...names].map((n) => fieldLine(owner, n)))]);
  fail("a name cannot be read", found.refused);
  // The fields are compared when every name can be read; until then the check fails by the names above.
  const isWhole = !found.refused.length;
  const isField = (k) => k.startsWith("field ");
  const missing = (from, other) => [...from].filter((k) => !other.has(k) && (isWhole || !isField(k))).sort();
  const added = missing(written, listed);
  fail(`the marketplace client has a name that is not recorded in ${RECORDED_REL}. ${WHAT_TO_DO}`, added.filter((k) => !isField(k)).map((k) => `+ ${k}`));
  fail(
    `the marketplace client has an input field that is not recorded. Unless it carries a price, a product or a decision about an approval, record it with what it says under "fields" of its function in ${RECORDED_REL}. ${WHAT_TO_DO}`,
    added.filter(isField).map((k) => `+ ${k}`),
  );
  const compared = recorded.leaving.filter((e) => isWhole && found.members.has(e.name)).map((e) => ({ ...e, now: found.fields.get(e.name)?.size ?? 0 }));
  const counts = (e) => `fields of ${e.name} (${e.fields} recorded, ${e.now} written)`;
  fail(`a function that has to leave takes a new input field. ${WHAT_TO_DO}`, compared.filter((e) => e.now > e.fields).map((e) => `+ ${counts(e)}`));
  fail(`a function that has to leave takes fewer input fields than recorded (lower "fields" in ${RECORDED_REL})`, compared.filter((e) => e.now < e.fields).map((e) => `- ${counts(e)}`));
  fail(`a recorded name is gone from the client (remove it from ${RECORDED_REL})`, missing(listed, written).map((k) => `- ${k}`));

  const comparePlaces = (list, isNew, isGone) => {
    const now = placesNow[list];
    const before = recordedPlaces(recorded[list]);
    fail(`${isNew} (remove it; this list only shrinks). ${WHAT_TO_DO}`, [...now].filter(([place, at]) => at.length > (before.get(place) ?? 0)).map(([place, at]) => `+ ${place}, ${at.length > 1 ? "lines" : "line"} ${at.join(", ")} (${before.get(place) ?? 0} recorded)`).sort());
    fail(`${isGone} (lower its number under "${list}" in ${RECORDED_REL}, or remove it)`, [...before].filter(([place, n]) => n > (now.get(place)?.length ?? 0)).map(([place, n]) => `- ${place} (${n} recorded, ${now.get(place)?.length ?? 0} written)`).sort());
  };
  comparePlaces("uses", "core uses a function that has to leave at a place that is not recorded", "a recorded use of a function that has to leave is gone");
  comparePlaces("through", "core reaches a function that has to leave, through a file that uses it, at a place that is not recorded", "a recorded place that reaches a function that has to leave is gone");

  const count = (list) => [...placesNow[list].values()].flat().length;
  const ok = (guard.ok || introduces) && !failed;
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — functions ${found.members.size}, services ${found.services.size}, input fields ${[...found.fields.values()].reduce((n, names) => n + names.size, 0)}, names that have to leave ${keys(recorded.leaving).length}, uses of them in core ${count("uses")}, places that reach a use through its file ${count("through")}.`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck({ repoRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), env: process.env });
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
