/**
 * cinatra#4903 step 1 — the bundled seed (create branch) and the package
 * install (create and update branches) store, on the agent_templates row, the
 * digest of exactly the flow the row holds after their write.
 *
 * The writers run for real: `ensureBundledAgentTemplateRecord`,
 * `installAgentFromPackage`, the shared creation path
 * `createLocalAgentTemplateVersion`, `serializeTemplate` and the store's
 * `updateAgentTemplate` (with its transaction). Only the database is replaced:
 * `db` is an in-memory agent_templates table whose `transaction` runs the
 * callback with an executor that records each UPDATE (the `db` double shape of
 * approve-setup-field.test.ts), together with the registry, the compiler and
 * the disk collaborators the install harness already mocks
 * (install-from-package-publishing-steps.test.ts). The packages are made up.
 *
 * `@cinatra-ai/a2a` is mocked (as in a2a-actions-external.test.ts): it imports
 * the `@cinatra-ai/agents` barrel, which, loaded while the `../store` mock is
 * still being built, would bind install-from-package to the unmocked store.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/seeded-flow-digest-writers-4903.test.ts
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityClaimMockFrom } from "./helpers/identity-claim-mock";

const PKG = "@cinatra-ai/made-up-digest-agent";
const OAS = {
  component_type: "Flow",
  id: "made-up-digest",
  name: "Made-up digest agent",
  inputs: [],
  start_node: { $component_ref: "start" },
  $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] } },
};

type Row = Record<string, unknown> & { id: string; packageName: string };
/**
 * The in-memory agent_templates table and the `db` double over it. Every UPDATE
 * (on `db` itself or on a transaction's executor) is recorded with the executor
 * it ran on, then applied to the row the statement's WHERE names.
 */
const memory = vi.hoisted(() => {
  const table = new Map<string, Record<string, unknown> & { id: string; packageName: string }>();
  const statements: Array<{ via: string; id: string; values: Record<string, unknown> }> = [];
  let transactions = 0;
  // The row id the WHERE names: a table key found among the condition's parameter values.
  const idIn = (condition: unknown): string => {
    const seen = new Set<unknown>();
    const stack: unknown[] = [condition];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "string" && table.has(value)) return value;
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      for (const child of Object.values(value as Record<string, unknown>)) stack.push(child);
    }
    throw new Error("the UPDATE names no row of the in-memory table");
  };
  const executor = (via: string) => ({
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            const id = idIn(condition);
            statements.push({ via, id, values: { ...values } });
            const row = table.get(id)!;
            Object.assign(row, values);
            return [{ ...row }];
          },
        }),
      }),
    }),
  });
  const db = {
    ...executor("db"),
    transaction: async (fn: (tx: ReturnType<typeof executor>) => Promise<unknown>) => {
      transactions += 1;
      return fn(executor(`transaction ${transactions}`));
    },
  };
  return { table, statements, db, transactions: () => transactions };
});
const table = memory.table;
let packageDir = "";
let seedDir = "";
/** What the made-up package's compile returns; a test changes it to make a newer flow. */
let compiled: Record<string, unknown> = {};

function compiledFixture(over: Record<string, unknown> = {}) {
  return {
    approvalPolicy: { steps: [] },
    inputSchema: { type: "object", properties: { topic: { type: "string" } } },
    outputSchema: { type: "object", properties: { text: { type: "string" } } },
    prompt: "Write about the topic.",
    packageName: PKG,
    packageVersion: "1.0.0",
    agentDependencies: {},
    type: "flow" as const,
    compiledPlan: [] as [],
    hitlScreens: [],
    llmConfig: null,
    toolboxes: [],
    agentSpecVersion: "26.1.0",
    triggerMode: "full" as const,
    gatedSteps: [],
    hasArtifactBindings: false,
    artifactBindings: null,
    publishingSteps: [],
    publishRows: {},
    cinatraConfig: null,
    ...over,
  };
}

vi.mock("@cinatra-ai/a2a", () => ({}));
vi.mock("@/lib/objects-dual-write", () => ({
  shadowUpsertObject: vi.fn(),
  shadowUpsertObjects: vi.fn(),
  shadowDeleteObject: vi.fn(),
  shadowDeleteObjectsByParentId: vi.fn(),
}));
vi.mock("../db", () => ({
  db: memory.db,
  agentBuilderPool: { on: () => {}, listenerCount: () => 1, end: vi.fn() },
}));

vi.mock("@cinatra-ai/extensions/manifest-dependencies", () => ({
  parseManifestDependencyEdges: vi.fn(() => ({ edges: [], source: "canonical" })),
  resolveLiveCanonicalEdgeTargets: vi.fn(async () => []),
  writeDependencyEdgesToCanonicalRows: vi.fn(async () => ({ patchedRowIds: [] })),
  versionConstraintToRange: (vc: { kind: string; range?: string; version?: string; ref?: string }) =>
    vc.kind === "semver-range" ? vc.range! : vc.kind === "exact" ? vc.version! : vc.ref!,
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({ checkRequiredExtensionVersionPin: () => ({ ok: true }) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/agent-produces-reader", () => ({ readAgentProducesFromPackageManifest: () => [] }));

vi.mock("@cinatra-ai/registries", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureConfig: (c: unknown) =>
    c ?? { registryUrl: "https://registry.example.test", packageScope: "@cinatra-ai", token: "t", uiUrl: null },
  resolveMaxSatisfyingVersion: async () => "1.0.0",
  getPublishedExtensionSummary: async () => ({ kind: "agent" as const, resolvedVersion: "1.0.0", manifest: null }),
  extractAgentPackage: async () => ({
    packageName: PKG,
    packageVersion: "1.0.0",
    tempDir: packageDir,
    manifest: { name: PKG, version: "1.0.0", cinatra: { packageType: "agent", manifestVersion: 1, type: "flow" } },
    payload: { title: "Made-up", description: "d", template: { name: "Made-up", description: "d", sourceNl: "src" }, version: { snapshot: {} } },
  }),
  cleanupExtractedAgentPackage: async () => {},
  dependencyScopePrefixesFor: () => ["@cinatra-ai/"],
  installPackageWithDependencies: async () => {
    throw new Error("not used in this test");
  },
}));

vi.mock("../verdaccio/package-contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/package-contract")>()),
  parseAgentPackageManifestForInstall: (x: unknown) => x,
}));
vi.mock("../verdaccio/cli-flags", () => ({ buildRegistryAuthArgs: () => [] }));
vi.mock("../oas-compiler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../oas-compiler")>()),
  compileOasAgentJson: async () => ({ ok: true, value: compiled }),
  isCompiledPublishRows: () => true,
}));
vi.mock("@cinatra-ai/objects/registry", () => ({ objectTypeRegistry: { resolve: () => null } }));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/agents-fixture",
  resolveDevExtensionSourceRoot: () => "/tmp/agents-fixture",
}));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: async () => ({ materialized: true, targetDir: "/tmp/agents-fixture/pkg", wasReinstall: false }),
  commitMaterialize: async () => {},
  rollbackMaterialize: async () => {},
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true }) }));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: vi.fn(async () => ({ user: { id: "u" } })) }));
vi.mock("@/lib/authz", () => ({ logAuditEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/authz/actor-context", () => ({ POLICY_VERSION: "test" }));
vi.mock("../import-agent-core", () => ({ importAgentTemplateCore: vi.fn(async () => ({})) }));
vi.mock("../publish-template", () => ({ publishAgentTemplateAndBindVersion: vi.fn(async () => {}) }));

const findByPackage = (name: string) => [...table.values()].find((row) => row.packageName === name) ?? null;

vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  const { serializeTemplate } = await import("../store-template-versions");
  const stamp = (row: Record<string, unknown>) => ({ createdAt: new Date(0), updatedAt: new Date(0), ...row });
  return {
    ...actual,
    createAgentTemplate: async (input: Parameters<typeof actual.createAgentTemplate>[0]) => {
      const row = stamp(serializeTemplate(input)) as unknown as Row;
      table.set(row.id, row);
      return actual.deserializeTemplate(row as never);
    },
    createAgentVersion: vi.fn(async () => {}),
    readAgentTemplateById: vi.fn(async () => null),
    readAgentTemplateByPackageName: async (name: string) => {
      const row = findByPackage(name);
      return row ? actual.deserializeTemplate(row as never) : null;
    },
    // updateAgentTemplate stays the real one: it runs on the `db` double above.
  };
});
vi.mock("../agent-template-identity", async () =>
  identityClaimMockFrom((name: string) => {
    const row = findByPackage(name);
    return row ? { id: row.id, status: String(row.status), orgId: (row.orgId as string | null) ?? null } : null;
  }),
);

import { ensureBundledAgentTemplateRecord } from "../seed-bundled-agent-template";
import { installAgentFromPackage } from "../install-from-package";

beforeEach(async () => {
  table.clear();
  memory.statements.length = 0;
  compiled = compiledFixture();
  seedDir = await mkdtemp(join(tmpdir(), "made-up-seed-"));
  packageDir = join(seedDir, "cinatra-ai", "made-up-digest-agent");
  await mkdir(join(packageDir, "cinatra"), { recursive: true });
  await writeFile(join(packageDir, "cinatra", "oas.json"), JSON.stringify(OAS), "utf8");
  await writeFile(
    join(packageDir, "package.json"),
    JSON.stringify({ name: PKG, version: "1.0.0", description: "A made-up agent.", cinatra: { packageType: "agent", type: "flow" } }),
    "utf8",
  );
});
afterEach(async () => {
  if (seedDir) await rm(seedDir, { recursive: true, force: true });
});

async function storedDigestMatches(row: Row): Promise<void> {
  const { digestOfStoredFlow } = await import("../store-template-versions");
  const expected = digestOfStoredFlow(row as never);
  expect(expected).toMatch(/^[0-9a-f]{64}$/);
  expect(row.seededFlowDigest).toBe(expected);
}

describe("cinatra#4903 — the writers store the digest of the flow they store", () => {
  it("seeding a new row stores the digest of the stored flow, in the creating INSERT", async () => {
    const outcome = await ensureBundledAgentTemplateRecord({ packageName: PKG, packageVersion: "1.0.0", seedDir });
    expect(outcome.outcome).toBe("created");
    const row = findByPackage(PKG)!;
    await storedDigestMatches(row);
  });

  it("install create stores the digest of the stored flow, in the creating INSERT", async () => {
    await installAgentFromPackage({ packageName: PKG, orgId: "org-1" });
    await storedDigestMatches(findByPackage(PKG)!);
  });

  it("install update stores the digest of the newer flow it writes, columns it leaves unchanged included", async () => {
    await installAgentFromPackage({ packageName: PKG, orgId: "org-1" });
    const before = String(findByPackage(PKG)!.seededFlowDigest);
    // The newer version declares no output schema: the update leaves the stored one (`?? undefined`), so the digest
    // must be of the row as it now stands, never of the newer seed alone.
    compiled = compiledFixture({ prompt: "Write a longer piece about the topic.", outputSchema: null });
    memory.statements.length = 0;
    const transactionsBefore = memory.transactions();
    await installAgentFromPackage({ packageName: PKG, orgId: "org-1" });
    expect(table.size).toBe(1);
    const row = findByPackage(PKG)!;
    expect(row.taskSpec).toBe("Write a longer piece about the topic.");
    expect(row.outputSchema).toBe(JSON.stringify(compiledFixture().outputSchema));
    await storedDigestMatches(row);
    expect(row.seededFlowDigest).not.toBe(before);
    // The update and the digest write are two statements on the executor of ONE transaction: the flow first, then the
    // digest of the row as that first statement left it.
    expect(memory.transactions()).toBe(transactionsBefore + 1);
    const via = `transaction ${transactionsBefore + 1}`;
    expect(memory.statements.map((statement) => statement.via)).toEqual([via, via]);
    const [update, digestWrite] = memory.statements;
    expect(update.values.taskSpec).toBe("Write a longer piece about the topic.");
    expect(update.values).not.toHaveProperty("seededFlowDigest");
    expect(Object.keys(digestWrite.values)).toEqual(["seededFlowDigest"]);
    expect(digestWrite.values.seededFlowDigest).toBe(row.seededFlowDigest);
  });

  it("an update that fails puts the stored flow and its digest back as they were (cinatra#5567)", async () => {
    const { createAgentVersion } = await import("../store");
    await installAgentFromPackage({ packageName: PKG, orgId: "org-1" });
    // An edit made here: the digest must stay the installed flow's, or the edit would read as the package's own.
    Object.assign(findByPackage(PKG)!, { taskSpec: "Edited here." });
    const before = { ...findByPackage(PKG)!, updatedAt: null };
    compiled = compiledFixture({ prompt: "Write a longer piece about the topic.", hasArtifactBindings: true });
    vi.mocked(createAgentVersion).mockRejectedValueOnce(new Error("version insert failed"));
    await expect(installAgentFromPackage({ packageName: PKG, orgId: "org-1" })).rejects.toThrow("version insert failed");
    expect({ ...findByPackage(PKG)!, updatedAt: null }).toEqual(before);
  });

  it("the seed's digest covers the name, description and executionProvider it stores", async () => {
    await ensureBundledAgentTemplateRecord({ packageName: PKG, packageVersion: "1.0.0", seedDir });
    const row = findByPackage(PKG)!;
    await storedDigestMatches(row);
    const { digestOfStoredFlow } = await import("../store-template-versions");
    for (const edit of [{ name: "Renamed" }, { description: "Described." }, { executionProvider: "anthropic" }]) {
      expect(digestOfStoredFlow({ ...row, ...edit } as never)).not.toBe(row.seededFlowDigest);
    }
  });

  it("an existing row seeded before the migration reads NULL, and the boot still skips it unchanged", async () => {
    const { serializeTemplate } = await import("../store-template-versions");
    const { deserializeTemplate } = await import("../store");
    const legacy: Record<string, unknown> = { ...serializeTemplate({
      id: "tpl-legacy",
      name: "Made-up digest agent",
      sourceNl: "",
      compiledPlan: [],
      inputSchema: { type: "object", properties: {} },
      approvalPolicy: { steps: [] },
      packageName: PKG,
      packageVersion: "0.9.0",
      status: "published",
    }) };
    delete legacy.seededFlowDigest;
    table.set("tpl-legacy", { createdAt: new Date(0), updatedAt: new Date(0), ...legacy } as unknown as Row);
    const before = JSON.stringify(table.get("tpl-legacy"));
    expect(deserializeTemplate(table.get("tpl-legacy") as never).seededFlowDigest).toBeNull();
    const outcome = await ensureBundledAgentTemplateRecord({ packageName: PKG, packageVersion: "1.0.0", seedDir });
    expect(outcome).toEqual({ outcome: "exists" });
    expect(JSON.stringify(table.get("tpl-legacy"))).toBe(before);
    expect(table.size).toBe(1);
  });
});
