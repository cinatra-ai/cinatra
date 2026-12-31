// Hints for the person who approves a submitted extension. They stand beside the findings of the
// check, never among them: no rule, state or verdict depends on a hint. Only the check service
// runs them (docker/extension-check), never an installation or the check of a kind.
//
// Rights: the host ports that the package asks for, and those of them that its code does not use.
// `logger` and `runtime` are always given and are not reported. A port is used when a code file
// outside node_modules and test files reads that name as a member of any value (`x.port`,
// `x["port"]`, a destructured name, `"port" in x`). Nothing is run. A read of a member by a name
// that is not written (`x[name]`, `Object.values(x)`) counts every port as used where `x` could
// be the context. That is a value whose name holds ctx or context or is host, the first parameter
// of a function called `register`, `bootstrap` or `destroy`, and what takes such a value: by a declaration or
// an assignment (also in patterns, lists and objects), as an argument or a result of a function,
// class, getter or method of the package, through `extends` and `super`, and also where the
// function has got another name on such a way, by an import or by an export.
// Names are matched over all files, without scopes, so a large bundled library can make every port
// count as used.
//
// Not read: a value that reaches a read by another way, such as a callback, a function of a
// library, or `call`, `apply` and `bind`; code in a text; a file without a code ending. A port
// that is read only that way, and by no written name, is named as unused.

import { CODE_FILE_RE, DECLARATION_FILE_RE, isTestFile, loadTypeScriptParser } from "./conformance-rules.mjs";
import { builtInRules } from "./constants.mjs";

const ALWAYS_GIVEN = new Set(["logger", "runtime"]);
const CONTEXT_NAME = /ctx|context|^host$/i;

const isRead = (path) => {
  const parts = path.split("/");
  return CODE_FILE_RE.test(path) && !DECLARATION_FILE_RE.test(path) && !isTestFile(path) && !parts.includes("node_modules") && !parts.includes("__tests__");
};

function scriptKind(ts, path) {
  const ending = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (ending === "tsx") return ts.ScriptKind.TSX;
  if (ending === "ts" || ending === "mts" || ending === "cts") return ts.ScriptKind.TS;
  return ts.ScriptKind.JSX;
}

const argument = (index, name) => `argument ${index} of ${name}`;

/**
 * What the code of the package reads and where its values go, by name: `reads`, the member names;
 * `computed`, for each read by a name that is not written, the names its value goes by (null: not
 * known); `flows`, from a name to the names that take its value; `seeds`, the names that hold the
 * context for sure; `last`, the highest place of a parameter or an argument; `rest` and
 * `spread`, what takes or gives every place from one on.
 */
const nothingSeen = () => ({ reads: new Set(), computed: [], flows: new Map(), seeds: new Set(["register", "bootstrap", "destroy"].map((name) => argument(0, name))), last: 0, rest: [], spread: [] });

function flow(seen, from, to) {
  for (const name of from) {
    if (!seen.flows.has(name)) seen.flows.set(name, new Set());
    seen.flows.get(name).add(to);
  }
}

/** Adds what one parsed file reads to `seen`. */
function readFile(ts, sourceFile, seen) {
  const { reads, computed, seeds } = seen;
  const isWrapper = (node) =>
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node);
  const bare = (node) => {
    let at = node;
    while (isWrapper(at)) at = at.expression;
    return at;
  };
  const written = (node) => (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined);

  /** The names by which the value of an expression can be known. */
  const namesOf = (node) => {
    const found = [];
    const open = [node];
    const add = (nodes) => {
      for (const one of nodes) open.push(one);
    };
    while (open.length > 0) {
      const at = bare(open.pop());
      if (ts.isIdentifier(at)) found.push(at.text);
      else if (ts.isPropertyAccessExpression(at)) found.push(at.name.text);
      else if (ts.isElementAccessExpression(at)) {
        // `x["name"]` is known by the name, `x[0]` and `x[key]` by what `x` is known by.
        if (ts.isStringLiteralLike(at.argumentExpression)) found.push(at.argumentExpression.text);
        else open.push(at.expression);
      } else if (ts.isCallExpression(at) || ts.isNewExpression(at)) {
        // A function can give back what it was given.
        for (const name of namesOf(at.expression)) found.push(`${name}()`);
        add(at.arguments ?? []);
      } else if (ts.isBinaryExpression(at)) add([at.left, at.right]);
      else if (ts.isConditionalExpression(at)) add([at.whenTrue, at.whenFalse]);
      else if (ts.isArrayLiteralExpression(at)) add(at.elements);
      else if (ts.isSpreadElement(at)) open.push(at.expression);
      else if (ts.isObjectLiteralExpression(at)) add(at.properties.filter(ts.isSpreadAssignment).map((property) => property.expression));
    }
    return found;
  };

  /** A read of the member that `key` names, of a value known by `names`. */
  const member = (key, names) => {
    const at = bare(key);
    if (ts.isStringLiteralLike(at)) reads.add(at.text);
    else if (!ts.isNumericLiteral(at)) computed.push(names);
  };

  /**
   * `target = value`, for a name, a member, or a pattern of a declaration or an assignment:
   * `names` are those of the value, null where they are not known.
   */
  const bind = (target, names) => {
    const open = [[target, names]];
    while (open.length > 0) {
      const [node, from] = open.pop();
      const at = bare(node);
      if (ts.isIdentifier(at)) flow(seen, from ?? [], at.text);
      else if (ts.isPropertyAccessExpression(at)) flow(seen, from ?? [], at.name.text);
      else if (ts.isElementAccessExpression(at)) for (const name of namesOf(at)) flow(seen, from ?? [], name);
      // A default inside a pattern of an assignment is an assignment of its own, read as one.
      else if (ts.isBinaryExpression(at)) open.push([at.left, from]);
      else if (ts.isArrayBindingPattern(at) || ts.isObjectBindingPattern(at)) {
        for (const element of at.elements) {
          if (!ts.isBindingElement(element)) continue;
          let value = from;
          if (element.dotDotDotToken) {
            // What is left of a value that is not known can be what is left of the context.
            if (from === null && ts.isIdentifier(element.name)) seeds.add(element.name.text);
          } else if (ts.isObjectBindingPattern(at)) {
            const key = element.propertyName ?? element.name;
            if (ts.isComputedPropertyName(key)) member(key.expression, from);
            else if (written(key) !== undefined) {
              reads.add(written(key));
              value = [...(from ?? []), written(key)];
            }
          }
          if (element.initializer) value = [...(value ?? []), ...namesOf(element.initializer)];
          open.push([element.name, value]);
        }
      } else if (ts.isArrayLiteralExpression(at)) {
        for (const element of at.elements) open.push([ts.isSpreadElement(element) ? element.expression : element, from]);
      } else if (ts.isObjectLiteralExpression(at)) {
        for (const property of at.properties) {
          if (ts.isSpreadAssignment(property)) open.push([property.expression, from]);
          else if (ts.isShorthandPropertyAssignment(property)) {
            reads.add(property.name.text);
            const fallback = property.objectAssignmentInitializer;
            flow(seen, [...(from ?? []), property.name.text, ...(fallback ? namesOf(fallback) : [])], property.name.text);
          } else if (ts.isPropertyAssignment(property)) {
            let value = from;
            if (ts.isComputedPropertyName(property.name)) member(property.name.expression, from);
            else if (written(property.name) !== undefined) {
              reads.add(written(property.name));
              value = [...(from ?? []), written(property.name)];
            }
            open.push([property.initializer, value]);
          }
        }
      }
    }
  };

  const ASSIGNS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);

  /** The names by which a function or a class is known. */
  const namesGiven = (node) => {
    if (ts.isConstructorDeclaration(node)) return namesGiven(node.parent);
    const found = [];
    if (node.name && written(node.name) !== undefined) found.push(written(node.name));
    let value = node;
    while (isWrapper(value.parent)) value = value.parent;
    const holder = value.parent;
    if (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder)) {
      if (written(holder.name) !== undefined) found.push(written(holder.name));
    } else if (ts.isBinaryExpression(holder) && ASSIGNS.has(holder.operatorToken.kind) && holder.right === value) {
      found.push(...namesOf(holder.left));
    }
    if (ts.isExportAssignment(holder) || node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) found.push("default");
    return found;
  };

  /** A call of the function `node` can give what it returns; reading a getter gives it at once. */
  const returned = (node, value) => {
    if (!node || !value) return;
    // A function without parameters that gives a name is how a bundle passes on an export.
    const passesOn = ts.isGetAccessorDeclaration(node) || (node.parameters.length === 0 && ts.isIdentifier(bare(value)));
    for (const name of namesGiven(node)) {
      flow(seen, namesOf(value), `${name}()`);
      if (passesOn) flow(seen, namesOf(value), name);
    }
  };

  /** The names of the class that `node` extends. */
  const baseOf = (node) => (node.heritageClauses ?? []).filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword).flatMap((clause) => namesOf(clause.types[0].expression));

  const parametersOf = (node) => {
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) returned(node, node.body);
    const names = namesGiven(node);
    // A `this` parameter of a type takes no place.
    node.parameters.filter((parameter) => parameter.name.getText(sourceFile) !== "this").forEach((parameter, index) => {
      seen.last = Math.max(seen.last, index);
      const given = names.map((name) => argument(index, name));
      if (parameter.dotDotDotToken) seen.rest.push([parameter.name, index, names]);
      // Who calls a default function by another way is not known: what its pattern takes apart stays unknown.
      const known = ts.isIdentifier(parameter.name) ? names.length > 0 : names.some((name) => name !== "default");
      bind(parameter.name, known ? given : null);
      if (parameter.initializer) bind(parameter.name, namesOf(parameter.initializer));
    });
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node)) reads.add(node.name.text);
    else if (ts.isElementAccessExpression(node)) member(node.argumentExpression, namesOf(node.expression));
    else if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteralLike(node.left)) reads.add(node.left.text);
      if (ASSIGNS.has(node.operatorToken.kind)) {
        bind(node.left, namesOf(node.right));
      }
    } else if (ts.isForOfStatement(node)) {
      const names = namesOf(node.expression);
      if (ts.isVariableDeclarationList(node.initializer)) for (const { name } of node.initializer.declarations) bind(name, names);
      else bind(node.initializer, names);
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      bind(node.name, namesOf(node.initializer));
    } else if (ts.isReturnStatement(node)) returned(ts.findAncestor(node, ts.isFunctionLike), node.expression);
    else if (ts.isFunctionLike(node) && node.parameters) parametersOf(node);
    else if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      const name = written(node.name);
      if (name !== undefined && node.initializer) flow(seen, namesOf(node.initializer), name);
    } else if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      if (node.propertyName) flow(seen, [node.propertyName.text], node.name.text);
    } else if (ts.isImportClause(node) && node.name) flow(seen, ["default"], node.name.text);
    else if (ts.isExportAssignment(node)) flow(seen, namesOf(node.expression), "default");
    else if (ts.isClassLike(node)) for (const name of namesGiven(node)) flow(seen, baseOf(node), name);
    else if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      flow(seen, namesOf(node.initializer.expression), node.name.getText(sourceFile));
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const [first, second] = node.arguments ?? [];
      const of = ts.isPropertyAccessExpression(node.expression) ? `${written(node.expression.expression)}.${node.expression.name.text}` : "";
      if ((of === "Reflect.get" || of === "Object.getOwnPropertyDescriptor") && second) member(second, namesOf(first));
      if ((of === "Object.values" || of === "Object.entries") && first) computed.push(namesOf(first));
      seen.last = Math.max(seen.last, (node.arguments?.length ?? 0) - 1);
      const callees = node.expression.kind === ts.SyntaxKind.SuperKeyword ? baseOf(ts.findAncestor(node, ts.isClassLike)) : namesOf(node.expression);
      for (const name of callees) {
        (node.arguments ?? []).forEach((value, index) => {
          const names = namesOf(value);
          if (ts.isSpreadElement(value)) seen.spread.push([names, index, name]);
          flow(seen, names, argument(index, name));
        });
      }
    }
  };

  // A stack of its own: a long chain of operators is deeper than the call stack.
  const open = [sourceFile];
  while (open.length > 0) {
    const node = open.pop();
    visit(node);
    ts.forEachChild(node, (child) => void open.push(child));
  }
}

/** The names that can hold the context, after all files are read. */
function contextNames(seen) {
  const { flows, seeds, last, rest, spread } = seen;
  for (const [pattern, first, names] of rest) {
    for (let index = first; index <= last; index += 1) for (const name of names) flow(seen, [argument(index, name)], pattern.text);
  }
  for (const [names, first, name] of spread) for (let index = first; index <= last; index += 1) flow(seen, names, argument(index, name));
  // A value can be a function: what is given to the later name reaches the earlier one, and what
  // the earlier one returns is returned by the later one.
  const names = (name) => !name.startsWith("argument ") && !name.endsWith("()");
  for (const [from, later] of [...flows]) {
    if (!names(from)) continue;
    for (const to of [...later]) {
      if (from === to || !names(to)) continue;
      for (let index = 0; index <= last; index += 1) flow(seen, [argument(index, to)], argument(index, from));
      flow(seen, [`${from}()`], `${to}()`);
    }
  }
  const context = new Set(seeds);
  for (const name of flows.keys()) if (CONTEXT_NAME.test(name)) context.add(name);
  // A set gives also what is added to it while it is read.
  for (const name of context) for (const next of flows.get(name) ?? []) context.add(next);
  return context;
}

/** The names of `asked` that the code files of `files` (path to bytes) do not read. A file that does not parse throws. */
function unusedPorts(files, asked) {
  const ts = loadTypeScriptParser();
  const seen = nothingSeen();
  for (const [path, bytes] of files) {
    if (!isRead(path)) continue;
    const sourceFile = ts.createSourceFile(path, Buffer.from(bytes).toString("utf8"), ts.ScriptTarget.Latest, true, scriptKind(ts, path));
    if (sourceFile.parseDiagnostics.length > 0) throw new SyntaxError("A code file does not parse.");
    readFile(ts, sourceFile, seen);
  }
  const context = contextNames(seen);
  if (seen.computed.some((names) => names === null || names.some((name) => CONTEXT_NAME.test(name) || context.has(name)))) return [];
  return asked.filter((port) => !seen.reads.has(port));
}

/** The hints over the files of a package, as `{ path, bytes }`. Every text in them is a name that this check knows. */
export function submissionHints(entries) {
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  const declared = JSON.parse(Buffer.from(files.get("package.json")).toString("utf8")).cinatra?.requestedHostPorts;
  const asked = Array.isArray(declared) ? [...builtInRules().hostPortNames].filter((port) => !ALWAYS_GIVEN.has(port) && declared.includes(port)) : [];
  return asked.length > 0 ? [{ code: "rights", asked, unused: unusedPorts(files, asked) }] : [];
}
