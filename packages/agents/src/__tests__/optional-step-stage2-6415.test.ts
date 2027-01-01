/**
 * cinatra#6415 stage 2 — the host's half of a step its agent declared optional.
 *
 * The flow runtime wraps each declared step in a catch node at mount and records
 * a tolerated failure with the host before the run goes on
 * (docker/wayflow/tests/test_optional_step_runtime.py runs that). The host reads
 * the run's declaration source, the loader's own output: the fixture
 * docker/wayflow/tests/__fixtures__/optional-step-wrapped-6415.json is a made-up flow
 * (a declared root model step `read_site`, and a declared FlowNode `use_child`
 * around a child agent that declares its own model step `child_read`) and the
 * loader's wrapping of it, pinned to the loader by
 * docker/wayflow/tests/test_optional_step_refusal.py.
 *
 * Also here: the compile keeps the declaration of a root API step (it has no
 * compiled step of its own), and the requirements stage 1's review named for this
 * stage (S1 the exact bridge route, S2 a reference that resolves nowhere, S3
 * known component kinds only, S7 the compile output of nested items and
 * properties).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/optional-step-stage2-6415.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, checkExecutedPublishingCallRoutes, __resetRegistryCacheForTests } from "../oas-compiler";
import {
  checkOptionalSteps,
  findOptionalStepOfFailure,
  hasApiNodeStep,
  readOptionalStepToolReadingsFor,
  OPTIONAL_COULD_NOT_RUN_EXCEPTION,
  OPTIONAL_REPORTED_FAILURE_EXCEPTION,
  OPTIONAL_STEP_INNER_KINDS,
  WAITING_STEP_ID_PREFIX,
  type OptionalStepToolReadings,
} from "../validate-oas-runtime-invariants";

type Doc = Record<string, unknown>;
type Node = Record<string, unknown>;

// A connector's tools as their registrations declare them (`passthroughStep`); the host's own reader is replaced.
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async (tool: string) =>
    ({ made_up_sender_addresses_list: "read", made_up_records_fetch: "publishing" } as Record<string, string>)[tool] ?? null,
  readOutwardToolNames: async () => new Set<string>(),
}));

const ROOT = path.join(__dirname, "../../../..");
const FIXTURE = JSON.parse(
  readFileSync(path.join(ROOT, "docker/wayflow/tests/__fixtures__/optional-step-wrapped-6415.json"), "utf8"),
) as { authored: Doc; wrapped: Doc };
const LOADER = readFileSync(path.join(ROOT, "docker/wayflow/agent_loader.py"), "utf8");
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const refsOf = (doc: Doc) => doc.$referenced_components as Record<string, Node>;

describe("cinatra#6415 — the host finds the declared step of a tolerated failure in the loader's output", () => {
  const wrapped = FIXTURE.wrapped;

  it("a call that could not run belongs to the innermost wrapper around it", () => {
    expect(findOptionalStepOfFailure(wrapped, "read_site", "could_not_run")).toEqual({ step: "read_site", wrapper: "cinatra_optional_read_site" });
    expect(findOptionalStepOfFailure(wrapped, "child_read", "could_not_run")).toEqual({ step: "child_read", wrapper: "cinatra_optional_child_read" });
  });

  it("cinatra#6469: the waiting step behind the wrapped AI step is not taken for the wrapped step", () => {
    const flow = refsOf(wrapped).cinatra_optional_read_site!.flow as { nodes: Array<{ $component_ref: string }> };
    expect(flow.nodes.map((n) => n.$component_ref)).toContain(`${WAITING_STEP_ID_PREFIX}read_site`);
    expect(findOptionalStepOfFailure(wrapped, "read_site", "could_not_run")?.step).toBe("read_site");
    expect(readFileSync(path.join(ROOT, "docker/wayflow/waiting_calls.py"), "utf8")).toContain(`WAITING_STEP_ID_PREFIX = "${WAITING_STEP_ID_PREFIX}"`);
  });

  // red-first-pin: a wrapper that holds a second step of the flow itself is not read
  it("a wrapper that holds a second step of the flow itself is not read", () => {
    for (const component_type of ["ApiNode", "InputMessageNode"]) {
      const doc = copy(wrapped);
      const flow = refsOf(doc).cinatra_optional_read_site!.flow as { nodes: unknown[] };
      flow.nodes.push({ component_type, id: "second", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough" });
      expect(findOptionalStepOfFailure(doc, "read_site", "could_not_run")).toBeNull();
    }
  });

  it("a reported failure belongs to the innermost wrapper that declares it: the parent's, when the child does not", () => {
    expect(findOptionalStepOfFailure(wrapped, "read_site", "reported_failure")).toBeNull();
    expect(findOptionalStepOfFailure(wrapped, "child_read", "reported_failure")).toEqual({ step: "use_child", wrapper: "cinatra_optional_use_child" });
  });

  it("a call inside no wrapper, a node that is no call, and an authored flow belong to none", () => {
    for (const id of ["use_child", "child_start", "start", "nowhere"]) {
      expect(findOptionalStepOfFailure(wrapped, id, "could_not_run")).toBeNull();
    }
    expect(findOptionalStepOfFailure(FIXTURE.authored, "read_site", "could_not_run")).toBeNull();
  });

  it("a wrapper's except_on alone is not enough: the wrapped step must declare the kind, and the wrapper must be the loader's", () => {
    const doc = copy(wrapped);
    const wrapper = refsOf(doc).cinatra_optional_read_site!;
    (wrapper.except_on as Record<string, string>)[OPTIONAL_REPORTED_FAILURE_EXCEPTION] = "cinatra_optional_tolerated";
    expect(findOptionalStepOfFailure(doc, "read_site", "reported_failure")).toBeNull();
    const renamed = copy(wrapped);
    (refsOf(renamed).cinatra_optional_read_site as Node).id = "guard";
    expect(findOptionalStepOfFailure(renamed, "read_site", "could_not_run")).toBeNull();
  });

  it("the run's own readers of the declaration source read the wrapped steps", () => {
    for (const id of ["read_site", "child_read"]) expect(hasApiNodeStep(wrapped, id)).toBe(true);
    expect(checkExecutedPublishingCallRoutes(JSON.stringify(wrapped))).toEqual({ ok: true });
  });

  it("the exception names are the loader's, and the loader no longer refuses a declaration", () => {
    expect(LOADER).toContain(`OPTIONAL_COULD_NOT_RUN_CLASS = "${OPTIONAL_COULD_NOT_RUN_EXCEPTION}"`);
    expect(LOADER).toContain(`OPTIONAL_REPORTED_FAILURE_CLASS = "${OPTIONAL_REPORTED_FAILURE_EXCEPTION}"`);
    expect(LOADER).not.toContain("OPTIONAL_NOT_YET_SUPPORTED");
    for (const kind of OPTIONAL_STEP_INNER_KINDS) expect(LOADER).toContain(`"${kind}",`);
  });
});

// --- the compile ---------------------------------------------------------------------------------------------------

let tempDir: string;
beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas6415s2-"));
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

/** The compile takes the agentspec version and the root metadata its structural check requires. */
async function compile(doc: Doc) {
  const p = path.join(tempDir, "agent.json");
  writeFileSync(p, JSON.stringify({ ...doc, agentspec_version: "26.1.0", metadata: { cinatra: { type: "flow" } } }, null, 2));
  return compileOasAgentJson({ packageName: "@cinatra-ai/optional-fixture-agent", oasSourcePath: p, registryPath: path.join(tempDir, "components.json") });
}

let READINGS: OptionalStepToolReadings;
beforeAll(async () => {
  READINGS = (await readOptionalStepToolReadingsFor(FIXTURE.authored))!;
});
const check = (doc: Doc) => {
  const res = checkOptionalSteps(doc, READINGS);
  return res.ok ? "ok" : res.error;
};

describe("cinatra#6415 — the compile keeps the declaration of every root step", () => {
  it("a root API step's declaration is kept by node id; a root FlowNode's is on its compiled step", async () => {
    const res = await compile(copy(FIXTURE.authored));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    expect(res.value.optionalApiSteps).toEqual({
      read_site: { tolerates: ["could_not_run"], defaults: { cues: "no cues" }, reason: "The picture can do without the site's look." },
    });
    const useChild = res.value.approvalPolicy.steps.find((s) => s.name === "use_child");
    expect(useChild?.optional?.tolerates).toEqual(["could_not_run", "reported_failure"]);
  });

  it("a flow without a root API step declaration compiles without the key", async () => {
    const doc = copy(FIXTURE.authored);
    delete ((refsOf(doc).read_site!.metadata as { cinatra: Record<string, unknown> }).cinatra).optional;
    const res = await compile(doc);
    expect(res.ok && !("optionalApiSteps" in res.value)).toBe(true);
  });
});

describe("cinatra#6415 — stage 1's review requirements for this stage", () => {
  it("S1: a model step is the bridge route in its exact form; a url that merely ends with it is a call that must be a GET", () => {
    const doc = copy(FIXTURE.authored);
    const node = refsOf(doc).read_site!;
    node.url = "https://example.invalid/api/llm-bridge";
    node.http_method = "PUT";
    expect(check(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "read_site" is a call with a method other than GET/);
    node.http_method = "GET";
    expect(check(doc)).toBe("ok");
  });

  it("S2: a held reference that resolves nowhere is refused, not skipped", () => {
    const doc = copy(FIXTURE.authored);
    (refsOf(doc)["child-6415"]!.nodes as unknown[]).push({ $component_ref: "nowhere" });
    expect(check(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "use_child" holds a reference that resolves nowhere/);
  });

  it("S3: inside an optional step only known component kinds; an unknown kind is refused", () => {
    const doc = copy(FIXTURE.authored);
    const child = refsOf(doc)["child-6415"]!;
    (child.$referenced_components as Record<string, Node>).later = { component_type: "SomeFutureNode", id: "later", name: "later" };
    (child.nodes as unknown[]).push({ $component_ref: "later" });
    expect(check(doc)).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "later" inside node "use_child" is a component of a kind an optional step cannot hold/);
  });

  it("S3: a template node (it only renders text from its inputs) is a known kind inside an optional step", () => {
    const doc = copy(FIXTURE.authored);
    const child = refsOf(doc)["child-6415"]!;
    (child.$referenced_components as Record<string, Node>).render = {
      component_type: "PluginTemplateNode", id: "render", name: "render", template: "{{ site }}",
      inputs: [{ title: "site", type: "string" }], outputs: [{ title: "text", type: "string" }],
    };
    (child.nodes as unknown[]).push({ $component_ref: "render" });
    expect(check(doc)).toBe("ok");
    expect(OPTIONAL_STEP_INNER_KINDS.has("PluginTemplateNode")).toBe(true);
  });

  it("S4: an optional model step needs no tool list and ignores listed writes", async () => {
    for (const tools of [undefined, [], ["web_search"], ["web_search", "objects_save"], ["sandbox_execution"]]) {
      const doc = copy(FIXTURE.authored);
      for (const step of [refsOf(doc).read_site!, refsOf(refsOf(doc)["child-6415"]!).child_read!]) {
        const { cinatra } = step.metadata as { cinatra: Record<string, unknown> };
        if (tools === undefined) delete cinatra.tools;
        else cinatra.tools = tools;
      }
      const result = await compile(doc);
      expect(result.ok, result.ok ? "" : result.error).toBe(true);
    }
  });

  it("S4: a connector's tool that its registration declares a read step is a read; any other declaration is not", async () => {
    const withTool = (tool: string) => {
      const doc = copy(FIXTURE.authored);
      Object.assign(refsOf(doc).read_site!, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool } });
      return doc;
    };
    const judged = async (doc: Doc) => {
      const res = checkOptionalSteps(doc, await readOptionalStepToolReadingsFor(doc));
      return res.ok ? "ok" : res.error;
    };
    expect(await judged(withTool("made_up_sender_addresses_list"))).toBe("ok");
    for (const tool of ["made_up_records_fetch", "made_up_unknown_lookup"]) {
      expect(await judged(withTool(tool))).toMatch(/^OPTIONAL_NOT_READ_ONLY: node "read_site" is a passthrough step whose tool the passthrough route does not classify as a read/);
    }
  });

  it("S7: the compiled input and output schemas lift nested items and properties as before", async () => {
    const doc = copy(FIXTURE.authored);
    // The compiled input schema is the start step's inputs; the output schema, the end step's outputs.
    (refsOf(doc).start!.inputs as Node[]).push(
      { title: "tags", type: "array", json_schema: { items: { type: "string" } } },
      { title: "brand", type: "object", json_schema: { properties: { colour: { type: "string" } }, required: ["colour"] } },
    );
    (refsOf(doc).end!.outputs as Node[]).push({ title: "palette", type: "array", items: { type: "string" } });
    const res = await compile(doc);
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const props = (res.value.inputSchema as { properties: Record<string, Node> }).properties;
    expect(props.tags).toMatchObject({ type: "array", items: { type: "string" } });
    expect(props.brand).toMatchObject({ type: "object", properties: { colour: { type: "string" } }, required: ["colour"] });
    expect((res.value.outputSchema as { properties: Record<string, Node> }).properties.palette).toEqual({ type: "array", title: "palette", items: { type: "string" } });
  });
});
