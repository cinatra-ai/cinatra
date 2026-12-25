/**
 * A change of access that does not reach the place a kind decides access from is
 * answered as a failure, and making the same change again puts it in force
 * (cinatra#6973).
 *
 * The real server actions, kind hooks and permissions store run here. Only the
 * leaves are stand-ins: the database runner is an in-memory copy of the tables
 * these actions write (it undoes a failed transaction, as the real one does),
 * and the run and skill writers record the policy that is in force.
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

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: (input: {
    queries: Array<{ text: string; values: unknown[] }>;
    transaction?: boolean;
  }) => {
    const before = structuredClone(tables);
    const run = ({ text, values }: { text: string; values: unknown[] }) => {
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
  },
}));

// --- what each kind has in force -------------------------------------------
let inForce: unknown;
/** "throws": the write fails. "nothing written": the skill store found no row. */
let handOver: "works" | "throws" | "nothing written";
async function putInForce(_id: string, policy: unknown) {
  if (handOver === "throws") throw new Error(INTERNAL);
  if (handOver === "nothing written") return { ok: false };
  inForce = policy;
  return { ok: true };
}

vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async () => ({ id: ID, runBy: OWNER, templateId: "tpl-1", orgId: null }),
  readAgentTemplateById: async () => ({
    id: "tpl-1",
    creatorId: OWNER,
    agentAuthPolicy: policy("workspace"),
  }),
  updateAgentRunAuthPolicy: (id: string, p: unknown) => putInForce(id, p),
  updateAgentTemplateAuthPolicy: (id: string, p: unknown) => putInForce(id, p),
}));
vi.mock("@cinatra-ai/skills/store", () => ({
  writeSkillAccessPolicy: (id: string, p: unknown) => putInForce(id, p),
  writeSkillPackageAccessPolicy: (id: string, p: unknown) => putInForce(id, p),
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
  tables = { policies: { "agent_template:tpl-1": policy("workspace") }, coOwners: {}, own: {} };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

// Red when the action answers success after a failed hand-over, when it returns
// early on a policy that is already stored, or when it passes the cause on.
describe.each(["agent_run", "agent_template", "skill", "skill_package"])(
  "saving the access of a %s",
  (kind) => {
    it("answers with a failure when the hand-over fails, and saving again puts it in force", async () => {
      handOver = "throws";
      const failed = await saveExtensionAccessPolicy(kind, ID, NARROW);
      expect(failed).toEqual(FAILURE);
      expect(JSON.stringify(failed)).not.toContain(INTERNAL);
      expect(inForce).toEqual(policy("workspace"));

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

// Red when a skill hook drops the store's "nothing written" answer.
describe.each(["skill", "skill_package"])("saving the access of a %s the catalog does not hold", (kind) => {
  it("answers with a failure", async () => {
    handOver = "nothing written";
    expect(await saveExtensionAccessPolicy(kind, ID, NARROW)).toEqual(FAILURE);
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
