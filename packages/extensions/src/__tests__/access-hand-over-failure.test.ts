/**
 * A change of access that does not reach the place a kind decides access from is
 * answered as a failure, and making the same change again puts it in force
 * (cinatra#6973).
 *
 * The real server actions, kind hooks and permissions store run here. Only the
 * leaves are stand-ins: the database runner is an in-memory copy of the tables
 * these actions write (it undoes a failed transaction, as the real one does),
 * and the skill writers stand for their catalog transaction. What only a real
 * database can show (the lock, the order of two changes, the undoing itself) is
 * in packages/agents/src/__tests__/access-change-one-transaction.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";

const OWNER = "user-owner";
const FRIEND = "user-friend";
const ID = "resource-1";
const INTERNAL = "the database refused the connection";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const session = { userId: OWNER };
vi.mock("@/lib/auth-session", () => ({
  getActorContext: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: session.userId,
    platformRole: "member",
    organizationId: null,
  })),
  requireAuthSession: vi.fn(),
}));

// The person who is added exists and is human.
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: FRIEND }] }) }) }),
  },
  betterAuthUsers: {},
}));

vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));

// --- the tables ------------------------------------------------------------
type Tables = {
  /** `kind:id` -> stored policy */
  policies: Record<string, unknown>;
  /** the polymorphic co-owner table, `kind:id` -> user ids */
  coOwners: Record<string, string[]>;
  /** each kind's own co-owner table, table name -> user ids */
  own: Record<string, string[]>;
};
let tables: Tables;
const failing = { handOver: false };

type Query = { text: string; values: unknown[] };
const { runQueries } = vi.hoisted(() => ({
  runQueries: { now: (_input: { queries: Query[]; transaction?: boolean }): unknown => [] },
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: (input: { queries: Query[]; transaction?: boolean }) => runQueries.now(input),
}));
runQueries.now = (input) => {
  const before = structuredClone(tables);
  const run = ({ text, values }: Query) => {
    const key = `${values[0]}:${values[1]}`;
    const ownTable = /(?:DELETE FROM|INSERT INTO) "cinatra"\."((?:run|skill|skill_package)_co_owners)"/.exec(text)?.[1];
    if (ownTable) {
      if (failing.handOver) throw new Error(INTERNAL);
      const stored = tables.coOwners[key] ?? [];
      const held = tables.own[ownTable] ?? [];
      tables.own[ownTable] = text.startsWith("DELETE")
        ? held.filter((u) => stored.includes(u))
        : [...new Set([...held, ...stored])];
      return { rows: [] };
    }
    if (text.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (/UPDATE "cinatra"\."agent_(runs|templates)"/.test(text)) {
      if (handOver !== "works") throw new Error(INTERNAL); // the write fails, or finds no row
      inForce = JSON.parse(values[1] as string);
      return { rows: [{ written: 1 }] };
    }
    if (text.includes(`"extension_co_owners"`)) {
      const held = tables.coOwners[key] ?? [];
      if (text.startsWith("SELECT")) {
        return { rows: held.map((user_id) => ({ user_id, granted_by: OWNER, granted_at: new Date(0) })) };
      }
      tables.coOwners[key] = text.startsWith("DELETE")
        ? held.filter((u) => u !== values[2])
        : [...new Set([...held, values[2] as string])];
      return { rows: [] };
    }
    if (text.includes("resource_id = ANY")) {
      const [kind, ids] = values as [string, string[]];
      return {
        rows: ids
          .filter((id) => tables.policies[`${kind}:${id}`])
          .map((id) => ({ resource_id: id, policy: tables.policies[`${kind}:${id}`] })),
      };
    }
    if (text.includes("AND policy = $3::jsonb")) {
      const wanted = JSON.stringify(JSON.parse(values[2] as string));
      if (JSON.stringify(tables.policies[key]) !== wanted) throw new Error("changed since");
      return { rows: [{ unchanged: 1 }] };
    }
    if (text.startsWith("SELECT installed_by_user_id")) return { rows: [{ installed_by_user_id: OWNER }] };
    if (text.includes(`"extension_access_policy"`)) {
      tables.policies[key] = JSON.parse(values[2] as string);
      return { rows: [] };
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  try {
    return input.queries.map(run);
  } catch (err) {
    if (input.transaction) tables = before;
    throw err;
  }
};

// --- what each kind has in force -------------------------------------------
let inForce: unknown;
/** The policy in force on the template of the run that is shared. */
let templateInForce: AgentAuthPolicy;
/** "throws": the write fails. "nothing written": the resource is not there any more. */
let handOver: "works" | "throws" | "nothing written";
/** A skill store: its catalog row and `alongside` are one transaction. */
async function putInForce(_id: string, policy: unknown, alongside: Query[] = []) {
  if (handOver === "throws") throw new Error(INTERNAL);
  if (handOver === "nothing written") return { ok: false };
  runQueries.now({ queries: alongside, transaction: true });
  inForce = policy;
  return { ok: true };
}

vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async () => ({ id: ID, runBy: OWNER, templateId: "tpl-1", orgId: null }),
  readAgentTemplateById: async () => ({
    id: "tpl-1",
    creatorId: OWNER,
    agentAuthPolicy: templateInForce,
  }),
}));
vi.mock("@cinatra-ai/skills/store", () => ({
  writeSkillAccessPolicy: (id: string, p: unknown, q?: Query[]) => putInForce(id, p, q),
  writeSkillPackageAccessPolicy: (id: string, p: unknown, q?: Query[]) => putInForce(id, p, q),
  setSkillPackageInstalledBy: vi.fn(),
}));
vi.mock("@cinatra-ai/skills/skill-packages", () => ({
  readSkillsCatalogSnapshot: async () => ({
    skills: [{ id: ID, isCustomSkill: true, ownerUserId: OWNER }],
    skillPackages: [{ id: ID, packageId: ID }],
  }),
  resolveEffectiveSkillAccessPolicy: () => policy("workspace"),
}));

function policy(token: string): AgentAuthPolicy {
  const selection = [token] as unknown as AgentAuthPolicy["runListVisibility"];
  return {
    runListVisibility: selection,
    runDataVisibility: selection,
    runExecuteVisibility: selection,
    allowRunSharing: true,
  };
}

import {
  addExtensionCoOwner,
  removeExtensionCoOwner,
  saveExtensionAccessPolicy,
} from "../permissions-actions";
import { setExtensionInstallAccess } from "../install-access-contract";

const NARROW = policy("owner");
const FAILURE = { ok: false, error: "not_in_force" };

beforeEach(() => {
  session.userId = OWNER;
  failing.handOver = false;
  handOver = "works";
  inForce = policy("workspace");
  // A run's template lets it be shared, so a co-owner may be added.
  templateInForce = policy("workspace");
  tables = { policies: {}, coOwners: {}, own: {} };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

// Red when the action answers success after a failed hand-over, when it leaves a
// policy stored that is not in force, or when it passes the cause on.
describe.each(["agent_run", "agent_template", "skill", "skill_package"])(
  "saving the access of a %s",
  (kind) => {
    it("answers with a failure when the hand-over fails, and saving again puts it in force", async () => {
      handOver = "throws";
      const failed = await saveExtensionAccessPolicy(kind, ID, NARROW);
      expect(failed).toEqual(FAILURE);
      expect(JSON.stringify(failed)).not.toContain(INTERNAL);
      expect(inForce).toEqual(policy("workspace"));
      expect(tables.policies).toEqual({});

      handOver = "works";
      expect(await saveExtensionAccessPolicy(kind, ID, NARROW)).toEqual({ ok: true });
      expect(inForce).toEqual(NARROW);
      expect(tables.policies[`${kind}:${ID}`]).toEqual(NARROW);
    });

    // Red when an ordinary save stops storing the access or handing it over.
    it("stores the access and puts it in force when nothing fails", async () => {
      expect(await saveExtensionAccessPolicy(kind, ID, NARROW)).toEqual({ ok: true });
      expect(inForce).toEqual(NARROW);
      expect(tables.policies[`${kind}:${ID}`]).toEqual(NARROW);
    });
  },
);

// Red when an installation hands its policy over although a person has changed the
// access after the installation stored it: the wider policy would be back.
describe.each(["agent_run", "agent_template", "skill", "skill_package"] as const)(
  "installing a %s while a person narrows its access",
  (kind) => {
    const install = () =>
      setExtensionInstallAccess({
        kind,
        resourceId: ID,
        policy: policy("workspace"),
        installedByUserId: OWNER,
      });

    it("leaves the person's choice stored and in force", async () => {
      const run = runQueries.now;
      runQueries.now = (input) => {
        const result = run(input); // the installation stores its policy
        runQueries.now = run;
        tables.policies[`${kind}:${ID}`] = NARROW;
        inForce = NARROW;
        return result;
      };
      try {
        await install();
      } finally {
        runQueries.now = run;
      }
      expect(tables.policies[`${kind}:${ID}`]).toEqual(NARROW);
      expect(inForce).toEqual(NARROW);
    });

    it("puts the installed access in force when nobody changes it", async () => {
      inForce = NARROW;
      await install();
      expect(tables.policies[`${kind}:${ID}`]).toEqual(policy("workspace"));
      expect(inForce).toEqual(policy("workspace"));
    });
  },
);

// Red when a skill hook drops the store's "nothing written" answer.
describe.each(["skill", "skill_package"])("saving the access of a %s the catalog does not hold", (kind) => {
  it("answers with a failure and stores nothing", async () => {
    handOver = "nothing written";
    expect(await saveExtensionAccessPolicy(kind, ID, NARROW)).toEqual(FAILURE);
    expect(tables.policies).toEqual({});
  });
});

// Red when the co-owner check reads the stored policy of the template instead of
// the one in force: an installation can have stored a wider one that never came
// into force.
describe("adding a co-owner to a run whose template keeps runs with their owner", () => {
  it("is refused although a wider policy is stored for the template", async () => {
    templateInForce = NARROW;
    tables.policies["agent_template:tpl-1"] = policy("workspace");
    expect(await addExtensionCoOwner("agent_run", ID, FRIEND)).toEqual({
      ok: false,
      error: "scope_exceeds_parent",
    });
    expect(tables.coOwners).toEqual({});
  });
});

describe.each([
  ["agent_run", "run_co_owners"],
  ["skill", "skill_co_owners"],
  ["skill_package", "skill_package_co_owners"],
])("the co-owners of a %s", (kind, ownTable) => {
  const stored = () => tables.coOwners[`${kind}:${ID}`] ?? [];
  const listed = () => tables.own[ownTable] ?? [];

  // Red when a failed add answers success, or leaves the person stored but not
  // listed (the candidate search would then never offer them again).
  it("a failed add answers with a failure, stores nothing, and works when made again", async () => {
    failing.handOver = true;
    expect(await addExtensionCoOwner(kind, ID, FRIEND)).toEqual(FAILURE);
    expect(stored()).toEqual([]);
    expect(listed()).toEqual([]);

    failing.handOver = false;
    expect(await addExtensionCoOwner(kind, ID, FRIEND)).toEqual({ ok: true });
    expect(stored()).toEqual([FRIEND]);
    expect(listed()).toEqual([FRIEND]);
  });

  // Red when a failed removal answers success, or takes away the co-owner's own
  // right to try again while they are still let in.
  it("a co-owner whose own removal failed can remove themselves again", async () => {
    await addExtensionCoOwner(kind, ID, FRIEND);
    session.userId = FRIEND;

    failing.handOver = true;
    expect(await removeExtensionCoOwner(kind, ID, FRIEND)).toEqual(FAILURE);
    expect(stored()).toEqual([FRIEND]);
    expect(listed()).toEqual([FRIEND]);

    failing.handOver = false;
    expect(await removeExtensionCoOwner(kind, ID, FRIEND)).toEqual({ ok: true });
    expect(stored()).toEqual([]);
    expect(listed()).toEqual([]);
  });

  // Red when the install path stops handing its co-owners over, or when a
  // failed hand-over starts to break an installation that is already recorded.
  it("an installation hands its co-owners over, and a failure there does not break it", async () => {
    const install = () =>
      setExtensionInstallAccess({
        kind: kind as "agent_run",
        resourceId: ID,
        policy: NARROW,
        installedByUserId: OWNER,
        coOwnerUserIds: [FRIEND],
      });
    failing.handOver = true;
    await expect(install()).resolves.toBeUndefined();
    expect(listed()).toEqual([]);

    failing.handOver = false;
    await install();
    expect(listed()).toEqual([FRIEND]);
  });
});
