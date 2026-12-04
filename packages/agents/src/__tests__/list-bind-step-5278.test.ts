import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

// ---------------------------------------------------------------------------
// THE STEP THAT BINDS ONE LIST TO ANOTHER BY A KEY (cinatra#5278): the
// compiler and the runtime-invariant validator accept a flow with the step, and
// the compiler refuses an option the step's one grammar does not know (the
// grammar the host's dispatch reads too). A made-up flow under made-up names.
// The grammar module is loaded inside its tests, so this file loads on a tree
// without it.
// ---------------------------------------------------------------------------

const STEP_INPUTS = ["cinatra_run_id", "writtenRef", "reviewedRef", "requiredText"];

function buildOas(input: Record<string, unknown>): Record<string, unknown> {
  const titles = STEP_INPUTS.map((title) => ({ title, type: "string" }));
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "fixture-bind-flow",
    name: "Fixture Bind Flow",
    metadata: { cinatra: { type: "leaf" } },
    inputs: titles,
    outputs: [],
    start_node: { $component_ref: "startNode" },
    nodes: [{ $component_ref: "startNode" }, { $component_ref: "bind_rows" }, { $component_ref: "endNode" }],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "start-to-bind",
        from_node: { $component_ref: "startNode" },
        to_node: { $component_ref: "bind_rows" },
      },
      {
        component_type: "ControlFlowEdge",
        name: "bind-to-end",
        from_node: { $component_ref: "bind_rows" },
        to_node: { $component_ref: "endNode" },
      },
    ],
    data_flow_connections: STEP_INPUTS.map((title) => ({
      component_type: "DataFlowEdge",
      name: `start-${title}`,
      source_node: { $component_ref: "startNode" },
      source_output: title,
      destination_node: { $component_ref: "bind_rows" },
      destination_input: title,
    })),
    $referenced_components: {
      startNode: {
        component_type: "StartNode",
        id: "startNode",
        name: "Start",
        inputs: titles,
        outputs: titles,
        metadata: { cinatra: { required: ["writtenRef", "reviewedRef", "requiredText"] } },
      },
      bind_rows: {
        component_type: "ApiNode",
        id: "bind_rows",
        name: "Bind the written rows to the reviewed rows",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        http_method: "POST",
        inputs: titles,
        outputs: [{ title: "members", type: "array", items: { type: "object" } }],
        data: { tool: "list_bind", agent_run_id: "{{ cinatra_run_id }}", input },
      },
      endNode: { component_type: "EndNode", id: "endNode", name: "End", inputs: [], outputs: [] },
    },
  };
}

const VALID_INPUT = {
  member: { objectId: "{{ writtenRef }}", path: "bundle.rows" },
  authority: { objectId: "{{ reviewedRef }}", path: "entries" },
  memberKey: "ref",
  authorityKey: "id",
  fields: { slot: "slot", owner: "label" },
  requireNonBlank: ["slot", "text"],
  mustContain: { field: "text", text: "{{ requiredText }}" },
  dropWhenBlank: ["slot"],
};

let tempDir: string;

beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas-list-bind-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function compile(input: Record<string, unknown>) {
  const cinatraDir = path.join(tempDir, "cinatra");
  mkdirSync(cinatraDir, { recursive: true });
  const oasPath = path.join(cinatraDir, "oas.json");
  writeFileSync(oasPath, JSON.stringify(buildOas(input), null, 2));
  writeFileSync(
    path.join(tempDir, "package.json"),
    JSON.stringify({ name: "@fixture-scope/fixture-bind-pack", version: "1.0.0", cinatra: {} }, null, 2),
  );
  return compileOasAgentJson({
    packageName: "@fixture-scope/fixture-bind-pack",
    oasSourcePath: oasPath,
    registryPath: path.join(tempDir, "components.json"),
  });
}

describe("oas-compiler — list_bind passthrough steps (cinatra#5278)", () => {
  it("compiles a flow with a well-formed step", async () => {
    const result = await compile(VALID_INPUT);
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
  });

  it("compiles a step with only the required options", async () => {
    const { requireNonBlank: _r, mustContain: _m, dropWhenBlank: _d, ...minimal } = VALID_INPUT;
    const result = await compile(minimal);
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
  });

  it("refuses an option the step does not know, naming it", async () => {
    const result = await compile({ ...VALID_INPUT, colour: "blue" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("list_bind node validation failed");
    expect(result.error).toContain('(ApiNode "bind_rows").data.input.colour: is not an option of this step');
  });

  it("refuses an unknown option inside an object reference and inside mustContain", async () => {
    const result = await compile({
      ...VALID_INPUT,
      member: { ...VALID_INPUT.member, objectType: "x" },
      mustContain: { ...VALID_INPUT.mustContain, caseless: true },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("data.input.member.objectType: is not an option of this step");
    expect(result.error).toContain("data.input.mustContain.caseless: is not an option of this step");
  });

  it("refuses a literal blank required text in the flow file", async () => {
    const result = await compile({ ...VALID_INPUT, mustContain: { field: "text", text: "  " } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("data.input.mustContain.text: is blank");
  });

  it("refuses a templated field name, which no compile check could read", async () => {
    const result = await compile({ ...VALID_INPUT, memberKey: "{{ writtenRef }}" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("data.input.memberKey: must be a literal field name");
  });
});

describe("runtime-invariant validator — list_bind passthrough steps (cinatra#5278)", () => {
  it("raises no blocker for a flow with the step", () => {
    const findings = scanOasForRuntimeInvariantFindings(buildOas(VALID_INPUT));
    expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
  });
});

describe("readListBindInput — the one grammar (cinatra#5278)", () => {
  async function load() {
    const mod = await import("../list-bind-grammar").catch(() => null);
    expect(mod, "the module ../list-bind-grammar exists").not.toBeNull();
    return mod!;
  }

  it("reads a well-formed input into its parts", async () => {
    const { readListBindInput, LIST_BIND_TOOL, LIST_BIND_MAX_ENTRIES } = await load();
    expect(LIST_BIND_TOOL).toBe("list_bind");
    expect(LIST_BIND_MAX_ENTRIES).toBe(50);
    const reading = readListBindInput({ ...VALID_INPUT, member: { objectId: " obj-1 ", path: "bundle.rows" } });
    expect(reading).toEqual({
      ok: true,
      spec: {
        member: { objectId: "obj-1", path: ["bundle", "rows"] },
        authority: { objectId: "{{ reviewedRef }}", path: ["entries"] },
        memberKey: "ref",
        authorityKey: "id",
        fields: [
          ["slot", "slot"],
          ["owner", "label"],
        ],
        requireNonBlank: ["slot", "text"],
        mustContain: { field: "text", text: "{{ requiredText }}" },
        dropWhenBlank: ["slot"],
      },
    });
  });

  const bad: Array<[string, Record<string, unknown>, string]> = [
    ["no field map", { ...VALID_INPUT, fields: {} }, "fields"],
    ["a field map to a non-name", { ...VALID_INPUT, fields: { slot: 3 } }, "fields.slot"],
    ["a prototype name in the map", { ...VALID_INPUT, fields: JSON.parse('{"__proto__":"slot"}') }, "fields.__proto__"],
    ["a dotted key name", { ...VALID_INPUT, authorityKey: "a.b" }, "authorityKey"],
    ["a blank object id", { ...VALID_INPUT, authority: { objectId: "  ", path: "entries" } }, "authority.objectId"],
    ["an empty path segment", { ...VALID_INPUT, member: { objectId: "o", path: "bundle..rows" } }, "member.path"],
    ["a field named twice", { ...VALID_INPUT, requireNonBlank: ["slot", "slot"] }, "requireNonBlank"],
    ["a non-list dropWhenBlank", { ...VALID_INPUT, dropWhenBlank: "slot" }, "dropWhenBlank"],
    ["a text that is not a string", { ...VALID_INPUT, mustContain: { field: "text", text: 1 } }, "mustContain.text"],
    ["an empty text", { ...VALID_INPUT, mustContain: { field: "text", text: "" } }, "mustContain.text"],
    ["a white-space text", { ...VALID_INPUT, mustContain: { field: "text", text: " \t " } }, "mustContain.text"],
    ["a missing member reference", { ...VALID_INPUT, member: undefined }, "member"],
  ];
  for (const [name, input, field] of bad) {
    it(`refuses ${name}`, async () => {
      const { readListBindInput } = await load();
      const reading = readListBindInput(input);
      expect(reading.ok).toBe(false);
      if (reading.ok) return;
      expect(reading.errors.map((e) => e.field)).toContain(field);
    });
  }
});
