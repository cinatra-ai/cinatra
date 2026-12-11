/**
 * cinatra#5542: one rule decides whether a flow step calls the host's passthrough route.
 *
 * The publish check, the artifact collector, the runtime lint (OAS-RUNTIME-010) and the border
 * check's copy in scripts/ci/lib/passthrough-steps.mjs get the same URL forms and must give the
 * same answer: only the exact `{{CINATRA_BASE_URL}}/api/agents/passthrough` counts. The compile
 * refuses every other form that names the passthrough path.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/host-passthrough-url-one-rule-5542.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkPublishingCallRoutes, compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import {
  collectArtifactMaterializeNodesFromOasDocument,
  HOST_PASSTHROUGH_URL,
  isHostPassthroughUrl,
} from "../artifact-binding";
import { scanOasForArtifactParityFindings } from "../validate-oas-runtime-invariants";

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
/** The one table of URL forms, shared with the pin-advance check's test (cinatra#4968): the exact form, every other
 *  form that names the passthrough path (the flow service would send the passthrough headers to most), and
 *  URLs that name no passthrough path. */
const TABLE = JSON.parse(readFileSync(path.join(__dirname, "__fixtures__", "host-passthrough-url-forms.json"), "utf8")) as {
  exact: string;
  otherForms: string[];
  unrelated: string[];
};
const EXACT = TABLE.exact;
const OTHER_FORMS = TABLE.otherForms;
const UNRELATED = TABLE.unrelated;
const FORMS = [EXACT, ...OTHER_FORMS, ...UNRELATED];

const stepAt = (url: string, data: unknown): Record<string, unknown> => ({
  component_type: "Flow",
  $referenced_components: { s: { component_type: "ApiNode", id: "s", url, data } },
});

function writeFlow(url: string): Record<string, unknown> {
  return {
    component_type: "Flow",
    id: "flow",
    inputs: [],
    start_node: { $component_ref: "start" },
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", inputs: [] },
      writer: {
        component_type: "ApiNode",
        id: "writer",
        url,
        http_method: "POST",
        data: { tool: "objects_save", input: { other: "{{ other }}" } },
        inputs: [{ title: "other", type: "string" }],
      },
      end: { component_type: "EndNode", id: "end", outputs: [] },
    },
  };
}

describe("cinatra#4968: the shared table of URL forms", () => {
  // red-first-pin: isHostPassthroughUrl answers yes for the exact form of the shared table and no for every other
  it("isHostPassthroughUrl answers yes for the exact form of the shared table and no for every other", () => {
    expect(EXACT).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
    expect(HOST_PASSTHROUGH_URL).toBe(EXACT);
    expect(new Set(FORMS).size).toBe(FORMS.length);
    for (const url of FORMS) expect(isHostPassthroughUrl(url), JSON.stringify(url)).toBe(url === EXACT);
    for (const notAUrl of [undefined, null, 7, {}, ["{{CINATRA_BASE_URL}}/api/agents/passthrough"]]) {
      expect(isHostPassthroughUrl(notAUrl)).toBe(false);
    }
  });
});

describe("cinatra#5542: every reader of a step gives the same answer for every URL form", () => {
  it("the publish check, the artifact collector, the runtime lint and the border check's copy agree", async () => {
    const lib = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts", "ci", "lib", "passthrough-steps.mjs")).href)) as {
      isPassthroughUrl: (url: unknown) => boolean;
    };
    const expected = FORMS.map((url) => url === EXACT);
    const publish = FORMS.map((url) => checkPublishingCallRoutes(stepAt(url, {}), ["s"], {}).ok);
    const collector = FORMS.map(
      (url) => collectArtifactMaterializeNodesFromOasDocument(stepAt(url, "not a JSON object")).errors.length > 0,
    );
    const lint = FORMS.map((url) =>
      scanOasForArtifactParityFindings(writeFlow(url)).some((f) => f.code === "OAS-RUNTIME-010"),
    );
    const ciCopy = FORMS.map((url) => lib.isPassthroughUrl(url));
    expect({ publish, collector, lint, ciCopy }).toEqual({
      publish: expected,
      collector: expected,
      lint: expected,
      ciCopy: expected,
    });
  });
});

describe("cinatra#5542: the compile refuses every other form of the passthrough path", () => {
  let tempDir: string;
  beforeEach(() => {
    __resetRegistryCacheForTests();
    tempDir = mkdtempSync(path.join(tmpdir(), "oas5542-"));
  });
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  function flowCalling(
    url: string,
    data: Record<string, unknown> = {},
    callId = "call",
    extra: Array<Record<string, unknown>> = [],
    extraRefs: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const chain: Array<Record<string, unknown>> = [
      { component_type: "StartNode", id: "start", name: "start", inputs: [], metadata: { cinatra: { required: [] } } },
      { component_type: "ApiNode", id: callId, name: callId, url, http_method: "POST", data, outputs: [] },
      ...extra,
      { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    ];
    return {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "form-flow",
      name: "Form Flow",
      metadata: { cinatra: { type: "flow" } },
      inputs: [],
      outputs: [],
      start_node: { $component_ref: "start" },
      nodes: chain.map((n) => ({ $component_ref: n.id as string })),
      control_flow_connections: chain.slice(1).map((n, i) => ({
        component_type: "ControlFlowEdge",
        name: `e${i}`,
        from_node: { $component_ref: chain[i]!.id as string },
        to_node: { $component_ref: n.id as string },
      })),
      data_flow_connections: [],
      $referenced_components: { ...Object.fromEntries(chain.map((n) => [n.id, n])), ...extraRefs },
    };
  }

  async function compile(doc: Record<string, unknown>) {
    const p = path.join(tempDir, "agent.json");
    writeFileSync(p, JSON.stringify(doc, null, 2));
    return compileOasAgentJson({
      packageName: "@example-org/passthrough-form-agent",
      oasSourcePath: p,
      registryPath: path.join(tempDir, "components.json"),
    });
  }

  it("refuses each other form, naming the node and the one accepted URL", async () => {
    for (const url of OTHER_FORMS) {
      const res = await compile(flowCalling(url));
      expect(res.ok ? "compiled" : res.error, url).toBe(
        `PASSTHROUGH_URL_FORM_REFUSED: @example-org/passthrough-form-agent: node "call" calls the passthrough path in a form other than ${EXACT}; write that exact URL.`,
      );
    }
  });

  it("does not refuse the exact form, an unrelated URL, or a passthrough path inside a step's data", async () => {
    for (const doc of [
      flowCalling(EXACT),
      flowCalling(UNRELATED[1]!),
      flowCalling(UNRELATED[1]!, { input: { url: "https://example-org.example/api/agents/passthrough" } }),
      flowCalling(EXACT, { tool: "objects_save", draft: { component_type: "ApiNode", id: "draft", url: "/api/agents/passthrough/" } }),
      ...UNRELATED.map((url) => flowCalling(url)),
    ]) {
      const res = await compile(doc);
      expect(res.ok ? "" : res.error).not.toMatch(/^PASSTHROUGH_URL_FORM_REFUSED/);
    }
  });

  it("refuses another form in a component nested in a subflow or in a nested $referenced_components", async () => {
    const inner = { ...flowCalling(`${EXACT}?x=1`, {}, "inner_call"), id: "sub_flow", name: "sub_flow" };
    const viaSubflow = flowCalling(EXACT, {}, "call", [{ component_type: "FlowNode", id: "sub", name: "sub", subflow: { $component_ref: "sub_flow" } }], { sub_flow: inner });
    const viaRefs = flowCalling(EXACT, {}, "call", [], {
      holder: { component_type: "Flow", id: "holder", $referenced_components: { deep: { component_type: "ApiNode", id: "deep", url: "/api/agents/x/../passthrough" } } },
    });
    for (const [doc, id] of [[viaSubflow, "inner_call"], [viaRefs, "deep"]] as const) {
      const res = await compile(doc);
      expect(res.ok ? "compiled" : res.error).toMatch(new RegExp(`^PASSTHROUGH_URL_FORM_REFUSED: [^\\n]*node "${id}"`));
    }
  });
});
