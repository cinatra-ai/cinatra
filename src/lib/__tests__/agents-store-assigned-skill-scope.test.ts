/**
 * Per-scope delivery of custom-skill assignments through
 * `getAssignedSkillIdsForAgent(agentId, actor, runScope)`.
 *
 * #1401 made the resolver filter `custom_skill_assignments` by the ACTOR's live
 * scope, and the llm-bridge route supplied that actor. cinatra#2815 S3 moves the
 * authority: WHICH scopes a resolution may read is decided by the run's FROZEN
 * snapshot, and the custom-assignment road reads it through the same chain as
 * the per-scope store. This suite therefore pins the contract per axis the way
 * #1401 did, driven by the snapshot instead of by live memberships, plus the
 * two rules the old road could not state:
 *
 *   - the personal layer exists only when the snapshot names an originating
 *     human, so a headless run never receives its owner's personal assignments;
 *   - an absent, malformed or unknown-version snapshot resolves the SOLE legacy
 *     fallback (workspace plus the durable organization), and the project, user
 *     and team layers are forbidden in it.
 *
 * It also pins the per-run cap across BOTH stores: five per-scope picks plus a
 * custom row deliver five assigned skills, not six.
 *
 * Topology mirrors agents-store.test.ts: the catalog / skill_matches / agents
 * readers are stubbed empty so the ONLY delivery source under test is the
 * assignment union. The @/lib/database assignment reader is a reconfigurable
 * mock returning rows for every owner_type, so what the chain admits is what is
 * asserted.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

// @cinatra-ai/skills barrel transitively imports personal-skills.ts →
// @cinatra-ai/llm; stub before any import.
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedDeterministicLlmTask: vi.fn(),
  resolveConfiguredLlmRuntime: vi.fn(),
  parseStructuredJson: vi.fn(),
}));

vi.mock("@/lib/database", () => ({
  readAgentSkillMatchesFromDatabase: vi.fn(() => ({ matches: [], matchedAt: "" })),
  replaceAgentSkillMatchesInDatabase: vi.fn(),
  readAgentSkillExclusionsFromDatabase: vi.fn(() => ({ exclusions: [], updatedAt: "" })),
  replaceAgentSkillExclusionsInDatabase: vi.fn(),
  readAgentCatalogFromDatabase: vi.fn(() => ({ agents: [] })),
  replaceAgentCatalogInDatabase: vi.fn(),
  // Reconfigured per test via vi.mocked(...). Default: no assignments.
  readCustomSkillAssignmentsForAgent: vi.fn(() => []),
  readSystemGlobalSkillIdsForAgent: vi.fn(() => []),
  // A3 (cinatra#1363): lifecycle gate reads every resolved id as 'active'
  // (deliverable) so the scope-union assertions below are unaffected.
  readSkillLifecycleStates: vi.fn((ids: string[]) => ({
    ok: true,
    states: new Map(ids.map((id) => [id, "active" as string | null])),
  })),
}));

vi.mock("@/lib/agent-assigned-skills-store", () => ({
  readAssignedSkillsForAgentPackage: vi.fn(async () => []),
}));

vi.mock("@cinatra-ai/agents/store", () => ({
  readInstalledAgentTemplates: vi.fn(async () => []),
}));

vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(() => "/nonexistent-install-dir"),
  resolveDevExtensionSourceRoot: vi.fn(() => "/nonexistent-install-dir"),
}));

vi.mock("@cinatra-ai/skills/run-skill", () => ({
  missingRunSkillIds: vi.fn(async () => new Set<string>()),
}));

vi.mock("@cinatra-ai/skills/agent-skill-assignability", async (importOriginal) => ({
  ...await importOriginal<object>(),
  resolveSkillAssignability: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => null),
}));

vi.mock("@cinatra-ai/skills", async () => {
  // Exercise the REAL level-based visibility filter (pure fn, type-only deps).
  const visibility = await vi.importActual<
    typeof import("../../../packages/skills/src/llm-matching/visibility")
  >("../../../packages/skills/src/llm-matching/visibility");
  // A3 (cinatra#1363): the real (pure) runtime-delivery predicate.
  const skillSource = await vi.importActual<
    typeof import("../../../packages/skills/src/skill-source")
  >("../../../packages/skills/src/skill-source");
  // A check of a choice reads the stored catalog, every other caller the
  // rebuilt one. One double answers both.
  const catalogRead = vi.fn(async () => ({ skills: [], skillPackages: [] }));
  return {
    filterMatchRowsByVisibility: visibility.filterMatchRowsByVisibility,
    isRuntimeDeliverableLifecycleState: skillSource.isRuntimeDeliverableLifecycleState,
    MANUAL_VERSION: "manual",
    resolveEffectiveSkillAccessPolicy: (
      skill: { packageId?: string; accessPolicy?: unknown } | undefined,
      skillPackages: Array<{ id?: string; packageId?: string; accessPolicy?: unknown }> = [],
    ) =>
      skill?.accessPolicy ??
      skillPackages.find(
        (p) => p.packageId === skill?.packageId || p.id === skill?.packageId,
      )?.accessPolicy ??
      null,
    // Empty catalog: custom assignments are the ONLY delivery source here.
    readSkillsCatalog: catalogRead,
    readSkillsCatalogSnapshot: catalogRead,
    skillMatchesStore: {
      readAllMatched: vi.fn(async () => []),
      readSkillMatchesByAgent: vi.fn(async () => []),
      upsertSkillMatch: vi.fn(),
    },
  };
});

import { getAssignedSkillIdsForAgent } from "../agents-store";
import { missingRunSkillIds } from "@cinatra-ai/skills/run-skill";
import { resolveSkillAssignability } from "@cinatra-ai/skills/agent-skill-assignability";
import { resolveAgentRuntimeMountDir } from "@cinatra-ai/agents/agent-runtime-mount";
import { readInstalledAgentTemplates } from "@cinatra-ai/agents/store";
import {
  readCustomSkillAssignmentsForAgent,
  readSkillLifecycleStates,
  readSystemGlobalSkillIdsForAgent,
} from "@/lib/database";
import { readAssignedSkillsForAgentPackage } from "@/lib/agent-assigned-skills-store";
import { readSkillsCatalog, skillMatchesStore } from "@cinatra-ai/skills";

const AGENT = "@example/guest-selection-agent";

type OwnerType = "user" | "team" | "project" | "organization" | "workspace";
function assignment(skillId: string, ownerType: OwnerType, ownerId: string) {
  return { skillId, agentId: AGENT, ownerType, ownerId, createdBy: null };
}

type ReadFilter = {
  principalId: string;
  teamIds?: string[];
  projectIds?: string[];
  organizationId?: string;
  includeWorkspace?: boolean;
};

/**
 * Seed the assignment table with the given rows for the next resolve call.
 *
 * The mock APPLIES THE READER'S OWN PREDICATE rather than returning every row,
 * so what the filter says is what the caller receives. A mock that ignored the
 * filter would let a case pass on the chain's narrowing alone and could not
 * show a layer the read should never have asked for.
 */
function seedAssignments(rows: ReturnType<typeof assignment>[]) {
  vi.mocked(readCustomSkillAssignmentsForAgent).mockImplementation(((
    agentId: string,
    filter: ReadFilter,
  ) =>
    rows.filter((row) => {
      if (row.agentId !== agentId) return false;
      switch (row.ownerType) {
        case "user":
          return row.ownerId === filter.principalId;
        case "team":
          return (filter.teamIds ?? []).includes(row.ownerId);
        case "project":
          return (filter.projectIds ?? []).includes(row.ownerId);
        case "organization":
          return row.ownerId === filter.organizationId;
        case "workspace":
          return filter.includeWorkspace ?? (filter.organizationId ?? "") !== "";
      }
    })) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  seedAssignments([]);
});

/** A frozen V1 snapshot, as the run column carries it. */
function snapshot(input: {
  orgId?: string;
  projectId?: string;
  teamIds?: string[];
  originatingHumanUserId?: string;
}) {
  return {
    v: 1 as const,
    orgId: input.orgId ?? "org-1",
    ...(input.projectId ? { projectId: input.projectId } : {}),
    teamIds: input.teamIds ?? [],
    ...(input.originatingHumanUserId
      ? { originatingHumanUserId: input.originatingHumanUserId }
      : {}),
  };
}

/** The actor every case below shares. Its live memberships are DELIBERATELY
 *  wide: what decides delivery is the snapshot, and a suite whose actor already
 *  narrowed the answer could not show that. */
const WIDE_ACTOR = {
  principalId: "user-1",
  organizationId: "org-1",
  teamIds: ["team-1", "team-2"],
  projectIds: ["proj-1", "proj-2"],
};

function resolve(runScope: { snapshot?: unknown; durableOrgId?: string | null }) {
  return getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, runScope);
}

describe("personal assignments under either agent name", () => {
  const full = "@example/quill";
  const short = "quill";
  const scope = { snapshot: snapshot({ originatingHumanUserId: "user-1" }) };
  const personal = (agentId: string, skillId: string) => ({
    ...assignment(skillId, "user", "user-1"), agentId,
  });

  it.each([full, short])("delivers both names once each when given %s", async (name) => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([{ packageName: full }] as never);
    seedAssignments([
      personal(full, "a-full"), personal(short, "b-short"),
      personal(full, "c-both"), personal(short, "c-both"),
    ]);
    expect(await getAssignedSkillIdsForAgent(name, WIDE_ACTOR, scope))
      .toEqual(["a-full", "b-short", "c-both"]);
    expect(readCustomSkillAssignmentsForAgent).toHaveBeenCalledTimes(2);
  });

  // red-first-pin: never matches the same-named agent of another vendor when given @example/quill
  // red-first-pin: never matches the same-named agent of another vendor when given quill
  it.each([[full, "own"], [short, "short-only"]])(
    "never matches the same-named agent of another vendor when given %s", async (name, only) => {
      const other = "@example-other/quill";
      vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([
        { packageName: full }, { packageName: other },
      ] as never);
      seedAssignments([personal(full, "own"), personal(short, "short-only"), personal(other, "other-vendor")]);
      expect(await getAssignedSkillIdsForAgent(name, WIDE_ACTOR, scope)).toEqual([only]);
      expect(readCustomSkillAssignmentsForAgent).toHaveBeenCalledOnce();
    },
  );

  // red-first-pin: reads only the given name when installed agents are unavailable
  it("reads only the given name when installed agents are unavailable", async () => {
    vi.mocked(readInstalledAgentTemplates).mockRejectedValueOnce(new Error("unavailable"));
    seedAssignments([personal(full, "own"), personal(short, "unknown")]);
    expect(await getAssignedSkillIdsForAgent(full, WIDE_ACTOR, scope)).toEqual(["own"]);
    expect(readCustomSkillAssignmentsForAgent).toHaveBeenCalledOnce();
  });
});

describe("the short name of an agent that is no longer installed", () => {
  const full = "@example/quill";
  const scope = { snapshot: snapshot({ originatingHumanUserId: "user-1" }) };
  const personal = (agentId: string, skillId: string) => ({
    ...assignment(skillId, "user", "user-1"), agentId,
  });

  it("is read for the check of a choice", async () => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([] as never);
    seedAssignments([personal(full, "a-full"), personal("quill", "b-short")]);
    expect(await getAssignedSkillIdsForAgent(full, WIDE_ACTOR, scope, { failOnReadError: true }))
      .toEqual(["a-full", "b-short"]);
  });

  // red-first-pin: is not read while another installed agent has it
  it("is not read while another installed agent has it", async () => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([{ packageName: "@example-other/quill" }] as never);
    seedAssignments([personal(full, "a-full"), personal("quill", "b-short")]);
    expect(await getAssignedSkillIdsForAgent(full, WIDE_ACTOR, scope, { failOnReadError: true }))
      .toEqual(["a-full"]);
  });
});

describe("an unreadable folder in the agent mount", () => {
  const full = "@example/quill";
  const short = "quill";
  const scope = { snapshot: snapshot({ originatingHumanUserId: "user-1" }) };
  let mount = "";

  // A link to itself cannot be read, and it is not missing.
  function holdUnreadable(folder: string, link: string) {
    mkdirSync(path.join(mount, folder), { recursive: true });
    symlinkSync(link, path.join(mount, folder, link));
  }

  beforeEach(() => {
    mount = mkdtempSync(path.join(tmpdir(), "mount-"));
    vi.mocked(resolveAgentRuntimeMountDir).mockReturnValue(mount);
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([{ packageName: full }] as never);
    seedAssignments([{ ...assignment("own", "user", "user-1"), agentId: full }]);
  });
  afterEach(() => {
    vi.mocked(resolveAgentRuntimeMountDir).mockReturnValue("/nonexistent-install-dir");
    rmSync(mount, { recursive: true, force: true });
  });

  it.each([
    ["a run nobody answered", {}],
    ["a run with a recorded choice", { failOnReadError: true }],
  ])("keeps both agent names beside a folder that is no vendor's: %s", async (_run, options) => {
    holdUnreadable("lost+found", "cinatra");
    expect(await getAssignedSkillIdsForAgent(short, WIDE_ACTOR, scope, options)).toEqual(["own"]);
  });

  it("stops a recorded choice on a vendor folder that cannot be read, and no other run", async () => {
    symlinkSync("cinatra-ai", path.join(mount, "cinatra-ai"));
    const outcome = await getAssignedSkillIdsForAgent(short, WIDE_ACTOR, scope, { failOnReadError: true })
      .catch((err: Error) => err.message);
    expect(outcome).toContain("the installed agents could not be read");
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([{ packageName: full }] as never);
    expect(await getAssignedSkillIdsForAgent(short, WIDE_ACTOR, scope)).toEqual(["own"]);
  });
});

describe("a skill that is not installed for the run's organization", () => {
  const scope = { snapshot: snapshot({}), durableOrgId: "org-1" };
  beforeEach(() => {
    vi.mocked(readSystemGlobalSkillIdsForAgent).mockReturnValueOnce(["sk-system"]);
    vi.mocked(missingRunSkillIds).mockResolvedValue(new Set(["sk-system"]));
  });
  afterEach(() => {
    vi.mocked(missingRunSkillIds).mockResolvedValue(new Set());
  });

  // red-first-pin: is left out of the list of a run without a choice
  it("is left out of the list of a run without a choice", async () => {
    expect(await getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, scope)).toEqual([]);
  });

  it("stays in the check of a recorded choice, so the read of the skill names it", async () => {
    expect(await getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, scope, { failOnReadError: true }))
      .toEqual(["sk-system"]);
  });
});

describe("a source that cannot be read", () => {
  const unreadable = () => { throw new Error("unavailable"); };
  const scope = { snapshot: snapshot({ originatingHumanUserId: "user-1" }) };
  const sources: Array<[string, () => unknown]> = [
    ["installed agents", () => vi.mocked(readInstalledAgentTemplates).mockRejectedValueOnce(new Error("unavailable"))],
    ["custom assignments", () => vi.mocked(readCustomSkillAssignmentsForAgent).mockImplementationOnce(unreadable)],
    ["system skills", () => vi.mocked(readSystemGlobalSkillIdsForAgent).mockImplementationOnce(unreadable)],
    ["skill catalog", () => vi.mocked(readSkillsCatalog).mockRejectedValueOnce(new Error("unavailable"))],
    ["skill matches", () => vi.mocked(skillMatchesStore.readSkillMatchesByAgent).mockRejectedValueOnce(new Error("unavailable"))],
    ["assigned skills", () => vi.mocked(readAssignedSkillsForAgentPackage).mockRejectedValueOnce(new Error("unavailable"))],
    ["lifecycle states", () => vi.mocked(readSkillLifecycleStates).mockReturnValueOnce({ ok: false } as never)],
  ];
  beforeEach(() => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValueOnce([{ packageName: AGENT }] as never);
    seedAssignments([assignment("sk-user", "user", "user-1")]);
  });

  it.each(sources)("rejects for a caller that checks a choice: %s", async (source, fail) => {
    if (source === "installed agents") vi.mocked(readInstalledAgentTemplates).mockReset();
    fail();
    const outcome = await getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, scope, { failOnReadError: true })
      .catch((err: Error) => err.message);
    // red-first-expect: an unread source stops the resolution
    expect(outcome, "an unread source stops the resolution").toContain("could not be read");
  });

  // red-first-pin: resolves without it for every other caller: installed agents
  // red-first-pin: resolves without it for every other caller: custom assignments
  // red-first-pin: resolves without it for every other caller: system skills
  // red-first-pin: resolves without it for every other caller: skill catalog
  // red-first-pin: resolves without it for every other caller: skill matches
  // red-first-pin: resolves without it for every other caller: assigned skills
  // red-first-pin: resolves without it for every other caller: lifecycle states
  it.each(sources)("resolves without it for every other caller: %s", async (source, fail) => {
    if (source === "installed agents") vi.mocked(readInstalledAgentTemplates).mockReset();
    fail();
    const lost = source === "custom assignments" || source === "lifecycle states";
    expect(await getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, scope)).toEqual(lost ? [] : ["sk-user"]);
  });
});

describe("the custom-assignment road: user scope", () => {
  beforeEach(() => seedAssignments([assignment("sk-user", "user", "user-1")]));

  it("delivers a personal assignment when the snapshot NAMES that originating human", async () => {
    const ids = await resolve({
      snapshot: snapshot({ originatingHumanUserId: "user-1" }),
    });
    expect(ids).toContain("sk-user");
  });

  it("withholds it when the snapshot names a DIFFERENT originating human", async () => {
    const ids = await resolve({
      snapshot: snapshot({ originatingHumanUserId: "user-2" }),
    });
    expect(ids).not.toContain("sk-user");
  });

  it("withholds it from a HEADLESS run whose snapshot names no originating human, even though the actor owns it", async () => {
    // The defect this pins: the road read the ACTOR's principal id, so a
    // scheduled run still received its owner's personal assignments.
    const ids = await resolve({ snapshot: snapshot({}) });
    expect(ids).not.toContain("sk-user");
  });
});

describe("the custom-assignment road: team scope", () => {
  beforeEach(() => seedAssignments([assignment("sk-team", "team", "team-1")]));

  it("delivers a team assignment the snapshot froze", async () => {
    const ids = await resolve({ snapshot: snapshot({ teamIds: ["team-1"] }) });
    expect(ids).toContain("sk-team");
  });

  it("withholds it when the snapshot froze another team, whatever the actor belongs to today", async () => {
    const ids = await resolve({ snapshot: snapshot({ teamIds: ["team-2"] }) });
    expect(ids).not.toContain("sk-team");
  });
});

describe("the custom-assignment road: project scope", () => {
  beforeEach(() => seedAssignments([assignment("sk-project", "project", "proj-1")]));

  it("delivers a project assignment the snapshot froze", async () => {
    const ids = await resolve({ snapshot: snapshot({ projectId: "proj-1" }) });
    expect(ids).toContain("sk-project");
  });

  it("withholds it when the snapshot froze another project", async () => {
    const ids = await resolve({ snapshot: snapshot({ projectId: "proj-2" }) });
    expect(ids).not.toContain("sk-project");
  });
});

describe("the custom-assignment road: organization scope", () => {
  beforeEach(() => seedAssignments([assignment("sk-org", "organization", "org-1")]));

  it("delivers an organization assignment the snapshot froze", async () => {
    const ids = await resolve({ snapshot: snapshot({ orgId: "org-1" }) });
    expect(ids).toContain("sk-org");
  });

  it("withholds it when the snapshot froze another organization", async () => {
    const ids = await resolve({ snapshot: snapshot({ orgId: "org-2" }) });
    expect(ids).not.toContain("sk-org");
  });
});

describe("the custom-assignment road: workspace scope", () => {
  beforeEach(() => seedAssignments([assignment("sk-workspace", "workspace", "ws-marker")]));

  it("delivers a workspace assignment, which every chain holds", async () => {
    const ids = await resolve({ snapshot: snapshot({}) });
    expect(ids).toContain("sk-workspace");
  });

  it("withholds it on the narrowest chain of all: no snapshot AND no durable organization", async () => {
    // REPLACED DELIBERATELY. This case used to assert the opposite, on the
    // reading that the workspace layer is in every chain. It is, but the
    // custom-assignment READ still needs evidence that this resolution belongs
    // to a real workspace principal, and a resolution that can name neither a
    // frozen snapshot nor a durable organization supplies none. Granting the
    // layer for holding an actor object is wider than the guard it replaced.
    const ids = await resolve({ snapshot: null, durableOrgId: null });
    expect(ids).not.toContain("sk-workspace");
  });
});

describe("the SOLE legacy fallback forbids the project, user and team layers", () => {
  const ALL_SCOPES = [
    assignment("sk-user", "user", "user-1"),
    assignment("sk-team", "team", "team-1"),
    assignment("sk-project", "project", "proj-1"),
    assignment("sk-org", "organization", "org-1"),
    assignment("sk-workspace", "workspace", "ws-marker"),
  ];

  it("an ABSENT snapshot delivers the organization and the workspace, and nothing else", async () => {
    seedAssignments(ALL_SCOPES);
    const ids = await resolve({ snapshot: null, durableOrgId: "org-1" });
    expect(ids).toEqual(expect.arrayContaining(["sk-org", "sk-workspace"]));
    expect(ids).not.toContain("sk-user");
    expect(ids).not.toContain("sk-team");
    expect(ids).not.toContain("sk-project");
  });

  it("a MALFORMED payload takes the same fallback: the project and team rows do not survive it", async () => {
    seedAssignments(ALL_SCOPES);
    const ids = await resolve({ snapshot: "not-a-snapshot", durableOrgId: "org-1" });
    expect(ids).toContain("sk-org");
    expect(ids).not.toContain("sk-project");
    expect(ids).not.toContain("sk-team");
    expect(ids).not.toContain("sk-user");
  });

  it("an UNKNOWN version takes the same fallback", async () => {
    seedAssignments(ALL_SCOPES);
    const ids = await resolve({
      snapshot: { v: 99, orgId: "org-1", projectId: "proj-1", teamIds: ["team-1"] },
      durableOrgId: "org-1",
    });
    expect(ids).toContain("sk-org");
    expect(ids).not.toContain("sk-project");
    expect(ids).not.toContain("sk-team");
  });

  it("a full snapshot reaches EVERY layer, which proves the same rows were reachable", async () => {
    seedAssignments(ALL_SCOPES);
    const ids = await resolve({
      snapshot: snapshot({
        orgId: "org-1",
        projectId: "proj-1",
        teamIds: ["team-1"],
        originatingHumanUserId: "user-1",
      }),
    });
    // Five distinct ids, which is exactly the per-run cap, so no row is dropped.
    for (const row of ALL_SCOPES) expect(ids).toContain(row.skillId);
  });
});

describe("the actor-less resolution", () => {
  it("delivers none of the scoped assignments and never reads the assignment table", async () => {
    seedAssignments([
      assignment("sk-user", "user", "user-1"),
      assignment("sk-org", "organization", "org-1"),
      assignment("sk-workspace", "workspace", "ws-marker"),
    ]);
    const ids = await getAssignedSkillIdsForAgent(AGENT);
    expect(ids).toEqual([]);
    expect(vi.mocked(readCustomSkillAssignmentsForAgent)).not.toHaveBeenCalled();
  });
});

describe("the workspace layer needs evidence of a real workspace principal", () => {
  // The historical reader tied the workspace layer to a RESOLVED organization,
  // because that was the only evidence it had that the read belonged to a real
  // workspace principal. A frozen snapshot is better evidence; an empty
  // fallback with no organization at all is NO evidence, and the layer must not
  // ride along on the actor object merely existing.
  beforeEach(() => seedAssignments([assignment("sk-workspace", "workspace", "ws-marker")]));

  function filterOfLastRead() {
    const calls = vi.mocked(readCustomSkillAssignmentsForAgent).mock.calls;
    return calls[calls.length - 1]?.[1] as { includeWorkspace?: boolean; organizationId?: string };
  }

  it("asks for it when the snapshot froze real scopes", async () => {
    const ids = await resolve({ snapshot: snapshot({ orgId: "org-1" }) });
    expect(filterOfLastRead().includeWorkspace).toBe(true);
    expect(ids).toContain("sk-workspace");
  });

  it("asks for it when the sole legacy fallback names the durable organization", async () => {
    await resolve({ snapshot: "not-a-snapshot", durableOrgId: "org-1" });
    expect(filterOfLastRead().includeWorkspace).toBe(true);
  });

  it("REFUSES it when there is no usable snapshot and no durable organization", async () => {
    const ids = await resolve({ snapshot: null, durableOrgId: null });
    expect(filterOfLastRead().includeWorkspace).toBe(false);
    expect(ids).not.toContain("sk-workspace");
  });
});

describe("an EXPLICITLY absent durable organization stays absent", () => {
  beforeEach(() => seedAssignments([assignment("sk-org", "organization", "org-1")]));

  it("never borrows the actor's organization when the caller stated null", async () => {
    // The caller holds the run and says its durable organization is null. That
    // is a statement, not a gap: replacing it with whoever is resolving would
    // deliver an organization assignment to an instance whose durable scope
    // supports the workspace alone.
    const ids = await resolve({ snapshot: null, durableOrgId: null });
    const filter = vi.mocked(readCustomSkillAssignmentsForAgent).mock.calls[0]?.[1] as {
      organizationId?: string;
    };
    expect(filter.organizationId).toBe("");
    expect(ids).not.toContain("sk-org");
  });

  it("still borrows it when the caller states no durable organization at all", async () => {
    // A caller that names NO field has not decided; the actor frame is then the
    // only thing that can name the instance's organization, exactly as before.
    const ids = await resolve({ snapshot: "not-a-snapshot" });
    expect(ids).toContain("sk-org");
  });
});

describe("an assigned skill that cannot be delivered, in the check of a choice", () => {
  const scope = { snapshot: snapshot({}), durableOrgId: "org-1" };
  const pinned = "sk-pinned";

  function refusedAs(reason: string | null) {
    vi.mocked(resolveSkillAssignability).mockResolvedValue(new Map(
      reason === "no-verdict" ? [] : [[pinned, { assignable: reason === null, reason }]],
    ) as never);
  }
  async function read(failOnReadError: boolean) {
    const refused: Array<[string, string]> = [];
    const ids = await getAssignedSkillIdsForAgent(AGENT, WIDE_ACTOR, scope, {
      failOnReadError, onRefused: (skillId, reason) => refused.push([skillId, reason]),
    });
    return { ids, refused };
  }

  beforeEach(() => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValue([{ packageName: AGENT }] as never);
    vi.mocked(readAssignedSkillsForAgentPackage).mockResolvedValue([{ skillId: pinned, position: 1 }] as never);
  });
  afterEach(() => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValue([]);
    vi.mocked(readAssignedSkillsForAgentPackage).mockResolvedValue([]);
    vi.mocked(resolveSkillAssignability).mockResolvedValue(new Map());
  });

  // Every reason of today, and one that does not exist yet.
  it.each([
    "unknown-skill", "not-globally-visible", "no-owning-extension", "not-installed", "archived",
    "no-verdict", "a-reason-added-later",
  ])("stays in the list and is reported: %s", async (reason) => {
    refusedAs(reason);
    expect(await read(true)).toEqual({ ids: [pinned], refused: [[pinned, reason]] });
    expect(await read(false)).toEqual({ ids: [], refused: [] });
  });

  // red-first-pin: leaves the list when its role is no longer one that is delivered
  it("leaves the list when its role is no longer one that is delivered", async () => {
    refusedAs("not-injectable");
    expect(await read(true)).toEqual({ ids: [], refused: [] });
  });

  // red-first-pin: rejects when the state of its package cannot be read
  it("rejects when the state of its package cannot be read", async () => {
    refusedAs("lifecycle-read-failed");
    await expect(read(true)).rejects.toThrow("could not be read");
  });

  it("stays and is reported when the agent is no longer installed", async () => {
    vi.mocked(readInstalledAgentTemplates).mockResolvedValue([]);
    refusedAs(null);
    expect(await read(true)).toEqual({ ids: [pinned], refused: [[pinned, "agent-unresolved"]] });
    expect(await read(false)).toEqual({ ids: [], refused: [] });
  });

  it("stays and is reported when its own state is not delivered", async () => {
    refusedAs(null);
    vi.mocked(readSkillLifecycleStates).mockReturnValueOnce(
      { ok: true, states: new Map([[pinned, "archived"]]) } as never,
    );
    expect(await read(true)).toEqual({ ids: [pinned], refused: [[pinned, "lifecycle-state-archived"]] });
  });

  // red-first-pin: is not reported when another source grants the same skill
  it("is not reported when another source grants the same skill", async () => {
    refusedAs("archived");
    vi.mocked(readSystemGlobalSkillIdsForAgent).mockReturnValueOnce([pinned]);
    expect(await read(true)).toEqual({ ids: [pinned], refused: [] });
  });
});
