import { beforeEach, describe, expect, it, vi } from "vitest";

const sync = vi.hoisted(() => ({ calls: [] as Array<{ transaction?: boolean; queries: Array<{ text: string; values?: unknown[] }> }> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: vi.fn() }));
vi.mock("@/lib/postgres-sync", async (orig) => ({
  ...(await orig<typeof import("@/lib/postgres-sync")>()),
  runPostgresQueriesSync: (input: (typeof sync.calls)[number]) => {
    sync.calls.push(input);
    return input.queries.map(() => ({ rows: [], rowCount: 0 }));
  },
}));

// By path: the suite's config maps "@/lib/database" to a stub, and the statements are the subject.
import { readCustomSkillAssignmentsForAgent, upsertCustomSkillAssignment } from "../database";

describe("the assignment row of a person's own skill", () => {
  beforeEach(() => { sync.calls = []; });

  it("replaces every row of that skill that names another agent, in the same transaction", () => {
    upsertCustomSkillAssignment({ skillId: "s1", agentId: "note-agent", ownerType: "user", ownerId: "u1" });
    expect(sync.calls).toHaveLength(1);
    const [{ transaction, queries }] = sync.calls;
    expect(transaction).toBe(true);
    expect(queries.map((q) => q.text.trim().split(" ")[0])).toEqual(["INSERT", "DELETE"]);
    expect(queries[1].text).toMatch(/WHERE skill_id = \$1 AND agent_id <> \$2\s*$/);
    expect(queries[1].values).toEqual(["s1", "note-agent"]);
  });
  it("is read by every form of the agent's id in one statement", () => {
    readCustomSkillAssignmentsForAgent(["note-agent", "@example-org/note-agent"], { principalId: "u1" });
    expect(sync.calls).toHaveLength(1);
    expect(sync.calls[0].queries[0].text).toContain("agent_id = ANY($1::text[])");
    expect(sync.calls[0].queries[0].values?.[0]).toEqual(["note-agent", "@example-org/note-agent"]);
  });
});
