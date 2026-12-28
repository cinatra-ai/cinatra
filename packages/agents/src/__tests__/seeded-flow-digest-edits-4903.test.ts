/**
 * cinatra#4903 step 1 — an edit on the installation leaves the seeded flow
 * digest alone, so the stored flow no longer matches it.
 *
 * A made-up row is seeded with its digest (serializeTemplate, as the bundled
 * seed and the package install write it). Then the two instance edit paths run
 * for real: the `agent_update` tool handler and the `recompileAgentTemplate`
 * action, through the store's real `updateAgentTemplate` on a `db` double over
 * an in-memory agent_templates row (every UPDATE is recorded with the executor
 * it ran on; `transaction` runs its callback with such an executor). After
 * either edit the stored flow differs from the stored digest, and the digest
 * itself is unchanged: that difference is what the next step reads as "edited
 * on the installation". The edit writes no digest and opens no transaction.
 *
 * `@cinatra-ai/a2a` is mocked (as in a2a-actions-external.test.ts): it imports
 * the `@cinatra-ai/agents` barrel, which, loaded while the `../store` mock is
 * still being built, would bind the actions module to the unmocked store.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/seeded-flow-digest-edits-4903.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The in-memory agent_templates table and the `db` double over it (see the writers suite for the same double). */
const memory = vi.hoisted(() => {
  const table = new Map<string, Record<string, unknown>>();
  const statements: Array<{ via: string; id: string; values: Record<string, unknown> }> = [];
  let transactions = 0;
  const idIn = (condition: unknown): string => {
    const seen = new Set<unknown>();
    const stack: unknown[] = [condition];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "string" && table.has(value)) return value;
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      for (const child of Object.values(value as Record<string, unknown>)) stack.push(child);
    }
    throw new Error("the UPDATE names no row of the in-memory table");
  };
  const executor = (via: string) => ({
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            const id = idIn(condition);
            statements.push({ via, id, values: { ...values } });
            const row = table.get(id)!;
            Object.assign(row, values);
            return [{ ...row }];
          },
        }),
      }),
    }),
  });
  const db = {
    ...executor("db"),
    transaction: async (fn: (tx: ReturnType<typeof executor>) => Promise<unknown>) => {
      transactions += 1;
      return fn(executor(`transaction ${transactions}`));
    },
  };
  return { table, statements, db };
});
const table = memory.table;

vi.mock("@cinatra-ai/a2a", () => ({}));
vi.mock("@/lib/objects-dual-write", () => ({
  shadowUpsertObject: vi.fn(),
  shadowUpsertObjects: vi.fn(),
  shadowDeleteObject: vi.fn(),
  shadowDeleteObjectsByParentId: vi.fn(),
}));
vi.mock("../db", () => ({
  db: memory.db,
  agentBuilderPool: { on: () => {}, listenerCount: () => 1, end: vi.fn() },
}));

vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  return {
    ...actual,
    readAgentTemplateById: async (id: string) => {
      const row = table.get(id);
      return row ? actual.deserializeTemplate(row as never) : null;
    },
    // updateAgentTemplate stays the real one: it runs on the `db` double above.
    createAgentVersion: vi.fn(async () => {}),
    createAgentTemplateVersionIfChanged: vi.fn(async () => {}),
  };
});
// Who may change the agent, and its version row, are decided and written elsewhere.
vi.mock("../agent-version-access", () => ({
  changeAgentAsCaller: async (_actor: unknown, _id: string, _operation: string, change: (tx: unknown, agent: unknown) => unknown) =>
    ({ done: await memory.db.transaction((tx) => Promise.resolve(change(tx, { packageName: null }))) }),
}));
vi.mock("../store-template-versions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store-template-versions")>()),
  _createAgentTemplateVersionIfChanged: vi.fn(async () => ({ version: { id: "version-1" }, created: true })),
}));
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
  memory.statements.length = 0;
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

async function expectEditedFlowKeepsDigest(seeded: unknown, via: "db" | "transaction" = "db"): Promise<void> {
  const { digestOfStoredFlow } = await import("../store-template-versions");
  const row = table.get(ID)!;
  expect(row.seededFlowDigest).toBe(seeded);
  expect(digestOfStoredFlow(row as never)).not.toBe(row.seededFlowDigest);
  // One plain UPDATE that names no digest: on `db`, or in the transaction of agent_update.
  expect(memory.statements.map((statement) => statement.via.split(" ")[0])).toEqual([via]);
  expect(memory.statements[0]!.values).not.toHaveProperty("seededFlowDigest");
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
    await expectEditedFlowKeepsDigest(seeded, "transaction");
  });

  // The digest covers the columns a person edits beside the flow (review 1 of the step 2 pull request).
  for (const [column, input] of [
    ["name", { name: "Renamed on this installation" }],
    ["description", { description: "Described on this installation." }],
    ["executionProvider", { executionProvider: "anthropic" }],
  ] as const) {
    it(`after agent_update of only the ${column} the stored row no longer matches the stored digest`, async () => {
      const seeded = table.get(ID)!.seededFlowDigest;
      const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
      const handlers = createAgentBuilderPrimitiveHandlers() as Record<string, (req: unknown) => Promise<unknown>>;
      const result = (await handlers.agent_update({
        primitiveName: "agent_update",
        input: { templateId: ID, ...input },
        actor: { actorType: "human", source: "ui", platformRole: "platform_admin", userId: "admin-1" },
        mode: "deterministic",
      })) as { error?: string };
      expect(result.error).toBeUndefined();
      await expectEditedFlowKeepsDigest(seeded, "transaction");
    });
  }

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
