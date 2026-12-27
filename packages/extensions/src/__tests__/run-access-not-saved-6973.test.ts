import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { addExtensionCoOwner, removeExtensionCoOwner, saveExtensionAccessPolicy } from "../permissions-actions";

const owner = "owner";
const friend = "friend";
const cause = "internal database detail";
const failure = { ok: false, error: "access_not_saved" };
const policy = (scope: "workspace" | "owner"): AgentAuthPolicy => ({
  runListVisibility: [scope],
  runDataVisibility: [scope],
  runExecuteVisibility: [scope],
  allowRunSharing: true,
});

let actor = owner;
let fail = false;
let loseReply = false;
let failReadBack = false;
let writeAttempted = false;
let runGone = false;
const stored = new Map<string, AgentAuthPolicy | true>();
const inForce = new Map<string, AgentAuthPolicy | true>();
const membership = "run:friend";

function checkWrite() {
  writeAttempted = true;
  if (fail) throw new Error(cause);
}

async function write(key: string, value: AgentAuthPolicy) {
  checkWrite();
  stored.set(key, value);
  inForce.set(key, value);
  if (loseReply) throw new Error(cause);
}

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => ({ principalType: "HumanUser", principalId: actor, platformRole: "member" }),
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: friend }] }) }) }),
  },
  betterAuthUsers: {},
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async (id: string) => id === "run" ? { id, runBy: owner, templateId: "template" } : null,
  readAgentTemplateById: async () => ({ creatorId: owner, agentAuthPolicy: policy("workspace") }),
  writeAgentTemplateAccessPolicy: write,
  writeAgentRunAccessPolicy: write,
  // Main commits the shared row before calling this writer.
  updateAgentRunAuthPolicy: async (id: string, value: AgentAuthPolicy) => {
    checkWrite();
    inForce.set(id, value);
  },
}));
vi.mock("@cinatra-ai/skills/store", () => ({ writeSkillAccessPolicy: vi.fn() }));
vi.mock("@cinatra-ai/skills/skill-packages", () => ({
  readSkillsCatalogSnapshot: async () => ({
    skills: [{ id: "skill", isCustomSkill: true, ownerUserId: owner }],
  }),
}));

type Query = { text: string; values: [string, string | string[], string] };
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Query[] }) =>
    queries.map(({ text, values: [kind, resource, value] }) => {
      if (failReadBack && writeAttempted && text.startsWith("SELECT")) throw new Error(cause);
      const id = String(resource);
      const key = `${id}:${friend}`;
      if (text.startsWith("SELECT installed_by_user_id")) return { rows: [] };
      if (text.includes("resource_id = ANY")) {
        return { rows: stored.has(id) ? [{ resource_id: id, policy: stored.get(id) }] : [] };
      }
      if (/^(DELETE FROM|INSERT INTO) .*"skill_co_owners"/.test(text)) {
        checkWrite();
        if (stored.has(key)) inForce.set(key, true);
        else inForce.delete(key);
      } else if (text.includes('"extension_co_owners"')) {
        if (text.startsWith("SELECT")) {
          return { rows: stored.has(key) ? [{ user_id: friend, granted_by: owner, granted_at: new Date() }] : [] };
        }
        if (kind === "agent_template" || kind === "agent_run") checkWrite();
        if (text.startsWith("DELETE")) stored.delete(`${id}:${value}`);
        else {
          if (kind === "agent_run" && runGone) return { rows: [] };
          stored.set(`${id}:${value}`, true);
        }
        if (loseReply) throw new Error(cause);
        if (kind === "agent_run" && !text.startsWith("DELETE")) return { rows: [{ id }] };
      } else if (text.includes('"extension_access_policy"')) {
        stored.set(id, JSON.parse(value));
      }
      return { rows: [] };
    }),
}));

const save = () => saveExtensionAccessPolicy("agent_run", "run", policy("owner"));
const add = () => addExtensionCoOwner("agent_run", "run", friend);
const remove = () => removeExtensionCoOwner("agent_run", "run", friend);

beforeEach(() => {
  actor = owner;
  fail = false;
  loseReply = failReadBack = writeAttempted = runGone = false;
  stored.clear();
  inForce.clear();
  stored.set("template", policy("workspace"));
  inForce.set("run", policy("workspace"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

for (const [name, action] of Object.entries({ save, add, remove })) {
  it(`reports success when the reply to ${name} is lost after the write`, async () => {
    if (action === remove) stored.set(membership, true);
    loseReply = true;
    expect(await action()).toEqual({ ok: true });
    expect(console.error).toHaveBeenCalled();
  });

  it(`reports an unknown outcome when ${name} and the read both fail`, async () => {
    fail = failReadBack = true;
    expect(await action()).toEqual({ ok: false, error: "access_outcome_unknown" });
    expect(console.error).toHaveBeenCalledTimes(2);
  });
}

it("reports success when a template grant is stored but the reply is lost", async () => {
  loseReply = true;
  expect(await addExtensionCoOwner("agent_template", "template", friend)).toEqual({ ok: true });
  expect(stored.has("template:friend")).toBe(true);
});

it("refuses a grant when the run disappears after the check", async () => {
  runGone = true;
  expect(await add()).toEqual({ ok: false, error: "not_found" });
  expect(stored.has(membership)).toBe(false);
});

it("reports a failed save and keeps the old run access", async () => {
  fail = true;
  const answer = await save();
  expect(answer).toEqual(failure);
  expect(JSON.stringify(answer)).not.toContain(cause);
  expect(stored.has("run")).toBe(false);
  expect(inForce.get("run")).toEqual(policy("workspace"));
  expect(console.error).toHaveBeenCalledWith(expect.any(String), "saveExtensionAccessPolicy", "agent_run", "run", cause);
});

// red-first-pin: saves the same run policy on retry
it("saves the same run policy on retry", async () => {
  fail = true;
  await save();
  fail = false;
  expect(await save()).toEqual({ ok: true });
  expect(stored.get("run")).toEqual(policy("owner"));
  expect(inForce.get("run")).toEqual(stored.get("run"));
});

// red-first-pin: refuses a grant when the run is gone
it("refuses a grant when the run is gone", async () => {
  expect(await addExtensionCoOwner("agent_run", "missing", friend)).toEqual({ ok: false, error: "not_found" });
  expect(stored.has("missing:friend")).toBe(false);
});

it("reports a failed add and leaves the list empty", async () => {
  fail = true;
  expect(await add()).toEqual(failure);
  expect(stored.has(membership)).toBe(false);
});

it("adds the same person to the list on retry", async () => {
  fail = true;
  await add();
  fail = false;
  expect(await add()).toEqual({ ok: true });
  expect(stored.has(membership)).toBe(true);
});

it("reports a failed removal and keeps the person on the list", async () => {
  stored.set(membership, true);
  fail = true;
  expect(await remove()).toEqual(failure);
  expect(stored.has(membership)).toBe(true);
});

it("removes the same person from the list on retry", async () => {
  stored.set(membership, true);
  fail = true;
  await remove();
  fail = false;
  expect(await remove()).toEqual({ ok: true });
  expect(stored.has(membership)).toBe(false);
});

it("reports failed template co-owner adds and removals", async () => {
  fail = true;
  expect(await addExtensionCoOwner("agent_template", "template", friend)).toEqual(failure);
  stored.set("template:friend", true);
  expect(await removeExtensionCoOwner("agent_template", "template", friend)).toEqual(failure);
});

// red-first-pin: refuses missing or owner-only parent access and unauthorized edits
it("refuses missing or owner-only parent access and unauthorized edits", async () => {
  stored.delete("template");
  const refused = { ok: false, error: "scope_exceeds_parent" };
  expect(await add()).toEqual(refused);
  stored.set("template", policy("owner"));
  expect(await add()).toEqual(refused);
  stored.set("template", policy("workspace"));
  actor = "outsider";
  expect(await add()).toEqual({ ok: false, error: "forbidden" });
  expect(stored.has(membership)).toBe(false);
});

// red-first-pin: logs a failed skill projection and returns success
it("logs a failed skill projection and returns success", async () => {
  fail = true;
  expect(await addExtensionCoOwner("skill", "skill", friend)).toEqual({ ok: true });
  expect(stored.has("skill:friend")).toBe(true);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("afterCoOwnerAdd"), "skill", "skill", cause);
});
