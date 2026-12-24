/**
 * cinatra#6437 — which co-owners of a waiting run are told.
 *
 * The access check is the REAL `enforceRunAccess`; the rows, the template and the
 * membership are doubles.
 */
// red-first-expect: is not a function
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  coOwners: [] as string[],
  roles: {} as Record<string, string | undefined>,
  openDecision: null as unknown,
}));

vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = h.coOwners.map((userId) => ({ userId, runId: "R1", grantedBy: "starter", createdAt: new Date(0) }));
          return Object.assign(Promise.resolve(rows), { orderBy: async () => rows });
        },
      }),
    }),
  },
}));
vi.mock("../store", () => ({ readAgentTemplateById: vi.fn(async () => null) }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: vi.fn(async (_org: string, userId: string) => {
    if (h.roles[userId] === "throws") throw new Error("db down");
    return h.roles[userId];
  }),
}));
vi.mock("../publish-decision-store", () => ({ readOpenDecisionForRun: vi.fn(async () => h.openDecision) }));

import type { AgentRunRecord } from "../agent-run-record";
import { readCoOwnersToTellOfReview, readCoOwnersWhoMayOpenRun } from "../run-co-owners-store";

const run = (over: Partial<AgentRunRecord> = {}) =>
  ({
    id: "R1",
    templateId: "tpl-1",
    orgId: "org-1",
    runBy: "starter",
    status: "pending_approval",
    authPolicy: null,
    projectId: null,
    stepResults: [],
    ...over,
  }) as unknown as AgentRunRecord;

beforeEach(() => {
  h.coOwners = ["co-1", "co-2"];
  h.roles = { starter: "member", "co-1": "member", "co-2": "org_admin" };
  h.openDecision = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("cinatra#6437 — readCoOwnersWhoMayOpenRun", () => {
  it("answers every co-owner who may open the run", async () => {
    expect(await readCoOwnersWhoMayOpenRun(run())).toEqual(["co-1", "co-2"]);
  });

  it("leaves out the starter who is a co-owner too: they are told as the starter", async () => {
    h.coOwners = ["starter", "co-1"];
    expect(await readCoOwnersWhoMayOpenRun(run())).toEqual(["co-1"]);
  });

  it("answers the co-owners of a run with no recorded starter", async () => {
    expect(await readCoOwnersWhoMayOpenRun(run({ runBy: null }))).toEqual(["co-1", "co-2"]);
  });

  it("answers nobody for a run with no co-owners (run sharing off)", async () => {
    h.coOwners = [];
    expect(await readCoOwnersWhoMayOpenRun(run())).toEqual([]);
  });

  it("a person who left the organization is not told, and a failed reading costs only that person", async () => {
    h.coOwners = ["left", "unreadable", "co-2"];
    h.roles.unreadable = "throws";
    expect(await readCoOwnersWhoMayOpenRun(run())).toEqual(["co-2"]);
  });
});

describe("cinatra#6437 — readCoOwnersToTellOfReview", () => {
  it("a review tells them", async () => {
    expect(await readCoOwnersToTellOfReview(run(), { asksForInput: false })).toEqual(["co-1", "co-2"]);
  });

  it("a question put to the starter does not, unless a confirmation card is open", async () => {
    expect(await readCoOwnersToTellOfReview(run(), { asksForInput: true })).toEqual([]);
    h.openDecision = { id: "decision-1" };
    expect(await readCoOwnersToTellOfReview(run(), { asksForInput: true })).toEqual(["co-1", "co-2"]);
  });
});
