import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

// ---------------------------------------------------------------------------
// cinatra#5276: a made-up package flow whose filing step has the shape agent
// flows use for the list form of `artifact_materialize`: a read step hands a
// bundle on, the filing step files one artifact per member of the bundle's
// list (a content field and a title field per member), answers `artifacts`
// and `reviewTargets`, and a marked review gate takes those targets. Core's
// compiler and its runtime-invariant validator must accept it.
// ---------------------------------------------------------------------------

const EXT = "@example-co/note-artifacts";
const TYPE = "@example-co/notes:note";

function fileStepInput(extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    extension: EXT,
    objectTypeId: TYPE,
    declaredMime: "text/markdown",
    content: "{# pyagentspec-input-hint (do not remove): {{ bundle }} #}{{ bundle.items | tojson }}",
    memberContentField: "text",
    memberTitleField: "heading",
    node_id: "file_items",
    ...extra,
  };
}

function buildOas(fileInput: Record<string, unknown>): Record<string, unknown> {
  const edge = (name: string, from: string, out: string, to: string, input: string) => ({
    component_type: "DataFlowEdge",
    name,
    source_node: { $component_ref: from },
    source_output: out,
    destination_node: { $component_ref: to },
    destination_input: input,
  });
  const control = (name: string, from: string, to: string) => ({
    component_type: "ControlFlowEdge",
    name,
    from_node: { $component_ref: from },
    to_node: { $component_ref: to },
  });
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "note-flow",
    name: "Note flow",
    metadata: { cinatra: { type: "leaf", produces: [{ extension: EXT, objectTypeId: TYPE }] } },
    inputs: [
      { title: "agent_run_id", type: "string", default: "" },
      { title: "bundle", type: "object", default: {} },
    ],
    outputs: [{ title: "filed", type: "array", default: [] }],
    start_node: { $component_ref: "start" },
    nodes: [
      { $component_ref: "start" },
      { $component_ref: "file_items" },
      { $component_ref: "review_gate" },
      { $component_ref: "end" },
    ],
    control_flow_connections: [
      control("start_to_file_items", "start", "file_items"),
      control("file_items_to_review_gate", "file_items", "review_gate"),
      control("review_gate_to_end", "review_gate", "end"),
    ],
    data_flow_connections: [
      edge("start_to_file_items_bundle", "start", "bundle", "file_items", "bundle"),
      edge("start_to_file_items_agent_run_id", "start", "agent_run_id", "file_items", "agent_run_id"),
      edge("file_items_to_review_gate_reviewTargets", "file_items", "reviewTargets", "review_gate", "reviewTargets"),
      edge("file_items_to_end_filed", "file_items", "artifacts", "end", "filed"),
    ],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "Inputs",
        inputs: [
          { title: "agent_run_id", type: "string", default: "" },
          { title: "bundle", type: "object", default: {} },
        ],
        outputs: [
          { title: "agent_run_id", type: "string", default: "" },
          { title: "bundle", type: "object", default: {} },
        ],
      },
      file_items: {
        component_type: "ApiNode",
        id: "file_items",
        name: "File each item for the review",
        url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
        http_method: "POST",
        data: { tool: "artifact_materialize", input: fileInput, agent_run_id: "{{ agent_run_id }}" },
        metadata: { cinatra: { riskClass: "write", requiresApproval: false, publishes: false } },
        inputs: [
          { title: "bundle", type: "object", default: {} },
          { title: "agent_run_id", type: "string", default: "" },
        ],
        outputs: [
          {
            title: "artifacts",
            type: "array",
            default: [],
            json_schema: {
              items: {
                type: "object",
                properties: {
                  artifactId: { type: "string" },
                  representationRevisionId: { type: "string" },
                },
              },
            },
          },
          { title: "reviewTargets", type: "string", default: "[]" },
        ],
      },
      review_gate: {
        component_type: "InputMessageNode",
        id: "review_gate",
        name: "Review items",
        metadata: {
          cinatra: {
            riskClass: "read_only",
            requiresApproval: true,
            surfaceGateInputs: true,
            autoSkipWhenInputsPresent: false,
            inputMessageSchema: {
              type: "object",
              properties: { userResponse: { type: "string", title: "Review note" } },
              required: ["userResponse"],
            },
            artifactReview: { targetsInput: "reviewTargets" },
          },
        },
        inputs: [{ title: "reviewTargets", type: "string", default: "[]" }],
        outputs: [{ title: "userResponse", type: "string" }],
      },
      end: {
        component_type: "EndNode",
        id: "end",
        name: "End",
        inputs: [{ title: "filed", type: "array", default: [] }],
        outputs: [{ title: "filed", type: "array", default: [] }],
      },
    },
  };
}

let tempDir: string;

beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas-list-form-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function writeFixture(oas: Record<string, unknown>): string {
  const cinatraDir = path.join(tempDir, "cinatra");
  mkdirSync(cinatraDir, { recursive: true });
  const oasPath = path.join(cinatraDir, "oas.json");
  writeFileSync(oasPath, JSON.stringify(oas, null, 2));
  writeFileSync(
    path.join(tempDir, "package.json"),
    JSON.stringify({
      name: "@example-co/note-agent",
      version: "1.0.0",
      cinatra: { produces: [{ extension: EXT, objectTypeId: TYPE }] },
    }),
  );
  return oasPath;
}

async function compile(oas: Record<string, unknown>) {
  return compileOasAgentJson({
    packageName: "@example-co/note-agent",
    oasSourcePath: writeFixture(oas),
    registryPath: path.join(tempDir, "components.json"),
  });
}

describe("a flow with a list-form filing step (cinatra#5276)", () => {
  it("is in the list form by the one grammar the compiler and the runtime shaper share", async () => {
    // Loaded where the test runs, so a missing module is an assertion failure.
    const grammar = (await import("../../../extensions/check/src/artifact-materialize.mjs").catch(() => ({}))) as {
      readArtifactMaterializeForm?: (input: Record<string, unknown>) => { form: string; errors: unknown[] };
    };
    expect(typeof grammar.readArtifactMaterializeForm).toBe("function");
    expect(grammar.readArtifactMaterializeForm!(fileStepInput())).toMatchObject({ form: "list", errors: [] });
  });

  it("compiles", async () => {
    const result = await compile(buildOas(fileStepInput()));
    expect(result.ok ? "ok" : result.error).toBe("ok");
  });

  it("passes core's runtime-invariant validator with no blocking finding", () => {
    const findings = scanOasForRuntimeInvariantFindings(buildOas(fileStepInput()));
    expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
  });

  it("refuses the per-member typed-data fields the list form does not file", async () => {
    for (const extra of [
      { memberDataFields: ["ref"] },
      { memberData: { tag: "{{ tag }}" } },
      { memberRunIdField: "runId" },
    ]) {
      const result = await compile(buildOas(fileStepInput(extra)));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toContain(`input.${Object.keys(extra)[0]}`);
    }
  });
});

describe("list member keys", () => {
  it("compiles a literal member key field", async () => {
    const oas = buildOas(fileStepInput({ memberKeyField: "code" }));
    const result = await compile(oas);
    expect(result.ok ? "ok" : result.error).toBe("ok");
    expect(scanOasForRuntimeInvariantFindings(oas).filter((f) => f.severity === "blocker")).toEqual([]);
  });

  it.each(["", " code", "{{ code }}", "nested.code", "__proto__"])("refuses %s as a key field", async (memberKeyField) => {
    const result = await compile(buildOas(fileStepInput({ memberKeyField })));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("input.memberKeyField");
  });
});

describe("a list-form filing step that echoes member fields (cinatra#5278)", () => {
  // red-first-pin: compiles and passes the runtime-invariant validator
  it("compiles and passes the runtime-invariant validator", async () => {
    const oas = buildOas(fileStepInput({ memberEchoFields: ["code", "label"] }));
    const result = await compile(oas);
    expect(result.ok ? "ok" : result.error).toBe("ok");
    expect(scanOasForRuntimeInvariantFindings(oas).filter((f) => f.severity === "blocker")).toEqual([]);
  });

  it("is refused when an echoed field takes a key every entry already carries, or repeats", async () => {
    for (const memberEchoFields of [["representationRevisionId"], ["code", "code"], ["a.b"]]) {
      const result = await compile(buildOas(fileStepInput({ memberEchoFields })));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toContain("input.memberEchoFields");
    }
  });
});
