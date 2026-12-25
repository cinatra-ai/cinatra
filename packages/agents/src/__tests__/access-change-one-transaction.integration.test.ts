/**
 * A change of access and its hand-over to the place a kind decides access from,
 * on a real database (cinatra#6973): the policy and the co-owners of a run, the
 * policy of a template and of a skill.
 *
 * Each change is ONE transaction, for runs and templates behind a lock per
 * resource, for skills behind the catalog's lock. A mocked runner can only show
 * which statements are sent; whether Postgres really undoes, waits and lets go
 * is proven here, with the statements the store sends.
 *
 * The store sends them through the synchronous bridge, which parks this thread
 * until the answer is there, so two changes can never overlap inside one test
 * process. The overlapping cases therefore send the SAME statements through the
 * bridge's async twin (`runPostgresQueriesAsync`, same input); the others use
 * the bridge itself.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { AgentAuthPolicy } from "../auth-policy";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/** While set, the store's locked changes are collected here instead of run in turn. */
const overlap = vi.hoisted(() => ({ writes: null as Promise<unknown>[] | null }));

vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (input: Parameters<typeof real.runPostgresQueriesSync>[0]) => {
      const isChange = input.queries.some((q) => q.text.includes("pg_advisory_xact_lock"));
      if (!overlap.writes || !isChange) return real.runPostgresQueriesSync(input);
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
  await db.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [USERS]);
  await db.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await db.end();
});

/** A run in the database; without a call the id names no run yet. */
async function createRun(id: string): Promise<string> {
  const { createAgentRun, createAgentTemplate } = await import("../store");
  const templateId = `t_${randomUUID()}`;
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
async function send(change: () => Promise<void>): Promise<{ answer: Promise<unknown> }> {
  const writes: Promise<unknown>[] = [];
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

/** A skill package with its skills in the catalog, removed again by the caller. */
async function createSkills(count: number) {
  const { readSkillCatalogFromDatabase, replaceSkillCatalogInDatabase } = await import("@/lib/database");
  const before = readSkillCatalogFromDatabase();
  const packageId = `custom:access-change-${randomUUID()}`;
  const skillIds = Array.from({ length: count }, (_, i) => `${packageId}:${i}`);
  const row = { slug: "access-change", name: "Access change", description: "", isCustom: true };
  replaceSkillCatalogInDatabase({
    skillPackages: [...before.skillPackages, { ...row, id: packageId, packageId }],
    skills: [
      ...before.skills,
      ...skillIds.map((id) => ({
        ...row,
        id,
        content: "",
        packageId,
        packageName: row.name,
        packageSlug: row.slug,
        ownerUserId: ANNA,
        prefillText: "-", // no job is queued for this row
      })),
    ],
  } as Parameters<typeof replaceSkillCatalogInDatabase>[0]);
  return {
    packageId,
    skillIds,
    remove: async () => {
      await db.query(`DELETE FROM ${table("skills")} WHERE id = ANY($1)`, [skillIds]);
      await db.query(`DELETE FROM ${table("skill_packages")} WHERE id = $1`, [packageId]);
    },
  };
}
async function payload(name: "skills" | "skill_packages", id: string) {
  const res = await db.query(`SELECT payload::jsonb AS payload FROM ${table(name)} WHERE id = $1`, [id]);
  return res.rows[0]?.payload;
}
/** The policy at the place the kind decides access from. */
async function inForce(kind: "agent_run" | "agent_template" | "skill" | "skill_package", id: string) {
  const { readAgentRunById, readAgentTemplateById } = await import("../store");
  if (kind === "agent_run") return (await readAgentRunById(id))?.authPolicy;
  if (kind === "agent_template") return (await readAgentTemplateById(id))?.agentAuthPolicy;
  return (await payload(kind === "skill" ? "skills" : "skill_packages", id))?.accessPolicy;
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
const lockKey = (runId: string) => `cinatra-extension-access:agent_run:${runId}`;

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
    const runId = newRunId(); // no such run yet: the run's own table refuses the row
    let failure: unknown = null;
    await add(runId, ANNA).catch((error) => (failure = error));
    expect(String(failure)).toContain("run_co_owners_run_id_fkey");
    expect(await stored(runId)).toEqual({ shared: [], own: [] });
    expect(await sessionsOnLock(runId, true)).toBe(0);

    await createRun(runId);
    await add(runId, ANNA);
    expect(await stored(runId)).toEqual({ shared: [ANNA], own: [ANNA] });
  });

  // Red when a removal is kept although its hand-over failed: the person would
  // be gone from the shared table and could not be removed again.
  it("a failed hand-over leaves a removed co-owner in place", async () => {
    const runId = newRunId();
    await db.query(
      `INSERT INTO ${table("extension_co_owners")} (resource_kind, resource_id, user_id, granted_by)
       VALUES ('agent_run', $1, $2, $4), ('agent_run', $1, $3, $4)`,
      [runId, ANNA, BEN, GRANTER],
    );
    let failure: unknown = null;
    await remove(runId, ANNA).catch((error) => (failure = error));
    expect(String(failure)).toContain("run_co_owners_run_id_fkey");
    expect((await stored(runId)).shared).toEqual([ANNA, BEN]);
  });

  // Red when the lock goes away or covers more than one resource: the two
  // changes would not wait, or the other run's change would wait with them.
  it("two changes to one run wait for each other and both count; another run does not wait", async () => {
    const runId = await createRun(newRunId());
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
      const runId = await createRun(newRunId());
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
    expect(String(failure)).toContain("cinatra.access_resource_is_gone");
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
  it.each(["agent_run", "agent_template", "skill", "skill_package"] as const)(
    "%s: an installation that is still going keeps the access a person has set since",
    async (kind) => {
      const { getExtensionKindHooks } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
      const { writeExtensionInstallAccessAtomic } = await import("@cinatra-ai/extensions/permissions-store");
      const { readAgentRunById } = await import("../store");
      const skill = await createSkills(1);
      const runId = await createRun(newRunId());
      const id = {
        agent_run: runId,
        agent_template: (await readAgentRunById(runId))!.templateId,
        skill: skill.skillIds[0],
        skill_package: skill.packageId,
      }[kind];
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
      try {
        // Nobody changes anything in between: the installed access is in force.
        await install();
        await hooks.savePolicy!(id, policy("workspace"), true);
        expect(await inForce(kind, id)).toEqual(policy("workspace"));

        await install();
        await hooks.savePolicy!(id, policy("owner")); // the person
        let left: unknown = null;
        await hooks.savePolicy!(id, policy("workspace"), true).catch((error) => (left = error));
        await hooks.afterInstallerSet?.(id, ANNA);
        expect(String(left)).toContain("cinatra.the_access_was_changed_since");
        expect(await inForce(kind, id)).toEqual(policy("owner"));
        expect(await storedPolicy(kind, id)).toEqual(policy("owner"));
      } finally {
        await skill.remove();
      }
    },
  );

  // Red when a save writes back more of the catalog than its own row: both saves
  // read the catalog before either writes, so the later one would undo the other.
  it.each(["skill", "skill_package"] as const)(
    "%s: two overlapping saves of different ones both stay in force",
    async (kind) => {
      const first = await createSkills(2);
      const second = await createSkills(1);
      const ids = kind === "skill" ? first.skillIds : [first.packageId, second.packageId];
      policyIds.push(...ids);
      const { getExtensionKindHooks } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
      const hooks = await getExtensionKindHooks(kind);
      try {
        for (const id of ids) await hooks.savePolicy!(id, policy("workspace"));
        const release = await holdLock("cinatra:skill-upload-consent"); // the catalog's lock
        const saves: Promise<unknown>[] = [];
        try {
          for (const id of ids) saves.push((await send(() => hooks.savePolicy!(id, policy("owner")))).answer);
        } finally {
          await release();
        }
        await Promise.all(saves);
        for (const id of ids) {
          expect(await inForce(kind, id)).toEqual(policy("owner"));
          expect(await storedPolicy(kind, id)).toEqual(policy("owner"));
        }
      } finally {
        await first.remove();
        await second.remove();
      }
    },
  );

  // Red when a save of a skill stops changing its label with the access, or when
  // it touches a field of the row that is not its own.
  it("a saved skill keeps its other fields and gets the label of its new access", async () => {
    const { writeSkillAccessPolicy } = await import("@cinatra-ai/skills/store");
    const skill = await createSkills(1);
    try {
      const [id] = skill.skillIds;
      const before = await payload("skills", id);
      await writeSkillAccessPolicy(id, policy("workspace"));
      const wide = await payload("skills", id);
      expect(wide).toEqual({ ...before, accessPolicy: policy("workspace"), level: wide.level, scope: wide.scope });
      expect(wide.level).toBe("workspace");
      await writeSkillAccessPolicy(id, policy("owner"));
      expect(await payload("skills", id)).toMatchObject({ level: "personal", scope: ANNA });
    } finally {
      await skill.remove();
    }
  });

  // Red when the skill store stops committing the stored policy with its catalog
  // row: the row would keep a policy although storing it failed.
  it("a skill keeps its access when the stored policy cannot be written", async () => {
    const { writeSkillAccessPolicy } = await import("@cinatra-ai/skills/store");
    const { extensionAccessPolicyUpsert } = await import("@cinatra-ai/extensions/permissions-store");
    const skill = await createSkills(1);
    const [skillId] = skill.skillIds;
    policyIds.push(skillId);
    try {
      const store = (kind: string, token: "owner" | "workspace") =>
        writeSkillAccessPolicy(skillId, policy(token), [
          extensionAccessPolicyUpsert(kind as "skill", skillId, policy(token)),
        ]);
      expect(await store("skill", "owner")).toEqual({ ok: true });
      expect(await inForce("skill", skillId)).toEqual(policy("owner"));
      expect(await storedPolicy("skill", skillId)).toEqual(policy("owner"));

      let failure: unknown = null;
      await store("no such kind", "workspace").catch((error) => (failure = error));
      expect(String(failure)).toContain("extension_access_policy_kind_check");
      expect(await inForce("skill", skillId)).toEqual(policy("owner"));
    } finally {
      await skill.remove();
    }
  });
});
