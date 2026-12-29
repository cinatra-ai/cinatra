/**
 * The route's side of a step with an output whose fields it does not name
 * (cinatra#7092): no provider is asked to enforce its schema, the outputs are
 * described in the system text, and an answer that does not hold them stops the
 * step by name. The model is stood in for at the executor seam.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ answer: "" }));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: vi.fn(async () => ({ provider: "openai", model: "m" })),
  runResolvedSkillAwareDeterministicLlmTask: vi.fn(async () => ({ text: model.answer, status: "completed" })),
  resolveImplicitGlobalProviderOrder: vi.fn(() => ({ storedProvider: "openai", policy: "exact", providers: ["openai"] })),
  resolveProviderAdapter: vi.fn(async () => ({ defaultModel: "m" })),
  createLocalSkillShellTool: vi.fn(() => null),
  buildLlmMcpServerToolForAgentRun: vi.fn(async () => null),
  buildLlmMcpServerTool: vi.fn(async () => null),
  openAiModelSupportsShell: () => false,
  getLlmMcpCredentials: vi.fn(() => null),
  PreferredProviderUnavailableError: class extends Error {},
}));
vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: vi.fn(async () => ({ ok: false, response: new Response("forbidden", { status: 403 }) })),
}));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: vi.fn(async () => null),
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
}));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    readAgentRunByContextId: vi.fn(async () => null),
    readAgentRunById: vi.fn(async () => null),
    readAgentRunByTokenHash: vi.fn(async () => null),
    readAgentRunTokenHashById: vi.fn(async () => null),
    readAgentTemplateById: vi.fn(async () => null),
    publishCallAllowed: async () => true,
    canProviderSatisfyCapability: () => true,
    describeCapabilityRequirement: () => "capability unavailable",
    OasCinatraLlmSchema: z.object({ preferredProvider: z.string().optional() }).strict().optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
    ALLOWED_MODEL_IDS: { openai: ["m"], anthropic: ["m"], gemini: ["m"] },
  };
});

import { runResolvedSkillAwareDeterministicLlmTask } from "@cinatra-ai/llm";
import { POST } from "../route";
// The loader's suite holds these five against the pinned agents (docker/wayflow/tests/test_bridge_output_schema.py).
import OPEN_STEPS from "../../../../../docker/wayflow/tests/fixtures/open_output_steps.json";
import CASES from "../../../../../docker/wayflow/tests/fixtures/plain_outputs.json";

const BRIDGE_TOKEN = "open-outputs-token-32chars-AAAAA";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", BRIDGE_TOKEN);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function step(body: Record<string, unknown>, answer: unknown) {
  model.answer = typeof answer === "string" ? answer : JSON.stringify(answer);
  const res = await POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN },
      body: JSON.stringify({ user: "do the work", system: "You do the work.", agent_id: "worker", ...body }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** What the one model call of the step was asked. */
function asked() {
  const calls = vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mock.calls;
  expect(calls).toHaveLength(1);
  return calls[0]![0] as unknown as Record<string, unknown>;
}

const LIST = (items?: object) => ({ type: "array", ...(items ? { items } : {}) });
const TEXT = { type: "string" };
const OPEN = { type: "object" };
const root = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const FAILURE = root({ url: TEXT, error: TEXT });

const SCRAPED = { items: [{ sourceUrl: "https://a.test", name: "Acme" }], sourceUrls: ["https://a.test"], extractionNotes: "", failures: [] };
const ANSWERS = [
  {
    of: "list curator, proposed schema",
    filled: { seedUrls: [], outputSchema: { type: "object", properties: { name: TEXT } }, plan: "p", listName: "Founders", instructions: "" },
    bad: { seedUrls: [], outputSchema: "name", plan: "p", listName: "Founders", instructions: "" },
    says: "outputSchema is of type string, not object",
  },
  {
    of: "list curator, member rows",
    filled: { candidateMembers: [{ name: "Ada" }, { name: "Bo" }], dispatchedRuns: [{ runId: "r", agent: "a", status: "done" }], failures: [], listName: "Founders" },
    bad: { candidateMembers: [{ name: "Ada" }, {}], dispatchedRuns: [], failures: [], listName: "Founders" },
    says: "candidateMembers[1] is an entry without any field",
  },
  {
    of: "web research, enriched rows",
    filled: { enrichedRows: [{ company: "Acme", size: 12 }], extractionNotes: "", failures: [{ rowIndex: 1, error: "no_data", detail: "" }], webChecks: [] },
    bad: { enrichedRows: [{}], extractionNotes: "", failures: [], webChecks: [] },
    says: "enrichedRows[0] is an entry without any field",
  },
  { of: "web scrape, items", filled: SCRAPED, bad: { ...SCRAPED, items: [{}] }, says: "items[0] is an entry without any field" },
  { of: "blog pipeline, items of its web reading step", filled: SCRAPED, bad: { ...SCRAPED, items: undefined }, says: "items is missing" },
];

/** The five outputs the pinned agents leave open on purpose; one that is not found throws. */
const FIVE = ANSWERS.map((answers) => {
  const found = OPEN_STEPS.find(({ step: name }) => name === answers.of);
  if (!found) throw new Error(`no step "${answers.of}"`);
  return { ...answers, schema: found.schema as Record<string, unknown> };
});
const SCRAPE = FIVE[3]!.schema;

describe.each(["output_schema", "open_output_schema"])("%s", (key) => {
  const schema = root({ output: key === "open_output_schema" ? OPEN : TEXT });

  it.each([undefined, "", " \n\t"])("stops on an empty answer (%s)", async (text) => {
    vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mockResolvedValueOnce({ text, status: "completed" } as never);
    expect(await step({ [key]: schema }, "")).toMatchObject({
      status: 422,
      body: { code: "STEP_OUTPUT_MISMATCH", message: "The step stopped: the model gave an empty answer." },
    });
  });

  it("finishes with an empty answer when the only output is optional", async () => {
    expect(await step({ [key]: { ...schema, required: [] } }, "")).toEqual({ status: 200, body: { output: "" } });
  });
});

describe("a step with an output whose fields it does not name", () => {
  it.each(FIVE)("returns the filled answer and asks no provider to enforce the schema: $of", async ({ schema, filled }) => {
    expect(await step({ open_output_schema: schema }, filled)).toEqual({ status: 200, body: filled });
    const call = asked();
    expect(call.outputSchema).toBeUndefined();
    expect(call.system).toMatch(/^You do the work\.\n\n/);
    expect(call.system).toContain(JSON.stringify(schema));
    expect(call.user).toBe("do the work");
    // Without a schema the call would look like one that may be offered a sandbox.
    expect(call.executionAvailability).toBe("disabled");
  });

  it.each(FIVE)("stops the step by the output's name on an answer that does not hold it: $of", async ({ schema, bad, says }) => {
    expect(await step({ open_output_schema: schema }, bad)).toEqual({
      status: 422,
      body: {
        error: "The step's answer does not hold its declared outputs",
        code: "STEP_OUTPUT_MISMATCH",
        message: `The step stopped: its answer does not fit the declared outputs: ${says}.`,
      },
    });
    asked(); // the model is not asked a second time
  });

  // What the agents' own skills and prompts teach the model to answer; the loader's suite holds the list against them.
  it.each(OPEN_STEPS.flatMap(({ step: of, schema, answers }) => answers.map((each) => ({ of, schema, handedOn: each.answer, ...each }))))(
    "lets an answer of the agent's own instructions pass: $of, $what",
    async ({ schema, answer, handedOn }) => {
      expect(await step({ open_output_schema: schema }, answer)).toEqual({ status: 200, body: handedOn });
      expect(asked().system).toContain(JSON.stringify(schema));
    },
  );

  it.each(FIVE)("stops the step on an answer that is empty, no text, prose or cut off: $of", async ({ schema, filled }) => {
    const whole = JSON.stringify(filled);
    const text = vi.mocked(runResolvedSkillAwareDeterministicLlmTask);
    for (const answer of ["", undefined, "I could not do it.", "{}", whole.slice(0, -1), whole.slice(0, whole.length / 2)]) {
      text.mockResolvedValueOnce({ text: answer, status: "completed" } as never);
      const res = await step({ open_output_schema: schema }, "");
      expect(res, String(answer)).toMatchObject({ status: 422, body: { code: "STEP_OUTPUT_MISMATCH" } });
    }
  });

  it.each([
    ["in a code fence", "```json\n" + JSON.stringify(SCRAPED, null, 2) + "\n```"],
    ["after a sentence", `Here is the result: ${JSON.stringify(SCRAPED)}`],
  ])("reads an answer that stands %s", async (_where, answer) => {
    expect(await step({ open_output_schema: SCRAPE }, answer)).toEqual({ status: 200, body: SCRAPED });
  });

  it.each([
    ["prose", "SECRET words of the page"],
    ["a list", "[1, 2]"],
    ["a cut-off answer", '{"items":[{"name":"SECRET"},{"na'],
  ])("stops the step on an answer that is no JSON object, without a word of it: %s", async (_kind, answer) => {
    const res = await step({ open_output_schema: SCRAPE }, answer);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(
      "The step stopped: its answer is not a JSON object with the declared outputs items, sourceUrls, extractionNotes, failures.",
    );
  });

  // The levels that ARE declared were held by the enforced schema before; the check keeps holding them.
  it.each([
    ["a member of a list entry, once the undeclared one is gone", FAILURE, { url: "u", err: "SECRET" }, "rows[0].error is missing"],
    ["an integer", { type: "integer" }, 1.5, "rows[0] is of type number, not integer"],
    ["a nullable type", { type: ["string", "null"] }, 3, "rows[0] is of type number, not string or null"],
    ["an enum", { type: "string", enum: ["a", "b"] }, "SECRET", "rows[0] does not hold the declared enum"],
    ["a range", { type: "integer", minimum: 1 }, 0, "rows[0] does not hold the declared minimum"],
    ["an inherited name", root({ constructor: TEXT }), {}, "rows[0].constructor is missing"],
    ["the type of unnamed fields", { type: "object", additionalProperties: TEXT }, { SECRET: 1 }, "rows[0].(a field the schema does not name) is of type number, not string"],
  ])("holds %s of a declared level", async (_what, items, entry, says) => {
    const res = await step({ open_output_schema: root({ rows: LIST(items), extra: OPEN }) }, { rows: [entry], extra: {} });
    expect(res).toMatchObject({ status: 422, body: { message: expect.stringContaining(`: ${says}.`) } });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("SECRET");
  });

  it.each([
    ["below a field nobody declared", { ...SCRAPED, items: [{ contacts: [{}] }] }, "items[0].(a field the schema does not name)[0]"],
    ["deeper still", { ...SCRAPED, items: [{ a: { b: [[{ c: 1 }, {}]] } }] }, "[0][1]"],
  ])("stops the step on a list entry without a field %s", async (_where, answer, at) => {
    const res = await step({ open_output_schema: SCRAPE }, answer);
    expect(res).toMatchObject({ status: 422, body: { message: expect.stringContaining(`${at} is an entry without any field.`) } });
  });

  it("hands on no field that a closed object does not declare, on any level, and keeps those of an open one", async () => {
    const answer = {
      ...SCRAPED,
      note: "extra",
      items: [{ name: "Acme", anything: { goes: true } }],
      failures: [{ url: "u", error: "e", retry: true }],
    };
    expect(await step({ open_output_schema: SCRAPE }, answer)).toEqual({
      status: 200,
      body: { ...SCRAPED, items: answer.items, failures: [{ url: "u", error: "e" }] },
    });
    // Not in silence: the log names the levels, and no word of the answer.
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[llm-bridge] left out fields no output declares, in "failures[0], the answer"');
  });

  // One list for both sides: the loader's suite proves which step it sends open (test_bridge_output_schema.py).
  it.each(CASES.filter(({ row }) => row))("removes an unnamed field exactly where the level is closed: $what", async ({ sent, row, other }) => {
    const extra = (sent as { additionalProperties?: { type?: string } }).additionalProperties;
    const entry = { ...row, other: extra?.type === "string" ? "x" : [{ id: "2" }] };
    const res = await step({ open_output_schema: root({ rows: LIST(sent as object), extra: OPEN }) }, { rows: [entry], extra: {} });
    expect(res).toEqual({ status: 200, body: { rows: [other === "kept" ? entry : row], extra: {} } });
    expect(asked().system).toContain(JSON.stringify(sent));
  });

  // red-first-pin: leaves the request as before when the schema is not plain
  it("leaves the request as before when the schema is not plain", async () => {
    const cases = CASES.filter(({ what }) => what.startsWith("not plain: "));
    expect(cases.length).toBeGreaterThan(20);
    for (const { declared, what } of cases) {
      vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mockClear();
      // The bridge reads one spelling only: the loader sends no `json_schema`.
      const res = await step({ open_output_schema: root({ rows: LIST(declared as object) }) }, { rows: [{}] });
      expect(res, what).toEqual({ status: 200, body: { rows: [{}] } });
      expect(asked(), what).toMatchObject({ system: "You do the work." });
    }
  });

  // Turning it into text would end the call stack; a 500 is tried three times by the runtime.
  it.each([
    ["a little too deep", 101],
    ["deeper than the call stack", 200_000],
  ])("stops the step on an answer nested %s, and does not fail itself", async (_how, depth) => {
    const answer = `{"items":[{"a":${"[".repeat(depth)}${"]".repeat(depth)}}],"sourceUrls":[],"extractionNotes":"","failures":[]}`;
    const res = await step({ open_output_schema: SCRAPE }, answer);
    expect(res).toMatchObject({
      status: 422,
      body: { code: "STEP_OUTPUT_MISMATCH", message: "The step stopped: its answer is nested deeper than 100 levels." },
    });
  });

  // They run on a model's text: each of these would hold the server for minutes.
  // red-first-pin: judges no pattern and no format
  it("judges no pattern and no format", async () => {
    const long = `${"a".repeat(60)}!`;
    const schema = root({ text: { ...TEXT, pattern: "^(a+)+$" }, link: { ...TEXT, format: "url" }, extra: OPEN });
    const answer = { text: long, link: `http://${long}`, extra: {} };
    expect(await step({ open_output_schema: schema }, answer)).toEqual({ status: 200, body: answer });
  });

  // red-first-pin: lets an empty list and every fitting value pass
  it("lets an empty list and every fitting value pass", async () => {
    const schema = root({ rows: LIST(OPEN), kind: { ...TEXT, enum: ["a"] }, note: { type: ["string", "null"] }, one: { type: "integer" }, any: LIST(), extra: OPEN });
    const answer = { rows: [], kind: "a", note: null, one: 1, any: [1, "x"], extra: {} };
    expect(await step({ open_output_schema: schema }, answer)).toEqual({ status: 200, body: answer });
  });

  it("still ends a step that answered a failure as one, also in a code fence", async () => {
    const answer = "```json\n" + JSON.stringify({ error: { code: "read-failed", message: "m" } }) + "\n```";
    const res = await step({ open_output_schema: SCRAPE }, answer);
    expect(res).toMatchObject({ status: 422, body: { code: "STEP_DECLARED_FAILURE", stepErrorCode: "read-failed" } });
  });
});

describe("a failure of the bridge after the model answered", () => {
  it.each([
    ["an open output", { open_output_schema: SCRAPE }],
    ["fully declared outputs", { output_schema: root({ items: LIST(OPEN) }) }],
    ["no declared output", {}],
  ])("is final, so the runtime does not run the step's tools again: %s", async (_what, body) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A selection without its list makes the log line after the answer throw.
    vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mockResolvedValueOnce({
      text: JSON.stringify(SCRAPED), status: "completed", skillSelection: {},
    } as never);
    const res = await step(body, SCRAPED);
    expect(res).toEqual({
      status: 422,
      body: {
        error: "The step's answer could not be handed on",
        code: "STEP_OUTPUT_MISMATCH",
        message: "The step stopped: its answer could not be handed on.",
      },
    });
  });

  // red-first-pin: a failure before the answer stays a 500, which the runtime tries again
  it("a failure before the answer stays a 500, which the runtime tries again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mockRejectedValueOnce(new Error("connection reset"));
    expect((await step({ open_output_schema: SCRAPE }, SCRAPED)).status).toBe(500);
  });
});

describe("a step whose outputs are fully declared", () => {
  const schema = root({ title: TEXT });

  it("keeps empty text without a schema and prose for output", async () => {
    expect(await step({}, "")).toEqual({ status: 200, body: { output: "" } });
    expect(await step({ output_schema: root({ output: TEXT }) }, "done")).toEqual({ status: 200, body: { output: "done" } });
  });

  it("reports a declared failure before a missing output", async () => {
    expect(await step({ output_schema: schema }, { error: { code: "failed" } })).toMatchObject({
      status: 422, body: { code: "STEP_DECLARED_FAILURE", stepErrorCode: "failed" },
    });
  });

  it.each([["other fields", { other: "SECRET" }], ["a list", ["SECRET"]], ["prose", "SECRET words"]])(
    "stops on an answer that holds none of its outputs: %s", async (_kind, answer) => {
      const message = "The step stopped: its answer holds none of the declared outputs title, note.";
      expect(await step({ output_schema: root({ title: TEXT, note: TEXT }) }, answer)).toEqual({
        status: 422,
        body: { error: "The step's answer does not hold its declared outputs", code: "STEP_OUTPUT_MISMATCH", message },
      });
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(`[llm-bridge] ${message} (agent="worker") (422 STEP_OUTPUT_MISMATCH)`);
    });

  it.each([
    ["one output that is no text", { output: { type: "integer" } }, "output"],
    ["a text output beside another one", { output: TEXT, title: TEXT }, "output, title"],
  ])("stops on plain text for a step with %s", async (_what, properties, names) => {
    const res = await step({ output_schema: root(properties) }, "SECRET words");
    expect(res).toMatchObject({
      status: 422,
      body: { code: "STEP_OUTPUT_MISMATCH", message: `The step stopped: its answer holds none of the declared outputs ${names}.` },
    });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("goes on when the answer leaves out one of its outputs", async () => {
    const body = { output_schema: root({ title: TEXT, proposal: TEXT }) };
    expect(await step(body, { title: "T" })).toEqual({ status: 200, body: { title: "T" } });
  });

  it("keeps the answer and skill selection without checking nested fields", async () => {
    const skillSelection = { droppedSkillIds: ["a"], selectionReason: "limit" };
    vi.mocked(runResolvedSkillAwareDeterministicLlmTask).mockResolvedValueOnce({
      text: '{"record":{}}', status: "completed", skillSelection,
    } as never);
    expect(await step({ output_schema: root({ record: schema }) }, "")).toEqual({
      status: 200, body: { record: {}, skillSelection },
    });
  });

  // red-first-pin: is asked exactly as before, with its schema enforced
  it("is asked exactly as before, with its schema enforced", async () => {
    expect(await step({ output_schema: schema }, { title: "T" })).toEqual({ status: 200, body: { title: "T" } });
    const call = asked();
    expect(call.outputSchema).toEqual(schema);
    expect(call.system).toBe("You do the work.");
    expect(call).not.toHaveProperty("executionAvailability");
  });

  // red-first-pin: keeps the schema its author wrote when an open one stands beside it
  it("keeps the schema its author wrote when an open one stands beside it", async () => {
    await step({ output_schema: schema, open_output_schema: SCRAPE }, { title: "T" });
    expect(asked()).toMatchObject({ outputSchema: schema, system: "You do the work." });
  });
});
