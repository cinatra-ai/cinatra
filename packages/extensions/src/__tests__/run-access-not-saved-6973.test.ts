import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { addExtensionCoOwner, removeExtensionCoOwner } from "../permissions-actions";
import { removeRunStarter } from "../permissions-store";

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
let outcomeOpen = false;
let loseReply = false;
let failReadBack = false;
let writeAttempted = false;
let runGone = false;
let isLastOwner = false;
let starterStays = true;
let runPolicy: AgentAuthPolicy | null = null;
type Account = { id: string; userType: string | null };
let accounts: Account[] = [];
const stored = new Map<string, AgentAuthPolicy | true>();
const membership = "run:friend";

function checkWrite() {
  writeAttempted = true;
  // As the worker answers it: a write that failed before its commit is marked.
  if (fail) throw Object.assign(new Error(cause), { nothingStored: true });
  if (outcomeOpen) throw new Error("Timed out while executing Postgres query.");
}

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => ({ principalType: "HumanUser", principalId: actor, platformRole: "member" }),
  requireAuthSession: vi.fn(),
}));
// The condition of the account query is applied to `accounts`.
vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  and: (...all: ((account: Account) => boolean)[]) => (account: Account) => all.every((holds) => holds(account)),
  or: (...any: ((account: Account) => boolean)[]) => (account: Account) => any.some((holds) => holds(account)),
  eq: (field: keyof Account, value: string) => (account: Account) => account[field] === value,
  isNull: (field: keyof Account) => (account: Account) => account[field] === null,
}));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: {
    select: () => ({
      from: () => ({ where: (holds: (account: Account) => boolean) => ({ limit: async () => accounts.filter(holds) }) }),
    }),
  },
  betterAuthUsers: { id: "id", userType: "userType" },
}));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async (id: string) => id === "run" ? { id, runBy: owner, templateId: "template", authPolicy: runPolicy } : null,
  readAgentTemplateById: async () => ({ creatorId: owner, agentAuthPolicy: stored.get("template") ?? null }),
  updateAgentRunAuthPolicy: vi.fn(),
}));
vi.mock("@cinatra-ai/skills/store", () => ({ writeSkillAccessPolicy: vi.fn() }));
vi.mock("@cinatra-ai/skills/skill-packages", () => ({
  readSkillsCatalogSnapshot: async () => ({
    skills: [{ id: "skill", isCustomSkill: true, ownerUserId: owner }],
  }),
}));

type Query = { text: string; values?: [string, string | string[], string] };
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Query[] }) =>
    queries.map(({ text, values: [kind, resource, value] = [, , ] }) => {
      if (failReadBack && writeAttempted && text.startsWith("SELECT")) throw new Error(cause);
      const id = String(resource);
      const key = `${id}:${friend}`;
      if (/ FOR (NO )?KEY /.test(text)) return { rows: runGone ? [] : [{ id: kind }] };
      // Whether the caller may still change the owners.
      if (text.startsWith("SELECT 1 WHERE (")) return { rows: runGone ? [] : [{}] };
      if (text.startsWith("SELECT 1 WHERE NOT EXISTS")) return { rows: stored.has(key) ? [] : [{}] };
      if (text.startsWith("SELECT") && text.includes("run_by IS NULL")) return { rows: starterStays ? [] : [{ id: kind }] };
      if (text.startsWith("UPDATE")) {
        checkWrite();
        starterStays = runGone || isLastOwner;
        if (loseReply) throw new Error(cause);
      }
      if (text.startsWith("SELECT installed_by_user_id")) return { rows: [] };
      if (text.includes("resource_id = ANY")) {
        return { rows: stored.has(id) ? [{ resource_id: id, policy: stored.get(id) }] : [] };
      }
      if (/^(DELETE FROM|INSERT INTO) .*"skill_co_owners"/.test(text)) {
        checkWrite();
      } else if (text.includes('"extension_co_owners"')) {
        if (text.startsWith("SELECT")) {
          return { rows: stored.has(key) ? [{ user_id: friend, granted_by: owner, granted_at: new Date() }] : [] };
        }
        if (kind === "agent_template" || kind === "agent_run") checkWrite();
        const kept = text.startsWith("DELETE") && isLastOwner;
        if (kept) return { rows: [] };
        if (text.startsWith("DELETE")) stored.delete(`${id}:${value}`);
        else {
          if (kind === "agent_run" && runGone) return { rows: [] };
          stored.set(`${id}:${value}`, true);
        }
        if (loseReply) throw new Error(cause);
      }
      return { rows: [] };
    }),
}));

const add = () => addExtensionCoOwner("agent_run", "run", friend);
const remove = () => removeExtensionCoOwner("agent_run", "run", friend);
const removeStarter = () => removeRunStarter("run", { userId: owner, isAdmin: false });

beforeEach(() => {
  actor = owner;
  fail = outcomeOpen = false;
  loseReply = failReadBack = writeAttempted = runGone = isLastOwner = false;
  starterStays = true;
  runPolicy = null;
  accounts = [{ id: friend, userType: "human" }, { id: "someone", userType: "human" }];
  stored.clear();
  stored.set("template", policy("workspace"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

for (const [name, action] of Object.entries({ add, remove, "remove the starter": removeStarter })) {
  it(`reports success when the reply to ${name} is lost after the write`, async () => {
    if (action === remove) stored.set(membership, true);
    loseReply = true;
    expect(await action()).toEqual({ ok: true });
    expect(console.error).toHaveBeenCalled();
  });

  it(`reports an unknown outcome when ${name} times out and the list does not show it`, async () => {
    if (action === remove) stored.set(membership, true);
    outcomeOpen = true;
    expect(await action()).toEqual({ ok: false, error: "access_outcome_unknown" });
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

it("reports a failed removal of the starter, who stays, and removes them on retry", async () => {
  fail = true;
  expect(await removeStarter()).toEqual(failure);
  expect(starterStays).toBe(true);
  fail = false;
  expect(await removeStarter()).toEqual({ ok: true });
  expect(starterStays).toBe(false);
});

it("does not remove the starter without a co-owner, or of a run that is gone", async () => {
  isLastOwner = true;
  expect(await removeStarter()).toEqual({ ok: false, error: "last_owner" });
  runGone = true;
  expect(await removeStarter()).toEqual({ ok: false, error: "not_found" });
});

it("reports failed template co-owner adds and removals", async () => {
  fail = true;
  expect(await addExtensionCoOwner("agent_template", "template", friend)).toEqual(failure);
  stored.set("template:friend", true);
  expect(await removeExtensionCoOwner("agent_template", "template", friend)).toEqual(failure);
});

const sharing = (allowRunSharing: boolean) => ({ ...policy("workspace"), allowRunSharing });

// red-first-pin: a person who may edit a run adds someone when its own policy says sharing is on
// red-first-pin: a person who may edit a run adds someone when its own policy says sharing is off
// red-first-pin: a person who may edit a run adds someone when the policy of the agent says sharing is on
// red-first-pin: a person who may edit a run adds someone when the policy of the agent says sharing is off
it.each([
  ["its own policy says sharing is on", sharing(true), sharing(false)],
  ["its own policy says sharing is off", sharing(false), sharing(true)],
  ["the policy of the agent says sharing is on", null, sharing(true)],
  ["the policy of the agent says sharing is off", null, sharing(false)],
])("a person who may edit a run adds someone when %s", async (_what, own, ofAgent) => {
  runPolicy = own;
  stored.set("template", ofAgent);
  expect(await add()).toEqual({ ok: true });
  expect(stored.has(membership)).toBe(true);
});

it("the last owner of a run is not removed, and the answer says so", async () => {
  stored.set(membership, true);
  isLastOwner = true;
  expect(await remove()).toEqual({ ok: false, error: "last_owner" });
  expect(stored.has(membership)).toBe(true);
});

// red-first-pin: a person who may not edit a run adds no one, with sharing on or off
it("a person who may not edit a run adds no one, with sharing on or off", async () => {
  actor = "outsider";
  for (const on of [true, false]) {
    runPolicy = sharing(on);
    expect(await add()).toEqual({ ok: false, error: "forbidden" });
  }
  expect(stored.has(membership)).toBe(false);
});

// red-first-pin: a run of an agent that is open only to its owner takes no one, with sharing on or off
it("a run of an agent that is open only to its owner takes no one, with sharing on or off", async () => {
  stored.set("template", policy("owner"));
  for (const on of [true, false]) {
    runPolicy = sharing(on);
    expect(await add()).toEqual({ ok: false, error: "scope_exceeds_parent" });
  }
  expect(stored.has(membership)).toBe(false);
});

// red-first-pin: only an existing human account can be added to a run
it("only an existing human account can be added to a run", async () => {
  const refused = { ok: false, error: "user_not_found" };
  const someone = { id: "someone", userType: "human" };
  accounts = [someone, { id: friend, userType: "assistant" }];
  expect(await add()).toEqual(refused);
  accounts = [someone];
  expect(await add()).toEqual(refused);
  expect(writeAttempted).toBe(false);
  expect(stored.has(membership)).toBe(false);
  // An account without a type is a human one.
  accounts = [{ id: friend, userType: null }];
  expect(await add()).toEqual({ ok: true });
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
