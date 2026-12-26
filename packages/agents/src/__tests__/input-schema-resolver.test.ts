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

  it.each([
    [{ type: "integer" }, 1.5, false],
    [{ type: "number" }, "42", false],
    [{ type: "boolean" }, 0, false],
    [{ type: "array" }, "no", false],
    [{ type: "array", items: { const: 2 } }, [3], false],
    [{ type: "string" }, false, false],
    [{ type: ["number", "string"] }, "42", true],
    [{ type: ["number", "string"] }, true, false],
    [{}, false, true],
    [{ const: { a: 1, b: 2 } }, { b: 2, a: 1 }, true],
    [{ enum: ["mist"] }, "rain", false],
    [{ type: "object" }, "mist", false],
  ] as const)("checks %j at both levels with %j", async (field, value, valid) => {
    const properties = { topic: field, detail: { type: "object", properties: { topic: field } } };
    const result = await checkRunInputs({ type: "object", properties, required: [] },
      { topic: value, detail: { topic: value } }, {}, "stated");
    expect(result.wrong.map(item => item.name)).toEqual(valid ? [] : ["topic", "detail"]);
    if (!valid) expect(result.wrong[1].reason).toContain("detail.topic");
  });

  it.each([
    [true, {}, {}, true],
    [true, {}, { topic: " " }, true],
    [true, { default: "rain" }, {}, true],
    [true, { default: "rain" }, { topic: " " }, false],
    [false, { type: "object" }, { topic: " " }, false],
    [false, { enum: ["rain"] }, { topic: null }, false],
    [false, { const: "rain" }, { topic: undefined }, false],
    [true, { "x-hidden": true, default: "rain" }, {}, false],
  ] as const)("handles required=%s, field %j and answers %j", async (required, topic, values, missing) => {
    const result = await checkRunInputs({
      type: "object", properties: { topic }, required: required ? ["topic"] : [],
    }, values, {}, "stated");
    expect(result.wrong).toEqual([]);
    expect(result.cannotStart).toBeUndefined();
    expect(result.missing).toEqual(missing ? ["topic"] : []);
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

  it("accepts a form number as text and ignores obsolete keys in the worker", async () => {
    const result = await checkRunInputs({
      type: "object", properties: { count: { type: "number", enum: [3] } }, required: ["count"],
    }, { count: "3", old: true }, {}, "worker");
    expect(result.wrong).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.cannotStart).toBeUndefined();
  });

  it("propagates unexpected errors even with the same message prefix", async () => {
    existsSyncMock.existsSync.mockImplementationOnce(() => { throw new Error("Run cannot start: unexpected"); });
    await expect(checkRunInputs({ type: "object", properties: {}, required: [] }, {},
      { packageName: "@example/frost" }, "stated")).rejects.toThrow("unexpected");
  });
});
