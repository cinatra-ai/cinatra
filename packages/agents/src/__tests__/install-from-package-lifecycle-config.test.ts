import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
/**
 * cinatra#2047 defect D-1 — the MANIFEST INGESTION path for the lifecycle
 * declaration.
 *
 * The acceptance run's D-1 finding: "no merged extension manifest declares
 * repairCapable" — because no install path ever compiled a `cinatra.lifecycle`
 * block onto `agent_templates.lifecycle_config`, the column the
 * `changes_requested` route reads. These cases drive the REAL
 * `installAgentFromPackage` with collaborators mocked and assert the declaration
 * lands on the row through all THREE install branches (fresh / upsert / 23505
 * race), and that a version DROPPING the block CLEARS the column rather than
 * leaving a stale `repairCapable` behind.
 *
 * Harness mirrors `install-from-package-produces-advisory.test.ts`.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let extractDir = "";

// The real pre-install guard reads the extracted Flow after the compiler mock succeeds.
// This fixture has no visible inputs, matching the compiled input schema below.
beforeEach(async () => {
  extractDir = await mkdtemp(join(tmpdir(), "cinatra-install-oas-"));
  await mkdir(join(extractDir, "cinatra"));
  await writeFile(join(extractDir, "cinatra", "oas.json"), JSON.stringify({
    component_type: "Flow", id: "install-fixture", inputs: [],
    start_node: { $component_ref: "start" },
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", inputs: [] },
    },
  }));
});
afterEach(async () => {
  if (extractDir) await rm(extractDir, { recursive: true, force: true });
  extractDir = "";
});

const PKG = "@cinatra-ai/repairing-agent";

/** The `cinatra.lifecycle` block the fixture tarball's manifest declares. */
let LIFECYCLE: unknown = undefined;
/** What a case adds to the compile result, to the manifest and to its `cinatra` block. */
let COMPILED: Record<string, unknown> = {};
let MANIFEST: Record<string, unknown> = {};
let CINATRA: Record<string, unknown> = {};

vi.mock("@cinatra-ai/extensions/manifest-dependencies", () => ({
  parseManifestDependencyEdges: vi.fn(() => ({ edges: [], source: "canonical" })),
  resolveLiveCanonicalEdgeTargets: vi.fn(async () => []),
  writeDependencyEdgesToCanonicalRows: vi.fn(async () => ({ patchedRowIds: [] })),
  versionConstraintToRange: (vc: { kind: string; range?: string; version?: string; ref?: string }) =>
    vc.kind === "semver-range" ? vc.range! : vc.kind === "exact" ? vc.version! : vc.ref!,
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({
  checkRequiredExtensionVersionPin: () => ({ ok: true }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/agent-produces-reader", () => ({
  readAgentProducesFromPackageManifest: () => [],
}));

vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: () => true,
  assertSafePathSegment: () => {},
  ensureConfig: (c: unknown) =>
    c ?? { registryUrl: "https://registry.cinatra.ai", packageScope: "@cinatra-ai", token: "t", uiUrl: null },
  resolveMaxSatisfyingVersion: async () => "1.0.0",
  getPublishedExtensionSummary: async () => ({ kind: "agent" as const, resolvedVersion: "1.0.0", manifest: null }),
  extractAgentPackage: async () => ({
    packageName: PKG,
    packageVersion: "1.0.0",
    tempDir: extractDir,
    manifest: {
      name: PKG,
      version: "1.0.0",
      ...MANIFEST,
      cinatra: {
        ...CINATRA,
        packageType: "agent-package",
        manifestVersion: "1",
        type: "leaf",
        ...(LIFECYCLE === undefined ? {} : { lifecycle: LIFECYCLE }),
      },
    },
    payload: {
      title: "Repairing agent",
      description: "d",
      template: { name: "Repairing agent", description: "d", sourceNl: "src" },
      version: { snapshot: { nodes: [] } },
    },
  }),
  cleanupExtractedAgentPackage: async () => {},
  dependencyScopePrefixesFor: () => ["@cinatra-ai/"],
  installPackageWithDependencies: async () => {
    throw new Error("not used in this test");
  },
}));

vi.mock("../verdaccio/package-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../verdaccio/package-contract")>();
  return {
    ...actual,
    parseAgentPackageManifestForInstall: (x: unknown) => x,
    CINATRA_AGENT_PACKAGE_TYPE: "agent-package",
    CINATRA_AGENT_MANIFEST_VERSION: "1",
  };
});
vi.mock("../verdaccio/cli-flags", () => ({ buildRegistryAuthArgs: () => [] }));

const createLocal = vi.fn(async (..._a: unknown[]) => ({ templateId: "tpl-fresh", versionId: "ver-fresh" }));
vi.mock("../import-export-actions", () => ({
  createLocalAgentTemplateVersion: (...a: unknown[]) => createLocal(...(a as [])),
}));

const readTemplate = vi.fn(async (): Promise<{ id: string; status: string } | null> => null);
const updateTemplate = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplate(...(a as [])),
  // cinatra#2616: the install/import paths now treat a null result as a
  // REFUSAL, so the stub must return the row it "updated". A test that says null
  // gets null, as from the store.
  updateAgentTemplate: async (...a: unknown[]) => {
    const result: unknown = await updateTemplate(...(a as []));
    return result === undefined ? { id: (a as [string])[0] } : result;
  },
  updateAgentTemplatePackageVersion: vi.fn(async () => {}),
  createAgentVersion: (...a: unknown[]) => createVersion(...(a as [])),
}));
const createVersion = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../agent-template-identity", async () => identityClaimMockFrom((n: string) => (readTemplate as (p?: string) => unknown)(n) as never));

vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: async () => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: PKG,
      packageVersion: "1.0.0",
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
      ...COMPILED,
    },
  }),
}));
vi.mock("@cinatra-ai/objects/registry", () => ({ objectTypeRegistry: { resolve: () => null } }));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/agents-fixture",
  resolveDevExtensionSourceRoot: () => "/tmp/agents-fixture",
}));
const keepFiles = vi.fn();
const putFilesBack = vi.fn();
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: async () => ({
    materialized: true,
    targetDir: "/tmp/agents-fixture/pkg",
    wasReinstall: false,
  }),
  commitMaterialize: async () => { keepFiles(); },
  rollbackMaterialize: async () => { putFilesBack(); },
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true }) }));

import { installAgentFromPackage, syncCompiledTemplateToDb } from "../install-from-package";
import { parseManifestDependencyEdges, writeDependencyEdgesToCanonicalRows } from "@cinatra-ai/extensions/manifest-dependencies";

const TEAM = { level: "team", id: "team-1" } as const;
const install = (over: Partial<Parameters<typeof installAgentFromPackage>[0]> = {}) =>
  installAgentFromPackage({ packageName: PKG, orgId: "org-1", ...over });

const freshSeed = () => (createLocal.mock.calls[0]?.[0] as { seed: Record<string, unknown> }).seed;
/** What the first update writes. The store stub takes any name and id, so both are checked here: the row that was found. */
const upsertPatch = () => {
  expect(new Set(readTemplate.mock.calls.map((call: unknown[]) => call[0]))).toEqual(new Set([PKG]));
  const found = readTemplate.mock.settledResults.map((read) => (read.type === "fulfilled" ? read.value?.id : undefined));
  expect(updateTemplate.mock.calls[0]?.[0]).toBe(found.findLast(Boolean) ?? "no row was found");
  return updateTemplate.mock.calls[0]?.[1] as Record<string, unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  // mockClear does NOT drop queued `*Once` implementations — reset both mocks
  // whose defaults a per-case override replaces, or the race case's rejection
  // leaks into the next test.
  createLocal.mockReset();
  createLocal.mockImplementation(async () => ({ templateId: "tpl-fresh", versionId: "ver-fresh" }));
  readTemplate.mockReset();
  readTemplate.mockResolvedValue(null);
  updateTemplate.mockReset();
  updateTemplate.mockImplementation(async () => {});
  createVersion.mockReset();
  createVersion.mockImplementation(async () => {});
  LIFECYCLE = undefined;
  COMPILED = {};
  MANIFEST = {};
  CINATRA = {};
});

describe("cinatra#2047 D-1 — installAgentFromPackage compiles cinatra.lifecycle onto the template row", () => {
  it("FRESH install: a declared block lands on lifecycle_config as JSON-as-text", async () => {
    LIFECYCLE = { repairCapable: true, producedTypes: ["artifact-blog-post-body"] };
    await install();
    expect(freshSeed().lifecycleConfig).toBe(
      JSON.stringify({ producedTypes: ["artifact-blog-post-body"], repairCapable: true }),
    );
  });

  it("FRESH install: no block ⇒ null (back-compat with every published package)", async () => {
    await install();
    expect(freshSeed().lifecycleConfig).toBeNull();
  });

  it("UPSERT (re-install): the declaration is re-projected onto the existing row", async () => {
    LIFECYCLE = { repairCapable: true };
    readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active" });
    await install();
    expect(upsertPatch().lifecycleConfig).toBe(JSON.stringify({ repairCapable: true }));
  });

  it("UPSERT: a version that DROPS the block CLEARS the column (no stale repairCapable)", async () => {
    LIFECYCLE = undefined;
    readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active" });
    await install();
    // Passed EXPLICITLY as null, not omitted — omitting would leave the stale
    // value on the row and keep routing repairs to a producer that no longer
    // declares the capability.
    expect(upsertPatch()).toHaveProperty("lifecycleConfig", null);
  });

  it("RACE (23505 on the fresh INSERT): the upsert fallback writes the same value", async () => {
    LIFECYCLE = { repairCapable: true, requestedSkips: ["recommendation"] };
    // Both lookups before the INSERT find nothing: the identity check and the claim.
    readTemplate.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue({ id: "tpl-raced", status: "active" });
    createLocal.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "23505" }));
    await install();
    expect(createLocal).toHaveBeenCalledTimes(1);
    expect(upsertPatch().lifecycleConfig).toBe(
      JSON.stringify({ repairCapable: true, requestedSkips: ["recommendation"] }),
    );
  });

  it("cinatra#4264 A1b review 1: UPSERT whose version creation fails writes the PRIOR column back (the files roll back too)", async () => {
    // The materialize is rolled back to the previous version's files, so the
    // lifecycle column this install wrote must follow it back: a regenerate
    // list written for the new flow must not stay beside the old flow.
    const prior = JSON.stringify({
      regenerate: [{ artifactNode: "file_image", step: "image_flow", noteInput: "prompt" }],
    });
    LIFECYCLE = { repairCapable: true };
    readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active", lifecycleConfig: prior } as never);
    createVersion.mockRejectedValue(new Error("version insert failed"));
    await expect(install()).rejects.toThrow(/version insert failed/);
    expect(updateTemplate).toHaveBeenCalledTimes(2);
    expect(upsertPatch().lifecycleConfig).toBe('{"repairCapable":true}');
    expect(updateTemplate.mock.calls[1]?.[0]).toBe("tpl-existing");
    expect(updateTemplate.mock.calls[1]?.[1]).toEqual({ lifecycleConfig: prior, status: "active" });
  });

  it("cinatra#4264 A1b review 2: a FRESH install that fails after the row is created clears the column (the files roll back)", async () => {
    // The fresh branch writes the row and its version in one call; a later
    // step (the dependency-edge write) rejecting rolls the runtime files back,
    // so the list this install wrote must not stay on the fresh row.
    LIFECYCLE = { repairCapable: true };
    vi.mocked(writeDependencyEdgesToCanonicalRows).mockRejectedValueOnce(new Error("edge write failed"));
    await expect(install()).rejects.toThrow(/edge write failed/);
    expect(updateTemplate).toHaveBeenCalledTimes(1);
    expect(updateTemplate.mock.calls[0]?.[0]).toBe("tpl-fresh");
    expect(updateTemplate.mock.calls[0]?.[1]).toEqual({ lifecycleConfig: null });
  });

  describe("the place chosen for a new agent is the last write (cinatra#7661)", () => {
    const CLAIM = { kind: "organization", orgId: "org-1" };
    it("a first install that fails before it stores no place, and the retry on the record it left does", async () => {
      vi.mocked(writeDependencyEdgesToCanonicalRows).mockRejectedValueOnce(new Error("edge write failed"));
      await expect(install({ installedFor: TEAM })).rejects.toThrow(/edge write failed/);
      expect(freshSeed()).not.toHaveProperty("installedFor");
      expect(updateTemplate).not.toHaveBeenCalled();

      // The failed install left its record, so the retry updates it.
      readTemplate.mockResolvedValue({ id: "tpl-fresh", status: "active", installedFor: null } as never);
      createLocal.mockClear();
      await install({ installedFor: TEAM });
      expect(createLocal).not.toHaveBeenCalled();
      expect(updateTemplate).toHaveBeenCalledTimes(1);
      expect(updateTemplate.mock.calls[0]?.[0]).toBe("tpl-fresh");
      expect(upsertPatch()).toMatchObject({ installedFor: TEAM });
    });

    it("a first install that succeeds stores the place as its last write", async () => {
      await install({ installedFor: TEAM });
      // Bound to the organization that installs, like every write of an install.
      expect(updateTemplate.mock.calls).toEqual([["tpl-fresh", expect.objectContaining({ installedFor: TEAM }), CLAIM]]);
      expect(keepFiles.mock.invocationCallOrder).toEqual([expect.any(Number)]);
      expect(keepFiles.mock.invocationCallOrder[0]).toBeGreaterThan(updateTemplate.mock.invocationCallOrder[0]!);
      expect(putFilesBack).not.toHaveBeenCalled();
      expect(updateTemplate.mock.invocationCallOrder[0]).toBeGreaterThan(
        vi.mocked(writeDependencyEdgesToCanonicalRows).mock.invocationCallOrder.at(-1)!,
      );
    });

    it("a place that another install stored meanwhile stays, and the first install does not fail", async () => {
      // red-first-expect: to match object { installedFor:
      // The store answers with the row as it is then: it holds the other place.
      updateTemplate.mockResolvedValueOnce({ id: "tpl-fresh", installedFor: { level: "project", id: "other" } } as never);
      await expect(install({ installedFor: TEAM })).resolves.toMatchObject({ templateId: "tpl-fresh" });
      expect(updateTemplate.mock.calls.at(-1)?.[1]).toMatchObject({ installedFor: TEAM, keepInstalledFor: true });
    });

    it("a reinstall replaces the stored place", async () => {
      readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active", installedFor: { level: "project", id: "p" } } as never);
      await install({ installedFor: TEAM });
      expect(upsertPatch()).toMatchObject({ installedFor: TEAM });
      expect(upsertPatch()).not.toHaveProperty("keepInstalledFor");
    });

    it("a first install whose place cannot be stored fails", async () => {
      updateTemplate.mockRejectedValueOnce(new Error("place write failed"));
      await expect(install({ installedFor: TEAM })).rejects.toThrow(/place write failed/);
      expect(updateTemplate).toHaveBeenCalledTimes(1);
      expect([keepFiles, putFilesBack].map((step) => step.mock.calls.length)).toEqual([0, 1]);
    });

    it("a first install whose record is gone when the place is stored fails", async () => {
      updateTemplate.mockResolvedValueOnce(null as never); // the store found no row
      await expect(install({ installedFor: TEAM })).rejects.toThrow(/could not be stored/);
      expect([keepFiles, putFilesBack].map((step) => step.mock.calls.length)).toEqual([0, 1]);
    });

    it("a reinstall for which nobody chose a place leaves the stored one", async () => {
      // red-first-pin: a reinstall for which nobody chose a place leaves
      readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active", installedFor: TEAM } as never);
      await install({ ownerLevel: "organization", ownerId: "org-1" });
      expect(updateTemplate).toHaveBeenCalledTimes(1);
      expect(upsertPatch().installedFor).toBeUndefined(); // the store leaves an undefined field
    });

    it("a first install for which nobody chose a place writes none", async () => {
      // red-first-pin: for which nobody chose a place writes none
      await install();
      expect(freshSeed()).not.toHaveProperty("installedFor");
      expect(updateTemplate).not.toHaveBeenCalled();
    });
  });

  describe("a failed update puts back every field it wrote", () => {
    // Every column value differs from what the update writes.
    const BEFORE: Record<string, unknown> = {
      name: "before", description: "before", sourceNl: "before", compiledPlan: [{ before: true }],
      inputSchema: { before: true }, outputSchema: { before: true }, approvalPolicy: { steps: [{ before: true }] },
      type: "flow", taskSpec: "before", lgGraphCode: "before", lgGraphId: "before", executionProvider: "openai",
      lifecycleConfig: "before", hasArtifactBindings: false, artifactBindings: "before", publishingSteps: ["before"],
      publishRows: { before: [] }, packageVersion: "0.0.1", agentDependencies: { before: "1" },
      connectorDependencies: { before: "1" }, hitlScreens: ["before"], status: "active", orgId: null,
      ownerLevel: "organization", ownerId: "org-before", installedFor: { level: "project", id: "before" },
      seededFlowDigest: "before",
    };
    async function failedUpdate(over: Record<string, unknown> = {}) {
      LIFECYCLE = { repairCapable: true };
      MANIFEST = { description: "after" };
      CINATRA = { executionProvider: "wayflow" };
      COMPILED = {
        outputSchema: { type: "object" }, prompt: "after", hasArtifactBindings: true, artifactBindings: { bindings: [], producesRefs: [] },
        hitlScreens: ["after"], publishingSteps: ["after"], publishRows: null,
      };
      vi.mocked(parseManifestDependencyEdges).mockReturnValueOnce({ source: "canonical", edges: ["agent", "connector"].map((kind) => ({
        packageName: `@cinatra-ai/after-${kind}`, kind, edgeType: "runtime", requirement: "required",
        versionConstraint: { kind: "semver-range", range: "*" },
      })) } as never);
      // The full lookup finds BEFORE; the claim gets its own columns of it only (identity-claim-mock).
      const row = { id: "tpl-existing", ...BEFORE, ...over };
      readTemplate.mockResolvedValue(row as never);
      // After the update the lookup finds what it wrote: a later read is too late for the old values.
      updateTemplate.mockImplementationOnce(async (_id, patch) => {
        const now = Object.entries(patch as Record<string, unknown>).filter(([, value]) => value !== undefined);
        readTemplate.mockResolvedValue({ ...row, ...Object.fromEntries(now), seededFlowDigest: "after" } as never);
      });
      createVersion.mockRejectedValue(new Error("version insert failed"));
      await expect(install({ installedFor: TEAM, ownerLevel: "team", ownerId: TEAM.id, status: "draft" })).rejects.toThrow(/version insert failed/);
      // Written, the version refused, put back: all three on the same template.
      expect(updateTemplate.mock.calls.map((call) => call[0])).toEqual(["tpl-existing", "tpl-existing"]);
      expect(createVersion.mock.calls.map((call) => (call[0] as { templateId: string }).templateId)).toEqual(["tpl-existing"]);
      const [written, restored] = updateTemplate.mock.invocationCallOrder;
      expect(createVersion.mock.invocationCallOrder[0]).toBeGreaterThan(written!);
      expect(restored).toBeGreaterThan(createVersion.mock.invocationCallOrder[0]!);
      return { written: upsertPatch(), restored: updateTemplate.mock.calls[1]?.[1] as Record<string, unknown> };
    }

    it("the update writes the fields named here and no other, and the undo too", async () => {
      const { written, restored } = await failedUpdate();
      // Nothing else goes along: with keepInstalledFor the store would leave the new place.
      expect(Object.keys(restored).sort()).toEqual(Object.keys(BEFORE).sort());
      const { recordSeededFlowDigest, ...fields } = written;
      expect(recordSeededFlowDigest).toBe(true); // writes seededFlowDigest
      expect([...Object.keys(fields), "seededFlowDigest"].sort()).toEqual(Object.keys(BEFORE).sort());
      expect(Object.keys(fields).filter((key) => fields[key] === undefined)).toEqual([]);
    });

    it.each(Object.keys(BEFORE))("%s", async (field) => {
      const { written, restored } = await failedUpdate();
      expect(written[field]).not.toEqual(BEFORE[field]);
      expect(restored).toHaveProperty(field);
      expect(restored[field]).toEqual(BEFORE[field]);
    });

    it("an agent without a place is left without one", async () => {
      expect((await failedUpdate({ installedFor: null })).restored).toHaveProperty("installedFor", null);
    });
  });

  it("a MALFORMED block does not crash the install (fail-soft ⇒ no declaration)", async () => {
    LIFECYCLE = { repairCapable: "yes", producedTypes: "not-an-array" };
    await install();
    expect(freshSeed().lifecycleConfig).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// cinatra#4264 A1b — the MCP recompile writes lifecycle_config per the
// tri-state projection of the compile's OWN sibling read: `write` (readable
// manifest with a block), `clear` (readable manifest without one), `none`
// (no readable manifest: the column is left as it is; the compile has already
// checked any retained regenerate list against the new flow).
// ---------------------------------------------------------------------------
describe("cinatra#4264 A1b — syncCompiledTemplateToDb projects the lifecycle declaration", () => {
  const image = { artifactNode: "file_image", step: "image_flow", noteInput: "prompt" };
  const draft = { artifactNode: "write_draft", step: "draft_flow", noteInput: "note" };
  const compiled = {
    approvalPolicy: { steps: [] },
    inputSchema: { type: "object", properties: {} },
    outputSchema: null,
    prompt: null,
    packageName: PKG,
    packageVersion: "1.0.1",
    agentDependencies: {},
    type: "leaf",
    compiledPlan: [],
    hitlScreens: [],
    llmConfig: null,
    toolboxes: [],
    agentSpecVersion: "26.1.0",
    triggerMode: "full",
    gatedSteps: [],
    hasArtifactBindings: false,
    artifactBindings: null,
    publishingSteps: [],
    cinatraConfig: null,
  } as unknown as Parameters<typeof syncCompiledTemplateToDb>[2];
  type Reading = { readable: false } | { readable: true; lifecycle: unknown };
  const sync = (reading?: Reading) =>
    (syncCompiledTemplateToDb as unknown as (...a: unknown[]) => Promise<void>)(
      PKG,
      "1.0.1",
      compiled,
      ...(reading === undefined ? [] : [reading]),
    );

  beforeEach(() => {
    readTemplate.mockResolvedValue({ id: "tpl-existing", status: "active" });
  });

  it("write: a readable manifest that ADDS a list stores it", async () => {
    await sync({ readable: true, lifecycle: { repairCapable: true, regenerate: [image] } });
    expect(upsertPatch().lifecycleConfig).toBe(
      '{"repairCapable":true,"regenerate":[{"artifactNode":"file_image","step":"image_flow","noteInput":"prompt"}]}',
    );
  });

  it("write: a CHANGED list replaces the stored one (sorted by artifactNode)", async () => {
    await sync({ readable: true, lifecycle: { regenerate: [draft, image] } });
    expect(upsertPatch().lifecycleConfig).toBe(
      '{"regenerate":[{"artifactNode":"file_image","step":"image_flow","noteInput":"prompt"},' +
        '{"artifactNode":"write_draft","step":"draft_flow","noteInput":"note"}]}',
    );
  });

  it("write: a block that REMOVES the list stores the rest without it", async () => {
    await sync({ readable: true, lifecycle: { repairCapable: true } });
    expect(upsertPatch().lifecycleConfig).toBe('{"repairCapable":true}');
  });

  it("clear: a readable manifest without a block clears the column (explicit null)", async () => {
    await sync({ readable: true, lifecycle: undefined });
    expect(upsertPatch()).toHaveProperty("lifecycleConfig", null);
  });

  it("none: no readable manifest leaves the column unchanged (the key is omitted)", async () => {
    await sync({ readable: false });
    expect(Object.prototype.hasOwnProperty.call(upsertPatch(), "lifecycleConfig")).toBe(false);
  });

  it("a caller that passes no reading writes no lifecycle column (unchanged behaviour)", async () => {
    await sync();
    expect(Object.prototype.hasOwnProperty.call(upsertPatch(), "lifecycleConfig")).toBe(false);
  });

  // Review 1 finding 4: the lifecycle column carries the regenerate guarantee,
  // so a caller that asks for it (passes a reading) gets a DB failure as a
  // rejection; the recompile then refuses instead of reporting success over a
  // stale row. Without a reading the sync stays best-effort.
  it("a DB failure REJECTS when a reading was passed (the lifecycle write is not best-effort)", async () => {
    updateTemplate.mockRejectedValueOnce(new Error("update failed"));
    await expect(sync({ readable: true, lifecycle: undefined })).rejects.toThrow(/update failed/);
  });

  it("a failed row read REJECTS when a reading was passed", async () => {
    readTemplate.mockRejectedValueOnce(new Error("read failed"));
    await expect(sync({ readable: false })).rejects.toThrow(/read failed/);
  });

  it("control: without a reading a DB failure is still warned and swallowed", async () => {
    updateTemplate.mockRejectedValueOnce(new Error("update failed"));
    await expect(sync()).resolves.toBeUndefined();
  });
});
