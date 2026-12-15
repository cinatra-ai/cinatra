// cinatra#5649: the shared conformance check refuses a step screen component in a package of most kinds. An
// agent's step is never drawn by a screen component an extension ships: core draws it from the data the step
// emits. The rule reads the manifest's `cinatra.fieldRenderers` array, the entries that carry a `component`,
// in a package of every kind but `agent` (its own rule reads the same entries) and `artifact` (not read yet: the
// next stage, stated in the rule). It does not read `cinatra.artifact.ui`. Fixture packages carry made-up names
// on purpose: no rule names an extension.
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConformanceGate } from "../conformance-gate.mjs";
import { ROLE_RULES, AGENT_ROLE_RULES, checkAgentKindRoles, checkKindRoles, stepScreenComponentFindings } from "../lib/conformance-rules.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
// Every kind the rule reads: the kinds of today but agent and artifact, a kind not known today, and a kind not spelled exactly.
const READ_KINDS = ["connector", "skill", "workflow", "something-new", "Skill"];
const COMPONENT = { entry: "./src/renderers/made-up", propsApiVersion: 1 };
const RENDERER = (id, extra = {}) => ({ id, kind: "made-up", component: COMPONENT, ...extra });

const pkgOf = (kind, cinatra = {}) => ({
  name: `@example-org/made-up-${String(kind).toLowerCase()}`,
  version: "0.0.1",
  license: "Apache-2.0",
  files: ["src", "cinatra"],
  cinatra: { ...(kind === undefined ? {} : { kind }), apiVersion: "cinatra.ai/v1", dependencies: [], ...cinatra },
});

/** The findings of the whole shared check over a fixture package, by rule id. */
function gateFindings(pkg, rule) {
  const root = mkdtempSync(join(tmpdir(), "conformance-step-screen-"));
  try {
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n" })) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT });
    expect(result.infra, result.message).toBe(false);
    return { blocking: result.blocking.filter((f) => f.rule === rule), known: result.known.filter((f) => f.rule === rule) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("rule: a package of most kinds declares no step screen component (cinatra#5649)", () => {
  it.each(READ_KINDS)("a %s with a renderer component fails, keyed by the renderer's id", (kind) => {
    // red-first-expect: the rule is exported: expected 'undefined' to be 'function'
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    const hits = stepScreenComponentFindings(pkgOf(kind, { fieldRenderers: [RENDERER("@example-org/made-up-agent:review"), { id: "@example-org/made-up-agent:plain", kind: "made-up" }] }));
    expect(hits.map((f) => [f.rule, f.file, f.item])).toEqual([[ROLE_RULES.stepScreenComponent, "package.json", 'cinatra.fieldRenderers["@example-org/made-up-agent:review"]']]);
    expect(hits[0].detail).toContain('a step screen component for the renderer "@example-org/made-up-agent:review"');
  });
  it("the rule id is its own", () => {
    expect(ROLE_RULES.stepScreenComponent).toBe("roles.step-screen-component-declared");
    expect(ROLE_RULES.stepScreenComponent).not.toBe(AGENT_ROLE_RULES.hostRunCode);
  });
  it.each(READ_KINDS)("a %s with several components gives one finding each, and an entry without a string id is named by its own value", (kind) => {
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    const hits = stepScreenComponentFindings(pkgOf(kind, { fieldRenderers: [RENDERER("made-up:a"), RENDERER("made-up:b"), { kind: "made-up", component: COMPONENT }] }));
    expect(hits.map((f) => f.item)).toEqual([
      'cinatra.fieldRenderers["made-up:a"]',
      'cinatra.fieldRenderers["made-up:b"]',
      `cinatra.fieldRenderers[${JSON.stringify({ kind: "made-up", component: COMPONENT })}]`,
    ]);
  });
  it("a component that is null counts, as the product's own test (component !== undefined) counts it", () => {
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    expect(stepScreenComponentFindings(pkgOf("skill", { fieldRenderers: [RENDERER("made-up:x", { component: null })] }))).toHaveLength(1);
  });
  it.each(READ_KINDS)("a %s whose cinatra.fieldRenderers is not an array is a form not read yet: a finding", (kind) => {
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    const hits = stepScreenComponentFindings(pkgOf(kind, { fieldRenderers: { made_up: {} } }));
    expect(hits.map((f) => [f.rule, f.item])).toEqual([[ROLE_RULES.stepScreenComponent, "cinatra.fieldRenderers"]]);
    expect(hits[0].detail).toContain("is not an array (a form not read yet, never a pass)");
  });
  it("a package of a kind that is not declared at all is read as any other kind", () => {
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    expect(stepScreenComponentFindings(pkgOf(undefined, { fieldRenderers: [RENDERER("made-up:x")] }))).toHaveLength(1);
  });

  it("a package without cinatra.fieldRenderers, with an empty one, a null one or entries without a component has no finding", () => {
    for (const kind of [...READ_KINDS, "agent", "artifact"]) {
      for (const fieldRenderers of [undefined, null, [], [{ id: "made-up:plain", kind: "made-up" }], ["not-an-object"]]) {
        const cinatra = fieldRenderers === undefined ? {} : { fieldRenderers };
        expect(stepScreenComponentFindings(pkgOf(kind, cinatra)), `${kind} ${JSON.stringify(fieldRenderers)}`).toEqual([]);
      }
    }
    expect(stepScreenComponentFindings({ name: "@example-org/no-cinatra-block" })).toEqual([]);
  });
  it("an artifact that only declares cinatra.artifact.ui, the views of an artifact, has no finding", () => {
    const ui = { artifact: { ui: { renderer: { entry: "./src/view", propsApiVersion: 1 } } } };
    expect(stepScreenComponentFindings(pkgOf("artifact", ui))).toEqual([]);
    expect(checkKindRoles(pkgOf("artifact", ui), []).filter((f) => f.rule === ROLE_RULES.stepScreenComponent)).toEqual([]);
  });
  it("cinatra.artifact.ui is not read by this rule in a package of another kind either", () => {
    const ui = { artifact: { ui: { renderer: { entry: "./src/view", propsApiVersion: 1 } } } };
    for (const kind of READ_KINDS) expect(stepScreenComponentFindings(pkgOf(kind, ui)), kind).toEqual([]);
  });
  it("the artifact kind is not read yet: a renderer component in an artifact is the stated next stage", () => {
    expect(stepScreenComponentFindings(pkgOf("artifact", { fieldRenderers: [RENDERER("made-up:x")] }))).toEqual([]);
  });
  it("an agent keeps its own rule: this rule gives no finding for it and the agent rule's finding is as before", () => {
    const agent = pkgOf("agent", { fieldRenderers: [RENDERER("made-up:x")] });
    expect(stepScreenComponentFindings(agent)).toEqual([]);
    const own = checkAgentKindRoles(agent);
    expect(own.map((f) => [f.rule, f.file, f.item])).toEqual([[AGENT_ROLE_RULES.hostRunCode, "package.json", 'cinatra.fieldRenderers["made-up:x"]']]);
    expect(own[0].detail).toContain('a renderer component for the renderer "made-up:x"');
  });
  // red-first-pin: the kind role rules and the agent rule together give one finding for an agent, not two
  it("the kind role rules and the agent rule together give one finding for an agent, not two", () => {
    const agent = pkgOf("agent", { fieldRenderers: [RENDERER("made-up:x")] });
    expect([...checkKindRoles(agent, []), ...checkAgentKindRoles(agent)]).toHaveLength(1);
  });

  it("the kind role rules that the extension repository's check and the install road run include it", () => {
    expect(typeof stepScreenComponentFindings, "the rule is exported").toBe("function");
    const hits = checkKindRoles(pkgOf("skill", { fieldRenderers: [RENDERER("made-up:x")] }), []).filter((f) => f.rule === ROLE_RULES.stepScreenComponent);
    expect(hits.map((f) => f.item)).toEqual(['cinatra.fieldRenderers["made-up:x"]']);
  });
  it.each(["connector", "skill", "workflow"])("the whole shared check fails a %s with a renderer component, and reports no record of it as known", (kind) => {
    const { blocking, known } = gateFindings(pkgOf(kind, { fieldRenderers: [RENDERER("made-up:x")] }), ROLE_RULES.stepScreenComponent);
    expect(known).toEqual([]);
    expect(blocking.map((f) => f.file)).toEqual(["package.json"]);
  });
  // red-first-pin: the whole shared check gives an artifact with a renderer component no finding of this rule
  it("the whole shared check gives an artifact with a renderer component no finding of this rule", () => {
    const { blocking, known } = gateFindings(pkgOf("artifact", { fieldRenderers: [RENDERER("made-up:x")] }), ROLE_RULES.stepScreenComponent);
    expect([...blocking, ...known]).toEqual([]);
  });
});
