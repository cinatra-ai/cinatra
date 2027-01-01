import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

// ---------------------------------------------------------------------------
// THE MANY-SAVE TAKES A LIST (cinatra#5278, step three): the compiler accepts a
// flow whose `objects_save_many` step uses the list form and refuses what the
// list form's one grammar refuses (the grammar the host's dispatch reads too);
// a step with ready-made records compiles as before. A made-up flow under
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
        data: { tool: "objects_save_many", agent_run_id: "{{ cinatra_run_id }}", input },
      },
      endNode: { component_type: "EndNode", id: "endNode", name: "End", inputs: [], outputs: [] },
    },
  };
}

const TYPE = "@example-org/example-artifacts:entry";

const VALID_INPUT = {
  listFrom: { objectId: "{{ listRef }}", path: "bundle.rows" },
  type: TYPE,
  listFields: { ref: "key", line: "text" },
  listConstants: { origin: "{{ origin }}", rank: 1, flagged: false, note: null },
  listRunField: "boundTo",
  listRequireNonBlank: ["key", "origin"],
};

let tempDir: string;

beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas-save-many-list-test-"));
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

describe("oas-compiler — objects_save_many in the list form (cinatra#5278)", () => {
  it("compiles a flow with a well-formed list form", async () => {
    const result = await compile(VALID_INPUT);
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
  });

  it("compiles a step with ready-made records as before", async () => {
    const result = await compile({ type: TYPE, items: "{{ origin }}" });
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
  });

  it("refuses an option the list form does not know, naming it", async () => {
    const result = await compile({ ...VALID_INPUT, runId: "{{ cinatra_run_id }}" });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("objects_save_many list form validation failed");
    expect(result.error).toContain('(ApiNode "save_rows").data.input.runId: is not an option of this step');
  });

  it("refuses ready-made records beside the list form", async () => {
    const result = await compile({ ...VALID_INPUT, items: "{{ origin }}" });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("data.input.items: may not stand beside the list form");
  });

  it("refuses an object field written twice", async () => {
    const result = await compile({ ...VALID_INPUT, listConstants: { text: "x" } });
    // red-first-expect: expected true to be false
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(
      'data.input.listConstants.text: writes the object field "text", which listFields.line writes already',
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

describe("flow checks — objects_save_many in the list form (cinatra#5278)", () => {
  it("raises no blocker for a flow with the list form", () => {
    const findings = scanOasForRuntimeInvariantFindings(buildOas(VALID_INPUT));
    expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
  });
});

describe("readSaveManyListInput — the list form's one grammar (cinatra#5278)", () => {
  async function load() {
    const mod = await import("../../../extensions/check/src/list-bind-grammar.mjs").catch(() => null);
    expect(mod, "the module of the list grammar exists").not.toBeNull();
    return mod!;
  }

  it("tells the list form from ready-made records", async () => {
    const { isSaveManyListForm } = await load();
    // red-first-expect: isSaveManyListForm is not a function
    expect(isSaveManyListForm(VALID_INPUT)).toBe(true);
    expect(isSaveManyListForm({ type: TYPE, listFields: {} })).toBe(true);
    expect(isSaveManyListForm({ type: TYPE, items: [] })).toBe(false);
    expect(isSaveManyListForm({ type: TYPE, items: [], note: "an older key" })).toBe(false);
    expect(isSaveManyListForm("text")).toBe(false);
  });

  it("reads a well-formed input into its parts", async () => {
    const { readSaveManyListInput, OBJECTS_SAVE_MANY_TOOL } = await load();
    // red-first-expect: readSaveManyListInput is not a function
    const reading = readSaveManyListInput({ ...VALID_INPUT, listFrom: { objectId: " obj-1 ", path: "bundle.rows" } });
    expect(OBJECTS_SAVE_MANY_TOOL).toBe("objects_save_many");
    expect(reading).toEqual({
      ok: true,
      spec: {
        list: { objectId: "obj-1", path: ["bundle", "rows"] },
        type: TYPE,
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

  it("reads a list form without constants, run field or required fields", async () => {
    const { readSaveManyListInput } = await load();
    const minimal = { listFrom: VALID_INPUT.listFrom, type: VALID_INPUT.type, listFields: VALID_INPUT.listFields };
    // red-first-expect: readSaveManyListInput is not a function
    const reading = readSaveManyListInput(minimal);
    expect(reading.ok).toBe(true);
    if (!reading.ok) return;
    expect([reading.spec.constants, reading.spec.runField, reading.spec.requireNonBlank]).toEqual([[], null, []]);
  });

  const bad: Array<[string, unknown, string]> = [
    ["an input that is no object", [], "input"],
    ["ready-made records beside the list form", { ...VALID_INPUT, items: [] }, "items"],
    ["no field map", { ...VALID_INPUT, listFields: {} }, "listFields"],
    ["a field map to a non-name", { ...VALID_INPUT, listFields: { ref: 3 } }, "listFields.ref"],
    ["a prototype name in the field map", { ...VALID_INPUT, listFields: JSON.parse('{"__proto__":"key"}') }, "listFields.__proto__"],
    ["a prototype name as an object field", { ...VALID_INPUT, listFields: { ref: "prototype" } }, "listFields.ref"],
    ["a reserved constant name", { ...VALID_INPUT, listConstants: { constructor: "x" } }, "listConstants.constructor"],
    ["a constant that is an object", { ...VALID_INPUT, listConstants: { origin: { boundRun: true } } }, "listConstants.origin"],
    ["a constant that is not finite", { ...VALID_INPUT, listConstants: { rank: Number.NaN } }, "listConstants.rank"],
    ["two entry fields on one object field", { ...VALID_INPUT, listFields: { ref: "key", line: "key" } }, "listFields.line"],
    ["the run field on a mapped object field", { ...VALID_INPUT, listRunField: "text" }, "listRunField"],
    ["a dotted run field", { ...VALID_INPUT, listRunField: "a.b" }, "listRunField"],
    ["a required field the step does not write", { ...VALID_INPUT, listRequireNonBlank: ["missing"] }, "listRequireNonBlank"],
    ["the run field as a required field", { ...VALID_INPUT, listRequireNonBlank: ["boundTo"] }, "listRequireNonBlank"],
    ["a required field named twice", { ...VALID_INPUT, listRequireNonBlank: ["key", "key"] }, "listRequireNonBlank"],
    ["a blank type", { ...VALID_INPUT, type: " " }, "type"],
    ["a blank list object id", { ...VALID_INPUT, listFrom: { objectId: " ", path: "rows" } }, "listFrom.objectId"],
    ["an empty path segment", { ...VALID_INPUT, listFrom: { objectId: "o", path: "bundle..rows" } }, "listFrom.path"],
    ["a missing list reference", { ...VALID_INPUT, listFrom: undefined }, "listFrom"],
  ];
  for (const [name, input, field] of bad) {
    it(`refuses ${name}`, async () => {
      const { readSaveManyListInput } = await load();
      // red-first-expect: readSaveManyListInput is not a function
      const reading = readSaveManyListInput(input);
      expect(reading.ok).toBe(false);
      if (reading.ok) return;
      expect(reading.errors.map((e) => e.field)).toContain(field);
    });
  }
});
