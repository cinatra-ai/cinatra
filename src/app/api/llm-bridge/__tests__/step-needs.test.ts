// cinatra#6978: the tools a step carries decide which provider can run it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  mcp: { openai: true, anthropic: true, gemini: false } as Record<string, boolean>,
  search: {} as Record<string, boolean | undefined>,
  defaultProvider: "gemini",
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  LLM_PROVIDERS: ["openai", "anthropic", "gemini"],
  ALLOWED_MODEL_IDS: { openai: [], anthropic: [], gemini: [] },
  canProviderSatisfyCapability: (p: string, c: string) =>
    c === "native_mcp" ? h.mcp[p] : c === "media_input" ? p !== "anthropic" : true,
  describeCapabilityRequirement: (c: string) => `needs ${c}`,
  providerWebSearchStatement: (p: string) => h.search[p],
}));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: vi.fn(async () => ({ provider: h.defaultProvider, model: "m" })),
}));

import { resolveStepDispatch, type StepNeedsInput } from "../_step-needs";
import { LlmProviderCapabilitiesSchema } from "../../../../../packages/sdk-extensions/src/llm-provider-contract";

let connected: string[];
const available = async (p: string) => connected.includes(p);
const run = (step: Partial<StepNeedsInput>) =>
  resolveStepDispatch(
    { cinatraLlm: undefined, toolboxIds: undefined, hasMedia: false, runId: "run-1", ...step },
    available,
  );

beforeEach(() => {
  h.defaultProvider = "gemini";
  h.search = {};
  connected = ["openai", "anthropic", "gemini"];
});
afterEach(() => vi.restoreAllMocks());

describe("tools the step names are required", () => {
  it("moves a step with MCP tools off a default provider without native MCP", async () => {
    expect(await run({ toolboxIds: ["cinatra-mcp"] })).toMatchObject({
      kind: "dispatch",
      effectiveProvider: "openai",
      preferredModel: undefined,
    });
  });

  it("answers CAPABILITY_UNSATISFIABLE when no connected provider can", async () => {
    connected = ["gemini"];
    expect(await run({ toolboxIds: ["cinatra-mcp"] })).toMatchObject({
      kind: "error",
      status: 503,
      body: { code: "CAPABILITY_UNSATISFIABLE", capability: "native_mcp" },
    });
  });

  it("stays on a default provider that can carry them", async () => {
    h.defaultProvider = "anthropic";
    expect(await run({ toolboxIds: ["cinatra-mcp"] })).toMatchObject({ kind: "passthrough" });
  });

  it("leaves a step that names an empty list on the default", async () => {
    expect(await run({ toolboxIds: [] })).toMatchObject({ kind: "passthrough" });
  });

  it("keeps the error for a declared preferred provider that cannot carry them", async () => {
    expect(
      await run({ cinatraLlm: { preferredProvider: "gemini" }, toolboxIds: ["cinatra-mcp"] }),
    ).toMatchObject({ kind: "error", body: { capability: "native_mcp" } });
  });
});

describe("web search", () => {
  it("treats a provider that states nothing as before", async () => {
    expect(await run({ toolboxIds: ["web_search"] })).toMatchObject({ kind: "passthrough" });
  });

  it("excludes only a provider that states false, and prefers one that states true", async () => {
    h.search = { gemini: false, anthropic: true };
    expect(await run({ toolboxIds: ["web_search"] })).toMatchObject({ effectiveProvider: "anthropic" });
  });

  it("stays on a default that states nothing although another states true", async () => {
    h.defaultProvider = "openai";
    h.search = { anthropic: true };
    expect(await run({ toolboxIds: ["web_search"] })).toMatchObject({ kind: "passthrough" });
  });

  it("answers the error when every connected provider states false", async () => {
    h.search = { gemini: false, openai: false, anthropic: false };
    expect(await run({ toolboxIds: ["web_search"] })).toMatchObject({
      kind: "error",
      body: { capability: "web_search" },
    });
  });

  it("is an optional boolean of the provider declaration", () => {
    const base = { function_tools: true, media_input: false, native_mcp: { status: "native" } };
    expect(LlmProviderCapabilitiesSchema.safeParse(base).success).toBe(true);
    expect(LlmProviderCapabilitiesSchema.safeParse({ ...base, web_search: false }).success).toBe(true);
    expect(LlmProviderCapabilitiesSchema.safeParse({ ...base, web_search: "no" }).success).toBe(false);
  });
});

describe("Cinatra's tools by default never move a step", () => {
  it("stays on the person's default and logs one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await run({})).toEqual({ kind: "passthrough", requestedProvider: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].slice(1)).toEqual(["run-1", "gemini"]);
  });

  it("logs nothing when the default provider can use them", async () => {
    h.defaultProvider = "openai";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await run({})).toMatchObject({ kind: "passthrough" });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("capability-only routing", () => {
  const media = { capabilityRequired: "media_input" as const };

  it("asks the instance's default provider first", async () => {
    expect(await run({ cinatraLlm: media, hasMedia: true })).toMatchObject({
      effectiveProvider: "gemini",
    });
  });

  it("then asks the others in the present order", async () => {
    h.defaultProvider = "anthropic";
    expect(await run({ cinatraLlm: media, hasMedia: true })).toMatchObject({
      effectiveProvider: "openai",
    });
  });
});
