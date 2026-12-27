// DRIFT GUARD — the `@cinatra-ai/sdk-extensions/llm-provider-contract` LEAF is
// the EXACT public mirror of the host `cinatra.llmProvider` declaration model in
// `packages/agents/src/llm-provider-policy.ts` (cinatra#1712, epic #1711 S1
// AC1).
//
// The leaf is a true LEAF: it re-declares the schema/vocabulary rather than
// importing this host module (importing `@cinatra-ai/agents` from
// `@cinatra-ai/sdk-extensions` would invert the orchestration → agents
// layering). `@cinatra-ai/agents` is the ONE package that may import BOTH, so
// this is where the two are proven byte-for-byte equivalent: same ABI version,
// same provider id pattern and vocabularies, IDENTICAL accept/reject verdict on a battery of
// inputs, and the declarations the provider connectors ship (the generated map)
// parse cleanly under the leaf.
// A change to either side that breaks the mirror turns this red — the leaf and
// the host model can never silently drift.
import { describe, it, expect } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION as HOST_ABI,
  LLM_PROVIDER_ID_PATTERN as HOST_PATTERN,
  LLM_PROVIDERS as HOST_PROVIDERS,
  LLM_CAPABILITIES as HOST_CAPS,
  NATIVE_MCP_STATUSES as HOST_STATUSES,
  MCP_APPROVAL_MODES as HOST_APPROVALS,
  LLM_SKILL_DELIVERY_TRANSPORTS as HOST_TRANSPORTS,
  LlmProviderDeclarationSchema as HostSchema,
  declarationSatisfiesCapability as hostSatisfies,
} from "../llm-provider-policy";
import { generatedLlmProviderDeclarationEntries } from "./helpers/activated-llm-provider-declarations";
import {
  LLM_PROVIDER_ABI_VERSION as LEAF_ABI,
  LLM_PROVIDER_ID_PATTERN as LEAF_PATTERN,
  LLM_PROVIDERS as LEAF_PROVIDERS,
  LLM_CAPABILITIES as LEAF_CAPS,
  NATIVE_MCP_STATUSES as LEAF_STATUSES,
  MCP_APPROVAL_MODES as LEAF_APPROVALS,
  LLM_SKILL_DELIVERY_TRANSPORTS as LEAF_TRANSPORTS,
  LlmProviderDeclarationSchema as LeafSchema,
  parseLlmProvider,
  declarationSatisfiesCapability as leafSatisfies,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";

describe("cinatra.llmProvider leaf ↔ host model — vocabulary parity", () => {
  it("the ABI version literal is identical", () => {
    expect(LEAF_ABI).toBe(HOST_ABI);
  });
  it("the provider / capability / native_mcp-status / approval vocabularies are identical", () => {
    expect(LEAF_PATTERN).toBe(HOST_PATTERN);
    expect([...LEAF_PROVIDERS]).toEqual([...HOST_PROVIDERS]);
    expect([...LEAF_CAPS]).toEqual([...HOST_CAPS]);
    expect([...LEAF_STATUSES]).toEqual([...HOST_STATUSES]);
    expect([...LEAF_APPROVALS]).toEqual([...HOST_APPROVALS]);
  });
  // Before the lists exist this test fails on the missing list:
  // red-first-expect: LLM_SKILL_DELIVERY_TRANSPORTS is not iterable
  it("the skill delivery transport names are identical (cinatra#5112)", () => {
    expect([...LEAF_TRANSPORTS]).toEqual([...HOST_TRANSPORTS]);
  });
});

// A current-version block with made-up model ids and an optional skill delivery
// transport (cinatra#5112); `transport` undefined leaves the key out.
const withTransport = (transport: unknown): Record<string, unknown> => ({
  abiVersion: 2,
  provider: HOST_PROVIDERS[0],
  capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
  models: { default: "made-up-model", allowed: ["made-up-model"] },
  defaultCapable: true,
  wizardEligible: false,
  ...(transport === undefined ? {} : { skillDeliveryTransport: transport }),
});

// A battery spanning valid catalogs + every rejection axis (bad abiVersion,
// malformed provider id, unknown status/approval, non-boolean caps, missing key, empty
// arrays, default∉allowed, extraneous keys at each strict level, garbage). The
// two schemas MUST agree on EVERY one — the mirror's core guarantee.
// cinatra#5115: core keeps no hand-written copy; the connectors' declarations
// come from the generated map.
const CONNECTOR_DECLARATIONS = (await generatedLlmProviderDeclarationEntries()).map((e) => e.declaration);

const madeUp = { ...withTransport(undefined), provider: "made-up-provider" };
const malformed = { ...madeUp, provider: "made_up" };

const BATTERY: unknown[] = [
  madeUp,
  malformed,
  ...CONNECTOR_DECLARATIONS,
  withTransport(undefined),
  withTransport("hosted_shell"),
  withTransport("system_prompt_inline"),
  withTransport("provider_container"),
  withTransport("made_up_transport"),
  withTransport(7),
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", transports: ["http"], approval: "approval_required" } }, models: { default: "a", allowed: ["a", "b"] } },
  { abiVersion: 2, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "made-up-provider", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "maybe" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", approval: "sometimes" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: "yes", media_input: false, native_mcp: { status: "native" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, native_mcp: { status: "native" } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native" } }, models: { default: "a", allowed: [] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", transports: [] } }, models: { default: "a", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native" } }, models: { default: "z", allowed: ["a"] } },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native" } }, models: { default: "a", allowed: ["a"] }, extra: true },
  { abiVersion: 1, provider: "openai", capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", extra: 1 } }, models: { default: "a", allowed: ["a"] } },
  null,
  undefined,
  42,
  "str",
  [],
  {},
];

describe("cinatra.llmProvider leaf ↔ host model — accept/reject parity", () => {
  it("both schemas accept a made-up provider and refuse a malformed id", () => {
    for (const schema of [LeafSchema, HostSchema]) {
      expect(schema.safeParse(madeUp).success).toBe(true);
      expect(schema.safeParse(malformed).success).toBe(false);
    }
  });

  it.each(BATTERY.map((input, i) => [i, input]))("input #%i: host and leaf agree on accept/reject", (_i, input) => {
    const hostOk = HostSchema.safeParse(input).success;
    const leafOk = parseLlmProvider(input).ok;
    expect(leafOk).toBe(hostOk);
  });

  it("the LeafSchema and HostSchema are usable interchangeably (both accept every build-known declaration)", () => {
    for (const d of CONNECTOR_DECLARATIONS) {
      expect(LeafSchema.safeParse(d).success).toBe(true);
      expect(HostSchema.safeParse(d).success).toBe(true);
    }
  });
});

describe("cinatra.llmProvider leaf ↔ host model — no host copy of the declarations", () => {
  it("the host model keeps no hand-written copy of the connectors' declarations (cinatra#5115)", async () => {
    const host = (await import("../llm-provider-policy")) as Record<string, unknown>;
    expect(Object.keys(host)).not.toContain("BUILD_KNOWN_LLM_PROVIDER_DECLARATIONS");
  });
});

describe("cinatra.llmProvider leaf ↔ host model — capability-resolution parity", () => {
  it("declarationSatisfiesCapability agrees for every build-known provider × capability", () => {
    for (const d of CONNECTOR_DECLARATIONS) {
      const parsed = parseLlmProvider(d);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      for (const cap of HOST_CAPS) {
        expect(leafSatisfies(parsed.declaration, cap)).toBe(hostSatisfies(d, cap));
      }
    }
  });
});
