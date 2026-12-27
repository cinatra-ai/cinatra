/**
 * A change of access and its hand-over to the place a kind decides access from,
 * on a real database (cinatra#6973): the policy and the co-owners of a run, the
 * policy and the co-owners of a template.
 *
 * Each change is ONE transaction behind a lock per resource. A mocked runner can
 * only show which statements are sent; whether Postgres really undoes, waits
 * and lets go is proven here, with the statements the store sends.
 *
 * The synchronous bridge parks this thread until the answer is there,
 * so two synchronous changes can never overlap inside one test
 * process. The overlapping cases therefore send the SAME statements through the
 * bridge's async twin (`runPostgresQueriesAsync`, same input); the others use
 * the bridge itself. Template saves and installs are already async.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { AgentAuthPolicy } from "../auth-policy";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

type Results = Awaited<ReturnType<typeof import("@/lib/postgres-async").runPostgresQueriesAsync>>;
/** While set, the store's locked changes are collected here instead of run in turn. */
const overlap = vi.hoisted(() => ({ writes: null as Promise<Results>[] | null, missedUpdate: false }));

vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      const isChange = input.queries.some((q) => q.text.includes("pg_advisory_xact_lock"));
      if (isChange && overlap.missedUpdate) {
        return [{ rows: [] }, { rows: [] }, { rows: [{ allowed: true, co_owner_left: true }] }, { rows: [] }];
      }
      // Also send a plain grant if it ever loses its lock.
      const grant = input.queries.some((q) => q.text.startsWith("INSERT INTO") && q.text.includes('"extension_co_owners"'));
      if (!overlap.writes || !(isChange || grant)) return real.runPostgresQueriesSync(input);
      overlap.writes.push(
        import("@/lib/postgres-async").then((m) => m.runPostgresQueriesAsync(input)),
      );
      return [];
    },
  };
});

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);
const table = (name: string) => `"${SCHEMA.replaceAll('"', '""')}"."${name}"`;

const ORG = "org-access-change";
const USERS = Array.from({ length: 6 }, (_, i) => `user-access-change-${i}`);
const [GRANTER, ANNA, BEN, CARA] = USERS;
const RUN_TABLE = { legacyTable: "run_co_owners", legacyIdColumn: "run_id" } as const;

const BAD_TABLE = { ...RUN_TABLE, legacyIdColumn: "skill_id" } as const;
const templateIds: string[] = [];
let db: Client;

beforeAll(async () => {
  if (!hasDb) return;
  db = new Client({ connectionString: dbUrl });
  await db.connect();
  await db.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG],
  );
  for (const id of USERS) {
    await db.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, $1, $2, true, now(), now()) ON CONFLICT (id) DO NOTHING`,
      [id, `${id}@example.com`],
    );
  }
}, 30_000);

afterAll(async () => {
  if (!hasDb) return;
  await db.query(`DELETE FROM ${table("extension_co_owners")} WHERE granted_by = $1`, [GRANTER]);
  await db.query(`DELETE FROM ${table("run_co_owners")} WHERE granted_by = $1`, [GRANTER]);
  await db.query(`DELETE FROM ${table("extension_access_policy")} WHERE resource_id = ANY($1)`, [policyIds]);
  await db.query(`DELETE FROM ${table("agent_runs")} WHERE template_id = ANY($1)`, [templateIds]);
  await db.query(`DELETE FROM ${table("agent_templates")} WHERE id = ANY($1)`, [templateIds]);
  await db.query(`DELETE FROM ${table("objects")} WHERE id = ANY($1)`, [templateIds]);
  await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [USERS]);
  await db.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await db.end();
});

/** A run in the database; without a call the id names no run yet. */
async function createRun(id: string, runBy?: string): Promise<string> {
  const { createAgentRun, createAgentTemplate } = await import("../store");
  const templateId = `t_${randomUUID()}`;
  templateIds.push(templateId);
  await createAgentTemplate({
    id: templateId,
    name: `hand-over-${randomUUID().slice(0, 8)}`,
    sourceNl: "test",
    compiledPlan: [],
    inputSchema: {},
    approvalPolicy: { steps: [] },
    orgId: ORG,
  });
  await createAgentRun({ id, templateId, inputParams: {}, orgId: ORG }, { orgId: ORG, can: () => true });
  if (runBy) await db.query(`UPDATE ${table("agent_runs")} SET run_by = $2 WHERE id = $1`, [id, runBy]);
  return id;
}
const newRunId = () => `r_${randomUUID()}`;

async function add(runId: string, userId: string) {
  const store = await import("@cinatra-ai/extensions/permissions-store");
  await store.addExtensionCoOwner("agent_run", runId, userId, GRANTER, RUN_TABLE);
}
async function remove(runId: string, userId: string) {
  const store = await import("@cinatra-ai/extensions/permissions-store");
  await store.removeExtensionCoOwner("agent_run", runId, userId, RUN_TABLE);
}

/** Send the change without waiting for it; the answer settles with the database. */
async function send(change: () => Promise<void>): Promise<{ answer: Promise<Results> }> {
  const writes: Promise<Results>[] = [];
  overlap.writes = writes;
  try {
    await change();
  } finally {
    overlap.writes = null;
  }
  expect(writes).toHaveLength(1);
  writes[0].catch(() => {}); // read by the caller; never an unhandled rejection
  return { answer: writes[0] };
}

/** Save a policy through the hook the save action and the install path use. */
const policyIds: string[] = [];
async function savePolicy(kind: "agent_run" | "agent_template", id: string, policy: AgentAuthPolicy) {
  policyIds.push(id);
  const { getExtensionKindHooks } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
  await (await getExtensionKindHooks(kind)).savePolicy!(id, policy);
}
function policy(token: "owner" | "workspace" | "admin"): AgentAuthPolicy {
  return {
    runListVisibility: [token],
    runDataVisibility: [token],
    runExecuteVisibility: [token],
    allowRunSharing: true,
  };
}
async function storedPolicy(kind: string, id: string) {
  const res = await db.query(
    `SELECT policy FROM ${table("extension_access_policy")} WHERE resource_kind = $1 AND resource_id = $2`,
    [kind, id],
  );
  return res.rows[0]?.policy ?? null;
}

/** The policy in the column the kind decides access from. */
async function inForce(kind: "agent_run" | "agent_template", id: string) {
  const { readAgentRunById, readAgentTemplateById } = await import("../store");
  if (kind === "agent_run") return (await readAgentRunById(id))?.authPolicy;
  return (await readAgentTemplateById(id))?.agentAuthPolicy;
}
/** A run, or the template of a new run. */
async function createResource(kind: "agent_run" | "agent_template"): Promise<string> {
  const { readAgentRunById } = await import("../store");
  const runId = await createRun(newRunId());
  return kind === "agent_run" ? runId : (await readAgentRunById(runId))!.templateId;
}

async function stored(runId: string) {
  const shared = await db.query(
    `SELECT user_id FROM ${table("extension_co_owners")}
     WHERE resource_kind = 'agent_run' AND resource_id = $1 ORDER BY user_id`,
    [runId],
  );
  const own = await db.query(
    `SELECT user_id FROM ${table("run_co_owners")} WHERE run_id = $1 ORDER BY user_id`,
    [runId],
  );
  return { shared: shared.rows.map((r) => r.user_id), own: own.rows.map((r) => r.user_id) };
}

const LOCK = `hashtext($1)`;
const lockKey = (id: string, kind = "agent_run") => `cinatra-extension-access:${kind}:${id}`;

/** How many sessions hold (or wait for) this run's lock right now. */
async function sessionsOnLock(runId: string, granted: boolean): Promise<number> {
  const res = await db.query(
    `SELECT count(*)::int AS n FROM pg_locks
     WHERE locktype = 'advisory' AND granted = $2
       AND ((classid::bigint << 32) | objid::bigint) = ${LOCK}::bigint`,
    [lockKey(runId), granted],
  );
  return res.rows[0].n;
}

/** Hold a lock from another session until the returned call. */
async function holdLock(key: string): Promise<() => Promise<void>> {
  const holder = new Client({ connectionString: dbUrl });
  await holder.connect();
  await holder.query("BEGIN");
  await holder.query(`SELECT pg_advisory_xact_lock(${LOCK})`, [key]);
  return async () => {
    await holder.query("COMMIT");
    await holder.end();
  };
}

describe.skipIf(!hasDb)("co-owner change with its hand-over, on a real database (cinatra#6973)", () => {
  // Red when the change and its hand-over stop being one transaction: the
  // person would stay in the shared table without having access to the run.
  it("a failed hand-over leaves no co-owner behind, and the same change works afterwards", async () => {
    const store = await import("@cinatra-ai/extensions/permissions-store");
    const runId = await createRun(newRunId());
    await expect(store.addExtensionCoOwner("agent_run", runId, ANNA, GRANTER, BAD_TABLE))
      .rejects.toThrow("skill_id");
    expect(await stored(runId)).toEqual({ shared: [], own: [] });
    expect(await sessionsOnLock(runId, true)).toBe(0);

    await add(runId, ANNA);
    expect(await stored(runId)).toEqual({ shared: [ANNA], own: [ANNA] });
  });

  // Red when a removal is kept although its hand-over failed: the person would
  // be gone from the shared table and could not be removed again.
  it("a failed hand-over leaves a removed co-owner in place", async () => {
    const store = await import("@cinatra-ai/extensions/permissions-store");
    const runId = await createRun(newRunId());
    await add(runId, ANNA);
    await add(runId, BEN);
    await expect(store.removeExtensionCoOwner("agent_run", runId, ANNA, BAD_TABLE))
      .rejects.toThrow("skill_id");
    expect(await stored(runId)).toEqual({ shared: [ANNA, BEN], own: [ANNA, BEN] });
  });

  // Red when the lock goes away or covers more than one resource: the two
  // changes would not wait, or the other run's change would wait with them.
  it("two changes to one run wait for each other and both count; another run does not wait", async () => {
    const runId = await createRun(newRunId(), GRANTER); // the removal may come first
    const otherRunId = await createRun(newRunId());
    await add(runId, ANNA);

    const release = await holdLock(lockKey(runId));
    let changes: Promise<unknown>[] = [];
    try {
      changes = [(await send(() => add(runId, BEN))).answer, (await send(() => remove(runId, ANNA))).answer];
      await vi.waitFor(async () => expect(await sessionsOnLock(runId, false)).toBe(2), 10_000);

      await (await send(() => add(otherRunId, CARA))).answer;
      expect(await stored(otherRunId)).toEqual({ shared: [CARA], own: [CARA] });
      expect(await sessionsOnLock(runId, false)).toBe(2);
      expect(await stored(runId)).toEqual({ shared: [ANNA], own: [ANNA] });
    } finally {
      await release();
    }
    const ended = await Promise.allSettled(changes);
    expect(ended.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await stored(runId)).toEqual({ shared: [BEN], own: [BEN] });
  }, 60_000);

  // Red when overlapping changes deadlock, or when one hand-over brings back a
  // person another change is removing.
  it("many overlapping changes to one run all end and leave both tables the same", async () => {
    const [, ...people] = USERS;
    for (let round = 0; round < 20; round++) {
      // With an owner, so both removals may come before the first addition.
      const runId = await createRun(newRunId(), GRANTER);
      const [first, second, ...added] = people;
      await add(runId, first);
      await add(runId, second);
      const changes = [(await send(() => remove(runId, first))).answer];
      for (const id of added) changes.push((await send(() => add(runId, id))).answer);
      changes.push((await send(() => remove(runId, second))).answer);
      const ended = await Promise.allSettled(changes);
      expect(ended.filter((r) => r.status === "rejected")).toEqual([]);
      expect(await stored(runId)).toEqual({ shared: added, own: added });
    }
  }, 120_000);

  // Red when a change that fails after taking the lock keeps it: the next one
  // would wait until its time is up.
  it("an error behind the lock frees it for the change that waits", async () => {
    const runId = await createRun(newRunId());
    const release = await holdLock(lockKey(runId));
    let failing: Promise<unknown> = Promise.resolve();
    let waiting: Promise<unknown> = Promise.resolve();
    try {
      failing = (await send(() => add(runId, "user-that-does-not-exist"))).answer;
      await vi.waitFor(async () => expect(await sessionsOnLock(runId, false)).toBe(1), 10_000);
      waiting = (await send(() => add(runId, ANNA))).answer;
      await vi.waitFor(async () => expect(await sessionsOnLock(runId, false)).toBe(2), 10_000);
    } finally {
      await release();
    }
    const ended = await Promise.allSettled([failing, waiting]);
    expect(ended.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(await stored(runId)).toEqual({ shared: [ANNA], own: [ANNA] });
    expect(await sessionsOnLock(runId, true)).toBe(0);
  }, 60_000);
});

describe.skipIf(!hasDb)("access policy with its hand-over, on a real database (cinatra#6973)", () => {
  // Red when a saved policy stops reaching the column that access is decided from.
  it("a saved policy is stored and in force", async () => {
    const { readAgentRunById, readAgentTemplateById } = await import("../store");
    const runId = await createRun(newRunId());
    const templateId = (await readAgentRunById(runId))!.templateId;

    await savePolicy("agent_run", runId, policy("admin"));
    expect((await readAgentRunById(runId))!.authPolicy).toEqual(policy("admin"));
    expect(await storedPolicy("agent_run", runId)).toEqual(policy("admin"));

    await savePolicy("agent_template", templateId, policy("workspace"));
    expect((await readAgentTemplateById(templateId))!.agentAuthPolicy).toEqual(policy("workspace"));
    expect(await storedPolicy("agent_template", templateId)).toEqual(policy("workspace"));
  });

  // Red when an update that changes no row counts as saved, or when the wider
  // policy stays stored after it: a guard would then read what is not in force.
  it.each([
    ["agent_run", "agent_runs"],
    ["agent_template", "agent_templates"],
  ] as const)("%s: a save of a resource that is gone by then fails and keeps the stored policy", async (kind, ownTable) => {
    const { readAgentRunById } = await import("../store");
    const runId = await createRun(newRunId());
    const id = kind === "agent_run" ? runId : (await readAgentRunById(runId))!.templateId;
    await savePolicy(kind, id, policy("owner"));
    await db.query(`DELETE FROM ${table("agent_runs")} WHERE id = $1`, [runId]);
    await db.query(`DELETE FROM ${table(ownTable)} WHERE id = $1`, [id]);

    let failure: unknown = null;
    await savePolicy(kind, id, policy("workspace")).catch((error) => (failure = error));
    expect(String(failure)).toContain(missingPolicyTarget(kind));
    expect(await storedPolicy(kind, id)).toEqual(policy("owner"));
  });

  // Red when two saves can end with one policy stored and the other in force, or
  // when none of them is.
  it("overlapping saves of one run end with the stored policy in force", async () => {
    const { readAgentRunById } = await import("../store");
    const runId = await createRun(newRunId());
    for (let round = 0; round < 20; round++) {
      // Not one of the three below, so a save that does nothing is seen.
      await savePolicy("agent_run", runId, { ...policy("owner"), allowRunSharing: false });
      const saves: Promise<unknown>[] = [];
      for (const token of ["owner", "admin", "workspace"] as const) {
        saves.push((await send(() => savePolicy("agent_run", runId, policy(token)))).answer);
      }
      const ended = await Promise.allSettled(saves);
      expect(ended.filter((r) => r.status === "rejected")).toEqual([]);
      const end = await storedPolicy("agent_run", runId);
      expect([policy("owner"), policy("admin"), policy("workspace")]).toContainEqual(end);
      expect((await readAgentRunById(runId))!.authPolicy).toEqual(end);
    }
  }, 60_000);

  // Red when an installation stores or hands over its own policy once more after
  // a person has narrowed the access: the wider one would be back in both places.
  it.each(["agent_run", "agent_template"] as const)(
    "%s: an installation that is still going keeps the access a person has set since",
    async (kind) => {
      const { getExtensionKindHooks } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
      const { writeExtensionInstallAccessAtomic } = await import("@cinatra-ai/extensions/permissions-store");
      const id = await createResource(kind);
      policyIds.push(id);
      const hooks = await getExtensionKindHooks(kind);
      const install = () =>
        writeExtensionInstallAccessAtomic({
          resourceKind: kind,
          resourceId: id,
          policy: policy("workspace"),
          installedByUserId: ANNA,
          coOwners: [],
        });
      // Nobody changes anything in between: the installed access is in force.
      await install();
      await hooks.savePolicy!(id, policy("workspace"), true);
      expect(await inForce(kind, id)).toEqual(policy("workspace"));

      await install();
      await hooks.savePolicy!(id, policy("owner")); // the person
      let left: unknown = null;
      await hooks.savePolicy!(id, policy("workspace"), true).catch((error) => (left = error));
      if (kind === "agent_run") expect(String(left)).toContain("cinatra.the_access_was_changed_since");
      else expect(left).toBeNull();
      expect(await inForce(kind, id)).toEqual(policy("owner"));
      expect(await storedPolicy(kind, id)).toEqual(policy("owner"));
    },
  );
});

describe.skipIf(!hasDb)("two co-owners who remove each other, on a real database (cinatra#6973)", () => {
  // Red when the removal does not look behind the lock whether the person who
  // makes it still may: both would count and nobody would be left.
  it.each([
    ["agent_run", RUN_TABLE],
    ["agent_template", undefined],
  ] as const)("%s: exactly one removal counts", async (kind, ownTable) => {
    const store = await import("@cinatra-ai/extensions/permissions-store");
    const id = await createResource(kind);
    for (const user of [ANNA, BEN]) await store.addExtensionCoOwner(kind, id, user, GRANTER, ownTable);

    const release = await holdLock(lockKey(id, kind));
    const removals: Promise<unknown>[] = [];
    try {
      for (const [by, whom] of [[ANNA, BEN], [BEN, ANNA]]) {
        const { answer } = await send(() => store.removeExtensionCoOwner(kind, id, whom, ownTable, by));
        removals.push(answer);
      }
    } finally {
      await release();
    }
    const ended = await Promise.allSettled(removals);
    const refused = ended.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(String(refused[0].reason)).toContain("cinatra.may_not_change_the_access_any_more");
    const left = (await store.readExtensionCoOwners(kind, id)).map((c) => c.userId);
    expect(left).toEqual([ended[0].status === "fulfilled" ? ANNA : BEN]);
    if (kind === "agent_run") expect(await stored(id)).toEqual({ shared: left, own: left });
  });
});

describe.skipIf(!hasDb)("a run's owner and its only co-owner, on a real database (cinatra#6973)", () => {
  type Change = () => Promise<unknown>;
  const store = () => import("@cinatra-ai/extensions/permissions-store");
  const runs = () => import("../store");
  const ownerOf = async (runId: string) =>
    (await db.query(`SELECT run_by FROM ${table("agent_runs")} WHERE id = $1`, [runId])).rows[0].run_by;

  /** ANNA's run with BEN as its co-owner; both changes wait, then run in this order. */
  async function together(changes: (runId: string) => Change[]) {
    const runId = await createRun(newRunId(), ANNA);
    await add(runId, BEN);
    const release = await holdLock(lockKey(runId));
    const answers: Promise<Results>[] = [];
    try {
      for (const change of changes(runId)) {
        answers.push((await send(async () => void (await change()))).answer);
        await vi.waitFor(async () => expect(await sessionsOnLock(runId, false)).toBe(answers.length), 4_000);
      }
    } finally {
      await release();
    }
    const results = (await Promise.allSettled(answers)).map((answer) => {
      if (answer.status === "rejected") return String(answer.reason);
      const statements = answer.value;
      // Only clearRunOwner reads allowed before its UPDATE.
      return statements[2].rows[0]?.allowed === undefined
        ? "fulfilled"
        : statements[3].rows.length;
    });
    const { shared, own } = await stored(runId);
    expect(own).toEqual(shared);
    return { owner: await ownerOf(runId), coOwners: shared, results };
  }
  const removesBen = (id: string): Change => async () =>
    (await store()).removeExtensionCoOwner("agent_run", id, BEN, RUN_TABLE, ANNA);
  const benLeaves = (id: string): Change => async () =>
    (await store()).removeExtensionCoOwner("agent_run", id, BEN, RUN_TABLE, BEN);
  const removesAnna = (id: string): Change => async () => (await runs()).clearRunOwner(id, BEN);
  const annaLeaves = (id: string): Change => async () => (await runs()).clearRunOwner(id, ANNA);

  // Red when either side does not look again behind the lock, or when taking the
  // owner off takes no lock: both would count and nobody would be left.
  it("who remove each other: the first removal counts, the second does not", async () => {
    expect(await together((id) => [removesBen(id), removesAnna(id)])).toEqual({
      owner: ANNA, coOwners: [], results: ["fulfilled", 0],
    });
    expect(await together((id) => [removesAnna(id), removesBen(id)])).toEqual({
      owner: null, coOwners: [BEN], results: [1, expect.stringContaining("cinatra.may_not_change_the_access_any_more")],
    });
  }, 30_000);

  // Red when a run can lose its last person because both leave it at once.
  it("who both leave: the second stays", async () => {
    expect(await together((id) => [benLeaves(id), annaLeaves(id)])).toEqual({
      owner: ANNA, coOwners: [], results: ["fulfilled", 0],
    });
    expect(await together((id) => [annaLeaves(id), benLeaves(id)])).toEqual({
      owner: null, coOwners: [BEN], results: [1, expect.stringContaining("cinatra.nobody_would_keep_the_run")],
    });
  }, 30_000);

  it("reports a missing run when the read allowed the change but the update missed", async () => {
    const { clearRunOwner } = await runs();
    overlap.missedUpdate = true;
    try {
      expect(await clearRunOwner(newRunId(), ANNA)).toBe("not_found");
    } finally {
      overlap.missedUpdate = false;
    }
  });

  it("taking the owner off names why it did not happen", async () => {
    const { clearRunOwner } = await runs();
    const runId = await createRun(newRunId(), ANNA);
    expect(await clearRunOwner(runId, ANNA)).toBe("last_owner");
    await add(runId, BEN);
    expect(await clearRunOwner(runId, CARA)).toBe("forbidden");
    expect(await ownerOf(runId)).toBe(ANNA);
    expect(await clearRunOwner(runId, BEN)).toBe("cleared");
    expect(await ownerOf(runId)).toBeNull();
    expect(await clearRunOwner(newRunId(), ANNA)).toBe("not_found");
  });

  // Red when a change waits for the lock until the bridge gives up after 30 s,
  // with the whole process standing still.
  it("a change that does not get the lock fails after a few seconds and stores nothing", async () => {
    const runId = await createRun(newRunId(), ANNA);
    const release = await holdLock(lockKey(runId));
    const started = Date.now();
    let failure: unknown = null;
    try {
      await add(runId, BEN).catch((error) => (failure = error));
    } finally {
      await release();
    }
    expect(String(failure)).toContain("lock timeout");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await stored(runId)).toEqual({ shared: [], own: [] });
  }, 40_000);
});

type Kind = "agent_run" | "agent_template";

const missingPolicyTarget = (kind: Kind) =>
  kind === "agent_template" ? "is missing" : "cinatra.access_resource_is_gone";

async function accessChanges(kind: Kind, id: string) {
  const store = await import("@cinatra-ai/extensions/permissions-store");
  const own = kind === "agent_run" ? RUN_TABLE : undefined;
  policyIds.push(id);
  const sync = [
    () => store.addExtensionCoOwner(kind, id, BEN, GRANTER, own),
    () => store.removeExtensionCoOwner(kind, id, BEN, own),
    () => store.setExtensionInstalledBy(kind, id, GRANTER),
  ];
  const policies = [
    () => savePolicy(kind, id, policy("workspace")),
    () => store.writeExtensionInstallAccessAtomic({
      resourceKind: kind, resourceId: id, installedByUserId: GRANTER,
      policy: policy("owner"), coOwners: [{ userId: BEN, grantedBy: GRANTER }],
    }),
  ];
  if (own) sync.push(...policies, () => store.handOverStoredCoOwners(kind, id, own));
  return { sync, asyncWrites: own ? [] : policies };
}

async function expectNoAccess(kind: Kind, id: string) {
  const store = await import("@cinatra-ai/extensions/permissions-store");
  expect(await store.readExtensionCoOwners(kind, id)).toEqual([]);
  expect(await storedPolicy(kind, id)).toBeNull();
  if (kind === "agent_run") expect((await stored(id)).own).toEqual([]);
}

describe.skipIf(!hasDb)("access while a resource is unavailable", () => {
  it.each(["agent_run", "agent_template"] as const)("%s is already gone", async (kind) => {
    const id = randomUUID();
    const { sync, asyncWrites } = await accessChanges(kind, id);
    for (const change of sync) {
      await expect(change()).rejects.toThrow("cinatra.access_resource_is_gone");
      await expectNoAccess(kind, id);
    }
    for (const change of asyncWrites) {
      await expect(change()).rejects.toThrow(missingPolicyTarget(kind));
      await expectNoAccess(kind, id);
    }
  });

  it.each(["agent_run", "agent_template"] as const)("%s row blocks all changes until timeout or release", async (kind) => {
    const id = await createResource(kind);
    const { sync, asyncWrites } = await accessChanges(kind, id);
    const answers: Promise<Results>[] = [];
    let settled = 0;
    await db.query("BEGIN");
    let waiting: Promise<PromiseSettledResult<void>[]>;
    try {
      expect((await db.query(`SELECT id FROM ${table(kind + "s")} WHERE id = $1 FOR UPDATE`, [id])).rowCount).toBe(1);
      const started = Date.now();
      waiting = Promise.allSettled(asyncWrites.map((change) => change().finally(() => { settled++; })));
      for (const change of sync) answers.push((await send(change)).answer);
      const ended = await Promise.allSettled(answers);
      for (const answer of ended) {
        expect(answer.status).toBe("rejected");
        if (answer.status === "rejected") expect(String(answer.reason)).toContain("lock timeout");
      }
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(settled).toBe(0);
      await expectNoAccess(kind, id);
    } finally {
      await db.query("ROLLBACK");
    }
    if (kind === "agent_template") {
      expect((await waiting).map((answer) => answer.status)).toEqual(["fulfilled", "fulfilled"]);
      const saved = await storedPolicy(kind, id);
      expect([policy("owner"), policy("workspace")]).toContainEqual(saved);
      expect(await inForce(kind, id)).toEqual(saved);
    }
  }, 30_000);

  it("a refused template deletion keeps its access", async () => {
    const { deleteAgentTemplate } = await import("../store");
    const store = await import("@cinatra-ai/extensions/permissions-store");
    const id = await createResource("agent_template");
    await savePolicy("agent_template", id, policy("owner"));
    await store.addExtensionCoOwner("agent_template", id, BEN, GRANTER);
    await expect(deleteAgentTemplate(id)).rejects.toThrow();
    expect(await inForce("agent_template", id)).toEqual(policy("owner"));
    expect(await storedPolicy("agent_template", id)).toEqual(policy("owner"));
    expect((await store.readExtensionCoOwners("agent_template", id)).map((row) => row.userId)).toEqual([BEN]);
  });

  it.each([
    ["delete", "agent_template"],
    ["purge", "agent_template"],
    ["purge", "agent_run"],
    ["force", "agent_run"],
    ["save", "agent_run"],
    ["save", "agent_template"],
  ] as const)("%s leaves no access for a deleted %s", async (road, kind) => {
    const agents = await import("../store");
    const { removeReferencingRunRows } = await import("../store-force-delete-runs");
    const store = await import("@cinatra-ai/extensions/permissions-store");
    const runId = await createRun(newRunId());
    const templateId = (await agents.readAgentRunById(runId))!.templateId;
    const id = kind === "agent_run" ? runId : templateId;
    const packageName = (await agents.readAgentTemplateById(templateId))!.packageName!;
    if (road === "delete") await db.query(`DELETE FROM ${table("agent_runs")} WHERE id = $1`, [runId]);
    await savePolicy(kind, id, policy("owner"));

    // Stop purge on a co-owner so a save could still take the policy lock first.
    if (road === "save") await store.addExtensionCoOwner(kind, id, BEN, GRANTER, kind === "agent_run" ? RUN_TABLE : undefined);
    // The old plain delete waited at DELETE after cleanup. Purge and force
    // wait on the policy after clearing co-owners. A new grant could survive both.
    await db.query("BEGIN");
    let deletion: Promise<unknown>;
    let change: Promise<unknown>;
    try {
      const lock = road === "delete"
        ? `SELECT id FROM ${table("agent_templates")} WHERE id = $1 FOR UPDATE`
        : `SELECT resource_id FROM ${table(road === "save" ? "extension_co_owners" : "extension_access_policy")}
           WHERE resource_id = $1 FOR UPDATE`;
      expect((await db.query(lock, [id])).rowCount).toBe(1);
      deletion = road === "delete" ? agents.deleteAgentTemplate(templateId)
        : road === "purge" || road === "save" ? agents.purgeAgentTemplateAtomic(packageName)
        : removeReferencingRunRows(templateId);
      deletion.catch(() => {});
      const blocked = async (pid?: number) => {
        const res = await db.query(
          `SELECT pid FROM pg_locks WHERE NOT granted
             AND COALESCE($1::int, pg_backend_pid()) = ANY(pg_blocking_pids(pid))`,
          [pid ?? null],
        );
        return res.rows[0]?.pid as number | undefined;
      };
      const deleting = await vi.waitFor(async () => {
        const pid = await blocked();
        expect(pid).toBeDefined();
        return pid;
      }, 4_000);
      const write = road === "save"
        ? () => savePolicy(kind, id, policy("workspace"))
        : () => store.addExtensionCoOwner(kind, id, BEN, GRANTER, kind === "agent_run" ? RUN_TABLE : undefined);
      change = road === "save" && kind === "agent_template" ? write() : (await send(write)).answer;
      // Let the change either finish or reach the row held by the deletion.
      let finished = false;
      const done = () => { finished = true; };
      void change.then(done, done);
      await vi.waitFor(async () => {
        if (!finished) expect(await blocked(deleting)).toBeDefined();
      }, 4_000);
    } finally {
      await db.query("ROLLBACK");
    }
    const [deleted, changed] = await Promise.allSettled([deletion, change]);
    for (const result of [deleted, changed]) {
      if (result.status === "rejected") expect(String(result.reason)).not.toContain("deadlock detected");
    }
    expect(deleted.status).toBe("fulfilled");
    if (road === "save") expect(changed.status).toBe("rejected");
    if (changed.status === "rejected") {
      expect(String(changed.reason)).toContain(road === "save" ? missingPolicyTarget(kind) : "cinatra.access_resource_is_gone");
    }
    const resource = kind === "agent_run" ? "agent_runs" : "agent_templates";
    expect((await db.query(`SELECT id FROM ${table(resource)} WHERE id = $1`, [id])).rows).toEqual([]);
    await expectNoAccess(kind, id);
  }, 30_000);
});
