// cinatra#7012: the rules on a connector's source live in the check package. The first cases fail when
// the gate, or the file that reads a package folder for it, writes a rule of its own into a finding,
// in the forms `ownRules` reads. A rule that a function answers with is not one of its own.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SHARED_RULE_FILES, readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { stripComments } from "../../audit/lib/strip-comments.mjs";
import { OBJECTS_INTEGRATION_ROAD } from "../../../packages/extensions/check/src/conformance-rules.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
// Loaded inside the tests, so that this file also loads in a tree where the rules have not moved.
const RULES_FILE = "packages/extensions/check/src/connector-border.mjs";
const moved = () => {
  expect(existsSync(join(repoRoot, RULES_FILE)), `${RULES_FILE} is there`).toBe(true);
  return import("../../../packages/extensions/check/src/connector-border.mjs");
};

/** The place that declares the name used at `node`, in the nearest scope around it. */
function declarationOf(node) {
  const declares = (n) => ts.isVariableDeclaration(n) || ts.isBindingElement(n) || ts.isParameter(n);
  const within = (n) =>
    declares(n) && ts.isIdentifier(n.name) && n.name.text === node.text
      ? n
      : ts.forEachChild(n, (child) => (ts.isBlock(child) || ts.isFunctionLike(child) ? undefined : within(child)));
  for (let scope = node.parent; scope; scope = scope.parent) {
    const found = ts.forEachChild(scope, (child) => (ts.isBlock(child) || ts.isFunctionLike(child) ? undefined : within(child)));
    if (found) return found;
  }
  return undefined;
}

/** Whether a value is taken over: the `rule` of another finding, the answer of a function, or a name for one of the two. */
function takenOver(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "rule";
  if (ts.isCallExpression(node)) return true;
  if (!ts.isIdentifier(node)) return false;
  const declared = declarationOf(node);
  if (!declared) return false;
  if (ts.isVariableDeclaration(declared)) return Boolean(declared.initializer) && takenOver(declared.initializer);
  if (!ts.isBindingElement(declared)) return false;
  if (ts.isObjectBindingPattern(declared.parent)) return (declared.propertyName ?? declared.name).getText() === "rule";
  const list = declared.parent.parent.initializer;
  return Boolean(list) && takenOver(list);
}

/**
 * The places where a text gives a finding a rule of its own: each `rule` of an object, and each
 * value given to a `.rule`, that is not taken over (see `takenOver`).
 */
function ownRules(text) {
  const file = ts.createSourceFile("gate.mjs", text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === "rule" && !takenOver(node.name)) found.push(node.getText());
    if (ts.isPropertyAssignment(node) && /^["']?rule["']?$/.test(node.name.getText()) && !takenOver(node.initializer)) found.push(node.getText());
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "rule" && !takenOver(node.right)) found.push(node.getText());
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

// These cases pass before the move too:
// red-first-pin: writes no rule of its own into a finding: scripts/extensions/lib/conformance-rules.mjs
// red-first-pin: a rule of its own is found: findings.push({ rule: "plum.a", file });
// red-first-pin: a rule of its own is found: findings.push({ "rule": "plum.a", file });
// red-first-pin: a rule of its own is found: const RULE = "plum.a"; findings.push({ rule: RULE, file });
// red-first-pin: a rule of its own is found: findings.push({ rule: `plum.${name}`, file });
// red-first-pin: a rule of its own is found: findings.push({ rule: bad ? "plum.a" : "plum.b", file });
// red-first-pin: a rule of its own is found: findings.push({ rule: PLUM_RULES.a, file });
// red-first-pin: a rule of its own is found: const rule = "plum.a"; findings.push({ rule, file });
// red-first-pin: a rule of its own is found: const finding = {}; finding.rule = "plum.a";
// red-first-pin: a rule of its own is found: const { a: rule } = PLUM_RULES; findings.push({ rule, file });
// red-first-pin: a rule of its own is found: const add = (f) => { const rule = f.rule; return { rule, file }; }; const rule = "plum.a"; findings.push({ rule, file });
// red-first-pin: a finding that is handed on is none
// red-first-pin: a rule taken over is none of its own: findings.push({ rule: getRule(f), file });
// red-first-pin: a rule taken over is none of its own: findings.push({ rule: names.getRule(f), file });
// red-first-pin: a rule taken over is none of its own: finding.rule = getRule(f);
// red-first-pin: a rule taken over is none of its own: const rule = getRule(f); findings.push({ rule, file });
// red-first-pin: a rule taken over is none of its own: const { rule, file } = f; findings.push({ rule, file });
// red-first-pin: a rule taken over is none of its own: const [rule] = key.split("::"); findings.push({ rule, file });
// red-first-pin: a rule taken over is none of its own: for (const { rule } of known) { findings.push({ rule, file }); }
// red-first-pin: a rule taken over is none of its own: const rule = "plum.a"; const add = (f) => { const rule = f.rule; findings.push({ rule, file }); };
// red-first-pin: the suite gate reads the names of the moved rules in the checkout
describe("the gate", () => {
  it.each(SHARED_RULE_FILES)("writes no rule of its own into a finding: %s", (rel) => {
    expect(ownRules(readFileSync(join(repoRoot, rel), "utf8"))).toEqual([]);
  });

  it.each([
    'findings.push({ rule: "plum.a", file });',
    'findings.push({ "rule": "plum.a", file });',
    'const RULE = "plum.a"; findings.push({ rule: RULE, file });',
    'findings.push({ rule: `plum.${name}`, file });',
    'findings.push({ rule: bad ? "plum.a" : "plum.b", file });',
    'findings.push({ rule: PLUM_RULES.a, file });',
    'const rule = "plum.a"; findings.push({ rule, file });',
    'const finding = {}; finding.rule = "plum.a";',
    "const { a: rule } = PLUM_RULES; findings.push({ rule, file });",
    'const add = (f) => { const rule = f.rule; return { rule, file }; }; const rule = "plum.a"; findings.push({ rule, file });',
  ])("a rule of its own is found: %s", (text) => {
    expect(ownRules(text)).toHaveLength(1);
  });

  it("a finding that is handed on is none", () => {
    expect(ownRules('known.push({ rule: f.rule, file: f.file }); const [rule] = key.split("::"); if (f.rule === rule) g.rule = f.rule;')).toEqual([]);
  });

  it.each([
    "findings.push({ rule: getRule(f), file });",
    "findings.push({ rule: names.getRule(f), file });",
    "finding.rule = getRule(f);",
    "const rule = getRule(f); findings.push({ rule, file });",
    "const { rule, file } = f; findings.push({ rule, file });",
    'const [rule] = key.split("::"); findings.push({ rule, file });',
    "for (const { rule } of known) { findings.push({ rule, file }); }",
    'const rule = "plum.a"; const add = (f) => { const rule = f.rule; findings.push({ rule, file }); };',
  ])("a rule taken over is none of its own: %s", (text) => {
    expect(ownRules(text)).toEqual([]);
  });

  it("the suite gate reads the names of the moved rules in the checkout", () => {
    const { names, reason } = readSharedRules({ repoRoot, sha: "HEAD" });
    for (const rule of ["border.connector-creates-artifact", "border.connector-writes-object", "border.connector-floor-stale"]) expect(names, reason).toContain(rule);
  });
});

describe("what a connector's source does with artifacts and objects", () => {
  const pkg = { name: "@example-org/plum", cinatra: { kind: "connector" } };
  const ROAD = "@example-org/host:seed";
  const NONE = { roads: {}, objectWrites: {} };
  const over = async (files, floors = NONE, of = pkg) => {
    const { connectorArtifactBorder } = await moved();
    const readText = (rel) => {
      if (files[rel] === null) throw new Error("not there");
      return files[rel];
    };
    return connectorArtifactBorder(of, Object.keys(files), readText, stripComments, { artifactCreatingRoads: [ROAD, "createSeed"] }, floors);
  };
  const names = (file, road, line) => ({
    rule: "border.connector-creates-artifact", file,
    detail: `names the road "${road}" (first at line ${line}), by which the application creates an artifact — a connector gives an agent its connection and its tools and never makes the application create an artifact on its behalf.`,
  });
  const writes = (file, line) => ({
    rule: "border.connector-writes-object", file,
    detail: `writes an object through "${OBJECTS_INTEGRATION_ROAD}" (saveObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced. Registering an object type or a sync adapter there is no write.`,
  });
  const episode = (file, line) => ({
    rule: "border.connector-writes-object", file,
    detail: `writes a text into the knowledge graph through "${OBJECTS_INTEGRATION_ROAD}" (addGraphitiEpisodeForObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced.`,
  });

  it("each road is one finding per file; a comment, a longer name and a file that cannot be read are none", async () => {
    const files = { "src/a.ts": `x;\nuse("${ROAD}"); use("${ROAD}"); createSeed();`, "src/b.ts": `// ${ROAD}\ncreateSeeds(); recreateSeed(); use("${ROAD}-more");`, "src/c.ts": null, "src/d.ts": "createSeed();" };
    expect(await over(files)).toEqual({ findings: [names("src/a.ts", ROAD, 2), names("src/a.ts", "createSeed", 2), names("src/d.ts", "createSeed", 1)], floored: [], stale: [] });
  });

  it("a recorded road is on the floor, and a recorded one that is gone is stale; other packages are not read", async () => {
    const used = `@example-org/plum:src/a.ts:${ROAD}`;
    const gone = `@example-org/plum:src/b.ts:${ROAD}`;
    const roads = { [used]: "plum#1", [gone]: "plum#2", [`@example-org/plum-more:src/a.ts:${ROAD}`]: "plum#3" };
    expect(await over({ "src/a.ts": `use("${ROAD}"); createSeed();` }, { ...NONE, roads })).toEqual({
      findings: [names("src/a.ts", "createSeed", 1)],
      floored: [{ ...names("src/a.ts", ROAD, 1), floorKey: used, detail: `${names("src/a.ts", ROAD, 1).detail} Floored: plum#1.` }],
      stale: [{
        rule: "border.connector-floor-stale", file: "src/b.ts", floorKey: gone,
        detail: `the floor entry "${gone}" matches no finding — remove it from CONNECTOR_ARTIFACT_BORDER_FLOOR (the floor only shrinks).`,
      }],
    });
  });

  const PROVIDER = `const objects = resolve("${OBJECTS_INTEGRATION_ROAD}");`;
  it("writes above the recorded number fail, a text into the knowledge graph always does, and a number too high is stale", async () => {
    const files = { "src/a.ts": `${PROVIDER}\nobjects.saveObject(1);\nobjects.saveObject(2);\nobjects.addGraphitiEpisodeForObject(3);`, "src/b.ts": "other.saveObject(1);" };
    const [a, b, c] = ["src/a.ts", "src/b.ts", "src/c.ts"].map((file) => `@example-org/plum:${file}`);
    const result = await over(files, { ...NONE, objectWrites: { [a]: 1, [b]: 1, [c]: 2, "@example-org/pear:src/a.ts": 5 } });
    expect(result).toEqual({
      findings: [writes("src/a.ts", 3), episode("src/a.ts", 4)],
      floored: [writes("src/a.ts", 2), writes("src/b.ts", 1)].map((f, i) => ({ ...f, floorKey: [a, b][i], detail: `${f.detail} Recorded in CONNECTOR_OBJECT_WRITE_FLOOR.` })),
      stale: [{
        rule: "border.connector-floor-stale", file: "src/c.ts", floorKey: c,
        detail: `CONNECTOR_OBJECT_WRITE_FLOOR records 2 object write(s) for "${c}" and the file has 0 — lower or remove the entry (the list only shrinks).`,
      }],
    });
  });

  it("without the provider in the package a write of that name is none", async () => {
    expect(await over({ "src/a.ts": "other.saveObject(1); other.addGraphitiEpisodeForObject(2);" })).toEqual({ findings: [], floored: [], stale: [] });
  });

  it("a package of another kind is not judged", async () => {
    const floors = { roads: { [`@example-org/plum:src/a.ts:${ROAD}`]: "plum#1" }, objectWrites: { "@example-org/plum:src/a.ts": 1 } };
    expect(await over({ "src/a.ts": `${PROVIDER} createSeed(); objects.saveObject(1);` }, floors, { ...pkg, cinatra: { kind: "agent" } })).toEqual({ findings: [], floored: [], stale: [] });
  });
});
