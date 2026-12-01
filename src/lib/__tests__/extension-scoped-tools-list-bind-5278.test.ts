/**
 * THE PASSTHROUGH STEP THAT BINDS ONE LIST TO ANOTHER BY A KEY (cinatra#5278),
 * at the dispatch.
 *
 * The two objects are read through the objects port exactly as `objects_read`
 * reads one (extension-scoped-tools-admit-a-bound-run.test.ts pins that read):
 * the run's own organisation, the run's actor, an object of the run or an
 * ancestor of it. The port is the real one; only the object rows, the run rows
 * it walks and its audit sink are stubbed, as in that suite. Every package,
 * type and field name here is made up.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-scoped-tools-list-bind-5278.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.fn();
const getAgentPackage = vi.fn();
const getObjectById = vi.fn();
const readAgentRunById = vi.fn();

vi.mock("@/lib/db/pooled", async () => ({
  ...await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled"),
  getPooledDb: () => ({ query: (...a: unknown[]) => query(...a) }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: (...a: unknown[]) => getAgentPackage(...a),
}));
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
vi.mock("@/lib/objects-store", () => ({
  getObjectById: (...a: unknown[]) => getObjectById(...a),
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
}));
vi.mock("@cinatra-ai/agents/store", () => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return { RunStepToolPolicyRefusal, readRunDecisionItemsUsed: async () => [] };
});
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tmpl-1", packageVersion: "1.2.3" };
const PACK = "@fixture-scope/fixture-binder-pack";
const ACTOR = { principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" } as never;
const OUTSIDE = (id: string) =>
  new RegExp(`^extension_tool: objects\\.read: ${id} is not an object of this run or of a run it descends from$`);

/** Two objects of the run: a list a model wrote and a reviewed list, under made-up fields. */
const OBJECTS: Record<string, Record<string, unknown>> = {
  "obj-written": {
    id: "obj-written",
    type: "@fixture-scope/fixture-types:written",
    data: {
      bundle: {
        rows: [
          { ref: "k-2", slot: "model-changed", text: "has the marker-phrase" },
          { ref: "k-1", slot: "alpha", text: "also the marker-phrase", note: "kept" },
        ],
      },
    },
    runId: RUN.id,
    orgId: RUN.orgId,
  },
  "obj-reviewed": {
    id: "obj-reviewed",
    type: "@fixture-scope/fixture-types:reviewed",
    data: {
      entries: [
        { id: "k-1", slot: "alpha", extra: "not copied" },
        { id: "k-2", slot: "beta" },
        { id: "k-3", slot: "" },
      ],
    },
    runId: RUN.id,
    orgId: RUN.orgId,
  },
};

const INPUT = {
  member: { objectId: "obj-written", path: "bundle.rows" },
  authority: { objectId: "obj-reviewed", path: "entries" },
  memberKey: "ref",
  authorityKey: "id",
  fields: { slot: "slot" },
  requireNonBlank: ["slot", "text"],
  mustContain: { field: "text", text: "marker-phrase" },
  dropWhenBlank: ["slot"],
};

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ package_name: PACK }] });
  getAgentPackage.mockReset().mockResolvedValue({ manifest: { cinatra: { kind: "agent" } } });
  getObjectById.mockReset().mockImplementation(async (id: string) => structuredClone(OBJECTS[id] ?? null));
  readAgentRunById.mockReset().mockResolvedValue({ orgId: RUN.orgId, parentRunId: null });
});

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

async function bind(input: Record<string, unknown>, actor: unknown = ACTOR) {
  const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
  return dispatchExtensionScopedTool({
    tool: "list_bind",
    input,
    run: RUN,
    ...(actor ? { actor: actor as never } : {}),
  });
}

describe("list_bind — the host step (cinatra#5278)", () => {
  it("is on the passthrough's scoped names", async () => {
    const { EXTENSION_SCOPED_TOOLS } = await import("@/lib/extension-scoped-tools");
    expect(EXTENSION_SCOPED_TOOLS.has("list_bind")).toBe(true);
  });

  it("answers the bound members in authority order and the number left out, and nothing else", async () => {
    const outcome = await bind(INPUT);
    expect(outcome).toEqual({
      ok: true,
      result: {
        members: [
          { ref: "k-1", slot: "alpha", text: "also the marker-phrase", note: "kept" },
          { ref: "k-2", slot: "beta", text: "has the marker-phrase" },
        ],
        dropped: 1,
      },
    });
    // Both reads in the run's own organisation, under the run's actor; no request field names either.
    expect(getObjectById).toHaveBeenCalledWith("obj-written", { orgId: RUN.orgId }, ACTOR);
    expect(getObjectById).toHaveBeenCalledWith("obj-reviewed", { orgId: RUN.orgId }, ACTOR);
  });

  it("reads an object of an ancestor run", async () => {
    getObjectById.mockImplementation(async (id: string) => ({ ...structuredClone(OBJECTS[id]!), runId: "run-0" }));
    readAgentRunById.mockImplementation(async (id: string) =>
      id === RUN.id ? { orgId: RUN.orgId, parentRunId: "run-0" } : { orgId: RUN.orgId, parentRunId: null },
    );
    const outcome = await bind(INPUT);
    expect(outcome.ok).toBe(true);
  });

  it("refuses when either object is of another run, with the port's sentence and no members", async () => {
    for (const id of ["obj-written", "obj-reviewed"]) {
      getObjectById.mockImplementation(async (asked: string) => ({
        ...structuredClone(OBJECTS[asked]!),
        ...(asked === id ? { runId: "run-other" } : {}),
      }));
      const outcome = await bind(INPUT);
      expect(outcome).not.toHaveProperty("result");
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.status).toBe(403);
      expect(outcome.error).toMatch(OUTSIDE(id));
    }
  });

  it("refuses an object of another organisation, and a missing one, in the same sentence", async () => {
    getObjectById.mockImplementation(async (id: string) =>
      id === "obj-reviewed" ? { ...structuredClone(OBJECTS[id]!), orgId: "org-2" } : structuredClone(OBJECTS[id]!),
    );
    const other = await bind(INPUT);
    getObjectById.mockImplementation(async (id: string) => (id === "obj-reviewed" ? null : structuredClone(OBJECTS[id]!)));
    const missing = await bind(INPUT);
    for (const outcome of [other, missing]) {
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.status).toBe(403);
      expect(outcome.error).toMatch(OUTSIDE("obj-reviewed"));
    }
  });

  it("refuses a run that carries no actor context, and reads nothing", async () => {
    const outcome = await bind(INPUT, null);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^extension_tool: objects\.read: the run carries no actor context/);
    expect(getObjectById).not.toHaveBeenCalled();
  });

  it("refuses an option the step grammar does not know, and reads nothing", async () => {
    const outcome = await bind({ ...INPUT, colour: "blue" });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "list_bind: input.colour is not an option of this step",
    });
    expect(getObjectById).not.toHaveBeenCalled();
  });

  it("refuses an object that holds no list at the declared path", async () => {
    const outcome = await bind({ ...INPUT, member: { objectId: "obj-written", path: "bundle.missing" } });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "list_bind: the member object obj-written holds no list at bundle.missing",
    });
  });

  it("answers a binding refusal as the step's sentence, with no partial list", async () => {
    getObjectById.mockImplementation(async (id: string) => {
      const row = structuredClone(OBJECTS[id]!);
      if (id === "obj-written") {
        (row.data as { bundle: { rows: unknown[] } }).bundle.rows.push({ ref: "k-9", text: "marker-phrase" });
      }
      return row;
    });
    const outcome = await bind(INPUT);
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: 'list_bind: member 3 has the key "k-9", which is not in the authority list',
    });
  });

  for (const blank of ["", "  \n "]) {
    it(`refuses a required text that rendered blank (${JSON.stringify(blank)}), reads nothing and answers no list`, async () => {
      const outcome = await bind({ ...INPUT, mustContain: { field: "text", text: blank } });
      expect(outcome).toEqual({
        ok: false,
        status: 403,
        error: "list_bind: input.mustContain.text is blank; a step that wants no text check leaves mustContain out",
      });
      expect(getObjectById).not.toHaveBeenCalled();
    });
  }

  it("refuses a member whose required text is missing", async () => {
    const outcome = await bind({ ...INPUT, mustContain: { field: "text", text: "absent-phrase" } });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: 'list_bind: the field "text" of the member with the key "k-1" does not contain the required text',
    });
  });
});
