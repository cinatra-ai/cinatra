import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { scanOasForArtifactParityFindings, scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

// ---------------------------------------------------------------------------
// THE STEP THAT SAVES ONE OBJECT PER ENTRY OF A LIST (cinatra#5278, step
// three): the compiler accepts a flow with the step and refuses what the
// step's one grammar refuses (the grammar the host's dispatch reads too), and
// the flow checks read the step as a passthrough write. A made-up flow under
// made-up names. The grammar is loaded inside its tests.
// ---------------------------------------------------------------------------

const STEP_INPUTS = ["cinatra_run_id", "listRef", "origin"];

function buildOas(input: Record<string, unknown>): Record<string, unknown> {
  const titles = STEP_INPUTS.map((title) => ({ title, type: "string" }));
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "fixture-save-flow",
    name: "Fixture Save Flow",
    metadata: { cinatra: { type: "leaf" } },
    inputs: titles,
    outputs: [],
    start_node: { $component_ref: "startNode" },
    nodes: [{ $component_ref: "startNode" }, { $component_ref: "save_rows" }, { $component_ref: "endNode" }],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "start-to-save",
        from_node: { $component_ref: "startNode" },
        to_node: { $component_ref: "save_rows" },
      },
      {
        component_type: "ControlFlowEdge",
        name: "save-to-end",
        from_node: { $component_ref: "save_rows" },
        to_node: { $component_ref: "endNode" },
      },
    ],
    data_flow_connections: STEP_INPUTS.map((title) => ({
      component_type: "DataFlowEdge",
      name: `start-${title}`,
      source_node: { $component_ref: "startNode" },
      source_output: title,
      destination_node: { $component_ref: "save_rows" },
      destination_input: title,
    })),
    $referenced_components: {
      startNode: {
        component_type: "StartNode",
        id: "startNode",
        name: "Start",
        inputs: titles,
        outputs: titles,
        metadata: { cinatra: { required: ["listRef", "origin"] } },
      },
      save_rows: {
        component_type: "ApiNode",
        id: "save_rows",
        name: "Save one object per row",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        http_method: "POST",
        inputs: titles,
        outputs: [{ title: "saved", type: "array", items: { type: "object" } }],
        data: { tool: "list_save", agent_run_id: "{{ cinatra_run_id }}", input },
      },
      endNode: { component_type: "EndNode", id: "endNode", name: "End", inputs: [], outputs: [] },
    },
  };
}

const VALID_INPUT = {
  list: { objectId: "{{ listRef }}", path: "bundle.rows" },
  type: "@example-org/example-artifacts:entry",
  fields: { ref: "key", line: "text" },
  constants: { origin: "{{ origin }}", rank: 1, flagged: false, note: null },
  runField: "boundTo",
  requireNonBlank: ["key", "origin"],
};

let tempDir: string;

beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas-list-save-test-"));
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
    JSON.stringify({ name: "@example-org/fixture-save-pack", version: "1.0.0", cinatra: {} }, null, 2),
  );
  return compileOasAgentJson({
    packageName: "@example-org/fixture-save-pack",
    oasSourcePath: oasPath,
    registryPath: path.join(tempDir, "components.json"),
  });
}

describe("oas-compiler — list_save passthrough steps (cinatra#5278)", () => {
  it("compiles a flow with a well-formed step", async () => {
    const result = await compile(VALID_INPUT);
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
  });

  it("refuses an option the step does not know, naming it", async () => {
    const result = await compile({ ...VALID_INPUT, runId: "{{ cinatra_run_id }}" });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("list_save node validation failed");
    expect(result.error).toContain('(ApiNode "save_rows").data.input.runId: is not an option of this step');
  });

  it("refuses an object field written twice", async () => {
    const result = await compile({ ...VALID_INPUT, constants: { text: "x" } });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(
      'data.input.constants.text: writes the object field "text", which fields.line writes already',
    );
  });

  it("refuses a templated type, which no compile check could read", async () => {
    const result = await compile({ ...VALID_INPUT, type: "{{ origin }}" });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("data.input.type: must be a literal object type id");
  });
});

describe("flow checks — list_save passthrough steps (cinatra#5278)", () => {
  it("raises no blocker for a flow with the step", () => {
    const findings = scanOasForRuntimeInvariantFindings(buildOas(VALID_INPUT));
    expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
  });

  it("reads the step as a write: a read_only label is warned about (OAS-RUNTIME-011)", () => {
    const oas = {
      $referenced_components: {
        n: {
          component_type: "ApiNode",
          id: "n",
          url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
          data: { tool: "list_save", input: {} },
          metadata: { cinatra: { riskClass: "read_only" } },
        },
      },
    };
    const eleven = scanOasForArtifactParityFindings(oas).filter((f) => f.code === "OAS-RUNTIME-011");
    // red-first-expect: expected [] to have a length of 1 but got +0
    expect(eleven).toHaveLength(1);
    expect(eleven[0]!.message).toContain('write tool "list_save"');
  });
});

describe("readListSaveInput — the one grammar (cinatra#5278)", () => {
  async function load() {
    return import("../list-bind-grammar");
  }

  it("reads a well-formed input into its parts", async () => {
    const { readListSaveInput, LIST_SAVE_TOOL } = await load();
    // red-first-expect: readListSaveInput is not a function
    const reading = readListSaveInput({ ...VALID_INPUT, list: { objectId: " obj-1 ", path: "bundle.rows" } });
    expect(LIST_SAVE_TOOL).toBe("list_save");
    expect(reading).toEqual({
      ok: true,
      spec: {
        list: { objectId: "obj-1", path: ["bundle", "rows"] },
        type: "@example-org/example-artifacts:entry",
        fields: [
          ["ref", "key"],
          ["line", "text"],
        ],
        constants: [
          ["origin", "{{ origin }}"],
          ["rank", 1],
          ["flagged", false],
          ["note", null],
        ],
        runField: "boundTo",
        requireNonBlank: ["key", "origin"],
      },
    });
  });

  it("reads a step without constants, run field or required fields", async () => {
    const { readListSaveInput } = await load();
    const minimal = { list: VALID_INPUT.list, type: VALID_INPUT.type, fields: VALID_INPUT.fields };
    // red-first-expect: readListSaveInput is not a function
    const reading = readListSaveInput(minimal);
    expect(reading.ok).toBe(true);
    if (!reading.ok) return;
    expect([reading.spec.constants, reading.spec.runField, reading.spec.requireNonBlank]).toEqual([[], null, []]);
  });

  const bad: Array<[string, unknown, string]> = [
    ["an input that is no object", [], "input"],
    ["no field map", { ...VALID_INPUT, fields: {} }, "fields"],
    ["a field map to a non-name", { ...VALID_INPUT, fields: { ref: 3 } }, "fields.ref"],
    ["a prototype name in the field map", { ...VALID_INPUT, fields: JSON.parse('{"__proto__":"key"}') }, "fields.__proto__"],
    ["a prototype name as an object field", { ...VALID_INPUT, fields: { ref: "prototype" } }, "fields.ref"],
    ["a reserved constant name", { ...VALID_INPUT, constants: { constructor: "x" } }, "constants.constructor"],
    ["a constant that is an object", { ...VALID_INPUT, constants: { origin: { boundRun: true } } }, "constants.origin"],
    ["a constant that is not finite", { ...VALID_INPUT, constants: { rank: Number.NaN } }, "constants.rank"],
    ["two entry fields on one object field", { ...VALID_INPUT, fields: { ref: "key", line: "key" } }, "fields.line"],
    ["the run field on a mapped object field", { ...VALID_INPUT, runField: "text" }, "runField"],
    ["a dotted run field", { ...VALID_INPUT, runField: "a.b" }, "runField"],
    ["a required field the step does not write", { ...VALID_INPUT, requireNonBlank: ["missing"] }, "requireNonBlank"],
    ["the run field as a required field", { ...VALID_INPUT, requireNonBlank: ["boundTo"] }, "requireNonBlank"],
    ["a required field named twice", { ...VALID_INPUT, requireNonBlank: ["key", "key"] }, "requireNonBlank"],
    ["a blank type", { ...VALID_INPUT, type: " " }, "type"],
    ["a blank list object id", { ...VALID_INPUT, list: { objectId: " ", path: "rows" } }, "list.objectId"],
    ["an empty path segment", { ...VALID_INPUT, list: { objectId: "o", path: "bundle..rows" } }, "list.path"],
    ["a missing list reference", { ...VALID_INPUT, list: undefined }, "list"],
  ];
  for (const [name, input, field] of bad) {
    it(`refuses ${name}`, async () => {
      const { readListSaveInput } = await load();
      // red-first-expect: readListSaveInput is not a function
      const reading = readListSaveInput(input);
      expect(reading.ok).toBe(false);
      if (reading.ok) return;
      expect(reading.errors.map((e) => e.field)).toContain(field);
    });
  }
});
