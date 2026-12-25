/**
 * A model step may declare an output as an object, or a list of objects, without
 * naming the fields (cinatra#7092). A provider's structured-output surface can
 * only close such a level, and then permits nothing but `{}` there: the step
 * came back empty and the run reported success.
 *
 * The flow loader sends the schema of such a step as `open_output_schema`
 * (docker/wayflow/tests/test_bridge_output_schema.py). Here the route's side is
 * proven: no provider is asked to enforce it, the outputs are described in the
 * system text, and an answer that does not hold them stops the step by name.
 *
 * The model is stood in for at the executor seam. What the provider's connector
 * is handed further down is proven in execution-switched-off.test.ts.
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
import OPEN_LEVELS from "../../../../../docker/wayflow/tests/fixtures/open_object_levels.json";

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
    filled: { seedUrls: [], outputSchema: { type: "object", properties: { name: TEXT } }, plan: "p" },
    bad: { seedUrls: [], outputSchema: "name", plan: "p" },
    says: "outputSchema is of type string, not object",
  },
  {
    of: "list curator, member rows",
    filled: { candidateMembers: [{ name: "Ada" }, { name: "Bo" }], dispatchedRuns: [{ runId: "r", agent: "a", status: "done" }], failures: [] },
    bad: { candidateMembers: [{ name: "Ada" }, {}], dispatchedRuns: [], failures: [] },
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
  return { ...answers, output: found.output, schema: found.schema as Record<string, unknown> };
});
const SCRAPE = FIVE[3]!.schema;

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

  it.each(FIVE)("stops the step by the output's name on an answer that does not hold it: $of", async ({ schema, bad, output, says }) => {
    expect(await step({ open_output_schema: schema }, bad)).toEqual({
      status: 422,
      body: {
        error: "The step's answer does not hold its declared outputs",
        code: "STEP_OUTPUT_MISMATCH",
        message: `The step stopped: its answer does not fit the declared output "${output}": ${says}.`,
      },
    });
    asked(); // the model is not asked a second time
  });

  it.each(["openai", "anthropic", "gemini"])("asks no provider a step can pin to enforce the schema: %s", async (preferredProvider) => {
    const res = await step({ open_output_schema: SCRAPE, cinatra_llm: { preferredProvider } }, SCRAPED);
    expect(res.status).toBe(200);
    const call = asked();
    expect(call).toMatchObject({ preferredProvider, outputSchema: undefined });
    expect(call.system).toContain(JSON.stringify(SCRAPE));
  });

  it.each([
    ["in a code fence", "```json\n" + JSON.stringify(SCRAPED, null, 2) + "\n```"],
    ["after a sentence", `Here is the result: ${JSON.stringify(SCRAPED)}`],
  ])("reads an answer that stands %s", async (_where, answer) => {
    expect(await step({ open_output_schema: SCRAPE }, answer)).toEqual({ status: 200, body: SCRAPED });
  });

  it.each([
    ["prose", "SECRET words of the page"],
    ["nothing", ""],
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
    ["a member of a list entry", FAILURE, { url: "u" }, "rows[0].error is missing"],
    ["an integer", { type: "integer" }, 1.5, "rows[0] is of type number, not integer"],
    ["a nullable type", { type: ["string", "null"] }, 3, "rows[0] is of type number, not string or null"],
    ["an enum", { type: "string", enum: ["a", "b"] }, "SECRET", "rows[0] is not one of its declared values"],
    ["a branch", { anyOf: [{ type: "string" }, { type: "null" }] }, 3, "rows[0] fits none of its declared shapes"],
    ["exactly one branch", { oneOf: [{ type: "number" }, { type: "integer" }] }, 3, "rows[0] does not fit exactly one of its declared shapes"],
    ["a range", { type: "integer", minimum: 1 }, 0, "rows[0] does not hold the declared minimum"],
    ["a reference", { $ref: "#/$defs/failure" }, { url: "u" }, "rows[0].error is missing"],
    ["an inherited name", root({ constructor: TEXT }), {}, "rows[0].constructor is missing"],
    ["the type of unnamed fields", { type: "object", additionalProperties: TEXT }, { SECRET: 1 }, "rows[0].(a field the schema does not name) is of type number, not string"],
  ])("holds %s of a declared level", async (_what, items, entry, says) => {
    const schema = { ...root({ rows: LIST(items), extra: OPEN }), $defs: { failure: FAILURE } };
    const res = await step({ open_output_schema: schema }, { rows: [entry], extra: {} });
    expect(res).toMatchObject({ status: 422, body: { message: expect.stringContaining(`output "rows": ${says}.`) } });
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("SECRET");
  });

  // red-first-pin: accepts an object of a declared list of values whatever the order of its fields
  it("accepts an object of a declared list of values whatever the order of its fields", async () => {
    const schema = root({ one: { enum: [{ a: 1, b: 2 }] }, two: { const: { c: 1, d: [2] } }, extra: OPEN });
    const res = await step({ open_output_schema: schema }, '{"one":{"b":2,"a":1},"two":{"d":[2],"c":1},"extra":{}}');
    expect(res).toEqual({ status: 200, body: { one: { a: 1, b: 2 }, two: { c: 1, d: [2] }, extra: {} } });
  });

  it.each([
    ["below a field nobody declared", { ...SCRAPED, items: [{ contacts: [{}] }] }, "items[0].(a field the schema does not name)[0]"],
    ["deeper still", { ...SCRAPED, items: [{ a: { b: [[{ c: 1 }, {}]] } }] }, "[0][1]"],
  ])("stops the step on a list entry without a field %s", async (_where, answer, at) => {
    const res = await step({ open_output_schema: SCRAPE }, answer);
    expect(res).toMatchObject({ status: 422, body: { message: expect.stringContaining(`${at} is an entry without any field.`) } });
  });

  // red-first-pin: lets an object without fields pass where it is no list entry
  it("lets an object without fields pass where it is no list entry", async () => {
    const answer = { ...SCRAPED, items: [{ name: "Acme", address: {} }] };
    expect(await step({ open_output_schema: SCRAPE }, answer)).toEqual({ status: 200, body: answer });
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
  });

  it("still stops a closed object that misses a field once the undeclared one is gone", async () => {
    const res = await step({ open_output_schema: SCRAPE }, { ...SCRAPED, failures: [{ url: "u", err: "e" }] });
    expect(res).toMatchObject({ status: 422, body: { message: expect.stringContaining("failures[0].error is missing") } });
  });

  it.each(["anyOf", "oneOf", "allOf", "$ref"])("removes an undeclared field behind %s and keeps every field a branch names", async (keyword) => {
    const both = root({ url: TEXT, error: TEXT });
    const items = { anyOf: { anyOf: [root({ url: TEXT }), both] }, oneOf: { oneOf: [root({ id: TEXT }), both] }, allOf: { allOf: [both] }, $ref: { $ref: "#/$defs/both" } }[keyword]!;
    const schema = { ...root({ rows: LIST(items), extra: OPEN }), $defs: { both } };
    const res = await step({ open_output_schema: schema }, { rows: [{ url: "u", error: "e", more: 1 }], extra: {} });
    expect(res).toEqual({ status: 200, body: { rows: [{ url: "u", error: "e" }], extra: {} } });
  });

  // Lost in silence is worse than a refusal: whichever branch were chosen, a named field would go.
  it.each([
    ["a long note against two short fields", { anyOf: [root({ a: TEXT, b: TEXT }), root({ note: TEXT })] }, { a: "1", b: "2", note: "long ".repeat(40) }],
    ["a tie", { anyOf: [root({ a: TEXT }), root({ b: TEXT })] }, { a: "1", b: "2" }],
    ["a tie, the branches the other way round", { oneOf: [root({ b: TEXT }), root({ a: TEXT })] }, { a: "1", b: "2" }],
    ["a tie one level down", { anyOf: [root({ in: root({ a: TEXT }) }), root({ in: root({ b: TEXT }) })] }, { in: { a: "1", b: "2" } }],
    ["two closed schemas at once", { allOf: [{ ...root({ a: TEXT }), required: [] }, { ...root({ b: TEXT }), required: [] }] }, { a: "1", b: "2" }],
    ["a closed level beside a branch", { ...root({ a: TEXT }), anyOf: [{ properties: { b: TEXT } }] }, { a: "1", b: "2" }],
  ])("never takes a field away that some branch names: %s", async (_what, items, row) => {
    const res = await step({ open_output_schema: root({ rows: LIST(items), extra: OPEN }) }, { rows: [row], extra: {} });
    expect(res).toMatchObject({ status: 422, body: { code: "STEP_OUTPUT_MISMATCH", message: expect.stringContaining('output "rows": rows[0]') } });
  });

  it("removes a field no branch names, also below a branch and beside null", async () => {
    const items = { anyOf: [{ type: "null" }, { enum: ["none"] }, root({ kind: { const: "x" }, in: root({ a: TEXT }) }), root({ kind: { const: "y" }, in: root({ b: TEXT }) })] };
    const rows = [null, "none", { kind: "x", in: { a: "1", more: 1 }, more: 2 }, { kind: "y", in: { b: "1", more: 1 } }];
    expect(await step({ open_output_schema: root({ rows: LIST(items), extra: OPEN }) }, { rows, extra: {} })).toEqual({
      status: 200,
      body: { rows: [null, "none", { kind: "x", in: { a: "1" } }, { kind: "y", in: { b: "1" } }], extra: {} },
    });
  });

  // One list for both sides: the loader's suite proves which level it sends open (test_bridge_output_schema.py).
  it.each(OPEN_LEVELS)("removes an unnamed field exactly where the level is closed: $what", async ({ sent, row, other, keepsOther }) => {
    const schema = root({ rows: LIST(sent), extra: OPEN });
    const res = await step({ open_output_schema: schema }, { rows: [{ ...row, other }], extra: {} });
    expect(res).toEqual({ status: 200, body: { rows: [keepsOther ? { ...row, other } : row], extra: {} } });
    expect(asked().system).toContain(JSON.stringify(sent));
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
  // red-first-pin: judges no pattern and no format, also not where dropping it would refuse the answer
  it("judges no pattern and no format, also not where dropping it would refuse the answer", async () => {
    const slow = { type: "string", pattern: "^(a+)+$" };
    const schema = root({
      text: slow,
      either: { oneOf: [slow, { type: "string", pattern: "^b" }] },
      never: { not: slow },
      link: { type: "string", format: "url" },
      named: { type: "object", patternProperties: { "^(x+)+$": TEXT }, additionalProperties: false },
      extra: OPEN,
    });
    const long = `${"a".repeat(60)}!`;
    const answer = { text: long, either: long, never: long, link: `http://${long}`, named: { [`${"x".repeat(60)}!`]: "v" }, extra: {} };
    expect(await step({ open_output_schema: schema }, answer)).toEqual({ status: 200, body: answer });
  });

  it("stops the step on a schema that cannot be judged", async () => {
    const schema = root({ rows: LIST({ $ref: "#/$defs/none" }), extra: OPEN });
    const res = await step({ open_output_schema: schema }, { rows: [{ SECRET: 1 }], extra: {} });
    expect(res).toMatchObject({ status: 422, body: { message: "The step stopped: its declared outputs cannot be checked." } });
  });

  // red-first-pin: lets an empty list and every fitting value pass
  it("lets an empty list and every fitting value pass", async () => {
    const schema = root({ rows: LIST(OPEN), kind: { enum: ["a"] }, note: { anyOf: [TEXT, { type: "null" }] }, any: LIST() });
    const answer = { rows: [], kind: "a", note: null, any: [1, "x"] };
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
