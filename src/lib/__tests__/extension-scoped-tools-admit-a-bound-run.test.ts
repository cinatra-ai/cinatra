/**
 * THE PASSTHROUGH ADMITS THE CALLING EXTENSION'S OWN DECLARED TOOL
 * (cinatra#3525, the Cinatra half of the extension tool road) AND A RUN OF A
 * PACKAGE-BOUND TEMPLATE (cinatra#2960, #3035).
 *
 * The allowlist carries the HOST's own generic names and no extension's: a
 * fixed step that has to run the calling extension's own decision code asks for
 * ONE generic name, and the host derives the calling extension and its pinned
 * version from the already-bound run context — never from a request field —
 * then resolves the asked-for name against THAT extension's own manifest.
 *
 * The seam one layer above `resolveRunExtensionContext`: the passthrough hands
 * `dispatchExtensionScopedTool` the run row exactly as the creation primitives
 * wrote it — `package_version` empty on every road but the request-time one —
 * and the dispatch refused every packaged tool with "no one declaration to
 * admit this call under". The last cases hold the dispatch to the run's
 * TEMPLATE binding instead, and hold the refusal in place for a template bound
 * to no package at all.
 *
 * The extension under test is a FIXTURE one: a fixture scope, never a real
 * organisation's slug, so nothing here names an extension, a table, a type or a
 * state.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-scoped-tools-admit-a-bound-run.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.fn();
const getAgentPackage = vi.fn();
const loadDeclaredToolModule = vi.fn();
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
// THE DECLARATION PROBE. The dispatch reads the CALLER'S OWN declaration before
// it reaches the host's generic names, so this file stubs the probe the way the
// other passthrough suites do: the fixture pack below is not an installed one,
// it therefore declares no passthrough tool of its own, and the generic
// `extension_tool` arm is the one that answers these cases.
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
// Only the LOAD road is stubbed: the declaration parse, the name resolution,
// the envelope rule and the port wiring below are the real ones. The refusal
// classes stay real too — the dispatch classifies on them.
vi.mock("@/lib/extension-tool-module-loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-tool-module-loader")>()),
  loadDeclaredToolModule: (...args: unknown[]) => loadDeclaredToolModule(...args),
}));
// THE ORIGIN IS STUBBED to the run package's own road (cinatra#4154): every step is
// re-anchored in the exact parent installation's flow, which extension-tool-origin.test.ts
// pins; this suite reads what the dispatch does on that road.
vi.mock("@/lib/extension-tool-origin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-tool-origin")>()),
  resolveExtensionToolOrigin: async () => ({ kind: "parent" }),
}));

// THE OBJECTS PORT'S OWN READS (cinatra#5107): the port is the real one; only the
// object row, the run rows it walks for the lineage and its audit sink are stubbed.
vi.mock("@/lib/objects-store", () => ({
  getObjectById: (...a: unknown[]) => getObjectById(...a),
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
}));
// THE DECISION-ITEMS READ (cinatra#4860): the store's read is stubbed; its own rules are pinned in packages/agents
// (run-decision-items-used-4860.test.ts). The refusal class is the store's shape: an error with a code.
const readRunDecisionItemsUsed = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return { RunStepToolPolicyRefusal, readRunDecisionItemsUsed: (...a: unknown[]) => readRunDecisionItemsUsed(...a) };
});
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

/** The run row as the passthrough hands it over, pinned to its own version. */
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  packageVersion: "1.2.3",
};

/** The run row as the creation primitives write it: no package version of its own. */
const RUN_NO_OWN_VERSION = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  packageVersion: null,
};

const REFUSED_UNRESOLVED = /resolves to no extension package at a pinned version/;

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("the names the passthrough admits", () => {
  /**
   * Assembled from fragments rather than written out, so this file is never
   * itself an occurrence of the name the border gate walks the tree for.
   */
  const EXTENSION_NAMED_TOOL = ["blog", "pipeline", "ideas"].join("_");

  it("admits exactly the type- and table-agnostic names, and nothing besides", async () => {
    const { EXTENSION_SCOPED_TOOLS } = await import("@/lib/extension-scoped-tools");
    expect([...EXTENSION_SCOPED_TOOLS].sort()).toEqual([
      "artifact_content_read",
      "artifacts_get",
      "artifacts_list",
      "extension_data",
      "extension_tool",
      "list_bind",
      "objects_read",
      "objects_save_many",
      "run_decision_items_used",
      "run_refuse",
    ]);
  });

  it("carries no entry named after one extension's own feature", async () => {
    const { EXTENSION_SCOPED_TOOLS } = await import("@/lib/extension-scoped-tools");
    expect(EXTENSION_SCOPED_TOOLS.has(EXTENSION_NAMED_TOOL)).toBe(false);
  });
});

describe("dispatchExtensionScopedTool — extension_tool", () => {
  const PACK = "@fixture-scope/fixture-tool-pack";
  const DECLARED = { name: "fixture_tool", module: "./cinatra/tools/fixture-tool.mjs" };

  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    loadDeclaredToolModule.mockReset();
    query.mockResolvedValue({ rows: [{ package_name: PACK }] });
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { tools: [DECLARED] } } });
  });

  it("runs the module the CALLER declares, at the version the run is bound to", async () => {
    const seen: Array<{ input: Record<string, unknown>; ports: Record<string, unknown> }> = [];
    loadDeclaredToolModule.mockResolvedValue({
      extensionTool: (invocation: {
        input: Record<string, unknown>;
        ports: Record<string, unknown>;
      }) => {
        seen.push(invocation);
        return { ok: true };
      },
    });
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "fixture_tool", input: { kind: "one" } },
      run: RUN,
    });
    expect(outcome).toEqual({ ok: true, result: { ok: true } });
    // The extension and the pin came from the run's own binding, never a request field.
    expect(getAgentPackage).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: PACK, packageVersion: "1.2.3" }),
      expect.anything(),
    );
    expect(loadDeclaredToolModule).toHaveBeenCalledWith(
      {
        packageName: PACK,
        packageVersion: "1.2.3",
        // The RUN'S OWN organisation rides to the load road: the trusted install
        // row that names which materialized directory may run is read in it.
        orgId: RUN.orgId,
        toolName: "fixture_tool",
        modulePath: DECLARED.module,
      },
      expect.anything(),
    );
    expect(seen).toHaveLength(1);
    // EVERY PORT, and only the ports.
    expect(Object.keys(seen[0]!.ports).sort()).toEqual([
      "artifacts",
      "clock",
      "data",
      "objects",
      "review",
    ]);
    const objects = seen[0]!.ports.objects as Record<string, unknown>;
    expect(typeof objects.read).toBe("function");
    expect(typeof objects.save).toBe("function");
    // THE RUN IDENTITY IS NOT A MODULE INPUT.
    expect(seen[0]!.input).toEqual({ kind: "one" });
    const values = Object.values(seen[0]!.input);
    expect(values).not.toContain(RUN.id);
    expect(values).not.toContain(RUN.orgId);
    expect(values).not.toContain(RUN.runBy);
  });

  it("refuses a name the caller has not declared", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "not_declared", input: {} },
      run: RUN,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toBe(
      "extension_tool: `name` must be one of the calling extension's own declared tools",
    );
    expect(loadDeclaredToolModule).not.toHaveBeenCalled();
  });

  it("refuses a call that carries the run's identity into the module's input", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "fixture_tool", input: { cinatra_agent_run_id: RUN.id } },
      run: RUN,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/the run's identity stays in the passthrough envelope/);
    expect(loadDeclaredToolModule).not.toHaveBeenCalled();
  });

  it("still refuses a run whose template is bound to no package", async () => {
    query.mockResolvedValue({ rows: [{ package_name: null }] });
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "fixture_tool", input: {} },
      run: RUN,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(REFUSED_UNRESOLVED);
  });

  it("refuses the objects port to a module of a package that is no agent", async () => {
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { kind: "connector", tools: [DECLARED] } } });
    loadDeclaredToolModule.mockResolvedValue({
      extensionTool: async (invocation: { ports: { objects: { save(r: unknown): unknown } } }) =>
        invocation.ports.objects.save({ type: "@fixture-scope/fixture-artifacts:record", data: {} }),
    });
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "fixture_tool", input: {} },
      run: RUN,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^extension_tool: objects\.save: .* is no agent package/);
  });
});

describe("dispatchExtensionScopedTool — whose declaration admits the call", () => {
  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    // A manifest that declares NO tables: the admission is proven by the call
    // reaching the extension-data tool's own refusal instead of the seam's.
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: {} } });
  });

  it("admits a run whose OWN column is empty but whose template is package-bound", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    query.mockResolvedValue({
      rows: [{ package_name: "@cinatra-ai/pipeline", package_version: "0.2.0" }],
    });
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_data",
      input: { table: "ext_pipeline_rows", operation: "select" },
      run: RUN_NO_OWN_VERSION,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).not.toMatch(REFUSED_UNRESOLVED);
    expect(outcome.error).toMatch(/declares no tables/);
    // The manifest was read AT the template's bound version, never floating.
    expect(getAgentPackage).toHaveBeenCalledWith(
      expect.objectContaining({
        packageName: "@cinatra-ai/pipeline",
        packageVersion: "0.2.0",
      }),
      expect.anything(),
    );
  });

  it("still refuses a run whose template is bound to no package", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    query.mockResolvedValue({ rows: [{ package_name: null, package_version: null }] });
    const outcome = await dispatchExtensionScopedTool({
      tool: "extension_data",
      input: { table: "ext_pipeline_rows", operation: "select" },
      run: RUN_NO_OWN_VERSION,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(REFUSED_UNRESOLVED);
    expect(getAgentPackage).not.toHaveBeenCalled();
  });
});

describe("dispatchExtensionScopedTool — a module's own refusal (cinatra#3847)", () => {
  const PACK = "@fixture-scope/fixture-tool-pack";
  const DECLARED = { name: "fixture_tool", module: "./cinatra/tools/fixture-tool.mjs" };
  const SENTENCE = "fixture refusal: this module does not serve the kind the call names";

  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    loadDeclaredToolModule.mockReset();
    query.mockResolvedValue({ rows: [{ package_name: PACK }] });
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { tools: [DECLARED] } } });
  });

  /** The declared module throws `thrown` from its own call. */
  async function dispatchThrowing(thrown: unknown) {
    loadDeclaredToolModule.mockResolvedValue({
      extensionTool: async () => {
        throw thrown;
      },
    });
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    return dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: "fixture_tool", input: {} },
      run: RUN,
    });
  }

  it("answers a module's named refusal with the refusal status and the module's sentence", async () => {
    const outcome = await dispatchThrowing(
      Object.assign(new Error(SENTENCE), { name: "ExtensionToolCallRefusal" }),
    );
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "extension_tool: `fixture_tool` refused the call: " + SENTENCE,
    });
  });

  it("still answers a module that fails without refusing as a server error", async () => {
    // cinatra#4471: the failure's own text never becomes the body; the
    // passthrough's fixed sentence does, and the server log records the rest.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outcome = await dispatchThrowing(new Error("fixture failure"));
    expect(outcome).toEqual({
      ok: false,
      status: 500,
      error: "the tool call failed on an unexpected error; the failure is logged on the server",
    });
  });

  it("answers a named refusal whose sentence breaks a bound as a server error, without the sentence", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sentence = "fixture refusal\nat the second line";
    const outcome = await dispatchThrowing(
      Object.assign(new Error(sentence), { name: "ExtensionToolCallRefusal" }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(500);
    expect(outcome.error).not.toContain(sentence);
    expect(outcome.error).not.toContain("at the second line");
    // cinatra#4471: the host's own text that names the bound is not the
    // answer either; the passthrough's fixed sentence is.
    expect(outcome.error).toBe(
      "the tool call failed on an unexpected error; the failure is logged on the server",
    );
  });
});

describe("dispatchExtensionScopedTool — objects_read (cinatra#5107)", () => {
  const PACK = "@fixture-scope/fixture-reader-pack";
  const TYPE = "@fixture-scope/fixture-artifacts:bundle";
  const OTHER_TYPE = "@fixture-scope/fixture-artifacts:other";
  const ACTOR = {
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
  } as never;
  const OUTSIDE = /^extension_tool: objects\.read: obj-1 is not an object of this run or of a run it descends from$/;

  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    getObjectById.mockReset();
    readAgentRunById.mockReset();
    query.mockResolvedValue({ rows: [{ package_name: PACK }] });
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { kind: "agent" } } });
    getObjectById.mockResolvedValue({
      id: "obj-1",
      type: TYPE,
      version: 7,
      data: { items: [{ id: "i-1" }] },
      runId: RUN.id,
      orgId: RUN.orgId,
    });
    readAgentRunById.mockResolvedValue({ orgId: RUN.orgId, parentRunId: null });
  });

  async function read(input: Record<string, unknown>, actor: unknown = ACTOR) {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    return dispatchExtensionScopedTool({
      tool: "objects_read",
      input,
      run: RUN,
      ...(actor ? { actor: actor as never } : {}),
    });
  }

  it("answers an object of the run's own lineage with its id, type, version and data", async () => {
    const outcome = await read({ objectId: "obj-1", objectType: TYPE });
    expect(outcome).toEqual({
      ok: true,
      result: { objectId: "obj-1", type: TYPE, version: 7, data: { items: [{ id: "i-1" }] } },
    });
    // Read in the run's own organisation, under the run's actor; no request field names either.
    expect(getObjectById).toHaveBeenCalledWith("obj-1", { orgId: RUN.orgId }, ACTOR);
  });

  it("answers an object of an ancestor run", async () => {
    getObjectById.mockResolvedValue({ id: "obj-1", type: TYPE, version: 7, data: {}, runId: "run-0", orgId: RUN.orgId });
    readAgentRunById.mockImplementation(async (id: string) =>
      id === RUN.id ? { orgId: RUN.orgId, parentRunId: "run-0" } : { orgId: RUN.orgId, parentRunId: null },
    );
    const outcome = await read({ objectId: "obj-1" });
    expect(outcome).toEqual({ ok: true, result: { objectId: "obj-1", type: TYPE, version: 7, data: {} } });
  });

  it("refuses an object outside the run's lineage with the port's sentence", async () => {
    getObjectById.mockResolvedValue({ id: "obj-1", type: TYPE, version: 7, data: {}, runId: "run-other", orgId: RUN.orgId });
    const outcome = await read({ objectId: "obj-1" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(OUTSIDE);
  });

  it("refuses an object of another organisation, and a missing one, in the same sentence", async () => {
    getObjectById.mockResolvedValue({ id: "obj-1", type: TYPE, version: 7, data: {}, runId: RUN.id, orgId: "org-2" });
    const other = await read({ objectId: "obj-1" });
    getObjectById.mockResolvedValue(null);
    const missing = await read({ objectId: "obj-1" });
    for (const outcome of [other, missing]) {
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.status).toBe(403);
      expect(outcome.error).toMatch(OUTSIDE);
    }
  });

  it("refuses an object of another type than the one the caller names, without its data", async () => {
    const outcome = await read({ objectId: "obj-1", objectType: OTHER_TYPE });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: `objects_read: obj-1 is not an object of the type ${OTHER_TYPE}`,
    });
  });

  for (const bad of [42, "", "   ", null, ["x"]]) {
    it(`refuses a type field it cannot read (${JSON.stringify(bad)}), and reads nothing`, async () => {
      const outcome = await read({ objectId: "obj-1", objectType: bad });
      expect(outcome).toEqual({
        ok: false,
        status: 403,
        error: "objects_read: `objectType` must name an object type",
      });
      expect(getObjectById).not.toHaveBeenCalled();
    });
  }

  for (const bad of [undefined, "", "  ", 7, { id: "obj-1" }]) {
    it(`refuses an object id it cannot read (${JSON.stringify(bad)}), and reads nothing`, async () => {
      const outcome = await read(bad === undefined ? {} : { objectId: bad });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.status).toBe(403);
      expect(outcome.error).toBe("extension_tool: objects.read: `objectId` must be a non-empty string");
      expect(getObjectById).not.toHaveBeenCalled();
    });
  }

  it("refuses a run that carries no actor context, and reads nothing", async () => {
    const outcome = await read({ objectId: "obj-1" }, null);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^extension_tool: objects\.read: the run carries no actor context/);
    expect(getObjectById).not.toHaveBeenCalled();
  });

  it("refuses a run of a package that is no agent, and reads nothing", async () => {
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { kind: "connector" } } });
    const outcome = await read({ objectId: "obj-1" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^extension_tool: objects\.read: .* is no agent package/);
    expect(getObjectById).not.toHaveBeenCalled();
  });

  // cinatra#6285: the read by identity. Its own rules are pinned in
  // extension-objects-port-read-by-identity-6285.test.ts; these hold the routing.
  it("routes `{ type, identity }` to the read by identity, under the run's declaration", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "objects_read",
      input: { type: TYPE, identity: { key: "k-1" } },
      run: RUN,
      actor: ACTOR,
      saveActor: { actorType: "human", userId: "user-1", source: "a2a", orgId: RUN.orgId } as never,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    // The fixture agent declares no artifact dependency, so the declared-type rule refuses it.
    expect(outcome.error).toMatch(/^extension_tool: objects\.read: .* declares no artifact dependency that owns/);
    expect(getObjectById).not.toHaveBeenCalled();
  });

  it("refuses an id and an identity in one call, and reads nothing", async () => {
    const outcome = await read({ objectId: "obj-1", type: TYPE, identity: { key: "k-1" } });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "objects_read: name the object either by `objectId` or by `type` and `identity`, not both",
    });
    expect(getObjectById).not.toHaveBeenCalled();
  });
});

describe("dispatchExtensionScopedTool — a flow step's stated refusal (cinatra#5107)", () => {
  const PACK = "@fixture-scope/fixture-tool-pack";
  // The module road's comparison: a module declared under the same name as the
  // step tool, so the two answers can be compared as they are.
  const DECLARED = { name: "run_refuse", module: "./cinatra/tools/fixture-refuse.mjs" };
  const SENTENCE = "fixture refusal: the outside system did not take the change";

  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    loadDeclaredToolModule.mockReset();
    query.mockResolvedValue({ rows: [{ package_name: PACK }] });
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { tools: [DECLARED] } } });
  });

  /** The module road: the declared module throws a named refusal with `sentence`. */
  async function moduleRefusing(sentence: unknown) {
    loadDeclaredToolModule.mockResolvedValue({
      extensionTool: async () => {
        throw Object.assign(new Error(), { name: "ExtensionToolCallRefusal", message: sentence });
      },
    });
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    return dispatchExtensionScopedTool({
      tool: "extension_tool",
      input: { name: DECLARED.name, input: {} },
      run: RUN,
    });
  }

  /** The step road: the flow step calls the stated-refusal tool with `sentence`. */
  async function stepRefusing(sentence: unknown) {
    loadDeclaredToolModule.mockReset();
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const outcome = await dispatchExtensionScopedTool({
      tool: "run_refuse",
      input: { sentence },
      run: RUN,
    });
    // It runs no module and reads no table.
    expect(loadDeclaredToolModule).not.toHaveBeenCalled();
    return outcome;
  }

  it("answers the step's sentence exactly as a module's named refusal with that sentence", async () => {
    const fromModule = await moduleRefusing(SENTENCE);
    const fromStep = await stepRefusing(SENTENCE);
    expect(fromStep).toEqual(fromModule);
    expect(fromStep.ok).toBe(false);
    if (fromStep.ok) return;
    expect(fromStep.status).toBe(403);
    expect(fromStep.error).toContain(SENTENCE);
  });

  it("answers a sentence outside the bounds as the module road does, never repeating it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const sentence of ["fixture refusal\nat the second line", "x".repeat(401), "", undefined]) {
      const fromModule = await moduleRefusing(sentence);
      const fromStep = await stepRefusing(sentence);
      expect(fromStep, String(sentence)).toEqual(fromModule);
      expect(fromStep.ok).toBe(false);
      if (fromStep.ok) return;
      expect(fromStep.status).toBe(500);
      if (typeof sentence === "string" && sentence !== "") expect(fromStep.error).not.toContain(sentence);
    }
  });

  // red-first-pin: refuses a run whose template is bound to no package, as every scoped tool
  it("refuses a run whose template is bound to no package, as every scoped tool", async () => {
    query.mockResolvedValue({ rows: [{ package_name: null }] });
    const outcome = await stepRefusing(SENTENCE);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(REFUSED_UNRESOLVED);
    expect(outcome.error).not.toContain(SENTENCE);
  });
});

describe("dispatchExtensionScopedTool — which items of the run's released decision were used (cinatra#4860)", () => {
  const PACK = "@fixture-scope/fixture-tool-pack";
  const ANSWER = { decisionUsedWhole: false, items: [
    { artifactId: "item-1", representationRevisionId: "rev-1", used: true, usedAt: "2026-12-01T09:00:00.000Z" },
    { artifactId: "item-2", representationRevisionId: "rev-2", used: false },
  ] };

  beforeEach(() => {
    query.mockReset();
    getAgentPackage.mockReset();
    loadDeclaredToolModule.mockReset();
    readRunDecisionItemsUsed.mockReset();
    query.mockResolvedValue({ rows: [{ package_name: PACK }] });
    getAgentPackage.mockResolvedValue({ manifest: { cinatra: { kind: "agent" } } });
    readRunDecisionItemsUsed.mockResolvedValue(ANSWER);
  });

  async function ask(input: Record<string, unknown>) {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    return dispatchExtensionScopedTool({ tool: "run_decision_items_used", input, run: RUN });
  }

  it("answers the store's read for the bound run and its organisation, never for a run the request names", async () => {
    const outcome = await ask({ stepId: "send", runId: "run-other", orgId: "org-other", decisionId: "decision-other" });
    expect(outcome).toEqual({ ok: true, result: ANSWER });
    expect(readRunDecisionItemsUsed).toHaveBeenCalledTimes(1);
    expect(readRunDecisionItemsUsed).toHaveBeenCalledWith({ orgId: RUN.orgId, runId: RUN.id, stepId: "send" });
    expect(loadDeclaredToolModule).not.toHaveBeenCalled();
  });

  it("refuses a step with no released decision, and a step id that is no name, each in one sentence", async () => {
    const { RunStepToolPolicyRefusal } = await import("@cinatra-ai/agents/store") as unknown as
      { RunStepToolPolicyRefusal: new (code: string) => Error };
    readRunDecisionItemsUsed.mockRejectedValueOnce(new RunStepToolPolicyRefusal("run_decision_not_released"));
    expect(await ask({ stepId: "send" })).toEqual({ ok: false, status: 403,
      error: "run_decision_items_used: this run has no released decision of that step in its current attempt" });
    readRunDecisionItemsUsed.mockRejectedValueOnce(new RunStepToolPolicyRefusal("run_decision_step_invalid"));
    expect(await ask({})).toEqual({ ok: false, status: 403,
      error: "run_decision_items_used: `stepId` must name a publishing step of this flow" });
  });

  it("answers a failed read with the passthrough's fixed sentence, never the store's text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    readRunDecisionItemsUsed.mockRejectedValueOnce(new Error('relation "secret_table" does not exist'));
    const outcome = await ask({ stepId: "send" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(500);
    expect(outcome.error).not.toContain("secret_table");
  });

  // red-first-pin: refuses a run whose template is bound to no package before reading anything
  it("refuses a run whose template is bound to no package before reading anything", async () => {
    query.mockResolvedValue({ rows: [{ package_name: null }] });
    const outcome = await ask({ stepId: "send" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(REFUSED_UNRESOLVED);
    expect(readRunDecisionItemsUsed).not.toHaveBeenCalled();
  });
});
