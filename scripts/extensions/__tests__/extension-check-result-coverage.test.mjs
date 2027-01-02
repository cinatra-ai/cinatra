import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import * as shared from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { VIOLATION_CODES } from "../../audit/_lib/skill-packaging-verdict.mjs";

const src = fileURLToPath(new URL("../../../packages/extensions/check/src/", import.meta.url));
// Every source of the package is read, so a new rule file cannot be left out.
const sources = readdirSync(src, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(src, join(entry.parentPath, entry.name))).sort();

// These functions serve other callers. Assert below that no code here calls them, their own bodies included.
const outside = new Set([
  "applyConnectorKnownFindingsFloor",
  "staleKnownFinding", "partitionAgainstBaseline",
]);

// A rule read from a table by a key that only the run knows: the lookups that the parser follows, each with the keys
// that its table must have. Every value of such a table is an emitted rule, so each one needs its fix.
const MANIFEST_CODES = ["manifest-kind", "not-exactly-one-bundle", "stray-skill-md"];
const LOOKUPS = {
  "AGENT_FLOW_RULES[f.code]": (flowCodes) => [...flowCodes],
  "SKILL_PACKAGING_RULES[code]": () => VIOLATION_CODES.filter((code) => !MANIFEST_CODES.includes(code)),
};

function check(condition, node) {
  if (!condition) {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    throw Error(`Cannot resolve finding at ${file.fileName}:${line + 1} — ${node.getText().slice(0, 100)}`);
  }
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const options = {
  allowJs: true, noLib: true, types: [], target: ts.ScriptTarget.Latest,
  module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
};

function collectIds(program) {
  const checker = program.getTypeChecker();
  function binding(node) {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    return symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  }

  /** The fields of a frozen object of texts, from a use of one of them. */
  function frozenFields(node) {
    const init = binding(node.expression)?.valueDeclaration?.initializer;
    check(init && ts.isCallExpression(init) && init.expression.getText() === "Object.freeze" &&
      ts.isObjectLiteralExpression(init.arguments[0]), node);
    const fields = init.arguments[0].properties;
    check(fields.every((p) => ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)), init);
    check(new Set(fields.map((p) => p.name.text)).size === fields.length, init);
    return fields;
  }
  function frozenText(node) {
    const field = frozenFields(node).find((p) => p.name.text === node.name.text);
    check(field, node);
    return field.initializer;
  }

  const refs = new Map();
  const refsInExcluded = new Map();
  const note = (map, node, except) => {
    const symbol = ts.isIdentifier(node) ? binding(node) : undefined;
    if (symbol && symbol !== except) map.set(symbol, [...(map.get(symbol) ?? []), node]);
  };
  const sites = [];
  const archiveErrors = [];
  const flowCodes = new Set();
  const excluded = [];
  for (const path of program.getRootFileNames()) {
    const file = program.getSourceFile(path);
    expect(file.parseDiagnostics, path).toEqual([]);
    for (const statement of file.statements) {
      if (ts.isFunctionDeclaration(statement) && outside.has(statement.name.text)) {
        excluded.push(statement);
        // A call of itself is none by other code.
        walk(statement, (node) => note(refsInExcluded, node, binding(statement.name)));
        continue;
      }
      walk(statement, (node) => {
        note(refs, node);
        if (ts.isNewExpression(node) && node.expression.getText() === "TarballError") {
          archiveErrors.push(node);
        }
        if (ts.isAssignmentTarget(node) && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
          const key = ts.isElementAccessExpression(node)
            ? checker.getTypeAtLocation(node.argumentExpression).value
            : node.name.text;
          check(key !== "rule", node);
        }
        if (!ts.isObjectLiteralExpression(node)) return;
        const fields = node.properties;
        const keys = fields.map(({ name }) => name && ts.isComputedPropertyName(name)
          ? checker.getTypeAtLocation(name.expression).value
          : name?.text);
        const computed = fields.some((p) => p.name && ts.isComputedPropertyName(p.name));
        // The formatter hands on the rule of the finding it was given: no new id.
        const given = fields[keys.indexOf("rule")];
        if (path.endsWith("result.mjs") && given && ts.isShorthandPropertyAssignment(given) &&
          binding(given.name)?.valueDeclaration?.initializer?.getText() === 'nonblank(field(finding, "rule"), "unknown")') return;
        // A dynamic key beside detail or severity could be the rule itself.
        const spread = fields.some(ts.isSpreadAssignment);
        const payload = keys.includes("detail") || keys.includes("severity");
        const dynamic = fields.some((p, i) => p.name && keys[i] === undefined);
        if ((keys.includes("rule") && (payload || dynamic || spread)) || (dynamic && payload)) {
          const rules = fields.filter((p) => p.name?.text === "rule");
          check(!computed && rules.length === 1 && !spread, node);
          const rule = rules[0];
          check(ts.isPropertyAssignment(rule) || ts.isShorthandPropertyAssignment(rule), rule);
          sites.push(rule.initializer ?? rule.name);
        }
        // Flow findings use a code until the conformance check maps it to a rule.
        if (["severity", "message", "location", "source"].every((key) => keys.includes(key))) {
          const code = node.properties.find((p) => p.name?.text === "code");
          if (code) {
            check(ts.isPropertyAssignment(code), code);
            const written = ts.isPropertyAccessExpression(code.initializer) ? frozenText(code.initializer) : code.initializer;
            check(ts.isStringLiteralLike(written), code);
            flowCodes.add(written.text);
          }
        }
      });
    }
  }

  const uses = (name) => (refs.get(binding(name)) ?? []).filter((id) => id !== name);
  for (const fn of excluded) expect([...uses(fn.name), ...(refsInExcluded.get(binding(fn.name)) ?? [])], fn.name.text).toHaveLength(0);

  const ids = new Set();
  const helpers = new Set();

  // Follow the rule parameter back through every direct call, including wrappers.
  function parameter(decl) {
    const fn = decl.parent;
    check(ts.isArrowFunction(fn) && fn.parameters[0] === decl && ts.isVariableDeclaration(fn.parent), decl);
    const name = fn.parent.name;
    check(["finding", "add", "refused", "retiredKindFinding", "oneError", "advice", "found"].includes(name.text), name);
    if (helpers.has(fn)) return;
    helpers.add(fn);
    check(!decl.initializer && !decl.dotDotDotToken, decl);
    const calls = uses(name);
    check(calls.length > 0, name);
    for (const ref of calls) {
      const call = ref.parent;
      check(ts.isCallExpression(call) && call.expression === ref && call.arguments.length, ref);
      resolve(call.arguments[0]);
    }
  }

  // The loop variable ranges over a Set returned by connectorWorkInFile.
  // Read every insertion, so even a new literal outside the map counts.
  function connectorIds(loop) {
    const call = loop.expression;
    check(ts.isCallExpression(call) && call.expression.getText() === "connectorWorkInFile", loop);
    const fn = binding(call.expression).valueDeclaration;
    const set = fn.body.statements.flatMap((s) => ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])
      .find((d) => d.name.text === "found");
    check(set?.initializer.getText() === "new Set()", fn);
    ts.forEachReturnStatement(fn.body, (n) => {
      check(n.expression?.getText() === "found", n);
    });
    for (const ref of uses(set.name)) {
      if (ts.isReturnStatement(ref.parent)) continue;
      const add = ref.parent.parent;
      check(ts.isCallExpression(add) && add.expression.getText() === "found.add" && add.arguments.length === 1, ref);
      resolve(add.arguments[0]);
    }
  }

  function resolve(node) {
    if (ts.isStringLiteralLike(node)) {
      check(node.text.trim(), node);
      ids.add(node.text);
    } else if (ts.isTemplateExpression(node)) {
      // The runner turns the tarball reader's error code into a rule id.
      const [span] = node.templateSpans;
      const guard = ts.findAncestor(node, ts.isCatchClause)?.block.statements[0];
      check(node.head.text === "archive." && node.templateSpans.length === 1 && !span.literal.text &&
        span.expression.getText() === "error.code" && guard && ts.isIfStatement(guard) &&
        guard.expression.getText() === "!(error instanceof TarballError)" &&
        guard.thenStatement.getText() === "throw error;" && archiveErrors.length, node);
      for (const creation of archiveErrors) {
        const code = creation.arguments?.[0];
        check(code && ts.isStringLiteralLike(code) && code.text.trim(), creation);
        ids.add(node.head.text + code.text);
      }
    } else if (ts.isConditionalExpression(node)) {
      resolve(node.whenTrue);
      resolve(node.whenFalse);
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (ts.isElementAccessExpression(node)) {
        const fields = frozenFields(node);
        const keys = LOOKUPS[node.getText()];
        check(keys, node);
        expect(fields.map((p) => p.name.text).sort(), node.getText()).toEqual(keys(flowCodes).sort());
        for (const p of fields) resolve(p.initializer);
      } else {
        resolve(frozenText(node));
      }
    } else if (ts.isIdentifier(node)) {
      const decl = binding(node)?.valueDeclaration;
      check(decl, node);
      // A map callback that returns its input rule unchanged creates no id.
      if (ts.isBindingElement(decl)) {
        const param = decl.parent.parent;
        const fn = param.parent;
        check(ts.isParameter(param) && ts.isArrowFunction(fn) && ts.isVariableDeclaration(fn.parent) &&
          fn.parent.name.text === "answered" && decl.name.text === "rule" && !decl.propertyName &&
          fn.parameters[0] === param && ts.isObjectBindingPattern(decl.parent) &&
          !decl.initializer && !param.initializer && ts.isShorthandPropertyAssignment(node.parent), node);
        const callbacks = uses(fn.parent.name);
        check(callbacks.length && callbacks.every((ref) => ts.isCallExpression(ref.parent) &&
          ["ran.own.map", "(await ran.also).findings.map"].includes(ref.parent.expression.getText()) &&
          ref.parent.arguments[0] === ref), node);
        return;
      }
      if (ts.isParameter(decl)) return parameter(decl);
      check(ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const), node);
      if (ts.isForOfStatement(decl.parent.parent)) return connectorIds(decl.parent.parent);
      check(decl.initializer, node);
      resolve(decl.initializer);
    } else {
      check(false, node);
    }
  }

  for (const site of sites) resolve(site);
  return ids;
}

it("has a fix for every emitted rule and no unused fix", () => {
  // A source in another form would not be read by the parser below.
  expect(sources.filter((name) => !name.endsWith(".mjs"))).toEqual([]);
  const ids = collectIds(ts.createProgram(sources.map((name) => join(src, name)), options));
  expect(Object.keys(FIXES).sort()).toEqual([...ids].sort());
  const fallback = formatFindings([{}])[0].fix;
  for (const rule of ids) {
    expect(FIXES[rule], rule).toMatch(/^[A-Z].*\S\.$/);
    expect(FIXES[rule], rule).not.toBe(fallback);
    expect(formatFindings([{ rule }])[0].fix).toBe(FIXES[rule]);
  }
});

it("reads every rule of the table of the skill rules, and each one has its fix", () => {
  const ids = collectIds(ts.createProgram(sources.map((name) => join(src, name)), options));
  const rules = Object.values(shared.SKILL_PACKAGING_RULES ?? {});
  expect(rules).toContain("manifest.skill-head-invalid");
  expect(rules.filter((rule) => !ids.has(rule) || !Object.hasOwn(FIXES, rule))).toEqual([]);
});

it.each([
  "extra.rule = makeId()",
  "extra.rule++",
  'const extra = { ...base, rule: "new.id" }',
  "const extra = { rule: makeId(), detail, [name]: true }",
  "const extra = { rule: makeId(), severity, ...metadata }",
  "const extra = { ['rule']: makeId(), ['detail']: detail }",
  "const answered = ({ rule }) => ({ rule, severity }); unknown.map(answered)",
  "const key = 'rule'; extra[key] = makeId()",
  "extra['rule'] = makeId()",
  "const extra = { rule: makeId(), severity: 'error' }",
  "const extra = { rule: 'known', ...other, detail }",
  "finding(makeId(), file, detail)",
  "finding(`archive.${code}`, file, detail)",
  "const emit = (id) => finding(id, file, detail); emit('new.rule')",
  "const alias = finding; alias('new.rule', file, detail)",
  "const helpers = { finding }; helpers.finding('new.rule', file, detail)",
  "const extra = { [key]: 'new.rule', file, detail }",
  "const extra = { rule: RULES.missing, file, detail }",
])("rejects an unrecognized finding site in %s", (source) => {
  const example = `
    const finding = (rule, file, detail) => ({ rule, file, detail });
    finding("known", file, detail);
    ${source}
  `;
  expect(() => collectExample({ "example.mjs": example })).toThrow("Cannot resolve finding");
});

it.each([
  "totals[name] = size",
  "let rule = 1; rule = 2",
  "const counts = { [name]: 1 }",
  "const error = { ok: false, detail }",
  "const config = { rule: makeId() }",
  "const extra = { code: makeId(), severity, message, location }",
])("ignores ordinary code in %s", (source) => {
  expect(collectExample({ "example.mjs": source })).toEqual(new Set());
});

function collectExample(files) {
  const host = ts.createCompilerHost(options);
  host.readFile = (name) => files[name];
  return collectIds(ts.createProgram(Object.keys(files), options, host));
}

it("lists as serving other callers only functions that stand in the package", () => {
  const declared = sources.flatMap((name) =>
    ts.createSourceFile(name, readFileSync(join(src, name), "utf8"), ts.ScriptTarget.Latest).statements.filter(ts.isFunctionDeclaration).map((fn) => fn.name?.text));
  expect([...outside].filter((name) => !declared.includes(name))).toEqual([]);
});

it.each([
  ["another listed one", "partitionAgainstBaseline(document);", "", true],
  ["code that is not listed", "", "export const read = (document) => partitionAgainstBaseline(document);", true],
  ["none but itself", "staleKnownFinding(document);", "", false],
])("sees a call of a listed function from %s", (_name, inListed, elsewhere, refused) => {
  const collect = () => collectExample({ "example.mjs": `
    export function staleKnownFinding(document) { ${inListed} return []; }
    export function partitionAgainstBaseline(document) { return []; }
    ${elsewhere}
  ` });
  if (refused) expect(collect).toThrow("partitionAgainstBaseline");
  else expect(collect()).toEqual(new Set());
});

it("adds no id for the rule the formatter hands on, and reads another finding beside it", () => {
  const ids = collectExample({ "result.mjs": `
    function entry(finding) {
      const rule = nonblank(field(finding, "rule"), "unknown");
      return { rule, severity, ...rest };
    }
    const extra = { rule: "new.id", detail };
  ` });
  expect(ids).toEqual(new Set(["new.id"]));
});

it("reads the codes of flow findings across source files", () => {
  const ids = collectExample({
    "rules.mjs": `
      const AGENT_FLOW_RULES = Object.freeze({ first: "flow.one", second: "flow.two" });
      const mapped = { rule: AGENT_FLOW_RULES[f.code], detail };
    `,
    "agent-flow.mjs": 'const first = { code: "first", severity: "blocker", message, location, source: "deterministic" }',
    "inputs.mjs": 'const second = { code: "second", severity: "blocker", message, location, source: "deterministic" }',
  });
  expect(ids).toEqual(new Set(["flow.one", "flow.two"]));
});

it("requires a separate id for every tarball refusal and rejects unknown codes", () => {
  const collect = (code) => collectExample({
    "read-tarball.mjs": `
      class TarballError extends Error {}
      new TarballError("first");
      new TarballError(${code});
    `,
    "run-check.mjs": [
      'const oneError = (rule, message) => ({ rule, severity: "error", message });',
      'try { read(); } catch (error) { if (!(error instanceof TarballError)) throw error; oneError(`archive.${error.code}`, message); }',
      'oneError("check.failed", message);',
    ].join("\n"),
  });
  expect(collect('"second"')).toEqual(new Set(["archive.first", "archive.second", "check.failed"]));
  expect(() => collect("unknown")).toThrow("Cannot resolve finding");
});

it("recognizes unchanged rule ids forwarded by the runner", () => {
  expect(collectExample({ "run-check.mjs": `
    const answered = ({ rule, severity, detail }) => ({ rule, severity, message: detail });
    ran.own.map(answered);
    (await ran.also).findings.map(answered);
  ` })).toEqual(new Set());
});
