/**
 * A change of access to a run or an agent template that does not reach the place
 * access is decided from is answered as a failure, and making the same change
 * again puts it in force (cinatra#6973).
 *
 * The real server actions, kind hooks and permissions store run here. Only the
 * leaves are stand-ins: the database runner is an in-memory copy of the tables
 * these actions write (it undoes a failed transaction, as the real one does).
 * What only a real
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

const session = { userId: OWNER, platformRole: "member" };
vi.mock("@/lib/auth-session", () => ({
  getActorContext: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: session.userId,
    platformRole: session.platformRole,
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
const GONE = "cinatra.access_resource_is_gone";
const TIMEOUT = "canceling statement due to lock timeout";
let afterInstall: (() => void) | undefined;
let fault: { transaction: number; cause: string } | undefined;
const failing = { handOver: false, sharedTable: false };
/** The person the run or the template belongs to, when the change is written. */
let ownerNow: string | null = null;

type Query = { text: string; values: unknown[] };
const { runQueries } = vi.hoisted(() => ({
  runQueries: { now: (_input: { queries: Query[]; transaction?: boolean }): unknown => [] },
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: (input: { queries: Query[]; transaction?: boolean }) => runQueries.now(input),
}));
runQueries.now = (input) => {
  const before = structuredClone(tables);
  const cause = input.transaction && fault && --fault.transaction === 0 ? fault.cause : undefined;
  const run = ({ text, values }: Query, index: number) => {
    if (cause === TIMEOUT && text.includes("pg_advisory_xact_lock")) throw new Error(cause);
    if (cause === INTERNAL && index === input.queries.length - 1) throw new Error(cause);
    if (text.includes("FOR UPDATE")) {
      if (cause === GONE) throw new Error(cause);
      return { rows: [{ present: 1 }] };
    }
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
    if (text.includes("pg_advisory_xact_lock") || text.startsWith("SET LOCAL")) return { rows: [] };
    if (/UPDATE "cinatra"\."agent_runs"/.test(text)) {
      if (handOver !== "works") throw new Error(INTERNAL);
      inForce = JSON.parse(values[1] as string);
      return { rows: [] };
    }
    if (text.includes("cinatra.may_not_change_the_access_any_more")) {
      const editors = [ownerNow, ...(tables.coOwners[key] ?? [])];
      if (!editors.includes(values[2] as string)) throw new Error("may not change the access any more");
      return { rows: [{ still: 1 }] };
    }
    if (text.includes("cinatra.nobody_would_keep_the_run")) {
      const others = (tables.coOwners[key] ?? []).filter((u) => u !== values[2]);
      if (!ownerNow && others.length === 0) throw new Error("nobody would keep the run");
      return { rows: [{ kept: 1 }] };
    }
    if (text.includes(`"extension_co_owners"`)) {
      if (failing.sharedTable && !text.startsWith("SELECT")) throw new Error(INTERNAL);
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
    const results = input.queries.map(run);
    if (input.transaction) afterInstall?.();
    return results;
  } catch (err) {
    if (input.transaction) tables = before;
    throw err;
  }
};

// --- what each kind has in force -------------------------------------------
let inForce: unknown;
/** The policy in force on the template of the run that is shared. */
let templateInForce: AgentAuthPolicy;
/** "fails": the run or the template cannot be written, or is not there any more. */
let handOver: "works" | "fails";
/** A skill store as it is: it writes its own catalog row in a step of its own. */
async function putInForce(_id: string, policy: unknown) {
  inForce = policy;
  return { ok: true };
}

async function oldWriter(id: string, policy: unknown) {
  if (handOver !== "works") throw new Error(INTERNAL);
  await putInForce(id, policy);
}

const writeTemplate = vi.fn(async (
  id: string, policy: AgentAuthPolicy, _schema: string, _installer?: string | null,
  coOwners: Array<{ userId: string }> = [],
) => {
  const cause = fault && --fault.transaction === 0 ? fault.cause : undefined;
  if (cause) throw new Error(cause);
  if (handOver === "fails" || (coOwners.length && failing.sharedTable)) throw new Error(INTERNAL);
  const key = `agent_template:${id}`;
  tables.policies[key] = policy;
  inForce = policy;
  if (coOwners.length) {
    tables.coOwners[key] = [...new Set([...(tables.coOwners[key] ?? []), ...coOwners.map((c) => c.userId)])];
  }
  afterInstall?.();
});

vi.mock("@cinatra-ai/agents/store", () => ({
  writeAgentTemplateAccessPolicy: (...args: Parameters<typeof writeTemplate>) => writeTemplate(...args),
  readAgentRunById: async () => ({ id: ID, runBy: OWNER, templateId: "tpl-1", orgId: null }),
  readAgentTemplateById: async () => ({
    id: "tpl-1",
    creatorId: OWNER,
    agentAuthPolicy: templateInForce,
  }),
  // The writers the save used before cinatra#6973, so that this test names the
  // wrong answer, not a missing export, when the old save is back.
  updateAgentRunAuthPolicy: oldWriter,
  updateAgentTemplateAuthPolicy: oldWriter,
}));
vi.mock("@cinatra-ai/skills/store", () => ({
  writeSkillAccessPolicy: putInForce,
  writeSkillPackageAccessPolicy: putInForce,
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
  setExtensionInstaller,
} from "../permissions-actions";
import { setExtensionInstallAccess } from "../install-access-contract";

const NARROW = policy("owner");
const FAILURE = { ok: false, error: "access_not_saved" };

beforeEach(() => {
  session.userId = OWNER;
  session.platformRole = "member";
  fault = undefined;
  afterInstall = undefined;
  writeTemplate.mockClear();
  ownerNow = OWNER;
  failing.handOver = false;
  failing.sharedTable = false;
  handOver = "works";
  inForce = policy("workspace");
  // A run's template lets it be shared, so a co-owner may be added.
  templateInForce = policy("workspace");
  tables = { policies: {}, coOwners: {}, own: {} };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const operations = ["save", "add", "remove", "installer", "install", "policy hand-over", "co-owner hand-over"] as const;
const cases = (["agent_run", "agent_template"] as const).flatMap((kind) =>
  operations
    .filter((operation) => kind === "agent_run" || !operation.endsWith("hand-over"))
    .flatMap((operation) => [GONE, TIMEOUT, INTERNAL].map((cause) => ({ kind, operation, cause }))),
);

it.each(cases)("$kind $operation when $cause", async ({ kind, operation, cause }) => {
  const key = `${kind}:${ID}`;
  if (operation === "remove") {
    tables.coOwners[key] = [FRIEND];
    if (kind === "agent_run") tables.own.run_co_owners = [FRIEND];
  }
  if (operation === "installer") session.platformRole = "platform_admin";
  const before = structuredClone(tables);
  const actions = {
    save: () => saveExtensionAccessPolicy(kind, ID, NARROW),
    add: () => addExtensionCoOwner(kind, ID, FRIEND),
    remove: () => removeExtensionCoOwner(kind, ID, FRIEND),
    installer: () => setExtensionInstaller(kind, ID, FRIEND),
  };
  const install = () => setExtensionInstallAccess({
    kind, resourceId: ID, policy: NARROW, installedByUserId: OWNER, coOwnerUserIds: [FRIEND],
  });

  // A run installation stores first, then hands over its policy, then its run co-owners.
  const coOwners = operation === "co-owner hand-over";
  fault = { cause, transaction: coOwners ? 3 : operation === "policy hand-over" ? 2 : 1 };
  if (operation === "policy hand-over" || operation === "co-owner hand-over") {
    await expect(install()).resolves.toBeUndefined();
    const hook = coOwners ? "co-owner hand-over" : "savePolicy";
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(hook), cause);
    expect(tables.policies[key]).toEqual(NARROW);
    expect(tables.coOwners[key]).toEqual([FRIEND]);
    expect(inForce).toEqual(coOwners ? NARROW : policy("workspace"));
    expect(tables.own).toEqual(kind === "agent_run" && !coOwners ? { run_co_owners: [FRIEND] } : {});
    return;
  }
  if (operation === "install") {
    await expect(install()).rejects.toThrow(cause);
  } else {
    expect(await actions[operation]()).toEqual(FAILURE);
    expect(console.error).toHaveBeenCalledWith(expect.any(String), expect.any(String), kind, ID, cause);
  }
  expect(tables).toEqual(before);
  expect(inForce).toEqual(policy("workspace"));
  if (kind === "agent_template" && operation === "install") {
    expect(writeTemplate).toHaveBeenCalledTimes(1);
    writeTemplate.mockClear();
    await install();
    expect(writeTemplate).toHaveBeenCalledTimes(1);
    expect(tables.policies[key]).toEqual(NARROW);
    expect(inForce).toEqual(NARROW);
    expect(tables.coOwners[key]).toEqual([FRIEND]);
  }
});

// Red when the action answers success after a failed hand-over, when it leaves a
// policy stored that is not in force, or when it passes the cause on.
describe.each(["agent_run", "agent_template"])(
  "saving the access of a %s",
  (kind) => {
    it("answers with a failure when the hand-over fails, and saving again puts it in force", async () => {
      handOver = "fails";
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
  },
);

// Red when an ordinary save stops storing the access or handing it over, for a
// kind with or without one transaction for both.
describe.each(["agent_run", "agent_template", "skill", "skill_package"])("an ordinary save for a %s", (kind) => {
  it("stores the access and puts it in force", async () => {
    expect(await saveExtensionAccessPolicy(kind, ID, NARROW)).toEqual({ ok: true });
    expect(inForce).toEqual(NARROW);
    expect(tables.policies[`${kind}:${ID}`]).toEqual(NARROW);
  });
});

// Red when an installation hands its policy over although a person has changed the
// access after the installation stored it: the wider policy would be back.
describe.each(["agent_run", "agent_template"] as const)(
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
      // A person changes access just after the installation stores its policy.
      afterInstall = () => {
        afterInstall = undefined;
        tables.policies[`${kind}:${ID}`] = NARROW;
        inForce = NARROW;
      };
      await install();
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

// Red when the co-owner check reads the stored policy of the template instead of
// the one in force: an older installation may have stored a wider one that never came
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

describe("the co-owners of a run", () => {
  const kind = "agent_run";
  const ownTable = "run_co_owners";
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
        kind,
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

// A template has no co-owner table of its own; the shared one is in force.
// Red when a change that could not be written is an exception, not an answer.
describe("the co-owners of an agent template", () => {
  it("a change that cannot be written is answered with a failure and works when made again", async () => {
    failing.sharedTable = true;
    expect(await addExtensionCoOwner("agent_template", ID, FRIEND)).toEqual(FAILURE);
    failing.sharedTable = false;
    expect(await addExtensionCoOwner("agent_template", ID, FRIEND)).toEqual({ ok: true });

    failing.sharedTable = true;
    expect(await removeExtensionCoOwner("agent_template", ID, FRIEND)).toEqual(FAILURE);
    failing.sharedTable = false;
    expect(await removeExtensionCoOwner("agent_template", ID, FRIEND)).toEqual({ ok: true });
    expect(tables.coOwners[`agent_template:${ID}`]).toEqual([]);
  });
});

// Red when a change of co-owners does not look again, behind the lock, whether
// the person who makes it still may: the check before it has let them in.
describe.each(["agent_run", "agent_template"])("changing the co-owners of a %s", (kind) => {
  const OTHER = "user-other";
  const key = `${kind}:${ID}`;

  /** Make the change while `first` comes in between its check and its write. */
  async function overtaken(first: () => void, change: () => Promise<unknown>) {
    const run = runQueries.now;
    runQueries.now = (input) => {
      if (input.transaction) first();
      return run(input);
    };
    try {
      return await change();
    } finally {
      runQueries.now = run;
    }
  }

  it("a removal fails for a co-owner who is removed first", async () => {
    tables.coOwners[key] = [FRIEND, OTHER];
    session.userId = FRIEND;
    const answer = await overtaken(
      () => (tables.coOwners[key] = [OTHER]),
      () => removeExtensionCoOwner(kind, ID, OTHER),
    );
    expect(answer).toEqual(FAILURE);
    expect(tables.coOwners[key]).toEqual([OTHER]);
  });

  it("a removal fails for an owner who is taken off first", async () => {
    tables.coOwners[key] = [FRIEND];
    const answer = await overtaken(
      () => (ownerNow = null),
      () => removeExtensionCoOwner(kind, ID, FRIEND),
    );
    expect(answer).toEqual(FAILURE);
    expect(tables.coOwners[key]).toEqual([FRIEND]);
  });

  it("a co-owner who is removed first cannot add themselves again", async () => {
    tables.coOwners[key] = [FRIEND];
    session.userId = FRIEND;
    const answer = await overtaken(
      () => (tables.coOwners[key] = []),
      () => addExtensionCoOwner(kind, ID, FRIEND),
    );
    expect(answer).toEqual(FAILURE);
    expect(tables.coOwners[key]).toEqual([]);
  });

  it("works for the owner, who is no co-owner", async () => {
    tables.coOwners[key] = [FRIEND];
    expect(await removeExtensionCoOwner(kind, ID, FRIEND)).toEqual({ ok: true });
    expect(tables.coOwners[key]).toEqual([]);
  });
});
