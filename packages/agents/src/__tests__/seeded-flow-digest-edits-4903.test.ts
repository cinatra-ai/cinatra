// red-first-expect: is not a function
/**
 * cinatra#4903 step 1 — an edit on the installation leaves the seeded flow
 * digest alone, so the stored flow no longer matches it.
 *
 * A made-up row is seeded with its digest (serializeTemplate, as the bundled
 * seed and the package install write it). Then the two instance edit paths run
 * for real: the `agent_update` tool handler and the `recompileAgentTemplate`
 * action, through the real update core `_runAgentTemplateUpdate` over an
 * in-memory agent_templates row. After either edit the stored flow differs from
 * the stored digest, and the digest itself is unchanged: that difference is
 * what the next step reads as "edited on the installation".
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/seeded-flow-digest-edits-4903.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const table = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("../db", () => ({
  db: {},
  agentBuilderPool: { on: () => {}, listenerCount: () => 1, end: vi.fn() },
}));

function memoryExec(id: string) {
  return {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            const row = table.get(id);
            if (!row) return [];
            Object.assign(row, values);
            return [{ ...row }];
          },
        }),
      }),
    }),
  };
}

vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  return {
    ...actual,
    readAgentTemplateById: async (id: string) => {
      const row = table.get(id);
      return row ? actual.deserializeTemplate(row as never) : null;
    },
    updateAgentTemplate: (id: string, patch: never, claim?: never) =>
      actual._runAgentTemplateUpdate(memoryExec(id) as never, id, patch, claim),
    createAgentVersion: vi.fn(async () => {}),
    createAgentTemplateVersionIfChanged: vi.fn(async () => {}),
  };
});
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" } })),
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(async () => ({})) }));
vi.mock("../compiler", () => ({
  compileWorkflow: vi.fn(async () => ({
    taskSpec: "A recompiled task specification for the topic.",
    type: "flow",
    inputSchema: { type: "object", properties: { topic: { type: "string" }, tone: { type: "string" } } },
    outputSchema: { type: "object", properties: { text: { type: "string" } } },
    inputSpec: { input: [] },
    outputSpec: { output: [] },
  })),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/instance-identity-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstanceIdentity: vi.fn(() => null),
}));

const ID = "tpl-made-up-edit";

beforeEach(async () => {
  table.clear();
  const { serializeTemplate } = await import("../store-template-versions");
  const values = serializeTemplate({
    id: ID,
    name: "Made-up edit agent",
    sourceNl: "Write about the topic.",
    compiledPlan: [],
    inputSchema: { type: "object", properties: { topic: { type: "string" } } },
    outputSchema: { type: "object", properties: { text: { type: "string" } } },
    approvalPolicy: { steps: [] },
    type: "flow",
    taskSpec: "Write about the topic.",
    packageName: "@cinatra-ai/made-up-edit-agent",
    status: "published",
    recordSeededFlowDigest: true,
  });
  table.set(ID, { createdAt: new Date(0), updatedAt: new Date(0), ...values });
});

async function expectEditedFlowKeepsDigest(seeded: unknown): Promise<void> {
  const { digestOfStoredFlow } = await import("../store-template-versions");
  const row = table.get(ID)!;
  expect(row.seededFlowDigest).toBe(seeded);
  expect(digestOfStoredFlow(row as never)).not.toBe(row.seededFlowDigest);
}

describe("cinatra#4903 — instance edits do not touch seeded_flow_digest", () => {
  it("the seeded row starts with its stored flow matching its digest", async () => {
    const { digestOfStoredFlow } = await import("../store-template-versions");
    const row = table.get(ID)!;
    expect(row.seededFlowDigest).toBe(digestOfStoredFlow(row as never));
  });

  it("after agent_update the stored flow no longer matches the stored digest, and the digest is unchanged", async () => {
    const seeded = table.get(ID)!.seededFlowDigest;
    const { digestOfStoredFlow } = await import("../store-template-versions");
    expect(seeded).toBe(digestOfStoredFlow(table.get(ID)! as never));
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
    const result = (await handlers.agent_update({
      primitiveName: "agent_update",
      input: { templateId: ID, taskSpec: "Write about the topic, edited on this installation." },
      actor: { actorType: "human", source: "ui", platformRole: "platform_admin", userId: "admin-1" },
      mode: "deterministic",
    })) as { error?: string };
    expect(result.error).toBeUndefined();
    expect(table.get(ID)!.taskSpec).toBe("Write about the topic, edited on this installation.");
    await expectEditedFlowKeepsDigest(seeded);
  });

  it("after a recompile the stored flow no longer matches the stored digest, and the digest is unchanged", async () => {
    const seeded = table.get(ID)!.seededFlowDigest;
    const { digestOfStoredFlow } = await import("../store-template-versions");
    expect(seeded).toBe(digestOfStoredFlow(table.get(ID)! as never));
    const { recompileAgentTemplate } = await import("../actions");
    await recompileAgentTemplate(ID);
    expect(table.get(ID)!.taskSpec).toBe("A recompiled task specification for the topic.");
    await expectEditedFlowKeepsDigest(seeded);
  });
});
