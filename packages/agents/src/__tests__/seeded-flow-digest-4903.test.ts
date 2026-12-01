/**
 * cinatra#4903 step 1 — the digest of a flow, and the row codec that stores it.
 *
 *   - digestOfFlow is canonical: a reformatted flow text and reordered object
 *     keys give the same digest; a reordered array or any changed value gives
 *     another one.
 *   - serializeTemplate writes `seeded_flow_digest` only when the writer asks
 *     for it (the bundled seed and the package install), computed from the very
 *     column values it writes; every other create writes NULL.
 *   - a row written before the column existed reads null and nothing breaks.
 *
 * The writers themselves are driven in seeded-flow-digest-writers-4903.test.ts,
 * the instance edit paths in seeded-flow-digest-edits-4903.test.ts.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/seeded-flow-digest-4903.test.ts
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({
  db: {},
  agentBuilderPool: { on: () => {}, listenerCount: () => 1, end: vi.fn() },
}));

type Codec = typeof import("../store-template-versions");
const codec = async (): Promise<Codec> => import("../store-template-versions");

// A made-up flow: nested objects, an array whose order is meaningful, scalars of each kind.
const FLOW = {
  component_type: "Flow",
  id: "made-up-flow",
  inputs: [{ title: "topic", type: "string" }],
  nodes: [{ $component_ref: "draft" }, { $component_ref: "review" }],
  metadata: { cinatra: { type: "flow", retries: 2, strict: true, note: null } },
};

describe("cinatra#4903 — digestOfFlow is canonical", () => {
  it("is a sha256 hex digest, the same for the flow value and for its text", async () => {
    const { digestOfFlow } = await codec();
    const digest = digestOfFlow(FLOW);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOfFlow(JSON.stringify(FLOW))).toBe(digest);
  });

  it("gives the same digest for a reformatted flow text", async () => {
    const { digestOfFlow } = await codec();
    expect(digestOfFlow(JSON.stringify(FLOW, null, 2))).toBe(digestOfFlow(JSON.stringify(FLOW)));
    expect(digestOfFlow(`\n  ${JSON.stringify(FLOW, null, "\t")}\n`)).toBe(digestOfFlow(FLOW));
  });

  it("gives the same digest for reordered object keys, at every depth", async () => {
    const { digestOfFlow } = await codec();
    const reordered = {
      metadata: { cinatra: { note: null, strict: true, retries: 2, type: "flow" } },
      nodes: [{ $component_ref: "draft" }, { $component_ref: "review" }],
      inputs: [{ type: "string", title: "topic" }],
      id: "made-up-flow",
      component_type: "Flow",
    };
    expect(digestOfFlow(reordered)).toBe(digestOfFlow(FLOW));
  });

  it("gives another digest for a reordered array", async () => {
    const { digestOfFlow } = await codec();
    const swapped = { ...FLOW, nodes: [{ $component_ref: "review" }, { $component_ref: "draft" }] };
    expect(digestOfFlow(swapped)).not.toBe(digestOfFlow(FLOW));
  });

  for (const [label, changed] of [
    ["a changed string", { ...FLOW, id: "made-up-flow-2" }],
    ["a changed number", { ...FLOW, metadata: { cinatra: { ...FLOW.metadata.cinatra, retries: 3 } } }],
    ["a changed boolean", { ...FLOW, metadata: { cinatra: { ...FLOW.metadata.cinatra, strict: false } } }],
    ["null changed to a string", { ...FLOW, metadata: { cinatra: { ...FLOW.metadata.cinatra, note: "null" } } }],
    ["a number changed to its text", { ...FLOW, metadata: { cinatra: { ...FLOW.metadata.cinatra, retries: "2" } } }],
    ["an added key", { ...FLOW, extra: true }],
    ["a removed array item", { ...FLOW, nodes: [{ $component_ref: "draft" }] }],
  ] as const) {
    it(`gives another digest for ${label}`, async () => {
      const { digestOfFlow } = await codec();
      expect(digestOfFlow(changed)).not.toBe(digestOfFlow(FLOW));
    });
  }
});

const INPUT = {
  id: "tpl-made-up",
  name: "Made-up agent",
  sourceNl: "Write about the topic.",
  compiledPlan: [],
  inputSchema: { type: "object", properties: { topic: { type: "string" } } },
  outputSchema: { type: "object", properties: { text: { type: "string" } } },
  approvalPolicy: { steps: [] },
  type: "flow" as const,
  taskSpec: "Write about the topic.",
  packageName: "@cinatra-ai/made-up-agent",
};

describe("cinatra#4903 — serializeTemplate stores the digest of the flow it writes", () => {
  it("a write that asks for it stores the digest of its own flow columns, in the same row values", async () => {
    const { serializeTemplate, digestOfStoredFlow } = await codec();
    const values = serializeTemplate({ ...INPUT, recordSeededFlowDigest: true });
    expect(values.seededFlowDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(values.seededFlowDigest).toBe(digestOfStoredFlow(values));
  });

  it("the digest follows the stored values, not the input's key order or text form", async () => {
    const { serializeTemplate } = await codec();
    const a = serializeTemplate({ ...INPUT, recordSeededFlowDigest: true });
    const b = serializeTemplate({
      ...INPUT,
      inputSchema: { properties: { topic: { type: "string" } }, type: "object" },
      recordSeededFlowDigest: true,
    });
    expect(b.seededFlowDigest).toBe(a.seededFlowDigest);
    const c = serializeTemplate({ ...INPUT, taskSpec: "Write about another topic.", recordSeededFlowDigest: true });
    expect(c.seededFlowDigest).not.toBe(a.seededFlowDigest);
  });

  it("any other create stores NULL (unknown)", async () => {
    const { serializeTemplate } = await codec();
    expect(serializeTemplate(INPUT)).toHaveProperty("seededFlowDigest", null);
  });
});

describe("cinatra#4903 — the digested column set", () => {
  const stored = async (over: Record<string, unknown> = {}) => {
    const { serializeTemplate } = await codec();
    return { ...serializeTemplate({ ...INPUT, executionProvider: "wayflow" }), ...over };
  };

  for (const [column, value] of [
    ["name", "Renamed"],
    ["description", "Described."],
    ["executionProvider", "anthropic"],
    ["hitlScreens", JSON.stringify(["made-up-screen"])],
    ["publishingSteps", JSON.stringify(["made-up-node"])],
    ["publishRows", JSON.stringify({ "made-up-node": [{ label: "Title" }] })],
    ["hasArtifactBindings", true],
    ["artifactBindings", JSON.stringify({ outputs: [{ name: "draft" }] })],
  ] as const) {
    it(`a changed ${column} changes the digest`, async () => {
      const { digestOfStoredFlow } = await codec();
      expect(digestOfStoredFlow((await stored({ [column]: value })) as never)).not.toBe(
        digestOfStoredFlow((await stored()) as never),
      );
    });
  }

  // red-first-pin: lifecycleConfig, agentDependencies, connectorDependencies and packageVersion are outside it
  it("lifecycleConfig, agentDependencies, connectorDependencies and packageVersion are outside it", async () => {
    const { digestOfStoredFlow } = await codec();
    const base = digestOfStoredFlow((await stored()) as never);
    expect(digestOfStoredFlow((await stored({ lifecycleConfig: '{"repairCapable":true}' })) as never)).toBe(base);
    expect(digestOfStoredFlow((await stored({ agentDependencies: '{"@made-up/a":"^1.0.0"}' })) as never)).toBe(base);
    expect(digestOfStoredFlow((await stored({ connectorDependencies: '{"@made-up/c":{"range":"^1.0.0"}}' })) as never)).toBe(base);
    expect(digestOfStoredFlow((await stored({ packageVersion: "9.9.9" })) as never)).toBe(base);
  });

  it("null, a missing key, an empty object and an empty list give the same digest; publishingSteps is a set", async () => {
    const { digestOfStoredFlow } = await codec();
    const base: Record<string, unknown> = await stored({ description: null, hitlScreens: null, publishingSteps: null, publishRows: null });
    const missing = { ...base };
    for (const key of ["description", "hitlScreens", "publishingSteps", "publishRows"]) delete missing[key];
    const empty = { ...base, hitlScreens: "[]", publishingSteps: "[]", publishRows: "{}" };
    expect(digestOfStoredFlow(missing as never)).toBe(digestOfStoredFlow(base as never));
    expect(digestOfStoredFlow(empty as never)).toBe(digestOfStoredFlow(base as never));
    expect(digestOfStoredFlow({ ...base, publishingSteps: '["b","a"]' } as never)).toBe(
      digestOfStoredFlow({ ...base, publishingSteps: '["a","b"]' } as never),
    );
    expect(digestOfStoredFlow({ ...base, hitlScreens: '["b","a"]' } as never)).not.toBe(
      digestOfStoredFlow({ ...base, hitlScreens: '["a","b"]' } as never),
    );
  });
});

describe("cinatra#4903 — a row written before the column existed", () => {
  it("reads null, and its stored flow still has a digest", async () => {
    const { serializeTemplate, deserializeTemplate, digestOfStoredFlow } = await codec();
    // A row read from a database where the column does not exist has no such key at all.
    const legacy: Record<string, unknown> = { ...serializeTemplate(INPUT) };
    delete legacy.seededFlowDigest;
    const row = { createdAt: new Date(0), updatedAt: new Date(0), ...legacy };
    expect(digestOfStoredFlow(row as never)).toMatch(/^[0-9a-f]{64}$/);
    const record = deserializeTemplate(row as never);
    expect(record.seededFlowDigest).toBeNull();
    expect(record.name).toBe("Made-up agent");
  });
});
