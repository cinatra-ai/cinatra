import { describe, it, expect } from "vitest";
import { actorMaySeeRow, buildOwnershipFilter, rowWithinRunPlace } from "@/lib/derived-store-ownership";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";

// ---------------------------------------------------------------------------
// W3 (#1052) — OBO scope-ceiling adoption in buildOwnershipFilter (artifacts +
// the shared objects double-cover). The ceiling is AND-ed on TOP of the
// visibility OR-set: it can only NARROW, never widen, and stays outside the
// OR group so a platform-admin invoker's widened clauses remain ceiling-bounded.
// ---------------------------------------------------------------------------

function actor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    teamIds: ["team-a"],
    projectIds: ["proj-x"],
    platformRole: "member",
    authSource: "mcp",
    policyVersion: "v1",
    ...overrides,
  } as ActorContext;
}

const chain = (...c: OboCeilingChain): OboCeilingChain => c;

describe("buildOwnershipFilter — OBO ceiling narrowing", () => {
  it("adds NO ceiling clause for a non-OBO actor (no oboCeiling)", () => {
    const { sql } = buildOwnershipFilter(actor());
    // Whole fragment is a single OR group, no top-level AND wrapper.
    expect(sql).not.toContain(") AND (");
  });

  it("org-anchored chain AND-s an org_id floor on top of the OR-set", () => {
    const base = buildOwnershipFilter(actor());
    const { sql, params } = buildOwnershipFilter(
      actor({ oboCeiling: chain({ tier: "organization", id: "org-1" }) }),
    );
    expect(sql).toContain(") AND (");
    expect(sql).toMatch(/AND \(org_id = \$\d+\)/);
    // Exactly one extra param (the org floor) beyond the pre-ceiling fragment.
    expect(params.length).toBe(base.params.length + 1);
  });

  it("user-anchored chain names the owner beside the org floor", () => {
    const { sql, params } = buildOwnershipFilter(
      actor({
        oboCeiling: chain(
          { tier: "user", id: "u-anchor" },
          { tier: "organization", id: "org-1" },
        ),
      }),
    );
    expect(sql).toContain(") AND (");
    expect(sql).toMatch(/owner_level = \$\d+ AND owner_id = \$\d+/);
    expect(params).toContain("user");
    expect(params).toContain("u-anchor");
  });

  it("team-anchored chain pins owner_level='team'", () => {
    const { sql, params } = buildOwnershipFilter(
      actor({
        oboCeiling: chain(
          { tier: "team", id: "team-z" },
          { tier: "organization", id: "org-1" },
        ),
      }),
    );
    expect(sql).toMatch(/owner_level = \$\d+ AND owner_id = \$\d+/);
    expect(params).toContain("team");
    expect(params).toContain("team-z");
  });

  it("project ceiling element pins the canonical project_id refinement", () => {
    const { sql, params } = buildOwnershipFilter(
      actor({
        oboCeiling: chain(
          { tier: "organization", id: "org-1" },
          { tier: "project", id: "p1" },
        ),
      }),
    );
    expect(sql).toMatch(/AND \(org_id = \$\d+ AND project_id = \$\d+\)/);
    expect(params).toContain("p1");
  });

  it("platform-admin invoker's widened clauses stay ceiling-bounded (AND wraps them)", () => {
    const { sql } = buildOwnershipFilter(
      actor({
        platformRole: "platform_admin",
        oboCeiling: chain({ tier: "user", id: "u-anchor" }, { tier: "organization", id: "org-1" }),
      }),
    );
    // The admin-widened public OR clause is still present (unscoped for
    // platform admins — canonical vocabulary, cinatra#1428)...
    expect(sql).toMatch(/visibility = 'public'(?! AND org_id)/);
    // ...but the entire OR-set is AND-ed with the ceiling, so admin-visible rows
    // outside the anchor cannot be returned.
    expect(sql).toContain(") AND (");
    expect(sql).toMatch(/owner_level = \$\d+ AND owner_id = \$\d+/);
  });
});

describe("what a run reads and what it may change, one row per place (cinatra#7659)", () => {
  const row = (ownerLevel: string, ownerId: string, visibility: string, projectId: string | null = null, orgId = "org-1") =>
    ({ ownerLevel, ownerId, visibility, projectId, orgId });
  const rows = {
    own: row("user", "user-1", "private"),
    "own team": row("team", "team-a", "team"),
    "second own team": row("team", "team-b", "team"),
    organization: row("organization", "org-1", "organization"),
    "closed in the organization": row("organization", "org-1", "private", "proj-y"),
    project: row("organization", "org-1", "private", "proj-x"),
    workspace: row("workspace", "ws-1", "public"),
    "another organization": row("organization", "org-2", "organization", null, "org-2"),
  };
  const names = (may: (r: (typeof rows)["own"]) => boolean) =>
    Object.entries(rows).filter(([, r]) => may(r)).map(([name]) => name);
  const run = (tier: OboCeilingChain[number]["tier"], id: string) =>
    actor({
      teamIds: ["team-a", "team-b"],
      oboCeiling: tier === "organization" ? chain({ tier, id }) : chain({ tier, id }, { tier: "organization", id: "org-1" }),
    });

  it.each([
    ["workspace", "ws-1", ["workspace"], ["workspace"]],
    [
      "organization", "org-1",
      ["own", "own team", "second own team", "organization", "project", "workspace"],
      ["own", "own team", "second own team", "organization", "closed in the organization", "project", "workspace"],
    ],
    ["team", "team-a", ["own team", "organization", "workspace"], ["own team"]],
    ["project", "proj-x", ["project"], ["project"]],
    ["user", "user-1", ["own", "own team", "second own team", "organization", "workspace"], ["own"]],
    // An agent of another person: the teams of the person who started it do not count.
    ["user", "user-2", ["organization", "workspace"], []],
  ] as const)("a run of the %s %s", (tier, id, reads, inPlace) => {
    const asRun = run(tier, id);
    expect(names((r) => actorMaySeeRow(asRun, r))).toEqual(reads);
    expect(names((r) => rowWithinRunPlace(asRun, r))).toEqual(inPlace);
  });

  it("a run of a team that was started in a project reads only what carries the project", () => {
    const asRun = actor({
      oboCeiling: chain({ tier: "team", id: "team-a" }, { tier: "organization", id: "org-1" }, { tier: "project", id: "proj-x" }),
    });
    expect(names((r) => actorMaySeeRow(asRun, r))).toEqual([]);
    expect(actorMaySeeRow(asRun, row("team", "team-a", "team", "proj-x"))).toBe(true);
    expect(actorMaySeeRow(asRun, row("organization", "org-1", "organization", "proj-x"))).toBe(true);
  });

  it("a limit without an organization opens nothing beyond itself", () => {
    const asRun = actor({ oboCeiling: chain({ tier: "team", id: "team-a" }) });
    expect(names((r) => actorMaySeeRow(asRun, r))).toEqual(["own team"]);
    expect(buildOwnershipFilter(asRun).sql).not.toContain("visibility = ANY");
  });

  it("a person's own call is not narrowed", () => {
    expect(names((r) => rowWithinRunPlace(actor(), r))).toEqual(Object.keys(rows));
  });
});
