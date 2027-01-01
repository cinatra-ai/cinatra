// `agent_import` does not write the files the agent runtime mounts, so over an
// installed package it would change the template while every run keeps the
// installed flow and the install record stays on the installed contents
// (cinatra#7738). It refuses such an archive before any write.
//
// REAL: the upload action and its store pipeline, the canonical install rows,
// the template store, the `agent_import` handler, the file system.
// SUBSTITUTED: the signed-in admin session and Next's cache calls.
//
// Run: CINATRA_TEST_DB_URL=<db> REDIS_URL=<redis> pnpm exec vitest run --config
// vitest.integration.config.ts <this file>
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { SDK_EXTENSIONS_ABI_VERSION } from "@cinatra-ai/sdk-extensions";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { installThroughRoute } from "./upload-route-harness";

const DB_URL = process.env.SUPABASE_DB_URL;
const HAS_DB = typeof DB_URL === "string" && DB_URL.length > 0 && !isPlaceholderDbUrl(DB_URL);

const TEST_SCHEMA = `cinatra_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const RUN = randomUUID().slice(0, 8);
const ORG = `org-import-installed-${RUN}`;
const USER = `user-import-installed-${RUN}`;
const VENDOR = "made-up-import-vendor";

const session = vi.hoisted(() => ({
  user: { id: "", role: "admin" },
  session: { activeOrganizationId: "" },
}));

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAdminSession: vi.fn(async () => session),
  getAuthSession: vi.fn(async () => session),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_owner" })),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

let admin: Client;
let root = "";
const priorEnv = {
  schema: process.env.SUPABASE_SCHEMA,
  dataRoot: process.env.CINATRA_EXTENSION_DATA_ROOT,
};

function oas(packageName: string, contents: string, version: string): string {
  const inputs = [{ title: "visitor", type: "string" }];
  const outputs = [{ title: "text", type: "string" }];
  const ref = (id: string) => ({ $component_ref: id });
  const edge = (from: string, to: string) => ({
    component_type: "ControlFlowEdge", id: `${from}-${to}`, name: `${from}-${to}`,
    from_node: ref(from), to_node: ref(to),
  });
  const data = (from: string, output: string, to: string, input: string) => ({
    component_type: "DataFlowEdge", id: `${from}-${output}`, name: `${from}-${output}`,
    source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input,
  });
  return JSON.stringify({
    agentspec_version: "26.1.0", component_type: "Flow", id: "greeting", name: "Greeting",
    description: contents,
    metadata: { cinatra: { packageName, packageVersion: version, type: "leaf" } },
    inputs, outputs, start_node: ref("start"),
    nodes: [ref("start"), ref("greet"), ref("end")],
    control_flow_connections: [edge("start", "greet"), edge("greet", "end")],
    data_flow_connections: [data("start", "visitor", "greet", "visitor"), data("greet", "output", "end", "text")],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs, metadata: { cinatra: { required: ["visitor"] } } },
      greet: {
        component_type: "PluginTemplateNode", component_plugin_name: "NodesPlugin", component_plugin_version: "26.1.0",
        id: "greet", name: "greet", inputs, outputs: [{ title: "output", type: "string" }],
        input_mapping: {}, output_mapping: {}, template: `${contents}, {{ visitor }}`,
      },
      end: { component_type: "EndNode", id: "end", name: "end", outputs },
    },
  });
}

function packageFiles(packageName: string, contents: string, version: string): { name: string; content: string }[] {
  const manifest = {
    name: packageName, version, license: "Apache-2.0", description: contents,
    cinatra: {
      kind: "agent", displayName: "Greeting", packageType: "agent", manifestVersion: 1,
      sourceTemplateId: "made-up-template", sourceVersionId: "made-up-version", sourceVersionNumber: 1,
      type: "leaf", riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: ORG,
    },
  };
  return [
    { name: "package.json", content: JSON.stringify(manifest) },
    { name: "cinatra/oas.json", content: oas(packageName, contents, version) },
  ];
}

async function archive(packageName: string, contents: string, version = "1.0.0"): Promise<string> {
  const { createZipBuffer } = await import("../zip-helpers");
  return createZipBuffer(packageFiles(packageName, contents, version)).toString("base64");
}

/** Puts the files the runtime mounts in place, by the two calls a registry
 *  installation makes for them (installAgentFromPackage). */
async function mountFiles(packageName: string, contents: string, version: string): Promise<void> {
  const { materializeAgentPackageToDisk, commitMaterialize } = await import("../materialize-agent-package");
  const { resolveAgentRuntimeMountDir } = await import("../agent-runtime-mount");
  const extractedTempDir = await mkdtemp(path.join(root, "package-"));
  await mkdir(path.join(extractedTempDir, "cinatra"));
  for (const { name, content } of packageFiles(packageName, contents, version)) {
    await writeFile(path.join(extractedTempDir, name), content);
  }
  const result = await materializeAgentPackageToDisk({
    extractedTempDir, packageName, agentInstallDir: resolveAgentRuntimeMountDir(),
  });
  if (!result.materialized) throw new Error(result.reason);
  await commitMaterialize(result);
}

async function agentImport(zipBase64: string): Promise<Record<string, unknown>> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return (await createAgentBuilderPrimitiveHandlers().agent_import({
    primitiveName: "agent_import",
    input: { zipBase64 },
    actor: { actorType: "human", source: "mcp", userId: USER, organizationId: ORG },
  } as never)) as Record<string, unknown>;
}

async function filesUnder(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    found[path.relative(dir, file)] = await readFile(file, "utf8");
  }
  return found;
}

/** Everything an import could write for one package: template rows, their
 *  versions, the install rows and the files the runtime mounts. */
async function stateOf(packageName: string) {
  const s = `"${TEST_SCHEMA}"`;
  const templates = (await admin.query(`SELECT * FROM ${s}.agent_templates WHERE package_name = $1 ORDER BY id`, [packageName])).rows;
  const versions = (await admin.query(
    `SELECT v.* FROM ${s}.agent_versions v JOIN ${s}.agent_templates t ON t.id = v.template_id WHERE t.package_name = $1 ORDER BY v.id`,
    [packageName],
  )).rows;
  const installs = (await admin.query(`SELECT * FROM ${s}.installed_extension WHERE package_name = $1 ORDER BY id`, [packageName])).rows;
  const [, slug] = packageName.split("/");
  const files = await filesUnder(path.join(process.env.CINATRA_EXTENSION_DATA_ROOT!, ".agent-mount", VENDOR, slug!));
  return { templates, versions, installs, files };
}

// What the common check says beside a refusal of one of these archives (cinatra#7018).
const refusedCheck = {
  state: "checked",
  checkedAs: "agent",
  findings: [
    {
      rule: "manifest.sdk-abi-range-missing",
      severity: "warning",
      file: "package.json",
      message: `the agent does not state the version of the SDK it works with: cinatra.sdkAbiRange is missing, so every version takes it. Write "sdkAbiRange": "^${SDK_EXTENSIONS_ABI_VERSION.split(".")[0]}" into the cinatra block, the major version of the present SDK.`,
    },
    {
      rule: "readme.section-contract",
      severity: "error",
      file: "README.md",
      message:
        'The package has no README.md at its root. Write one by the README contract: one H1, a description paragraph, an optional "## Works with" list and a "## Capabilities" list.',
    },
  ],
  missingDependencies: [],
  sdkVersion: { declared: null, host: SDK_EXTENSIONS_ABI_VERSION, admitsHost: true },
};

const refusal = (packageName: string) => ({
  error: `Import failed: "${packageName}" is already installed. Nothing was changed.`,
  check: refusedCheck,
});

beforeAll(async () => {
  if (!HAS_DB) return;
  root = await mkdtemp(path.join(tmpdir(), "import-installed-7738-"));
  // Both MUST precede every store import: a store binds its schema at load.
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.CINATRA_EXTENSION_DATA_ROOT = path.join(root, "data");
  session.user.id = USER;
  session.session.activeOrganizationId = ORG;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
  await admin.query(
    `INSERT INTO public."user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt") VALUES ($1, $1, $2, true, 'admin', now(), now())`,
    [USER, `${USER}@example.test`],
  );
  await admin.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'owner', now())`,
    [`member-${RUN}`, ORG, USER],
  );
}, 240_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [USER]);
  await admin.query(`DELETE FROM public."user" WHERE id = $1`, [USER]);
  await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await admin.end();
  await rm(root, { recursive: true, force: true });
  for (const [name, value] of [
    ["SUPABASE_SCHEMA", priorEnv.schema],
    ["CINATRA_EXTENSION_DATA_ROOT", priorEnv.dataRoot],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe.skipIf(!HAS_DB)("agent_import over an installed agent (real DB and store)", () => {
  it("imports a package that is not installed, and imports it again", async () => {
    const packageName = `@${VENDOR}/draft-${RUN}-agent`;
    expect(await agentImport(await archive(packageName, "First"))).toMatchObject({ upserted: false });
    expect(await agentImport(await archive(packageName, "Second"))).toMatchObject({ upserted: true });
    const after = await stateOf(packageName);
    expect(after.templates.map((t) => t.description)).toEqual(["Second"]);
    expect(after.installs).toEqual([]);
  }, 120_000);

  it("refuses an archive over an installed agent: template, record and files stay; an archived record stays archived", async () => {
    const packageName = `@${VENDOR}/installed-${RUN}-agent`;
    const actions = await import("../supplied-install-actions");
    const uploaded = await installThroughRoute({
      zipBase64: await archive(packageName, "Installed"),
      accessTarget: { level: "organization", id: ORG },
    });
    expect(uploaded).toMatchObject({ ok: true });
    const installed = await stateOf(packageName);
    expect(installed.templates.map((t) => t.description)).toEqual(["Installed"]);
    expect(installed.installs.map((r) => r.status)).toEqual(["active"]);
    expect(installed.files["cinatra/oas.json"]).toContain("Installed, {{ visitor }}");

    // The same version with other contents, and a newer version.
    for (const version of ["1.0.0", "1.1.0"]) {
      expect(await agentImport(await archive(packageName, "Imported", version))).toEqual(refusal(packageName));
      expect(await stateOf(packageName)).toEqual(installed);
    }

    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(installed.installs[0].id as string, "archive", {
      actor: { source: "ui", userId: USER, orgId: ORG },
      reason: "uninstall",
    } as never);
    const archived = await stateOf(packageName);
    expect(archived.installs.map((r) => r.status)).toEqual(["archived"]);
    expect(await agentImport(await archive(packageName, "Imported"))).toEqual({
      error:
        "Import failed: This package is archived in the installed-extensions store — restore it from the Archived tab on /configuration/extensions/installations to relist it. Nothing was changed.",
      check: refusedCheck,
    });
    expect(await stateOf(packageName)).toEqual(archived);
  }, 180_000);

  it("refuses an archive over a required agent installed from a registry, same version and other contents", async () => {
    const packageName = `@${VENDOR}/registry-${RUN}-agent`;
    const first = await agentImport(await archive(packageName, "Registry"));
    expect(first).toMatchObject({ templateId: expect.any(String), upserted: false });
    await mountFiles(packageName, "Registry", "1.0.0");
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await installExtensionManifest(
      {
        id: `iext_${randomUUID().slice(0, 12)}`,
        packageName,
        kind: "agent",
        ownerLevel: "organization",
        ownerId: ORG,
        organizationId: ORG,
        requiredInProd: true,
        manifestHash: null,
        dependencies: [],
        version: "1.0.0",
        source: {
          type: "verdaccio",
          registryUrl: "http://registry.example.test",
          packageName,
          version: "1.0.0",
          integrity: `sha512-${"b".repeat(86)}`,
          resolvedAt: new Date().toISOString(),
        },
      } as never,
      { actor: { source: "worker" }, reason: "registry installation" },
    );
    const installed = await stateOf(packageName);
    expect(installed.templates.map((t) => [t.id, t.description, t.package_version])).toEqual([[first.templateId, "Registry", "1.0.0"]]);
    expect(installed.versions.map((v) => v.template_id)).toEqual([first.templateId]);
    expect(installed.installs.map((r) => [r.status, r.required_in_prod])).toEqual([["locked", true]]);
    expect(installed.files["cinatra/oas.json"]).toBe(oas(packageName, "Registry", "1.0.0"));
    expect(JSON.parse(installed.files["package.json"]!)).toMatchObject({ version: "1.0.0", description: "Registry" });

    expect(await agentImport(await archive(packageName, "Imported"))).toEqual(refusal(packageName));
    expect(await stateOf(packageName)).toEqual(installed);
  }, 120_000);
});
