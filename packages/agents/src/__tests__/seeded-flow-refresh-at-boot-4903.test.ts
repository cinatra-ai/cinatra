/**
 * cinatra#4903 step 2 — at boot, an existing bundled agent row takes the
 * image's newer flow only when the flow it stores is untouched (its
 * `seeded_flow_digest` still matches it), through the install's update patch
 * and a new agent_versions row in one transaction; an edited flow, a tenant
 * or locally created row, a downgrade and a row whose flow cannot be judged
 * keep their flow, with one log line.
 *
 * The writers run for real: `ensureBundledAgentTemplateRecord` (both its
 * create and its existing-row branch), the install seed derivation with its
 * install-findings scan, `createLocalAgentTemplateVersion`, the store's update
 * core and `createAgentVersion`. Only the database is replaced: `db` is an
 * in-memory agent_templates + agent_versions pair whose transactions run one
 * at a time (the row lock a SELECT ... FOR UPDATE takes on the one row) and
 * record every write with the executor it ran on. As in the step 1 suites,
 * `@cinatra-ai/a2a` is mocked (it imports the agents barrel, which would bind
 * the unmocked store), and the compile and disk collaborators are the ones the
 * install harness already mocks. The packages are made up.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/seeded-flow-refresh-at-boot-4903.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { identityClaimMockFrom } from "./helpers/identity-claim-mock";

const PKG = "@cinatra-ai/made-up-refresh-agent";
const OAS = {
  component_type: "Flow",
  id: "made-up-refresh",
  name: "Made-up refresh agent",
  inputs: [],
  start_node: { $component_ref: "start" },
  $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] } },
};

const memory = vi.hoisted(() => {
  type AnyRow = Record<string, unknown> & { id: string };
  const tables: Record<string, Map<string, AnyRow>> = { agent_templates: new Map(), agent_versions: new Map() };
  const writes: Array<{ via: string; table: string; kind: "insert" | "update"; values: Record<string, unknown> }> = [];
  let transactions = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const nameOf = (table: unknown): string => {
    const name = (table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")];
    if (typeof name !== "string" || !tables[name]) throw new Error(`no in-memory table ${String(name)}`);
    return name;
  };
  // The strings a WHERE carries (its parameter values among them).
  const stringsIn = (condition: unknown): Set<string> => {
    const found = new Set<string>();
    const seen = new Set<unknown>();
    const stack: unknown[] = [condition];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "string") found.add(value);
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      for (const child of Object.values(value as Record<string, unknown>)) stack.push(child);
    }
    return found;
  };
  const matching = (table: string, condition: unknown): AnyRow[] => {
    const keys = stringsIn(condition);
    return [...tables[table].values()].filter((row) =>
      table === "agent_versions"
        ? keys.has(String(row.templateId))
        : keys.has(row.id) || keys.has(String(row.packageName)),
    );
  };
  const executor = (via: string) => ({
    select: (projection?: Record<string, unknown>) => ({
      from: (tableRef: unknown) => ({
        where: (condition: unknown) => {
          const table = nameOf(tableRef);
          const run = (): Array<Record<string, unknown>> => {
            const rows = matching(table, condition).map((row) => ({ ...row }));
            if (!projection) return rows;
            if ("maxVersion" in projection) {
              const numbers = rows.map((row) => Number(row.versionNumber));
              return [{ maxVersion: numbers.length > 0 ? Math.max(...numbers) : null }];
            }
            return rows.map((row) => Object.fromEntries(Object.keys(projection).map((key) => [key, row[key]])));
          };
          const result = {
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve().then(run).then(resolve, reject),
            limit: async (n: number) => run().slice(0, n),
            for: async () => run(),
          };
          return result;
        },
      }),
    }),
    insert: (tableRef: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          const table = nameOf(tableRef);
          if (table === "agent_templates" && [...tables[table].values()].some((r) => r.packageName === values.packageName)) {
            throw Object.assign(new Error("duplicate package name"), { code: "23505" });
          }
          const row = {
            createdAt: new Date(0),
            updatedAt: new Date(0),
            ...(table === "agent_templates" ? { firstRunAt: null, agentKind: "executor", origin: null } : {}),
            ...values,
          } as unknown as AnyRow;
          tables[table].set(row.id, row);
          writes.push({ via, table, kind: "insert", values: { ...values } });
          return [{ ...row }];
        },
      }),
    }),
    update: (tableRef: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            const table = nameOf(tableRef);
            const rows = matching(table, condition);
            writes.push({ via, table, kind: "update", values: { ...values } });
            for (const row of rows) Object.assign(row, values);
            return rows.map((row) => ({ ...row }));
          },
        }),
      }),
    }),
  });
  const db = {
    ...executor("db"),
    // One transaction at a time: the row lock the boot's SELECT ... FOR UPDATE takes. A throw rolls the tables back.
    transaction: (fn: (tx: ReturnType<typeof executor>) => Promise<unknown>) => {
      const run = async () => {
        transactions += 1;
        const saved = Object.fromEntries(
          Object.entries(tables).map(([name, rows]) => [name, new Map([...rows].map(([k, v]) => [k, { ...v }]))]),
        );
        try {
          return await fn(executor(`transaction ${transactions}`));
        } catch (err) {
          for (const [name, rows] of Object.entries(saved)) tables[name] = rows;
          throw err;
        }
      };
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  return { tables, writes, db, transactions: () => transactions };
});

let seedDir = "";
let packageDir = "";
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
// The in-process lock passes straight through: two boots are two processes, so only the row lock may decide.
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

const templates = () => memory.tables.agent_templates;
const versions = () => memory.tables.agent_versions;
const findByPackage = (name: string) => [...templates().values()].find((row) => row.packageName === name) ?? null;

vi.mock("../agent-template-identity", async () =>
  identityClaimMockFrom((name: string) => {
    const row = findByPackage(name);
    return row ? { id: row.id, status: String(row.status), orgId: (row.orgId as string | null) ?? null } : null;
  }),
);

import { ensureBundledAgentTemplateRecord } from "../seed-bundled-agent-template";
import { digestOfStoredFlow } from "../store-template-versions";
import { deserializeTemplate, updateAgentTemplate } from "../store";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { runAgentRuntimeDepProjectionBackfill } from "@/lib/agent-runtime-dep-projection-backfill";

const CHILD_EDGE = {
  kind: "agent",
  packageName: "@cinatra-ai/made-up-child-agent",
  requirement: "required",
  versionConstraint: { kind: "semver-range", range: "^1.0.0" },
};

/** The real boot backfill, wired as its default deps are, over the in-memory table and the store's own update. */
const runBackfill = () =>
  runAgentRuntimeDepProjectionBackfill({
    listTemplates: async () =>
      [...templates().values()].map((row) => {
        const record = deserializeTemplate(row as never);
        return {
          id: record.id,
          packageName: String(record.packageName),
          agentDependencies: record.agentDependencies as never,
          connectorDependencies: record.connectorDependencies as never,
        };
      }),
    readCanonicalEdges: async () => [CHILD_EDGE] as never,
    updateTemplateDeps: async (id, patch) => {
      await updateAgentTemplate(id, patch as never);
    },
  });

async function writePackage(version: string, oas: Record<string, unknown> = OAS): Promise<void> {
  await writeFile(join(packageDir, "cinatra", "oas.json"), JSON.stringify(oas), "utf8");
  await writeFile(
    join(packageDir, "package.json"),
    JSON.stringify({ name: PKG, version, description: "A made-up agent.", cinatra: { packageType: "agent", type: "flow" } }),
    "utf8",
  );
}

/** Seed the row through the image's own create branch at 1.0.0, then ship 1.1.0 with a newer prompt. */
async function seedThenShipNewer(): Promise<Record<string, unknown> & { id: string }> {
  expect((await boot("1.0.0")).outcome).toBe("created");
  await writePackage("1.1.0");
  compiled = compiledFixture({ prompt: "Write a longer piece about the topic." });
  memory.writes.length = 0;
  return findByPackage(PKG)!;
}

const boot = (packageVersion: string) => ensureBundledAgentTemplateRecord({ packageName: PKG, packageVersion, seedDir });

let logs: string[] = [];
beforeEach(async () => {
  templates().clear();
  versions().clear();
  memory.writes.length = 0;
  compiled = compiledFixture();
  // A queued one-off dependency reading never leaks into the next case.
  vi.mocked(parseManifestDependencyEdges).mockReset();
  seedDir = await mkdtemp(join(tmpdir(), "made-up-refresh-seed-"));
  packageDir = join(seedDir, "cinatra-ai", "made-up-refresh-agent");
  await mkdir(join(packageDir, "cinatra"), { recursive: true });
  await writePackage("1.0.0");
  logs = [];
  const capture = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.startsWith("[seed-bundled-agent-template]")) logs.push(line);
  };
  vi.spyOn(console, "info").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (seedDir) await rm(seedDir, { recursive: true, force: true });
});

describe("cinatra#4903 — boot refreshes an untouched bundled flow, and only that", () => {
  it("an untouched row takes the newer flow in one transaction, with a new version row and the new digest", async () => {
    const before = await seedThenShipNewer();
    const oldDigest = String(before.seededFlowDigest);
    const oldVersions = [...versions().values()].map((row) => ({ ...row }));
    expect(oldVersions).toHaveLength(1);

    const outcome = await boot("1.1.0");

    expect(outcome).toMatchObject({ outcome: "refreshed", templateId: before.id, fromVersion: "1.0.0", toVersion: "1.1.0" });
    const row = findByPackage(PKG)!;
    expect(row.taskSpec).toBe("Write a longer piece about the topic.");
    expect(row.packageVersion).toBe("1.1.0");
    expect(row.seededFlowDigest).toBe(digestOfStoredFlow(row as never));
    expect(row.seededFlowDigest).not.toBe(oldDigest);
    // Flow, digest and version row: every write on the executor of ONE transaction.
    const vias = new Set(memory.writes.map((write) => write.via));
    expect(vias.size).toBe(1);
    expect([...vias][0]).toMatch(/^transaction /);
    expect(memory.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update agent_templates",
      "update agent_templates",
      "insert agent_versions",
    ]);
    expect(Object.keys(memory.writes[1].values)).toEqual(["seededFlowDigest"]);
    const added = [...versions().values()].find((v) => !oldVersions.some((o) => o.id === v.id))!;
    expect(added).toMatchObject({ templateId: before.id, versionNumber: 2 });
    expect(added.id).toBe((outcome as { versionId: string }).versionId);
    // A run in flight keeps its flow: it pins its agent_versions row, and that row is left as it was (only a row
    // is added; no write reaches any other table).
    expect(oldVersions.every((o) => JSON.stringify(versions().get(o.id)) === JSON.stringify(o))).toBe(true);
    expect(memory.writes.every((write) => write.table === "agent_templates" || write.kind === "insert")).toBe(true);
    expect(logs).toEqual([`[seed-bundled-agent-template] ${PKG}: the untouched flow was refreshed from version 1.0.0 to version 1.1.0.`]);
  });

  // red-first-pin: an untouched row with the same flow and version is not written, and nothing is logged
  it("an untouched row with the same flow and version is not written, and nothing is logged", async () => {
    expect((await boot("1.0.0")).outcome).toBe("created");
    memory.writes.length = 0;
    expect(await boot("1.0.0")).toEqual({ outcome: "exists" });
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("a second boot after a refresh writes nothing further", async () => {
    await seedThenShipNewer();
    expect((await boot("1.1.0")).outcome).toBe("refreshed");
    const after = JSON.stringify(findByPackage(PKG));
    memory.writes.length = 0;
    logs = [];
    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    expect(memory.writes).toEqual([]);
    expect(JSON.stringify(findByPackage(PKG))).toBe(after);
    expect(versions().size).toBe(2);
  });

  it("an edited row keeps its flow, with one line that names the package", async () => {
    const before = await seedThenShipNewer();
    await updateAgentTemplate(before.id, { taskSpec: "Edited on this installation." });
    memory.writes.length = 0;

    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.taskSpec).toBe("Edited on this installation.");
    expect(findByPackage(PKG)!.packageVersion).toBe("1.0.0");
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([`[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: it was edited on this installation.`]);
  });

  // Review 1 of the pull request: a person's edit of a column outside the flow must not be reset at start.
  for (const [column, edit] of [
    ["name", { name: "Renamed by an admin" }],
    ["description", { description: "Described by an admin." }],
    ["executionProvider", { executionProvider: "anthropic" }],
    ["publishingSteps", { publishingSteps: ["made-up-publish-node"] }],
  ] as const) {
    it(`a row whose only edit is its ${column} is kept as edited, and the edit survives`, async () => {
      const before = await seedThenShipNewer();
      await updateAgentTemplate(before.id, edit as never);
      const edited = JSON.stringify(findByPackage(PKG));
      memory.writes.length = 0;

      expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
      expect(JSON.stringify(findByPackage(PKG))).toBe(edited);
      expect(memory.writes).toEqual([]);
      expect(logs).toEqual([`[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: it was edited on this installation.`]);
    });
  }

  it("an untouched row takes the package's name and description with its newer flow", async () => {
    await seedThenShipNewer();
    await writePackage("1.1.0", { ...OAS, name: "Made-up refresh agent, second edition" });
    const manifest = { name: PKG, version: "1.1.0", description: "A made-up agent, described anew.", cinatra: { packageType: "agent", type: "flow" } };
    await writeFile(join(packageDir, "package.json"), JSON.stringify(manifest), "utf8");

    expect((await boot("1.1.0")).outcome).toBe("refreshed");
    const row = findByPackage(PKG)!;
    expect(row.name).toBe("Made-up refresh agent, second edition");
    expect(row.description).toBe("A made-up agent, described anew.");
    expect(row.taskSpec).toBe("Write a longer piece about the topic.");
    expect(row.seededFlowDigest).toBe(digestOfStoredFlow(row as never));
  });

  it("a NULL digest at the image's own version whose name was changed counts as edited", async () => {
    expect((await boot("1.0.0")).outcome).toBe("created");
    const row = findByPackage(PKG)!;
    row.seededFlowDigest = null;
    row.name = "Renamed before the digest existed";
    memory.writes.length = 0;

    expect(await boot("1.0.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.name).toBe("Renamed before the digest existed");
    expect(findByPackage(PKG)!.seededFlowDigest).toBeNull();
    expect(memory.writes).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("so it counts as edited.");
  });

  it("a row whose digest has the first form (the flow columns only) is kept as edited", async () => {
    const before = await seedThenShipNewer();
    const row = templates().get(before.id)!;
    const { digestOfFlow } = await import("../store-template-versions");
    row.seededFlowDigest = digestOfFlow({
      sourceNl: row.sourceNl,
      compiledPlan: JSON.parse(String(row.compiledPlan)),
      inputSchema: JSON.parse(String(row.inputSchema)),
      outputSchema: row.outputSchema === null ? null : JSON.parse(String(row.outputSchema)),
      approvalPolicy: JSON.parse(String(row.approvalPolicy)),
      type: row.type,
      taskSpec: row.taskSpec ?? null,
      lgGraphCode: row.lgGraphCode ?? null,
      lgGraphId: row.lgGraphId ?? null,
    });

    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.taskSpec).toBe("Write about the topic.");
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([`[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: it was edited on this installation.`]);
  });

  // Review 2: the runtime dependency backfill writes agentDependencies at boot, after the refresh.
  it("the boot backfill's agent dependencies leave the row untouched: it refreshes, and the next boot writes nothing", async () => {
    expect((await boot("1.0.0")).outcome).toBe("created");
    expect((await runBackfill()).updated).toBe(1);
    const backfilled = findByPackage(PKG)!.agentDependencies;
    expect(JSON.parse(String(backfilled))).toEqual({ "@cinatra-ai/made-up-child-agent": "^1.0.0" });
    await writePackage("1.1.0");
    compiled = compiledFixture({ prompt: "Write a longer piece about the topic." });

    expect((await boot("1.1.0")).outcome).toBe("refreshed");
    expect(findByPackage(PKG)!.taskSpec).toBe("Write a longer piece about the topic.");
    expect(findByPackage(PKG)!.agentDependencies).toBe(backfilled);
    expect((await runBackfill()).updated).toBe(0);
    memory.writes.length = 0;
    logs = [];
    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("a person's edit of only the agent dependencies survives a refresh of the flow", async () => {
    const before = await seedThenShipNewer();
    const edited = { "@cinatra-ai/made-up-helper-agent": "^2.0.0" };
    await updateAgentTemplate(before.id, { agentDependencies: edited });
    // The newer package declares another agent dependency; the refresh still does not write the column.
    vi.mocked(parseManifestDependencyEdges).mockReturnValueOnce({ edges: [CHILD_EDGE], source: "canonical" } as never);

    expect((await boot("1.1.0")).outcome).toBe("refreshed");
    const row = findByPackage(PKG)!;
    expect(row.taskSpec).toBe("Write a longer piece about the topic.");
    expect(JSON.parse(String(row.agentDependencies))).toEqual(edited);
  });

  it("a row the boot anchored to the only organization (owner id left empty) is still refreshed", async () => {
    const before = await seedThenShipNewer();
    Object.assign(templates().get(before.id)!, { orgId: "org-default", ownerLevel: "organization", ownerId: "" });

    expect((await boot("1.1.0")).outcome).toBe("refreshed");
    expect(findByPackage(PKG)!.taskSpec).toBe("Write a longer piece about the topic.");
    expect(findByPackage(PKG)!.orgId).toBe("org-default");
  });

  it("a NULL digest at another version cannot be judged: the flow stays, with one line", async () => {
    const before = await seedThenShipNewer();
    templates().get(before.id)!.seededFlowDigest = null;

    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.taskSpec).toBe("Write about the topic.");
    expect(memory.writes).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`${PKG}: the flow is not refreshed: the row has no seeded flow digest`);
    expect(logs[0]).toContain("could not be judged");
  });

  it("a NULL digest at the image's own version and the same flow counts as untouched: its digest is written", async () => {
    expect((await boot("1.0.0")).outcome).toBe("created");
    const row = findByPackage(PKG)!;
    const expected = String(row.seededFlowDigest);
    row.seededFlowDigest = null;
    memory.writes.length = 0;

    expect(await boot("1.0.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.seededFlowDigest).toBe(expected);
    expect(versions().size).toBe(1);
    expect(memory.writes.map((write) => Object.keys(write.values).sort())).toEqual([["updatedAt"], ["seededFlowDigest"]]);
    expect(new Set(memory.writes.map((write) => write.via)).size).toBe(1);
    expect(logs).toEqual([]);
  });

  it("a NULL digest at the image's own version and another flow counts as edited: kept, with one line", async () => {
    expect((await boot("1.0.0")).outcome).toBe("created");
    const row = findByPackage(PKG)!;
    row.seededFlowDigest = null;
    row.taskSpec = "Edited before the digest existed.";
    memory.writes.length = 0;

    expect(await boot("1.0.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.taskSpec).toBe("Edited before the digest existed.");
    expect(findByPackage(PKG)!.seededFlowDigest).toBeNull();
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([
      `[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: it differs from the flow of version 1.0.0, the ` +
        "version it was installed with, so it counts as edited.",
    ]);
  });

  it("a newer flow the install checks refuse is not taken: the old flow stays, with the reason", async () => {
    await seedThenShipNewer();
    await writePackage("1.1.0", { ...OAS, description: "Calls {{MADE_UP_PRIVATE_KEY}}." });

    expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
    const row = findByPackage(PKG)!;
    expect(row.taskSpec).toBe("Write about the topic.");
    expect(row.packageVersion).toBe("1.0.0");
    expect(memory.writes).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`${PKG}: the flow is not refreshed: the image's version 1.1.0 was refused by the install checks`);
    expect(logs[0]).toContain("{{MADE_UP_PRIVATE_KEY}}");
  });

  it("a tenant's row and a locally created row are never refreshed", async () => {
    for (const owner of [
      { orgId: "org-made-up", ownerLevel: "organization", ownerId: "org-made-up" },
      { creatorId: "user-made-up" },
    ]) {
      templates().clear();
      versions().clear();
      compiled = compiledFixture();
      await writePackage("1.0.0");
      const before = await seedThenShipNewer();
      Object.assign(templates().get(before.id)!, owner);
      logs = [];

      expect(await boot("1.1.0")).toEqual({ outcome: "exists" });
      expect(findByPackage(PKG)!.taskSpec).toBe("Write about the topic.");
      expect(memory.writes).toEqual([]);
      expect(logs).toEqual([
        `[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: the row is not this package's platform install row.`,
      ]);
    }
  });

  it("a downgrade is held back, as the development boot does", async () => {
    await writePackage("1.1.0");
    expect((await boot("1.1.0")).outcome).toBe("created");
    await writePackage("1.0.0");
    compiled = compiledFixture({ prompt: "An older prompt." });
    memory.writes.length = 0;

    expect(await boot("1.0.0")).toEqual({ outcome: "exists" });
    expect(findByPackage(PKG)!.packageVersion).toBe("1.1.0");
    expect(findByPackage(PKG)!.taskSpec).toBe("Write about the topic.");
    expect(memory.writes).toEqual([]);
    expect(logs).toEqual([
      `[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: the stored version 1.1.0 is newer than the image's ` +
        "version 1.0.0 (a downgrade is held back).",
    ]);
  });

  it("two instances booting at once refresh the row once: the second sees the first one's row under the row lock", async () => {
    await seedThenShipNewer();
    const outcomes = await Promise.all([boot("1.1.0"), boot("1.1.0")]);
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(["exists", "refreshed"]);
    expect(versions().size).toBe(2);
    expect(memory.writes.filter((write) => write.table === "agent_versions")).toHaveLength(1);
    expect(logs).toContain(`[seed-bundled-agent-template] ${PKG}: the flow is not refreshed: the row changed during this boot.`);
  });
});
