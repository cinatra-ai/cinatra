/**
 * input-schema-resolver tests.
 *
 * Covers: DB-wins-when-populated, OAS-fallback-when-empty, third-party
 * scope rejection, memoization, malformed-input fail-soft.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

const agentInstallDirMock = vi.hoisted(() => ({
  resolveAgentRuntimeMountDir: vi.fn(),
  resolveDevExtensionSourceRoot: vi.fn(),
}));
vi.mock("../agent-runtime-mount", () => agentInstallDirMock);

const fsMock = vi.hoisted(() => ({
  readFile: vi.fn(),
}));
vi.mock("node:fs/promises", () => fsMock);

const existsSyncMock = vi.hoisted(() => ({
  existsSync: vi.fn(),
}));
vi.mock("node:fs", () => existsSyncMock);

import {
  checkRunInputs,
  resolveTemplateInputSchema,
  __resetInputSchemaResolverCache,
  __testOnly,
} from "../input-schema-resolver";

const SAMPLE_OAS = {
  component_type: "Flow",
  start_node: { $component_ref: "start" },
  $referenced_components: {
    start: {
      component_type: "StartNode",
      inputs: [
        { title: "url", type: "string", format: "uri" },
        { title: "agent_run_id", type: "string", default: "" },
      ],
      metadata: {
        cinatra: { required: ["url"], hidden: ["agent_run_id"] },
      },
    },
  },
};

beforeEach(() => {
  __resetInputSchemaResolverCache();
  // Reset call history so each test sees a clean fsMock.readFile invocation
  // count (the "not called" assertions otherwise pick up prior tests' calls).
  fsMock.readFile.mockReset();
  existsSyncMock.existsSync.mockReset();
  agentInstallDirMock.resolveAgentRuntimeMountDir.mockReset();
  agentInstallDirMock.resolveAgentRuntimeMountDir.mockReturnValue("/repo/agents");
  existsSyncMock.existsSync.mockReturnValue(true);
  fsMock.readFile.mockResolvedValue(JSON.stringify(SAMPLE_OAS));
});

describe("resolveTemplateInputSchema", () => {
  it("returns the DB inputSchema when non-empty", async () => {
    const result = await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {
        type: "object",
        required: ["X"],
        properties: { X: { type: "string" } },
      },
    });
    expect(result.required).toEqual(["X"]);
    expect(fsMock.readFile).not.toHaveBeenCalled();
  });

  it("falls back to disk OAS when DB schema is empty {}", async () => {
    const result = await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {},
    });
    expect(result.required).toEqual(["url"]);
    expect(result.properties.url).toEqual({ type: "string", format: "uri" });
    expect(result.hidden).toEqual(["agent_run_id"]);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it("falls back when DB schema has empty required AND empty properties", async () => {
    const result = await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: { type: "object", required: [], properties: {} },
    });
    expect(result.required).toEqual(["url"]);
  });

  it("falls back to disk OAS for an operator/third-party vendor (multi-vendor, cinatra#1196)", async () => {
    // Pre-#1196 this scope was rejected before any disk read; now the shared
    // multi-vendor resolver derives `<mount>/somevendor/some-agent/cinatra/
    // oas.json` from the package's OWN vendor and derives the schema.
    const result = await resolveTemplateInputSchema({
      packageName: "@somevendor/some-agent",
      packageVersion: "1.0.0",
      inputSchema: {},
    });
    expect(result.required).toEqual(["url"]);
    expect(result.properties.url).toEqual({ type: "string", format: "uri" });
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it("still returns empty for an UNSCOPED package name (no vendor to resolve)", async () => {
    const result = await resolveTemplateInputSchema({
      packageName: "bare-name",
      packageVersion: "1.0.0",
      inputSchema: {},
    });
    expect(result.required).toEqual([]);
    expect(result.properties).toEqual({});
    expect(fsMock.readFile).not.toHaveBeenCalled();
  });

  it("memoizes by packageName@packageVersion", async () => {
    const tmpl = {
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {},
    };
    await resolveTemplateInputSchema(tmpl);
    await resolveTemplateInputSchema(tmpl);
    await resolveTemplateInputSchema(tmpl);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
  });

  it("re-reads when packageVersion changes (cache key includes version)", async () => {
    await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {},
    });
    await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.2",
      inputSchema: {},
    });
    expect(fsMock.readFile).toHaveBeenCalledTimes(2);
  });

  it("returns empty schema when OAS file is missing (fail-soft)", async () => {
    existsSyncMock.existsSync.mockReturnValue(false);
    const result = await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {},
    });
    expect(result.required).toEqual([]);
    expect(result.properties).toEqual({});
  });

  it("returns empty schema when OAS JSON is malformed (fail-soft)", async () => {
    fsMock.readFile.mockResolvedValue("not valid json");
    const result = await resolveTemplateInputSchema({
      packageName: "@cinatra-ai/email-test-delivery-agent",
      packageVersion: "0.1.1",
      inputSchema: {},
    });
    expect(result.required).toEqual([]);
  });

  it("returns empty schema when packageName is null", async () => {
    const result = await resolveTemplateInputSchema({
      packageName: null,
      packageVersion: "0.1.1",
      inputSchema: {},
    });
    expect(result.required).toEqual([]);
    expect(fsMock.readFile).not.toHaveBeenCalled();
  });
});

describe("__testOnly.inputSchemaIsEmpty", () => {
  it("returns true for null/undefined/non-object", () => {
    expect(__testOnly.inputSchemaIsEmpty(null)).toBe(true);
    expect(__testOnly.inputSchemaIsEmpty(undefined)).toBe(true);
    expect(__testOnly.inputSchemaIsEmpty("string")).toBe(true);
  });
  it("returns true for {} and { required:[], properties:{} }", () => {
    expect(__testOnly.inputSchemaIsEmpty({})).toBe(true);
    expect(__testOnly.inputSchemaIsEmpty({ required: [], properties: {} })).toBe(true);
  });
  it("returns false when required has entries", () => {
    expect(__testOnly.inputSchemaIsEmpty({ required: ["url"] })).toBe(false);
  });
  it("returns false when properties has keys", () => {
    expect(__testOnly.inputSchemaIsEmpty({ properties: { url: { type: "string" } } })).toBe(false);
  });
});

describe("checks against the current declaration", () => {
  it("keeps constraints when deriving the declaration from disk", async () => {
    const start = SAMPLE_OAS.$referenced_components.start;
    fsMock.readFile.mockResolvedValue(JSON.stringify({ ...SAMPLE_OAS, $referenced_components: {
      start: { ...start, inputs: [
        { title: "url", type: "string", json_schema: { enum: ["rain", "mist"] } },
        { title: "day", type: "boolean", const: false },
      ] },
    } }));
    const schema = await resolveTemplateInputSchema({ packageName: "@example/frost" });
    expect(schema.properties.url).toEqual({ type: "string", enum: ["rain", "mist"] });
    expect(schema.properties.day).toEqual({ type: "boolean", const: false });
  });

  const text = { type: "string" };
  const list = { type: "array", items: text };
  const choice = { ...text, enum: ["mist"] };
  const draft = { type: "object", properties: { title: text, summary: text }, required: ["title", "summary"] };
  const incomplete = { topic: { title: "Draft" } };
  const complete = { title: "Title", summary: "Summary" };

  it.each([
    [{}, text, true, undefined, "missing"],
    [{}, text, true, "mist", "missing"],
    [{}, text, false, undefined, "accepted"],
    [{}, text, false, "mist", "accepted"],
    [{ topic: "" }, text, true, undefined, "missing"],
    [{ topic: "" }, text, true, "mist", "accepted"],
    [{ topic: "" }, text, false, undefined, "accepted"],
    [{ topic: "" }, text, false, "mist", "accepted"],
    [{ topic: [] }, list, true, undefined, "missing"],
    [{ topic: [] }, list, true, ["mist"], "accepted"],
    [{ topic: [] }, list, false, undefined, "accepted"],
    [{ topic: [] }, list, false, ["mist"], "accepted"],
    [{ topic: null }, text, true, undefined, "missing"],
    [{ topic: null }, text, true, "mist", "wrong"],
    [{ topic: null }, text, false, undefined, "wrong"],
    [{ topic: null }, text, false, "mist", "wrong"],
    [{ topic: 42 }, text, true, undefined, "wrong"],
    [{ topic: 42 }, text, true, "mist", "wrong"],
    [{ topic: 42 }, text, false, undefined, "wrong"],
    [{ topic: 42 }, text, false, "mist", "wrong"],
    [{ topic: "rain" }, choice, true, undefined, "wrong"],
    [{ topic: "rain" }, choice, true, "mist", "wrong"],
    [{ topic: "rain" }, choice, false, undefined, "wrong"],
    [{ topic: "rain" }, choice, false, "mist", "wrong"],
    [incomplete, draft, true, undefined, "wrong"],
    [incomplete, draft, true, complete, "wrong"],
    [incomplete, draft, false, undefined, "wrong"],
    [incomplete, draft, false, complete, "wrong"],
  ] as const)("%j against %j required=%s default=%j is %s", async (values, field, required, fallback, answer) => {
    const topic = fallback === undefined ? field : { ...field, default: fallback };
    const result = await checkRunInputs({
      type: "object", properties: { topic }, required: required ? ["topic"] : [],
    }, structuredClone(values), {}, "stated");
    expect(result.values).toStrictEqual(values);
    expect(result.cannotStart).toBeUndefined();
    expect(result.missing).toEqual(answer === "missing" ? ["topic"] : []);
    expect(result.wrong.map(item => item.name)).toEqual(answer === "wrong" ? ["topic"] : []);
  });

  function stated(topic: Record<string, unknown>, value: unknown, required = false) {
    return checkRunInputs({ type: "object", properties: { topic }, required: required ? ["topic"] : [] },
      { topic: value }, {}, "stated");
  }

  it("names the missing summary when only the title was stated", async () => {
    expect((await stated(draft, incomplete.topic)).wrong).toEqual([
      { name: "topic", reason: 'input "topic.summary" is missing.' },
    ]);
  });

  it("refuses an empty string for a required integer with a default", async () => {
    expect((await stated({ type: "integer", default: 3 }, "", true)).wrong).toEqual([
      { name: "topic", reason: 'input "topic" expects integer but received a string.' },
    ]);
  });

  it("keeps an optional empty array over its default", async () => {
    expect(await stated({ ...list, default: ["mist"] }, [])).toEqual({ values: { topic: [] }, missing: [], wrong: [] });
  });

  it("names a disallowed nested choice once", async () => {
    const field = { properties: { sky: { ...choice, const: "mist" } } };
    expect((await stated(field, { sky: "rain" })).wrong).toEqual([
      { name: "topic", reason: 'input "topic.sky" is outside its allowed values.' },
    ]);
  });

  it("names an array item of the wrong type", async () => {
    expect((await stated(list, ["mist", 3])).wrong[0].reason).toBe('input "topic[1]" expects string but received a number.');
  });

  it("names an extra property", async () => {
    expect((await stated({ ...draft, additionalProperties: false }, { ...complete, extra: true })).wrong)
      .toEqual([{ name: "topic", reason: 'input "topic.extra" does not match its declaration.' }]);
  });

  it("refuses an invalid declaration by name", async () => {
    const properties = { topic: { type: "unknown" }, title: text };
    const result = await checkRunInputs({ type: "object", properties, required: [] },
      { topic: "rain", title: "Draft" }, {}, "stated");
    expect(result.wrong).toEqual([{ name: "topic", reason: 'input "topic" has an invalid declaration.' }]);
  });

  it("keeps every stated value and leaves defaults alone", async () => {
    const topic = { properties: { sky: { type: ["string", "null"] }, tags: list, title: { ...text, default: "Title" } } };
    const values = { topic: { sky: null, tags: [], summary: "" } };
    expect(await stated(topic, structuredClone(values.topic))).toEqual({ values, missing: [], wrong: [] });
  });

  it.each(["worker", "stated"] as const)("checks hidden inputs for %s", async source => {
    fsMock.readFile.mockResolvedValue(JSON.stringify({ ...SAMPLE_OAS, inputs: [{ title: "seed" }] }));
    const schema = { type: "object" as const, properties: { seed: { "x-hidden": true } }, required: [] };
    const template = { packageName: "@example/frost" };
    expect((await checkRunInputs(schema, {}, template, source)).cannotStart).toEqual({
      names: ["seed"], message: expect.stringContaining('declares hidden input(s) "seed"'),
    });
    expect((await checkRunInputs(schema, { seed: "rain" }, template, source)).cannotStart).toBeUndefined();
  });

  it("keeps blank answers, numbers as text and obsolete keys at run start", async () => {
    const values = { title: "", tags: [], count: "3", old: true };
    const properties = { title: text, tags: list, count: { type: "number", enum: [3] } };
    expect(await checkRunInputs({
      type: "object", properties, required: ["title", "tags", "count"],
    }, structuredClone(values), {}, "worker")).toEqual({ values, missing: ["title", "tags"], wrong: [] });
  });

  it("propagates unexpected errors even with the same message prefix", async () => {
    existsSyncMock.existsSync.mockImplementationOnce(() => { throw new Error("Run cannot start: unexpected"); });
    await expect(checkRunInputs({ type: "object", properties: {}, required: [] }, {},
      { packageName: "@example/frost" }, "stated")).rejects.toThrow("unexpected");
  });
});
