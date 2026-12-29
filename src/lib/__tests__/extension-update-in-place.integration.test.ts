/**
 * AN UPDATE STAYS ON THE INSTALLATION IT UPDATES, ON A REAL POSTGRES
 * (cinatra#7108).
 *
 * For every kind the marketplace installs (skill, agent, connector, artifact):
 * the update follows the installed row's own anchor, not the organization of the
 * person who presses the button; it leaves the owner and the other installations
 * alone; and it refuses before it changes anything when the row does not resolve
 * or is archived.
 *
 * NOT DOUBLED: the dispatcher, the four kind handlers, the install pipeline, the
 * package store on disk, the module loader, the canonical rows, the install
 * journal, the agent template and skill tables. The registry is a real HTTP
 * server in this process. DOUBLED: the background queue (it needs Redis).
 *
 * Run: SUPABASE_DB_URL=<scratch database> pnpm test:extension-tables
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, Pool } from "pg";
import * as tar from "tar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor, PackageRef } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_EXTENSION_TABLES_REALDB === "1" && !HAS_DB) {
  throw new Error("the in-place update suite needs a live Postgres: set SUPABASE_DB_URL");
}
const describeDb = HAS_DB ? describe : describe.skip;

const SCHEMA = "cinatra_x7108";
const T = (table: string) => `"${SCHEMA}"."${table}"`;
const ORG_A = "org-x7108-a";
const ORG_B = "org-x7108-b";
const SCOPE = "@x7108";

type Kind = "skill" | "agent" | "connector" | "artifact";
/** Runs before the `at`-th next read of a package's installed rows. */
const reads = vi.hoisted(() => ({ at: 0, before: async (): Promise<void> => undefined }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>();
  return {
    ...real,
    readInstalledExtensionsByPackageName: async (packageName: string) => {
      if (reads.at > 0 && --reads.at === 0) await reads.before();
      return real.readInstalledExtensionsByPackageName(packageName);
    },
  };
});

const KINDS: Kind[] = ["skill", "agent", "connector", "artifact"];
const CONNECTOR_PORTS = ["capabilities", "mcp"] as const;
const WORKSPACE = { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } as const;

/** A platform administrator whose active organization is `orgId`. */
const adminOf = (orgId: string) =>
  ({
    actorType: "human",
    source: "ui",
    userId: `admin-${orgId}`,
    orgId,
    platformRole: "platform_admin",
  }) as Actor;

// --- the registry ------------------------------------------------------------
type Version = { tarball: Buffer; manifest: Record<string, unknown> };
const published = new Map<string, Map<string, Version>>();
let server: Server;
let registryUrl = "";
let work = "";
/** Every path the registry was asked for. */
const requests: string[] = [];
let failDownload = false;

function serveRegistry(): Promise<void> {
  server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://registry").pathname.slice(1));
    requests.push(pathname);
    const [name, file] = pathname.split("/-/");
    const versions = published.get(name!);
    if (!versions) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"error":"not found"}');
    }
    if (file) {
      if (failDownload) return res.writeHead(404).end();
      const hit = [...versions].find(([v]) => file.endsWith(`-${v}.tgz`));
      if (!hit) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(hit[1].tarball);
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(
      JSON.stringify({
        name,
        "dist-tags": { latest: [...versions.keys()].at(-1) },
        versions: Object.fromEntries(
          [...versions].map(([v, { tarball, manifest }]) => [
            v,
            {
              ...manifest,
              dist: {
                tarball: `${registryUrl}/${name}/-/${name!.split("/")[1]}-${v}.tgz`,
                integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
                shasum: createHash("sha1").update(tarball).digest("hex"),
              },
            },
          ]),
        ),
      }),
    );
  });
  return new Promise((resolve) =>
    server.listen(0, "localhost", () => {
      registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

const ref = (packageName: string, version: string): PackageRef => ({ registryUrl, packageName, version });

/** The line of a connector's code that lets it be asked which version answers. */
const answering = (packageName: string, version: string) =>
  `  ctx.capabilities.registerProvider("x7108", { packageName: "${packageName}", impl: { version: "${version}" } });\n`;
/** The version of the connector that answers in this process, or null. */
async function answersWith(packageName: string): Promise<string | null> {
  const { resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
  const provider = resolveCapabilityProviders("x7108" as string).find((p) => p.packageName === packageName);
  return (provider?.impl as { version: string } | undefined)?.version ?? null;
}

/** Publish `version` of a package of `kind`; its content names the version. */
async function publish(
  kind: Kind,
  packageName: string,
  version: string,
  over: { register?: string; brokenFlow?: boolean; declareKind?: Kind; dependencies?: unknown[] } = {},
): Promise<string> {
  const root = await mkdtemp(path.join(work, "pack-"));
  const dir = path.join(root, "package");
  const slug = packageName.split("/")[1]!;
  const files: Record<string, string> = {};
  let cinatra: Record<string, unknown>;
  if (kind === "skill") {
    cinatra = { apiVersion: "cinatra.ai/v1", kind, dependencies: [] };
    files[`skills/${slug}/SKILL.md`] =
      `---\nname: ${slug}\ndescription: Keeps notes in order.\n---\n\nnotes ${version}\n`;
  } else if (kind === "connector") {
    cinatra = {
      apiVersion: "cinatra.ai/v1",
      kind,
      serverEntry: "./register.mjs",
      requestedHostPorts: CONNECTOR_PORTS,
      sdkAbiRange: "^2",
      dependencies: [],
    };
    files["register.mjs"] =
      over.register ??
      `export function register(ctx) {\n  (globalThis.__x7108 ??= []).push("${packageName}@${version}");\n${answering(packageName, version)}}\n`;
    files["cinatra/config.json"] = JSON.stringify({
      formatVersion: 1,
      access: { scope: { default: "admin" } },
    });
  } else if (kind === "artifact") {
    cinatra = {
      apiVersion: "cinatra.ai/v1",
      kind,
      dependencies: [],
      artifact: {
        accepts: { file: { mimeTypes: ["text/plain"] } },
      },
    };
  } else {
    cinatra = {
      kind,
      packageType: "agent",
      manifestVersion: 1,
      type: "leaf",
      dependencies: [],
      sourceTemplateId: "t",
      sourceVersionId: "v",
      sourceVersionNumber: 1,
      ownerOrgId: null,
      riskLevel: "low",
      toolAccess: [],
      hasApprovalGates: false,
    };
    files["cinatra/oas.json"] = JSON.stringify({
      agentspec_version: "26.1.0",
      component_type: over.brokenFlow ? "NotAFlow" : "Flow",
      id: slug,
      name: `${slug} ${version}`,
      description: slug,
      metadata: { cinatra: { type: "flow", packageName } },
      inputs: [],
      outputs: [],
      start_node: { $component_ref: "start" },
      nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
      control_flow_connections: [
        {
          component_type: "ControlFlowEdge",
          id: "edge",
          name: "edge",
          from_node: { $component_ref: "start" },
          to_node: { $component_ref: "end" },
        },
      ],
      data_flow_connections: [],
      $referenced_components: {
        start: { component_type: "StartNode", id: "start", name: "start", inputs: [], outputs: [] },
        end: { component_type: "EndNode", id: "end", name: "end", inputs: [], outputs: [] },
      },
    });
  }
  if (over.declareKind) cinatra.kind = over.declareKind;
  if (over.dependencies) cinatra.dependencies = over.dependencies;
  const manifest = { name: packageName, version, description: slug, license: "Apache-2.0", cinatra };
  files["package.json"] = JSON.stringify(manifest);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  const out = path.join(root, "p.tgz");
  await tar.c({ gzip: true, cwd: root, file: out }, ["package"]);
  const versions = published.get(packageName) ?? new Map<string, Version>();
  versions.set(version, { tarball: await readFile(out), manifest });
  published.set(packageName, versions);
  return dir;
}

// --- what is stored ----------------------------------------------------------
let db: Client;
let pool: Pool;
let registry: typeof import("@cinatra-ai/extensions").extensionRegistry;

type Row = Record<string, unknown> & { id: string; status: string; source: { version: string } };
async function rowsOf(packageName: string): Promise<Row[]> {
  const res = await db.query(
    `SELECT * FROM ${T("installed_extension")} WHERE package_name = $1 ORDER BY organization_id NULLS FIRST, id`,
    [packageName],
  );
  return res.rows as Row[];
}
const anchorOf = (row: Row) => ({
  id: row.id,
  ownerLevel: row.owner_level,
  ownerId: row.owner_id,
  organizationId: row.organization_id,
});
async function templateOf(packageName: string) {
  const res = await db.query(
    `SELECT id, org_id, owner_level, owner_id, package_version FROM ${T("agent_templates")} WHERE package_name = $1`,
    [packageName],
  );
  return res.rows as Array<Record<string, unknown>>;
}
async function skillsOf(packageName: string): Promise<string[]> {
  const res = await db.query(`SELECT payload::text AS payload FROM ${T("skills")} WHERE payload::text LIKE $1`, [
    `%${packageName}%`,
  ]);
  return (res.rows as Array<{ payload: string }>).map((r) => r.payload);
}
/** The digest folders the store holds for a package. */
function digestDirs(packageName: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (/^[0-9a-f]{64,128}$/.test(entry.name)) {
        if (at.includes(packageName.split("/")[1]!)) found.push(at);
      } else walk(at);
    }
  };
  const root = path.join(work, "store");
  if (existsSync(root)) walk(root);
  return found.sort();
}
const loads = () => ((globalThis as { __x7108?: string[] }).__x7108 ??= []);

/** The version that serves, read where the kind reads it. */
async function servedVersion(kind: Kind, packageName: string, orgId: string | null): Promise<string | null> {
  if (kind === "agent") return ((await templateOf(packageName))[0]?.package_version as string) ?? null;
  const { resolveFinalizedStorePayload } = await import("@/lib/extension-store-payload");
  const payload = await resolveFinalizedStorePayload({ packageName, orgId, expectedKind: kind });
  if (kind === "connector") {
    const last = loads().filter((l) => l.startsWith(`${packageName}@`)).at(-1);
    expect(last).toBe(`${packageName}@${payload?.version}`);
  }
  return payload?.version ?? null;
}

let n = 0;
const nameOf = (kind: Kind) => `${SCOPE}/case${++n}-${kind}`;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = new Pool({ connectionString: DB_URL });
  globalThis.__cinatraCanonicalManifestPool = pool;
  work = await mkdtemp(path.join(tmpdir(), "x7108-"));
  await serveRegistry();
  Object.assign(process.env, {
    SUPABASE_SCHEMA: SCHEMA,
    CINATRA_EXTENSION_DATA_ROOT: path.join(work, "store"),
    CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL: registryUrl,
    CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN: "read-token",
    CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE: "scope-based",
    CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP: "true",
    CINATRA_AGENT_REGISTRY_URL: registryUrl,
    CINATRA_AGENT_REGISTRY_TOKEN: "read-token",
  });
  db = new Client({ connectionString: DB_URL });
  await db.connect();
  await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await db.query(`CREATE SCHEMA "${SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  ({ extensionRegistry: registry } = await import("@/lib/extensions"));
}, 180_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.end();
  globalThis.__cinatraCanonicalManifestPool = undefined;
  await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => undefined);
  await db.end().catch(() => undefined);
  server.closeAllConnections();
  server.close();
  await rm(work, { recursive: true, force: true });
});

beforeEach(() => {
  loads().length = 0;
  reads.at = 0;
  requests.length = 0;
  failDownload = false;
});

/** An administrator has approved the ports the connector asks for. */
async function approvePorts(packageName: string, orgId: string | null) {
  const { recordRequestedGrant, approveGrant } = await import("@/lib/extension-host-port-grants");
  const scope = { packageName, orgId, requestedPorts: CONNECTOR_PORTS };
  await recordRequestedGrant(scope);
  await approveGrant({ ...scope, approvedPorts: CONNECTOR_PORTS, approvedBy: "admin" });
}

async function install(
  kind: Kind,
  pkg: string,
  orgId: string,
  rowOwnership?: { ownerLevel: string; ownerId: string | null; organizationId: string | null },
  version = "1.0.0",
) {
  if (kind === "connector") await approvePorts(pkg, rowOwnership ? rowOwnership.organizationId : orgId);
  await registry.install(
    kind,
    ref(pkg, version),
    adminOf(orgId),
    (rowOwnership ? { rowOwnership } : undefined) as never,
  );
}
const update = (kind: Kind, pkg: string, version: string, orgId: string) =>
  registry.update(kind, ref(pkg, version), adminOf(orgId));

/** One digest over the name and the content of every file below `dir`; `butTime` leaves
 *  out the moment the store noted for placing the files. */
function folderDigest(dir: string, butTime = false): string {
  const hash = createHash("sha256");
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => ({ file: e.isFile(), at: path.join(e.parentPath, e.name) }))
    .sort((a, b) => (a.at < b.at ? -1 : 1))) {
    hash.update(`${path.relative(dir, entry.at)}\0`);
    if (!entry.file) continue;
    const noted = butTime && path.basename(entry.at) === ".cinatra-store.json";
    hash.update(noted ? readFileSync(entry.at, "utf8").replace(/"materializedAt": "[^"]*"/, "") : readFileSync(entry.at));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Everything a refused or failed update must leave as it was. */
async function everythingOf(packageName: string) {
  const files = digestDirs(packageName).map((dir) => [dir, folderDigest(dir)]);
  const ops = await db.query(
    `SELECT * FROM ${T("extension_install_ops")} WHERE package_name = $1 ORDER BY install_op_id`,
    [packageName],
  );
  const { DELEGATED_CHAT_ADMISSION_KEY } = await import("@/lib/delegated-chat-admission-store");
  const admissions = await db.query(
    `SELECT admission FROM jsonb_array_elements(
       (SELECT value::jsonb->'records' FROM ${T("metadata")} WHERE key = $1)
     ) AS admission WHERE admission->>'ownerPackage' = $2 ORDER BY admission`,
    [DELEGATED_CHAT_ADMISSION_KEY, packageName],
  );
  const records = async (table: string, column = "extension_package") =>
    (await db.query(`SELECT * FROM ${T(table)} WHERE ${column} = $1 ORDER BY id`, [packageName])).rows;
  return {
    rows: await rowsOf(packageName),
    admissions: admissions.rows.map((r) => r.admission),
    claims: await records("artifact_type_claims"),
    events: await records("artifact_claim_events"),
    queue: (await db.query(
      `SELECT q.* FROM ${T("artifact_binding_reconcile_queue")} q
       JOIN ${T("artifact_claim_events")} e ON e.id = q.claim_event_id WHERE e.extension_package = $1 ORDER BY q.id`,
      [packageName],
    )).rows,
    quarantine: (await db.query(
      `SELECT * FROM ${T("object_binding_quarantine")} WHERE starts_with(object_type_id, $1) ORDER BY org_id, object_id`,
      [`${packageName}:`],
    )).rows,
    retirements: await records("artifact_uninstall_operations"),
    archivedAssertions: await records("artifact_uninstall_operation_assertions", "extension"),
    assertions: await records("semantic_assertion", "extension"),
    ops: ops.rows,
    template: await templateOf(packageName),
    skills: await skillsOf(packageName),
    grants: (
      await db.query(`SELECT * FROM ${T("extension_host_port_grant")} WHERE package_name = $1 ORDER BY org_id`, [
        packageName,
      ])
    ).rows,
    files,
  };
}

describeDb("an update stays on the installation it updates (cinatra#7108)", () => {
  it.each(["active", "archived"])("updates the default installation beside an %s other version", async (status) => {
    const { installExtensionManifest, transitionExtensionLifecycle } = await import(
      "@cinatra-ai/extensions/lifecycle-primitive"
    );
    const pkg = nameOf("skill");
    await publish("skill", pkg, "1.0.0");
    await install("skill", pkg, ORG_A, WORKSPACE);
    const [original] = await rowsOf(pkg);
    const opts = { actor: { source: "test" }, reason: "side by side" };
    const sibling = await installExtensionManifest({
      ...WORKSPACE,
      id: `iext_beside_${++n}`,
      packageName: pkg,
      kind: "skill",
      isDefault: false,
      source: { type: "verdaccio", registryUrl, packageName: pkg, version: "2.0.0", integrity: "sha512-x" },
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
    }, opts);
    if (status === "archived") await transitionExtensionLifecycle(sibling.id, "archive", opts);
    const other = (await rowsOf(pkg)).find((row) => row.id === sibling.id);
    await publish("skill", pkg, "3.0.0");
    const apply = (expectedInstalledVersion: string) =>
      registry.update("skill", ref(pkg, "3.0.0"), adminOf(ORG_A), { expectedInstalledVersion });
    if (status === "active") {
      const before = await everythingOf(pkg);
      const error = await apply("2.0.0").catch((err) => err);
      const unchanged = await everythingOf(pkg);
      expect(error).toMatchObject({ code: "EXPECTED_VERSION_MISMATCH", actualVersion: "1.0.0" });
      expect(unchanged).toEqual(before);
    }
    await apply("1.0.0");
    const after = await rowsOf(pkg);
    expect(after).toHaveLength(2);
    expect(after.find((row) => row.id === sibling.id)).toEqual(other);
    expect(after.find((row) => row.id === original!.id)).toMatchObject({ source: { version: "3.0.0" } });
  });

  it.each(KINDS)("%s: the second update in a row expects the version the first one left", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    const apply = async (from: string, to: string) => {
      await publish(kind, pkg, to);
      return registry
        .update(kind, ref(pkg, to), adminOf(ORG_A), { expectedInstalledVersion: from })
        .then(() => null, (err) => err);
    };
    expect(await apply("1.0.0", "1.1.0")).toBeNull();
    expect(await apply("1.0.0", "1.2.0")).toMatchObject({ code: "EXPECTED_VERSION_MISMATCH", actualVersion: "1.1.0" });
    expect(await rowsOf(pkg)).toMatchObject([{ source: { version: "1.1.0" } }]);
    expect(await apply("1.1.0", "1.2.0")).toBeNull();
    expect(await rowsOf(pkg)).toMatchObject([{ source: { version: "1.2.0" } }]);
  });

  describe("dependents bound to another installation", () => {
    const orgB = { ownerLevel: "organization", ownerId: ORG_B, organizationId: ORG_B } as const;
    const opts = { actor: { source: "test" }, reason: "dependency binding" };
    const source = (packageName: string) => ({
      type: "verdaccio" as const, registryUrl, packageName, version: "1.0.0", integrity: "sha512-x",
    });

    async function addDependent(kind: "agent" | "artifact", pkg: string, owner: typeof orgB | typeof WORKSPACE, range = "^1.0.0") {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
      const packageName = nameOf("artifact");
      const consumer = await installExtensionManifest({
        ...owner,
        id: `iext_dependent_${++n}`,
        packageName,
        kind: "artifact",
        source: source(packageName),
        requiredInProd: false,
        dependencies: [{
          packageName: pkg, kind, edgeType: "runtime", requirement: "required",
          versionConstraint: { kind: "semver-range", range },
        }],
        manifestHash: null,
      }, opts);
      const stored = await readInstalledExtensionById(consumer.id);
      return stored?.dependencyEdges;
    }

    it("binds a new dependent to the sibling when the updated default is outside its range", async () => {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const pkg = nameOf("artifact");
      await publish("artifact", pkg, "1.0.0");
      await install("artifact", pkg, ORG_A, WORKSPACE);
      await publish("artifact", pkg, "3.0.0");
      await update("artifact", pkg, "3.0.0", ORG_A);
      const sibling = await installExtensionManifest({
        ...WORKSPACE,
        id: `iext_beside_${++n}`,
        packageName: pkg,
        kind: "artifact",
        isDefault: false,
        source: { ...source(pkg), version: "2.0.0" },
        requiredInProd: false,
        dependencies: [],
        manifestHash: null,
      }, opts);
      const edges = await addDependent("artifact", pkg, WORKSPACE, ">=1.0.0 <3.0.0");
      expect(edges).toMatchObject([{ resolvedInstallId: sibling.id }]);
    });

    it.each(["another organization", "a sibling version"])("refuses an agent update before download for %s", async (scenario) => {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const { resolveAgentRuntimeMountDir } = await import("@cinatra-ai/agents/agent-runtime-mount");
      const pkg = nameOf("agent");
      const sibling = scenario === "a sibling version";
      const owner = sibling ? WORKSPACE : orgB;
      await publish("agent", pkg, "2.0.0");
      await install("agent", pkg, ORG_A, sibling ? WORKSPACE : undefined, "2.0.0");
      const bound = await installExtensionManifest({
        ...owner,
        id: `iext_bound_${++n}`,
        packageName: pkg,
        kind: "agent",
        isDefault: !sibling,
        source: source(pkg),
        requiredInProd: false,
        dependencies: [],
        manifestHash: null,
      }, opts);
      const edges = await addDependent("agent", pkg, owner);
      await publish("agent", pkg, "2.1.0");
      const runtime = path.join(resolveAgentRuntimeMountDir(), pkg.slice(1));
      const before = await everythingOf(pkg);
      const folderBefore = folderDigest(runtime);
      requests.length = 0;

      const error = await update("agent", pkg, "2.1.0", ORG_A).catch((err) => err);
      const after = await everythingOf(pkg);
      const folderAfter = folderDigest(runtime);
      const downloads = requests.filter((url) => url.endsWith(".tgz"));

      expect(edges).toMatchObject([{ resolvedInstallId: bound.id }]);
      expect(before.template).toMatchObject([{ package_version: "2.0.0" }]);
      expect(error).toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS" });
      expect(after).toEqual(before);
      expect(folderAfter).toBe(folderBefore);
      expect(downloads).toEqual([]);
    });

    it.each(["direct", "dependency"])("updates only the default artifact beside a bound version (%s)", async (mode) => {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const pkg = nameOf("artifact");
      await publish("artifact", pkg, "2.0.0");
      await install("artifact", pkg, ORG_A, WORKSPACE, "2.0.0");
      const [original] = await rowsOf(pkg);
      const sibling = await installExtensionManifest({
        ...WORKSPACE, id: `iext_bound_${++n}`, packageName: pkg, kind: "artifact",
        isDefault: false, source: source(pkg), requiredInProd: false, dependencies: [], manifestHash: null,
      }, opts);
      const edges = await addDependent("artifact", pkg, WORKSPACE);
      const other = (await rowsOf(pkg)).find((r) => r.id === sibling.id);
      await publish("artifact", pkg, "2.1.0");
      if (mode === "direct") {
        await update("artifact", pkg, "2.1.0", ORG_A);
      } else {
        const root = nameOf("artifact");
        await publish("artifact", root, "1.0.0");
        await install("artifact", root, ORG_A, WORKSPACE);
        await publish("artifact", root, "2.0.0", { dependencies: [{
          packageName: pkg, kind: "artifact", edgeType: "runtime", requirement: "required",
          versionConstraint: { kind: "semver-range", range: "^2.1.0" },
        }] });
        const result = await installExtensionWithDependencies({
          packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
        });
        expect(result.updated).toContainEqual({ packageName: pkg, version: "2.1.0" });
      }
      const after = await rowsOf(pkg);
      expect(edges).toMatchObject([{ resolvedInstallId: sibling.id }]);
      expect(after).toHaveLength(2);
      expect(after.find((r) => r.id === original!.id)).toMatchObject({ source: { version: "2.1.0" } });
      expect(after.find((r) => r.id === sibling.id)).toEqual(other);
    });

    it("updates an artifact when the dependent uses its own organization's installation", async () => {
      const pkg = nameOf("artifact");
      await publish("artifact", pkg, "1.0.0");
      await install("artifact", pkg, ORG_A);
      await install("artifact", pkg, ORG_B, orgB);
      const [, other] = await rowsOf(pkg);
      const edges = await addDependent("artifact", pkg, orgB);
      await publish("artifact", pkg, "2.0.0");

      await update("artifact", pkg, "2.0.0", ORG_A);
      const [updated, unchanged] = await rowsOf(pkg);

      expect(edges).toMatchObject([{ resolvedInstallId: other!.id }]);
      expect(updated).toMatchObject({ organization_id: ORG_A, source: { version: "2.0.0" } });
      expect(unchanged).toEqual(other);
    });
  });

  async function upload(kind: "agent" | "artifact", pkg: string, version: string, dependencies: unknown[] = [], replaceInstalledRowId?: string) {
    const { computeSuppliedContentDigestForStoreDir, writeSuppliedSnapshot } = await import("@/lib/extension-package-store");
    const { SUPPLIED_PACKAGE_ORIGIN } = await import("@/lib/extension-install-pipeline");
    const dir = await publish(kind, pkg, version, { dependencies });
    const contentDigest = await computeSuppliedContentDigestForStoreDir(dir);
    const snapshot = await writeSuppliedSnapshot(contentDigest, published.get(pkg)!.get(version)!.tarball);
    await registry.install(kind, {
      registryUrl: SUPPLIED_PACKAGE_ORIGIN, packageName: pkg, version,
      provenance: { type: "local", path: snapshot, contentDigest },
    }, adminOf(ORG_A), { rowOwnership: orgA, replaceInstalledRowId });
  }

  describe("updates with required dependencies", () => {
    const org = { ownerLevel: "organization", ownerId: ORG_A, organizationId: ORG_A };
    const requires = (packageName: string, range: string) => ({
      packageName, kind: "artifact", edgeType: "runtime", requirement: "required",
      versionConstraint: { kind: "semver-range", range },
    });

    it.each(["workspace", "organization", "workspace rollback", "workspace, organization named"])(
      "installs a new artifact dependency at the updated row's anchor (%s)",
      async (scenario) => {
        const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } = await import(
          "@/lib/extension-install-batch"
        );
        const owner = scenario === "organization" ? org : WORKSPACE;
        const root = nameOf("artifact");
        const dep = nameOf("artifact");
        await publish("artifact", root, "1.0.0");
        await install("artifact", root, ORG_A, owner);
        const before = await rowsOf(root);
        await publish("artifact", dep, "1.0.0");
        await publish("artifact", root, "2.0.0", { dependencies: [requires(dep, "^1.0.0")] });

        const deps = await makeDefaultInstallBatchSagaDeps();
        const failure = new Error("root update failed");
        let installed: Row[] = [];
        if (scenario === "workspace rollback") {
          deps.updateMemberPackage = async () => {
            installed = await rowsOf(dep);
            throw failure;
          };
        }
        const result = await installExtensionWithDependencies({
          packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
          ...(scenario === "workspace, organization named" ? { rowOwnership: { ...org, ownerLevel: "organization" as const } } : {}),
        }, deps).catch((error) => error);
        const after = await rowsOf(dep);
        const roots = await rowsOf(root);
        if (scenario === "workspace rollback") {
          expect(result.cause).toBe(failure);
          expect(result.compensated).toEqual([dep]);
          expect(after).toEqual([]);
          expect(roots).toEqual(before);
        } else {
          installed = after;
          expect(result.updated).toEqual([{ packageName: root, version: "2.0.0" }]);
          expect(roots.map(anchorOf)).toEqual(before.map(anchorOf));
          expect(roots).toMatchObject([{ source: { version: "2.0.0" } }]);
        }
        expect(installed.map(anchorOf)).toEqual([{ ...owner, id: expect.any(String) }]);
      },
    );

    it.each(["the same organization", "another organization", "an organization that installs it meanwhile"])(
      "a workspace update leaves the installation of its new dependency in %s alone",
      async (scenario) => {
        const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
        const late = scenario.endsWith("meanwhile");
        const owner = scenario === "the same organization" ? ORG_A : ORG_B;
        const root = nameOf("artifact");
        const dep = nameOf("artifact");
        await publish("artifact", root, "1.0.0");
        await install("artifact", root, ORG_A, WORKSPACE);
        await publish("artifact", dep, "1.0.0");
        const installOwn = () => install("artifact", dep, owner);
        if (!late) await installOwn();
        await publish("artifact", root, "2.0.0", { dependencies: [requires(dep, "^1.0.0")] });
        const before = await rowsOf(root);

        const deps = await makeDefaultInstallBatchSagaDeps();
        deps.updateMemberPackage = async () => { throw new Error("root update failed"); };
        const withLock = deps.withPackageInstallLock;
        deps.withPackageInstallLock = async (packageName, fn) => {
          if (late && packageName === dep) await installOwn();
          return withLock(packageName, fn);
        };
        const input = { packageName: root, version: "2.0.0", rootAction: "update" as const, actor: adminOf(ORG_A) };
        const error = await installExtensionWithDependencies(input, deps).catch((e) => e);

        expect(await rowsOf(dep)).toMatchObject([{ organization_id: owner, status: "active" }]);
        expect(await rowsOf(root)).toEqual(before);
        expect(late ? error.cause : error).toMatchObject({
          code: "UPDATE_ARCHIVES_ORGANIZATION_INSTALL",
          message: expect.stringContaining(`Install ${dep} for the workspace first, then update.`),
        });

        await install("artifact", dep, ORG_A, WORKSPACE);
        await installExtensionWithDependencies(input);
        expect(await rowsOf(root)).toMatchObject([{ source: { version: "2.0.0" } }]);
      },
    );

    it.each([
      ["active", ORG_A, "refuse"],
      ["active", ORG_B, "refuse"],
      ["locked", ORG_A, "refuse"],
      ["locked", ORG_B, "refuse"],
      ["archived", ORG_A, "go on"],
      ["archived", ORG_B, "go on"],
    ] as const)("a workspace update whose new dependency is %s in %s: %s", async (status, owner, outcome) => {
      const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const root = nameOf("artifact");
      const dep = nameOf("artifact");
      await publish("artifact", root, "1.0.0");
      await install("artifact", root, ORG_A, WORKSPACE);
      await publish("artifact", dep, "1.0.0");
      await install("artifact", dep, owner);
      const [own] = await rowsOf(dep);
      if (status !== "active") {
        await transitionExtensionLifecycle(own!.id, status === "locked" ? "lock" : "archive", {
          actor: { source: "test" }, reason: "row state",
        });
      }
      await publish("artifact", root, "2.0.0", { dependencies: [requires(dep, "^1.0.0")] });
      const before = { root: await rowsOf(root), dep: await rowsOf(dep) };
      const result = await installExtensionWithDependencies({
        packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
      }).catch((e) => e);
      const after = await rowsOf(dep);
      expect(after.find((row) => row.id === own!.id)).toMatchObject({ status, organization_id: owner });
      if (outcome === "refuse") {
        expect(result).toMatchObject({ code: "UPDATE_ARCHIVES_ORGANIZATION_INSTALL" });
        expect({ root: await rowsOf(root), dep: after }).toEqual(before);
      } else {
        expect(result.updated).toEqual([{ packageName: root, version: "2.0.0" }]);
        expect(after.filter((row) => row.id !== own!.id)).toMatchObject([{ status: "active", owner_level: "workspace" }]);
      }
    });

    it("refuses a dependency below the version an update brought", async () => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const dep = nameOf("artifact");
      const root = nameOf("artifact");
      await publish("artifact", dep, "1.0.0");
      await install("artifact", dep, ORG_A, org);
      await publish("artifact", dep, "2.1.0");
      await publish("artifact", dep, "2.2.0");
      await update("artifact", dep, "2.2.0", ORG_A);
      await publish("artifact", root, "1.0.0", {
        dependencies: [{ ...requires(dep, "*"), versionConstraint: { kind: "exact", version: "2.1.0" } }],
      });
      const result = await installExtensionWithDependencies({
        packageName: root, version: "1.0.0", actor: adminOf(ORG_A),
      }).catch((e) => e);
      expect(result).toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });
      expect(await rowsOf(dep)).toMatchObject([{ source: { version: "2.2.0" } }]);
      expect(await rowsOf(root)).toEqual([]);
    });

    it.each(["organization", "workspace", "organization meanwhile", "workspace meanwhile"])(
      "refuses an update needing an archived dependency (%s)",
      async (scenario) => {
        const { installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } = await import("@/lib/extension-install-batch");
        const owner = scenario.startsWith("workspace") ? WORKSPACE : org;
        const late = scenario.endsWith("meanwhile");
        const root = nameOf("artifact");
        const dep = nameOf("skill");
        await publish("artifact", root, "1.0.0");
        await install("artifact", root, ORG_A, owner);
        await publish("skill", dep, "1.0.0");
        await publish("artifact", root, "2.0.0", { dependencies: [{ ...requires(dep, "^1.0.0"), kind: "skill" }] });
        const before = await rowsOf(root);
        let archived: Row[] = [];
        async function addArchived() {
          await install("skill", dep, ORG_A, owner);
          await registry.archive("skill", ref(dep, "1.0.0"), adminOf(ORG_A));
          archived = await rowsOf(dep);
        }
        if (!late) await addArchived();
        const deps = await makeDefaultInstallBatchSagaDeps();
        const withLock = deps.withPackageInstallLock;
        deps.withPackageInstallLock = async (pkg, fn) => {
          if (late && pkg === dep) await addArchived();
          return withLock(pkg, fn);
        };
        const input = { packageName: root, version: "2.0.0", rootAction: "update" as const, actor: adminOf(ORG_A) };
        const result = await installExtensionWithDependencies(input, deps).catch((e) => e);
        expect(late ? result.cause : result).toMatchObject({
          code: "UPDATE_NEEDS_ARCHIVED_INSTALL",
          message: `The update needs ${dep}, which is archived. Activate it first, then update.`,
        });
        expect(archived).toMatchObject([{ status: "archived" }]);
        expect(await rowsOf(dep)).toEqual(archived);
        expect(await rowsOf(root)).toEqual(before);
        await registry.restore("skill", ref(dep, "1.0.0"), adminOf(ORG_A));
        const retry = await installExtensionWithDependencies(input).catch((e) => e);
        expect(retry.updated).toEqual([{ packageName: root, version: "2.0.0" }]);
      },
    );

    it("refuses a registry update of an uploaded extension before changing anything", async () => {
      const pkg = nameOf("artifact");
      await upload("artifact", pkg, "1.0.0");
      await publish("artifact", pkg, "1.1.0");
      const before = await everythingOf(pkg);
      requests.length = 0;
      await expect(update("artifact", pkg, "1.1.0", ORG_A)).rejects.toMatchObject({
        code: "SUPPLIED_UPDATE_TARGET",
        message: `${pkg} was not installed from the marketplace, so it cannot be updated from there. Add the new version the way you added this one.`,
      });
      expect(await everythingOf(pkg)).toEqual(before);
      expect(requests.filter((url) => url.endsWith(".tgz"))).toEqual([]);
    });

    async function prepareBatch(scenario: "live" | "archived" | "workspace dependency" | "uploaded dependency" | "dependent" | "drops edge") {
      const root = nameOf("artifact");
      const first = nameOf("artifact");
      const dependencies = [first];
      if (scenario === "workspace dependency" || scenario === "uploaded dependency") {
        dependencies.push(`${SCOPE}/z-case${++n}-artifact`);
      }
      await publish("artifact", root, "1.0.0");
      await install("artifact", root, ORG_A, org);
      if (scenario === "archived") await registry.archive("artifact", ref(root, "1.0.0"), adminOf(ORG_A));
      const dependent = scenario === "dependent" ? nameOf("artifact") : undefined;
      if (dependent) {
        await publish("artifact", dependent, "1.0.0", { dependencies: [requires(root, "^1.0.0")] });
        await install("artifact", dependent, ORG_A, org);
      }
      const dropsEdge = scenario === "drops edge";
      const next = dropsEdge ? "2.0.0" : "1.1.0";
      for (const dep of dependencies) {
        if (scenario === "uploaded dependency" && dep !== first) {
          await upload("artifact", dep, "1.0.0");
        } else {
          await publish("artifact", dep, "1.0.0", dropsEdge ? { dependencies: [requires(root, "^1.0.0")] } : {});
          await install("artifact", dep, ORG_A, dep === first ? org : WORKSPACE);
        }
        await publish("artifact", dep, next);
      }
      await publish("artifact", root, "2.0.0", {
        dependencies: dependencies.map((dep) => requires(dep, `^${next}`)),
      });
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const actor = scenario === "workspace dependency"
        ? { actorType: "human", source: "ui", userId: "org-admin", orgId: ORG_A, orgRole: "org_admin" } as Actor
        : adminOf(ORG_A);
      requests.length = 0;
      const run = (expectedRootInstalledVersion?: string) => installExtensionWithDependencies({
        packageName: root, version: "2.0.0", rootAction: "update", actor, expectedRootInstalledVersion,
      });
      return { root, dependencies, dependent, run };
    }

    it.each([
      ["a stale root", "EXPECTED_VERSION_MISMATCH", "0.9.0"],
      ["archived", "ARCHIVED_UPDATE_TARGET", undefined],
      ["dependent", "UPDATE_BREAKS_DEPENDENTS", undefined],
      ["workspace dependency", "NO_ADDRESSABLE_ROW", undefined],
      ["uploaded dependency", "SUPPLIED_UPDATE_TARGET", undefined],
    ] as const)("refuses %s before changing any member", async (scenario, code, expected) => {
      const { root, dependencies, dependent, run } = await prepareBatch(scenario === "a stale root" ? "live" : scenario);
      const packages = [root, ...dependencies];
      if (dependent) packages.push(dependent);
      const snapshot = () => Promise.all(packages.map(everythingOf));
      const before = await snapshot();
      const result = await run(expected).catch((error) => error.cause ?? error);
      const after = await snapshot();
      const batches = await db.query(`SELECT * FROM ${T("extension_install_batches")} WHERE root_package = $1`, [root]);
      const downloads = requests.filter((url) => url.endsWith(".tgz"));
      expect(result).toMatchObject({ code });
      if (scenario === "workspace dependency") expect(result.packageName).toBe(dependencies[1]);
      if (scenario === "uploaded dependency") expect(result.message).toContain(`${dependencies[1]} was not installed from the marketplace`);
      expect(after).toEqual(before);
      expect(batches.rows).toEqual([]);
      expect(downloads).toEqual([]);
    });

    it("updates the root after its dependency drops the old root constraint", async () => {
      const { root, dependencies, run } = await prepareBatch("drops edge");
      const closure = await import("@cinatra-ai/extensions/dependency-closure");
      const check = closure.assertUpdateDoesNotBreakDependents;
      let checkedBeforeDownload = false;
      const spy = vi.spyOn(closure, "assertUpdateDoesNotBreakDependents").mockImplementation((...args) => {
        if (args[0] === root && !requests.some((url) => url.endsWith(".tgz"))) checkedBeforeDownload = true;
        return check(...args);
      });
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
      const rows = await Promise.all([root, ...dependencies].map(rowsOf));
      expect(checkedBeforeDownload).toBe(true);
      expect(rows).toMatchObject([
        [{ source: { version: "2.0.0" } }],
        [{ source: { version: "2.0.0" } }],
      ]);
    });

    it("records a workspace dependency update and its cleanup key at the installed row's scope", async () => {
      const { collectActiveBatchMemberKeys, installExtensionWithDependencies, makeDefaultInstallBatchSagaDeps } =
        await import("@/lib/extension-install-batch");
      const { root, dependencies } = await prepareBatch("workspace dependency");
      const dep = dependencies[1]!;
      const deps = await makeDefaultInstallBatchSagaDeps();
      const update = deps.updateMemberPackage;
      deps.updateMemberPackage = async (member, actor, expected) => {
        if (member.packageName === dep) {
          const active = await deps.ledger.listActive();
          const batch = active.find((b) => b.rootPackage === root);
          const recorded = batch?.members.find((m) => m.packageName === dep);
          const keys = await collectActiveBatchMemberKeys();
          expect(recorded).toMatchObject({ rowOwnership: WORKSPACE, preState: { present: true, version: "1.0.0" } });
          expect(keys.has(`${dep}::(global)`)).toBe(true);
          expect(keys.has(`${dep}::${ORG_A}`)).toBe(false);
        }
        return update(member, actor, expected);
      };
      const result = await installExtensionWithDependencies({
        packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
      }, deps);
      expect(result.updated).toContainEqual({ packageName: dep, version: "1.1.0" });
    });

    it("updates a live root and its dependency", async () => {
      const { root, dependencies, run } = await prepareBatch("live");
      await run();
      expect(await rowsOf(root)).toMatchObject([{ source: { version: "2.0.0" } }]);
      expect(await rowsOf(dependencies[0]!)).toMatchObject([{ source: { version: "1.1.0" } }]);
    });
  });

  it.each(KINDS)("%s: plain install requests a newer version over a finalized row", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A);
    await publish(kind, pkg, "2.0.0");

    // Only the connector reactivates. Skill and agent require matching finalized bytes.
    const attempt = registry.install(kind, ref(pkg, "2.0.0"), adminOf(ORG_A));
    if (kind === "skill") await expect(attempt).rejects.toThrow("this install requested 2.0.0");
    else if (kind === "agent") await expect(attempt).rejects.toThrow("found version 1.0.0");
    else await attempt;

    const expected = kind === "connector" ? "2.0.0" : "1.0.0";
    expect(await rowsOf(pkg)).toMatchObject([{ source: { version: expected } }]);
    expect(await servedVersion(kind, pkg, ORG_A)).toBe(expected);
  });

  it.each(KINDS)(
    "%s: a workspace installation updated from another organization keeps its row and owner",
    async (kind) => {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, WORKSPACE);
      const [before] = await rowsOf(pkg);
      const templateBefore = await templateOf(pkg);

      await publish(kind, pkg, "2.0.0");
      await update(kind, pkg, "2.0.0", ORG_B);

      const after = await rowsOf(pkg);
      expect(after.map(anchorOf)).toEqual([anchorOf(before!)]);
      expect(after[0]).toMatchObject({ status: "active", source: { version: "2.0.0" } });
      expect(await servedVersion(kind, pkg, null)).toBe("2.0.0");
      if (kind === "skill") expect((await skillsOf(pkg)).join()).toContain("notes 2.0.0");
      if (kind === "agent") {
        expect(await templateOf(pkg)).toEqual([{ ...templateBefore[0], package_version: "2.0.0" }]);
      }
    },
  );

  it.each(KINDS)("%s: an organization's installation keeps its owner, the other organization's stays as it is", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    // A connector is installed for an organization or the workspace only.
    const owner =
      kind === "connector"
        ? { ownerLevel: "organization", ownerId: ORG_A, organizationId: ORG_A }
        : { ownerLevel: "team", ownerId: "team-x7108", organizationId: ORG_A };
    await install(kind, pkg, ORG_A, owner);
    // An agent's name belongs to one organization, so only the other kinds have
    // a second installation.
    if (kind !== "agent") await install(kind, pkg, ORG_B);
    const [first, second] = await rowsOf(pkg);
    const templateBefore = await templateOf(pkg);

    await publish(kind, pkg, "2.0.0");
    await update(kind, pkg, "2.0.0", ORG_A);

    const [firstAfter, secondAfter] = await rowsOf(pkg);
    expect(anchorOf(firstAfter!)).toEqual(anchorOf(first!));
    expect(firstAfter).toMatchObject({ owner_level: owner.ownerLevel, owner_id: owner.ownerId, source: { version: "2.0.0" } });
    expect(await servedVersion(kind, pkg, ORG_A)).toBe("2.0.0");
    expect(secondAfter).toEqual(second);
    if (kind === "agent") {
      expect(templateBefore[0]).toMatchObject({ owner_level: "team", owner_id: "team-x7108" });
      expect(await templateOf(pkg)).toEqual([{ ...templateBefore[0], package_version: "2.0.0" }]);
    } else {
      expect(second).toMatchObject({ organization_id: ORG_B, source: { version: "1.0.0" } });
    }
  });

  it.each(KINDS)("%s: what people set for the extension is the same before and after", async (kind) => {
    const pkg = nameOf(kind);
    const skillId = `${pkg}:${pkg.split("/")[1]}`;
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    // An access setting, a skill assignment at two scopes (of this skill, or of a
    // skill to this agent) and the consent to upload the skill.
    const resource = { skill: "skill_package", agent: "agent_template", connector: "connector", artifact: "artifact" }[kind];
    await db.query(
      `INSERT INTO ${T("extension_access_policy")} (resource_kind, resource_id, policy) VALUES ($1, $2, $3)`,
      [resource, pkg, JSON.stringify({ visibility: "owner" })],
    );
    const { insertAssignedSkill } = await import("@/lib/agent-assigned-skills-store");
    const [agent, skill] = kind === "skill" ? ["@x7108/any-agent", skillId] : [pkg, "@x7108/any:skill"];
    if (kind === "skill" || kind === "agent") {
      for (const scope of [undefined, { scopeKind: "organization", scopeId: ORG_A }]) {
        await insertAssignedSkill({ agentPackageName: agent, skillId: skill, createdBy: "admin", scope });
      }
    }
    if (kind === "skill") {
      const { buildGrantSkillUploadConsentQuery } = await import("@/lib/skill-lifecycle-store");
      const { packageId } = JSON.parse((await skillsOf(pkg))[0]!) as { packageId: string };
      const grant = buildGrantSkillUploadConsentQuery(SCHEMA, {
        scopeKind: "extension",
        scopeKey: packageId,
        grantedBy: "admin",
        sourceEvent: "admin-grant",
      });
      await db.query(grant.text, grant.values);
      await db.query(
        `UPDATE ${T("skills")} SET payload = payload::jsonb || '{"allowAnthropicUpload":true}'::jsonb WHERE payload::text LIKE $1`,
        [`%${pkg}%`],
      );
    }
    const settings = async () => {
      const all: Record<string, unknown[]> = {};
      for (const table of ["extension_access_policy", "agent_assigned_skills", "extension_host_port_grant", "skill_upload_consent"]) {
        const { rows } = await db.query(`SELECT to_jsonb(t) AS r FROM ${T(table)} t WHERE to_jsonb(t)::text LIKE $1 ORDER BY 1`, [`%${pkg}%`]);
        all[table] = rows.map((x) => (x as { r: unknown }).r);
      }
      all.uploads = (await skillsOf(pkg)).map((p) => (JSON.parse(p) as { allowAnthropicUpload?: boolean }).allowAnthropicUpload);
      return all;
    };
    const before = await settings();
    expect(before.extension_access_policy).toHaveLength(1);
    expect(before.agent_assigned_skills).toHaveLength(kind === "skill" || kind === "agent" ? 2 : 0);
    expect(before.extension_host_port_grant).toHaveLength(1);
    expect(before.skill_upload_consent).toHaveLength(kind === "skill" ? 1 : 0);
    expect(before.uploads).toEqual(kind === "skill" ? [true] : []);

    await publish(kind, pkg, "2.0.0");
    await update(kind, pkg, "2.0.0", ORG_B);

    expect(await rowsOf(pkg)).toMatchObject([{ source: { version: "2.0.0" } }]);
    expect(await settings()).toEqual(before);
  });

  it("agent: an update leaves a project as the owner of the agent", async () => {
    const pkg = nameOf("agent");
    await publish("agent", pkg, "1.0.0");
    await install("agent", pkg, ORG_A);
    // The owner check of the table asks for the project's rows; this case is only
    // about what the update writes.
    await db.query("SET session_replication_role = replica");
    await db.query(
      `UPDATE ${T("agent_templates")} SET owner_level = 'project', owner_id = 'project-x7108' WHERE package_name = $1`,
      [pkg],
    );
    await db.query("SET session_replication_role = DEFAULT");
    await publish("agent", pkg, "2.0.0");
    await update("agent", pkg, "2.0.0", ORG_A);
    expect(await templateOf(pkg)).toMatchObject([
      { org_id: ORG_A, owner_level: "project", owner_id: "project-x7108", package_version: "2.0.0" },
    ]);
  });

  it.each(KINDS)(
    "%s: an update of an archived extension is refused and changes nothing, not even its files",
    async (kind) => {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, WORKSPACE);
      await registry.archive(kind, ref(pkg, "1.0.0"), adminOf(ORG_A));
      published.delete(pkg);
      requests.length = 0;
      const before = await everythingOf(pkg);
      expect(before.rows).toMatchObject([{ status: "archived" }]);
      expect(before.files).toHaveLength(1);

      await expect(update(kind, pkg, "2.0.0", ORG_A)).rejects.toThrow(/is archived\. Activate it first/);
      expect(requests).toEqual([]);

      expect(await everythingOf(pkg)).toEqual(before);
    },
  );

  it.each(KINDS)("%s: an update that cannot read the installed rows is refused before it changes anything", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    await publish(kind, pkg, "2.0.0");
    const before = await everythingOf(pkg);
    reads.before = async () => {
      throw new Error("the rows cannot be read");
    };
    reads.at = 1;
    const error = await update(kind, pkg, "2.0.0", ORG_B).catch((err) => err);
    const after = await everythingOf(pkg);
    expect(error).toMatchObject({ message: "the rows cannot be read" });
    expect(after).toEqual(before);
  });

  it("refuses an organization row behind a workspace installation before fetching", async () => {
    const pkg = nameOf("skill");
    await publish("skill", pkg, "1.0.0");
    await install("skill", pkg, ORG_A, { ownerLevel: "organization", ownerId: ORG_A, organizationId: ORG_A });
    await install("skill", pkg, ORG_A, WORKSPACE);
    const before = await everythingOf(pkg);
    expect(before.rows).toHaveLength(2);
    requests.length = 0;
    await expect(registry.update("skill", ref(pkg, "2.0.0"), adminOf(ORG_A), {
      rowSelector: { ownerLevel: "organization" },
    })).rejects.toThrow(/No addressable|whole workspace|archived/);
    expect(requests).toEqual([]);
    expect(await everythingOf(pkg)).toEqual(before);
  });

  it("checks the installed version before reporting a failed download", async () => {
    const pkg = nameOf("skill");
    await publish("skill", pkg, "1.0.0");
    await install("skill", pkg, ORG_A, WORKSPACE);
    await publish("skill", pkg, "2.0.0");
    const before = await everythingOf(pkg);
    failDownload = true;
    requests.length = 0;
    const { ExpectedInstalledVersionMismatchError } = await import("@cinatra-ai/extensions");
    const error = await registry.update("skill", ref(pkg, "2.0.0"), adminOf(ORG_A), {
      expectedInstalledVersion: "0.9.0",
    }).catch((err) => err);
    const after = await everythingOf(pkg);
    expect(error).toBeInstanceOf(ExpectedInstalledVersionMismatchError);
    expect(requests).toEqual([]);
    expect(after).toEqual(before);
  });

  it("a failed download leaves the installation unchanged", async () => {
    const pkg = nameOf("skill");
    await publish("skill", pkg, "1.0.0");
    await install("skill", pkg, ORG_A, WORKSPACE);
    await publish("skill", pkg, "2.0.0");
    const before = await everythingOf(pkg);
    failDownload = true;
    requests.length = 0;
    await expect(update("skill", pkg, "2.0.0", ORG_A)).rejects.toThrow(/did not finalize/);
    expect(requests.some((url) => url.endsWith("2.0.0.tgz"))).toBe(true);
    expect(await everythingOf(pkg)).toEqual(before);
    expect(await servedVersion("skill", pkg, null)).toBe("1.0.0");
  });

  const orgA = { ownerLevel: "organization", ownerId: ORG_A, organizationId: ORG_A } as const;
  const opts = { actor: { source: "test" }, reason: "update fixture" };

  async function seedRow(packageName: string, owner: typeof WORKSPACE | typeof orgA, kind: "artifact" | "agent",
    variant: "placeholder" | "sibling" | "bundled" | "ordinary" = "ordinary") {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    return installExtensionManifest({
      ...(variant === "bundled" ? { ownerLevel: "platform" as const, ownerId: null, organizationId: null } : owner),
      id: `iext_matrix_${++n}`, packageName, kind, isDefault: variant !== "sibling",
      source: variant === "bundled" ? { type: "bundled", packageName, version: "1.0.0" } : {
        type: "verdaccio", registryUrl, packageName, version: variant === "sibling" ? "3.0.0" : "1.0.0",
        integrity: variant === "placeholder" ? "dispatcher-install" : "sha512-test",
      },
      requiredInProd: false, dependencies: [], manifestHash: null,
    }, opts);
  }

  // state, kinds, what a refusing dependent leaves, what a failed download leaves
  const states = [
    ["finished", ["artifact", "agent"], "same", "same"],
    ["placeholder", ["artifact", "agent"], "same", "removed"],
    ["unfinished", ["artifact", "agent"], "same", "removed"],
    ["archived", ["artifact"], "blocked", "blocked"],
    ["sibling", ["artifact"], "same", "same"],
    ["bundled", ["artifact"], "same", "same"],
    ["other org", ["artifact"], "same", "same"],
    ["locked", ["artifact"], "same", "same"],
  ] as const;
  const cases = states.flatMap(([state, kinds, dependent, download]) =>
    kinds.flatMap((kind) => [
      { state, kind, place: "dependent", outcome: dependent },
      { state, kind, place: "download", outcome: download },
    ]),
  );

  it.each(cases)("$kind $state: a failure at the $place leaves it $outcome", async ({ kind, state, place, outcome }) => {
    const life = await import("@cinatra-ai/extensions/lifecycle-primitive");
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const pkg = nameOf(kind);
    const owner = state === "other org" ? orgA : WORKSPACE;
    if (state === "placeholder" || state === "unfinished") {
      const row = await seedRow(pkg, owner, kind, "placeholder");
      if (state === "unfinished") {
        const { runHostExtensionInstallAndActivate } = await import("@/lib/extension-runtime-activate");
        await publish(kind, pkg, "1.0.0");
        const result = await runHostExtensionInstallAndActivate(pkg, null, "1.0.0", { installedRowId: row.id });
        expect(result.finalized).toBe(true);
        await db.query(`UPDATE ${T("extension_install_ops")} SET phase = 'granted' WHERE package_name = $1`, [pkg]);
      }
    } else {
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, owner);
    }
    const id = (await rowsOf(pkg))[0]!.id;
    if (state === "other org") {
      await install(kind, pkg, ORG_B, { ownerLevel: "organization", ownerId: ORG_B, organizationId: ORG_B });
    }
    if (state === "sibling" || state === "bundled") await seedRow(pkg, owner, kind, state);
    if (state === "archived") await life.transitionExtensionLifecycle(id, "archive", opts);
    if (state === "locked") await life.transitionExtensionLifecycle(id, "lock", opts);
    if (place === "dependent") {
      const consumer = await seedRow(nameOf("artifact"), owner, "artifact");
      await life.recordExtensionDependencies(consumer.id, [{
        packageName: pkg, kind, edgeType: "runtime", requirement: "required",
        versionConstraint: { kind: "semver-range", range: "^1.0.0" },
      }], opts);
    }
    await publish(kind, pkg, "2.0.0");
    const before = await everythingOf(pkg);
    const edges = (await readInstalledExtensionById(id))?.dependencyEdges;
    requests.length = 0;
    failDownload = place === "download";

    const error = await update(kind, pkg, "2.0.0", ORG_A).catch((err) => err);
    const after = await everythingOf(pkg);
    const edgesAfter = (await readInstalledExtensionById(id))?.dependencyEdges;

    expect(error).toBeInstanceOf(Error);
    if (outcome === "removed") {
      expect(error.message).toMatch(/did not finalize/);
      expect(after).toEqual({ ...before, rows: before.rows.filter((row) => row.id !== id) });
      return;
    }
    expect(after).toEqual(before);
    expect(edgesAfter).toEqual(edges);
    if (outcome === "blocked") expect(error.code).toBe("ARCHIVED_UPDATE_TARGET");
    else if (place === "dependent") expect(error.code).toBe("UPDATE_BREAKS_DEPENDENTS");
    if (outcome === "blocked" || place === "dependent") expect(requests).toEqual([]);
    else expect(requests.some((url) => url.endsWith("2.0.0.tgz"))).toBe(true);
  });

  it.each(KINDS)("%s: a new version that is refused leaves the installed one active", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    const before = await everythingOf(pkg);
    await publish(kind, pkg, "2.0.0", { declareKind: kind === "skill" ? "artifact" : "skill" });

    await expect(update(kind, pkg, "2.0.0", ORG_A)).rejects.toThrow();

    expect(await everythingOf(pkg)).toEqual(before);
    expect(before.rows).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
  });

  it("agent: when the new version does not compile, the previous agent is back", async () => {
    const pkg = nameOf("agent");
    await publish("agent", pkg, "1.0.0");
    await install("agent", pkg, ORG_A, WORKSPACE);
    const template = await templateOf(pkg);
    await publish("agent", pkg, "2.0.0", { brokenFlow: true });
    // The way back installs the previous version again: that adds to the journal, sets the
    // time of the row and leaves the downloaded files of the new version in the store.
    const kept = ({ files: _files, ops: _ops, rows, ...rest }: Awaited<ReturnType<typeof everythingOf>>) => ({
      ...rest,
      rows: rows.map(({ updated_at: _at, ...row }) => row),
    });
    const before = await everythingOf(pkg);
    requests.length = 0;

    const error = await update("agent", pkg, "2.0.0", ORG_A).catch((err) => err);

    expect(error.message).toMatch(/failed to compile cinatra\/oas\.json for .*@2\.0\.0/);
    expect(requests.some((url) => url.endsWith("2.0.0.tgz"))).toBe(true);
    const after = await everythingOf(pkg);
    expect(kept(after)).toEqual(kept(before));
    expect(after.files).toEqual(expect.arrayContaining(before.files));
    expect(before.rows).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
    expect(await templateOf(pkg)).toEqual(template);
  });

  /** Registers once (the check before the commit), then throws. */
  const startsOnlyInTheCheck = (pkg: string, version: string) =>
    `let calls = 0;\nexport function register() {\n  if (++calls > 1) throw new Error("cannot start");\n` +
    `  (globalThis.__x7108 ??= []).push("${pkg}@${version}");\n}\n`;

  it(
    "connector: a new version that does not start gives way to the previous one, with its files",
    async () => {
      const pkg = nameOf("connector");
      await publish("connector", pkg, "1.0.0");
      await install("connector", pkg, ORG_A, WORKSPACE);
      const [before] = await rowsOf(pkg);
      const [oldDir] = digestDirs(pkg);
      await publish("connector", pkg, "2.0.0", { register: startsOnlyInTheCheck(pkg, "2.0.0") });

      await expect(update("connector", pkg, "2.0.0", ORG_B)).rejects.toThrow(/cannot start|register-threw|did NOT take/);

      const after = await rowsOf(pkg);
      expect(after.map(anchorOf)).toEqual([anchorOf(before!)]);
      expect(after).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
      expect(existsSync(path.join(oldDir!, "register.mjs"))).toBe(true);
      // The code that runs is the previous version's, started again after the failure.
      expect(loads().at(-1)).toBe(`${pkg}@1.0.0`);
      expect(loads()).toContain(`${pkg}@2.0.0`);
      expect(await servedVersion("connector", pkg, null)).toBe("1.0.0");
      expect(await answersWith(pkg)).toBe("1.0.0");
    },
  );

  describe("beside a bundled row of the same package", () => {
    const needs = (packageName: string, requirement: "required" | "optional", range = "^1.0.0", kind: Kind = "artifact") => ({
      packageName,
      kind,
      edgeType: "runtime" as const,
      requirement,
      versionConstraint: { kind: "semver-range" as const, range },
    });
    async function declaredBy(rowId: string) {
      const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
      return (await readInstalledExtensionById(rowId))!.dependencies.map((d) => d.packageName);
    }
    /** A row of the image, at the platform level. */
    async function bundledRow(kind: Kind, packageName: string, dependencies: ReturnType<typeof needs>[], first = false, version = "1.0.0") {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      // Before or after every installed row in id order.
      const id = `${first ? "0" : ""}iext_bundled_${++n}`;
      await installExtensionManifest(
        {
          id,
          packageName,
          ownerLevel: "platform",
          ownerId: null,
          organizationId: null,
          kind,
          source: { type: "bundled", packageName, version },
          requiredInProd: false,
          dependencies,
          manifestHash: null,
        },
        { actor: { source: "test" }, reason: "bundled" },
      );
      return id;
    }
    async function edgesOfRow(id: string): Promise<string[]> {
      const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
      return (await readInstalledExtensionById(id))!.dependencies.map((d) => d.packageName);
    }
    it("replacing an uploaded agent changes only that installation's dependency edges", async () => {
      const pkg = nameOf("agent");
      await upload("agent", pkg, "1.0.0", [needs("@x7108/needed-by-one", "optional")]);
      const [installed] = await rowsOf(pkg);
      expect(await edgesOfRow(installed!.id)).toEqual(["@x7108/needed-by-one"]);
      const bundled = await bundledRow("agent", pkg, [needs("@x7108/needed-by-the-image", "optional")]);
      const before = (await rowsOf(pkg)).find((r) => r.id === bundled);

      await upload("agent", pkg, "2.0.0", [needs("@x7108/needed-by-two", "optional")], installed!.id);

      expect(await edgesOfRow(installed!.id)).toEqual(["@x7108/needed-by-two"]);
      expect((await rowsOf(pkg)).find((r) => r.id === bundled)).toEqual(before);
      expect(await edgesOfRow(bundled)).toEqual(["@x7108/needed-by-the-image"]);
    });

    async function twoRows(kind: Kind) {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0", { dependencies: [needs("@x7108/needed-by-one", "optional")] });
      await install(kind, pkg, ORG_A, WORKSPACE);
      const bundled = await bundledRow(kind, pkg, [needs("@x7108/needed-by-the-image", "optional")]);
      const installed = (await rowsOf(pkg)).find((r) => r.id !== bundled)!.id;
      await publish(kind, pkg, "2.0.0", { dependencies: [needs("@x7108/needed-by-two", "optional")] });
      return { pkg, bundled, installed };
    }

    /** An administrator of one organization, with no standing over the whole system. */
    const orgAdminOf = (orgId: string) =>
      ({ actorType: "human", source: "ui", userId: `org-admin-${orgId}`, orgId, orgRole: "org_admin" }) as Actor;

    it.each(KINDS.flatMap((kind) => (["before", "after", "later"] as const).map((order) => [kind, order] as const)))(
      "%s: a dependent holds the installation, not its bundled copy (%s)",
      async (kind, order) => {
        const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
        const dep = nameOf(kind);
        await publish(kind, dep, "1.0.0");
        await publish(kind, dep, "2.0.0");
        const needed = [needs(dep, "required", "^1.0.0", kind)];
        let bundled: string;
        let dependent: string;
        if (order === "later") {
          // The dependency was saved while the bundled copy was the only one.
          bundled = await bundledRow(kind, dep, []);
          dependent = await bundledRow("connector", nameOf("connector"), needed);
          await install(kind, dep, ORG_A, WORKSPACE);
        } else {
          await install(kind, dep, ORG_A, WORKSPACE);
          bundled = await bundledRow(kind, dep, [], order === "before");
          dependent = await bundledRow("connector", nameOf("connector"), needed);
          const installed = (await rowsOf(dep)).find((r) => r.id !== bundled)!.id;
          const [edge] = (await readInstalledExtensionById(dependent))!.dependencyEdges!;
          expect(edge!.resolvedInstallId).toBe(installed);
        }
        const before = await everythingOf(dep);

        await expect(update(kind, dep, "2.0.0", ORG_A)).rejects.toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS" });

        expect(await everythingOf(dep)).toEqual(before);
      },
    );

    it.each(KINDS)("%s: refuses a bundled target before updating its dependency", async (kind) => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const root = nameOf(kind);
      const dep = nameOf("artifact");
      await publish("artifact", dep, "1.0.0");
      await install("artifact", dep, ORG_A, WORKSPACE);
      await publish("artifact", dep, "1.1.0");
      await bundledRow(kind, root, []);
      await publish(kind, root, "2.0.0", { dependencies: [needs(dep, "required", "^1.1.0")] });
      const before = await Promise.all([everythingOf(root), everythingOf(dep)]);
      requests.length = 0;
      const result = await installExtensionWithDependencies({
        packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
      }).catch((error) => error.cause ?? error);
      expect(result).toMatchObject({
        code: "BUNDLED_UPDATE_TARGET",
        message: `${root} comes with Cinatra and is updated together with it.`,
      });
      expect(await Promise.all([everythingOf(root), everythingOf(dep)])).toEqual(before);
      const batches = await db.query(`SELECT * FROM ${T("extension_install_batches")} WHERE root_package = $1`, [root]);
      expect(batches.rows).toEqual([]);
      expect(requests.filter((url) => url.endsWith(".tgz"))).toEqual([]);
    });

    it.each(KINDS.flatMap((kind) => [[kind, "install"], [kind, "update"]] as const))(
      "%s: an %s installs a dependency that is only bundled and leaves the bundled copy",
      async (kind, rootAction) => {
        const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
        const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
        const root = nameOf(kind);
        const dep = nameOf(kind);
        // Each version declares other dependencies.
        const [ofImage, ofRelease] = [nameOf("artifact"), nameOf("artifact")];
        const bundled = await bundledRow(kind, dep, [needs(ofImage, "optional")]);
        const [before] = await rowsOf(dep);
        await publish(kind, dep, "1.1.0", { dependencies: [needs(ofRelease, "optional")] });
        await publish(kind, root, "1.0.0");
        if (rootAction === "update") await install(kind, root, ORG_A, WORKSPACE);
        // An agent that an extension of the workspace needs belongs to the organization of the person.
        const organizationId = rootAction === "install" || kind === "agent" ? ORG_A : null;
        if (kind === "connector") {
          await approvePorts(dep, organizationId);
          await approvePorts(root, organizationId);
        }
        await publish(kind, root, "2.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });
        const all = await Promise.all([everythingOf(root), everythingOf(dep)]);
        requests.length = 0;

        const change = installExtensionWithDependencies({
          packageName: root, version: "2.0.0", rootAction,
          // The install page names no platform role.
          actor: rootAction === "install" ? orgAdminOf(ORG_A) : adminOf(ORG_A),
        });
        if (organizationId === null || rootAction === "install") await change;
        else {
          // The workspace is never bound to it and would keep the bundled copy, which is too old.
          await expect(change).rejects.toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });
          expect(await Promise.all([everythingOf(root), everythingOf(dep)])).toEqual(all);
          expect(requests.filter((url) => url.endsWith(".tgz"))).toEqual([]);
          return;
        }

        const after = await rowsOf(dep);
        expect(after).toHaveLength(2);
        expect(after.find((r) => r.id === bundled)).toEqual(before);
        const installed = after.find((r) => r.id !== bundled)!;
        expect(await declaredBy(bundled)).toEqual([ofImage]);
        expect(await declaredBy(installed.id)).toEqual([ofRelease]);
        expect(installed).toMatchObject({ status: "active", source: { version: "1.1.0" }, organization_id: organizationId });
        const [rootRow] = await rowsOf(root);
        expect(rootRow).toMatchObject({ status: "active", source: { version: "2.0.0" } });
        const [saved] = (await readInstalledExtensionById(rootRow!.id))!.dependencyEdges!;
        expect(saved).toMatchObject({ resolvedInstallId: installed.id });
      },
    );

    const PLATFORM = { ownerLevel: "platform", ownerId: null, organizationId: null };

    // A connector has no installation of the platform other than its bundled copy.
    const KINDS_OF_PLATFORM = ["skill", "agent", "artifact"] as const;

    it.each(KINDS_OF_PLATFORM.flatMap((kind) => (["registry", "source tree"] as const).map((from) => ({ kind, from }))))(
      "$kind: a person who cannot change the platform's installation from the $from gets the newer version for the organization",
      async ({ kind, from }) => {
        const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
        const [root, dep] = [nameOf(kind), nameOf(kind)];
        await publish(kind, dep, "1.0.0");
        if (from === "registry") await install(kind, dep, ORG_A, PLATFORM);
        else {
          const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
          await installExtensionManifest(
            {
              id: `iext_tree_${++n}`, packageName: dep, ...PLATFORM, ownerLevel: "platform", kind, version: "1.0.0",
              source: { type: "local", path: "extensions/x", resolvedCommitOrTreeHash: "in-tree@1.0.0" },
              requiredInProd: false, dependencies: [], manifestHash: null,
            },
            { actor: { source: "test" }, reason: "source tree" },
          );
        }
        const [before] = await rowsOf(dep);
        await publish(kind, dep, "1.1.0");
        await publish(kind, root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });

        await installExtensionWithDependencies({ packageName: root, version: "1.0.0", actor: orgAdminOf(ORG_A) });

        const after = await rowsOf(dep);
        expect(after).toHaveLength(2);
        expect(after.find((r) => r.id === before!.id)).toEqual(before);
        expect(after.find((r) => r.id !== before!.id)).toMatchObject({ status: "active", source: { version: "1.1.0" }, organization_id: ORG_A });
        expect(await rowsOf(root)).toMatchObject([{ status: "active", organization_id: ORG_A }]);
      },
    );

    // An agent has one owner: the platform's agent and an organization's own do not exist side by side.
    it.each(["skill", "artifact"] as const)(
      "%s: an install activates the organization's archived installation at the newer version, an update refuses it", async (kind) => {
        const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
        const [root, dep] = [nameOf(kind), nameOf(kind)];
        await publish(kind, dep, "1.0.0");
        await install(kind, dep, ORG_A);
        const [own] = await rowsOf(dep);
        await registry.archive(kind, ref(dep, "1.0.0"), adminOf(ORG_A));
        await install(kind, dep, ORG_B, PLATFORM);
        const before = await rowsOf(dep);
        expect(before).toHaveLength(2);
        await publish(kind, dep, "1.1.0");
        await publish(kind, root, "0.9.0");
        await publish(kind, root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });
        const run = (version: string, rootAction: "install" | "update") =>
          installExtensionWithDependencies({ packageName: root, version, rootAction, actor: orgAdminOf(ORG_A) });

        await run("0.9.0", "install");
        expect(await run("1.0.0", "update").catch((error) => error.cause ?? error)).toMatchObject({
          code: "UPDATE_NEEDS_ARCHIVED_INSTALL",
          message: `The update needs ${dep}, which is archived. Activate it first, then update.`,
        });
        expect(await rowsOf(dep)).toEqual(before);

        await registry.archive(kind, ref(root, "0.9.0"), adminOf(ORG_A));
        await run("1.0.0", "install");
        const after = await rowsOf(dep);
        expect(after.find((r) => r.id === own!.id)).toMatchObject({ status: "active", source: { version: "1.1.0" } });
        expect(after.filter((r) => r.id !== own!.id)).toEqual(before.filter((r) => r.id !== own!.id));
      },
    );

    it("the version installed for the organization needs an access target like any other installation", async () => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const [root, dep] = [nameOf("skill"), nameOf("artifact")];
      await publish("artifact", dep, "1.0.0");
      await install("artifact", dep, ORG_A, PLATFORM);
      const before = await rowsOf(dep);
      await publish("artifact", dep, "1.1.0");
      await publish("skill", root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0")] });
      const refused = await installExtensionWithDependencies({
        packageName: root, version: "1.0.0", actor: orgAdminOf(ORG_A), accessTargets: "require",
      }).catch((error) => error.cause ?? error);
      expect(refused.message).toContain(`${dep} (artifact)`);
      expect(await rowsOf(dep)).toEqual(before);
      expect(await rowsOf(root)).toEqual([]);
    });

    it.each(KINDS_OF_PLATFORM)("%s: a platform administrator's install updates the platform's own installation of a dependency", async (kind) => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const [root, dep] = [nameOf(kind), nameOf(kind)];
      await publish(kind, dep, "1.0.0");
      await install(kind, dep, ORG_A, PLATFORM);
      const [before] = await rowsOf(dep);
      await publish(kind, dep, "1.1.0");
      await publish(kind, root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });

      await installExtensionWithDependencies({ packageName: root, version: "1.0.0", actor: adminOf(ORG_A) });

      expect(await rowsOf(dep)).toMatchObject([{ id: before!.id, status: "active", source: { version: "1.1.0" }, organization_id: null }]);
    });

    it.each(KINDS)("%s: an extension of the platform that needs another version than the bundled copy is refused before anything changes", async (kind) => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const [root, dep] = [nameOf(kind), nameOf(kind)];
      await bundledRow(kind, dep, []);
      await publish(kind, dep, "1.1.0");
      await publish(kind, root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });
      const before = await everythingOf(dep);
      const refused = await installExtensionWithDependencies({
        packageName: root, version: "1.0.0", actor: { ...adminOf(ORG_A), orgId: undefined },
      }).catch((error) => error.cause ?? error);
      expect(refused).toMatchObject({
        code: "BUNDLED_UPDATE_TARGET",
        message: `${dep} comes with Cinatra and is updated together with it.`,
      });
      expect(await everythingOf(dep)).toEqual(before);
      expect(await rowsOf(root)).toEqual([]);
    });

    it.each(KINDS)("%s: an install for one organization outside a batch leaves the dependencies of the others", async (kind) => {
      const pkg = nameOf(kind);
      const [ofImage, ofB, ofA] = [nameOf("artifact"), nameOf("artifact"), nameOf("artifact")];
      const bundled = await bundledRow(kind, pkg, [needs(ofImage, "optional")]);
      await publish(kind, pkg, "1.0.0", { dependencies: [needs(ofB, "optional")] });
      await install(kind, pkg, ORG_B);
      const others = await rowsOf(pkg);
      const b = others.find((r) => r.id !== bundled)!.id;
      await publish(kind, pkg, "1.1.0", { dependencies: [needs(ofA, "optional")] });

      // Only an agent has one owner for all organizations.
      const refused = await install(kind, pkg, ORG_A, undefined, "1.1.0").catch((error: Error) => error);

      const after = await rowsOf(pkg);
      expect(after.filter((r) => r.id === bundled || r.id === b)).toEqual(others);
      expect(await declaredBy(bundled)).toEqual([ofImage]);
      expect(await declaredBy(b)).toEqual([ofB]);
      if (kind === "agent") {
        expect(refused).toMatchObject({
          code: "AGENT_TEMPLATE_IDENTITY_CONFLICT",
          message: expect.stringContaining(`'${pkg}' is already claimed by another organization on this instance.`),
        });
        return;
      }
      expect(refused).toBeUndefined();
      expect(await declaredBy(after.find((r) => r.organization_id === ORG_A)!.id)).toEqual([ofA]);
    });

    it("the Update button of the registry page writes the dependencies of the workspace's installation", async () => {
      const { installAgentPackageWithDependencies } = await import("@cinatra-ai/agents");
      const { pkg, bundled, installed } = await twoRows("agent");
      // The page names no row, only the organization of the person and the owner of the template.
      await installAgentPackageWithDependencies(
        { packageName: pkg, packageVersion: "2.0.0", orgId: ORG_A, status: "published", ownerLevel: "workspace", ownerId: "__platform__" },
        { registryUrl, packageScope: SCOPE, token: "read-token", uiUrl: registryUrl },
      );
      expect(await templateOf(pkg)).toMatchObject([{ package_version: "2.0.0" }]);
      expect(await declaredBy(installed)).toEqual(["@x7108/needed-by-two"]);
      expect(await declaredBy(bundled)).toEqual(["@x7108/needed-by-the-image"]);
    });

    it.each(["skill", "connector", "artifact"] as const)(
      "%s: an install for the workspace takes no organization's own installation of a bundled dependency", async (kind) => {
        const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
        const root = nameOf(kind);
        const dep = nameOf(kind);
        await publish(kind, dep, "1.0.0");
        await install(kind, dep, ORG_B);
        await bundledRow(kind, dep, []);
        await publish(kind, dep, "1.1.0");
        await publish(kind, root, "1.0.0", { dependencies: [needs(dep, "required", "^1.1.0", kind)] });
        // The bundled copy would do for this one, but the plan takes the version of the registry.
        await publish(kind, root, "1.0.1", { dependencies: [needs(dep, "required", "^1.0.0", kind)] });
        // The registry has the version of the bundled copy, and nothing newer in this range.
        await publish(kind, root, "1.0.2", { dependencies: [needs(dep, "required", "~1.0.0", kind)] });
        if (kind === "connector") await approvePorts(root, null);
        const run = (version: string) => installExtensionWithDependencies({
          packageName: root, version, actor: orgAdminOf(ORG_A), rowOwnership: WORKSPACE,
        });
        const before = await everythingOf(dep);

        for (const version of ["1.0.0", "1.0.1"]) {
          expect(await run(version).catch((error) => error.cause ?? error)).toMatchObject({
            code: "UPDATE_ARCHIVES_ORGANIZATION_INSTALL",
            message:
              `The installation needs ${dep} for the whole workspace, but single organizations have their own ` +
              `installation of it. Install ${dep} for the workspace first, then try again.`,
          });
          expect(await rowsOf(root)).toEqual([]);
          expect(await everythingOf(dep)).toEqual(before);
        }

        await run("1.0.2");
        expect(await rowsOf(root)).toMatchObject([{ status: "active", organization_id: null }]);
        // Installing any skill also completes the derived fields of the skill catalog.
        expect(await everythingOf(dep)).toEqual({ ...before, skills: expect.any(Array) });
      },
    );

    it.each(KINDS.flatMap((kind) => [[kind, "before"], [kind, "after"]] as const))(
      "%s: a batch updates a dependency installed beside its bundled copy, sorted %s it",
      async (kind, order) => {
        const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
        const root = nameOf(kind);
        const dep = nameOf(kind);
        await publish(kind, dep, "1.0.0");
        await install(kind, dep, ORG_A, WORKSPACE);
        const bundled = await bundledRow(kind, dep, [], order === "after");
        const before = await rowsOf(dep);
        const installed = before.find((r) => r.id !== bundled)!.id;
        await publish(kind, root, "1.0.0");
        await install(kind, root, ORG_A, WORKSPACE);
        await publish(kind, dep, "2.0.0");
        await publish(kind, root, "2.0.0", { dependencies: [needs(dep, "required", "^2.0.0", kind)] });

        await installExtensionWithDependencies({
          packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
        });

        const after = await rowsOf(dep);
        expect(after).toHaveLength(2);
        expect(after.find((r) => r.id === installed)).toMatchObject({ source: { version: "2.0.0" } });
        expect(after.find((r) => r.id === bundled)).toEqual(before.find((r) => r.id === bundled));
        expect(await rowsOf(root)).toMatchObject([{ source: { version: "2.0.0" } }]);
      },
    );

    it.each(KINDS)("%s: an update whose installation does not resolve is refused and leaves no new row", async (kind) => {
      const pkg = nameOf(kind);
      // Part of the image: an administrator of one organization does not address
      // that row, and gets no copy of the package either.
      await bundledRow(kind, pkg, []);
      await publish(kind, pkg, "2.0.0");
      const before = await everythingOf(pkg);
      expect(before.rows).toHaveLength(1);
      await expect(registry.update(kind, ref(pkg, "2.0.0"), orgAdminOf(ORG_B))).rejects.toThrow(/No addressable/);
      expect(await everythingOf(pkg)).toEqual(before);

      const nowhere = nameOf(kind);
      await publish(kind, nowhere, "1.0.0");
      await expect(update(kind, nowhere, "1.0.0", ORG_A)).rejects.toThrow(`No addressable installed_extension row for "${nowhere}"`);
      for (const part of Object.values(await everythingOf(nowhere))) expect(part).toEqual([]);
    });

    it.each(KINDS)("%s: an update of the workspace installation leaves the bundled row, its dependencies alone", async (kind) => {
      const { pkg, bundled, installed } = await twoRows(kind);
      const before = (await rowsOf(pkg)).find((r) => r.id === bundled);

      await update(kind, pkg, "2.0.0", ORG_B);

      const after = await rowsOf(pkg);
      expect(after.find((r) => r.id === installed)).toMatchObject({ source: { version: "2.0.0" } });
      expect(after.find((r) => r.id === bundled)).toEqual(before);
      expect(await edgesOfRow(installed)).toEqual(["@x7108/needed-by-two"]);
      expect(await edgesOfRow(bundled)).toEqual(["@x7108/needed-by-the-image"]);
    });

    // Whichever connector this image ships: only for one on that list is there a
    // declaration of the image to be written. Its own version and the next one stay inside
    // the range a required connector is pinned to. A pinned one runs only the image's own
    // copy, so an image that ships no other connector has no such pair of rows.
    async function shippedConnector() {
      const { STATIC_EXTENSION_RECORDS, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
      // (One without a fixed access scope: the made-up package declares an open one.)
      const shipped = STATIC_EXTENSION_RECORDS.find(
        (r) =>
          r.kind === "connector" &&
          (STATIC_EXTENSION_MANIFEST as Record<string, { resolution?: string }>)[r.packageName]?.resolution !== "required" &&
          !JSON.stringify(r.accessConfig ?? {}).includes('"only"'),
      );
      const now = shipped?.version ?? "";
      return shipped && { pkg: shipped.packageName, now, next: now.replace(/\d+$/, (patch) => String(Number(patch) + 1)) };
    }
    /** Every case below begins without the shipped connector. */
    async function forget(pkg: string) {
      const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      for (const row of await rowsOf(pkg)) {
        await transitionExtensionLifecycle(row.id, "force_delete", { actor: { source: "test" }, reason: "next case" });
      }
      await db.query(`DELETE FROM ${T("extension_install_ops")} WHERE package_name = $1`, [pkg]);
    }
    it.for(["update", "restore", "install for one organization", "dependency of an update"])(
      "connector: the bundled row of a connector this image ships keeps what it declares (%s)",
      async (road, ctx) => {
        const shipped = await shippedConnector();
        if (!shipped) return ctx.skip();
        const { pkg, now, next } = shipped;
        await forget(pkg);
        for (const version of [now, next]) await publish("connector", pkg, version);
        const installedBefore = road === "update" || road === "restore";
        if (installedBefore) await install("connector", pkg, ORG_A, WORKSPACE, now);
        if (road === "restore") await registry.archive("connector", ref(pkg, now), adminOf(ORG_A));
        const bundled = await bundledRow("connector", pkg, [], false, now);
        const { recordExtensionConnectorConnectionDeclaration } = await import(
          "@cinatra-ai/extensions/lifecycle-primitive"
        );
        await recordExtensionConnectorConnectionDeclaration(
          bundled,
          { mcpPrimitivePrefixes: ["earlier_"] },
          { actor: { source: "test" }, reason: "an earlier image" },
        );
        const before = (await rowsOf(pkg)).find((r) => r.id === bundled);

        if (road === "update") await update("connector", pkg, next, ORG_B);
        else if (road === "restore") {
          await registry.restore("connector", ref(pkg, now), adminOf(ORG_A), { rowSelector: { ownerLevel: "workspace" } });
        } else if (road === "install for one organization") await install("connector", pkg, ORG_A, undefined, next);
        else {
          const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
          const root = nameOf("artifact");
          await publish("artifact", root, "1.0.0");
          await install("artifact", root, ORG_A, WORKSPACE);
          await publish("artifact", root, "2.0.0", { dependencies: [needs(pkg, "required", next, "connector")] });
          await approvePorts(pkg, null);
          await installExtensionWithDependencies({
            packageName: root, version: "2.0.0", rootAction: "update", actor: adminOf(ORG_A),
          });
          expect(await rowsOf(root)).toMatchObject([{ source: { version: "2.0.0" } }]);
        }

        const after = await rowsOf(pkg);
        expect(after).toHaveLength(2);
        expect(after.find((r) => r.id === bundled)).toEqual(before);
        expect(after.find((r) => r.id !== bundled)).toMatchObject({
          status: "active", source: { version: road === "restore" ? now : next },
        });
      },
    );

    it.each(["active", "archived"])("connector: an install without an organization loads the workspace installation, not the bundled row beside it (%s)", async (status) => {
      const { pkg, bundled, installed } = await twoRows("connector");
      await approvePorts(pkg, null);
      if (status === "archived") {
        const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
        await transitionExtensionLifecycle(bundled, "archive", { actor: { source: "test" }, reason: "archived before" });
      }
      const before = (await rowsOf(pkg)).find((r) => r.id === bundled);
      // What the first installation loaded.
      const firstLoads = loads().splice(0);

      await registry.install("connector", ref(pkg, "1.0.0"), { ...adminOf(ORG_A), orgId: null } as never);

      const after = await rowsOf(pkg);
      expect(loads()).toEqual(firstLoads);
      expect(new Set(firstLoads)).toEqual(new Set([`${pkg}@1.0.0`]));
      // As before, an install activates the archived row at its place.
      expect(after.find((r) => r.id === bundled)).toEqual({ ...before, status: "active", updated_at: expect.anything() });
      expect(after.find((r) => r.id === installed)).toMatchObject({ status: "active", source: { version: "1.0.0" } });
    });

    it("connector: restoring the bundled row itself writes what this image declares", async (ctx) => {
      const shipped = await shippedConnector();
      if (!shipped) return ctx.skip();
      const { pkg, now } = shipped;
      await forget(pkg);
      const bundled = await bundledRow("connector", pkg, [], false, now);
      const { recordExtensionConnectorConnectionDeclaration, transitionExtensionLifecycle } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionConnectorConnectionDeclaration(
        bundled,
        { mcpPrimitivePrefixes: ["earlier_"] },
        { actor: { source: "test" }, reason: "an earlier image" },
      );
      await transitionExtensionLifecycle(bundled, "archive", { actor: { source: "test" }, reason: "archived before" });

      await expect(registry.restore("connector", ref(pkg, now), adminOf(ORG_A))).rejects.toThrow(
        "the package will load on the next boot",
      );

      const [row] = await rowsOf(pkg);
      expect(row).toMatchObject({ id: bundled, status: "active" });
      expect(JSON.stringify(row)).not.toContain("earlier_");
    });

    it.each(
      (["install", "update"] as const).flatMap((action) => [[action, "nowhere"], [action, "in the organization"]] as const),
    )("%s: an extension of the workspace that needs an agent installed %s is refused before anything changes", async (rootAction, where) => {
      const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
      const root = nameOf("artifact");
      const agent = nameOf("agent");
      await publish("agent", agent, "1.0.0");
      if (where !== "nowhere") await install("agent", agent, ORG_A);
      await publish("artifact", root, "1.0.0");
      if (rootAction === "update") await install("artifact", root, ORG_A, WORKSPACE);
      await publish("artifact", root, "2.0.0", { dependencies: [needs(agent, "required", "^1.0.0", "agent")] });
      const before = await Promise.all([everythingOf(root), everythingOf(agent)]);
      requests.length = 0;

      const change = installExtensionWithDependencies({
        packageName: root, version: "2.0.0", rootAction, actor: adminOf(ORG_A),
        ...(rootAction === "install" ? { rowOwnership: WORKSPACE } : {}),
      });

      await expect(change).rejects.toMatchObject({
        code: "REQUIRED_MISSING",
        message:
          `Cannot install ${root} — it requires ${agent} (missing), which dependency auto-install did not put in place ` +
          "(only required runtime/install-time edges auto-install; the plan may also have drifted mid-install). " +
          `Install ${agent} first, then retry.`,
      });
      expect(await Promise.all([everythingOf(root), everythingOf(agent)])).toEqual(before);
      expect(requests.filter((url) => url.endsWith(".tgz"))).toEqual([]);
    });

    it.each(KINDS)("%s: an update that names the bundled row is refused and never writes the workspace installation", async (kind) => {
      const { pkg, installed } = await twoRows(kind);
      const before = await everythingOf(pkg);
      await expect(
        registry.update(kind, ref(pkg, "2.0.0"), adminOf(ORG_B), { rowSelector: { ownerLevel: "platform" } }),
      ).rejects.toThrow(/is installed for the whole workspace, and that installation is the one in use/);
      expect(await everythingOf(pkg)).toEqual(before);
      expect(await edgesOfRow(installed)).toEqual(["@x7108/needed-by-one"]);
    });
  });

  it("a workspace installation's dependents are asked, whichever organization the update comes from", async () => {
    const pkg = nameOf("artifact");
    const dependent = nameOf("artifact");
    await publish("artifact", pkg, "1.0.0");
    await install("artifact", pkg, ORG_A, WORKSPACE);
    await publish("artifact", dependent, "1.0.0", {
      dependencies: [
        {
          packageName: pkg,
          kind: "artifact",
          edgeType: "runtime",
          requirement: "required",
          versionConstraint: { kind: "semver-range", range: "^1.0.0" },
        },
      ],
    });
    await install("artifact", dependent, ORG_A, WORKSPACE);
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const [target] = await rowsOf(pkg);
    const [consumer] = await rowsOf(dependent);
    const stored = await readInstalledExtensionById(consumer!.id);
    await publish("artifact", pkg, "2.0.0");
    const before = await everythingOf(pkg);

    const error = await update("artifact", pkg, "2.0.0", ORG_B).catch((err) => err);
    const after = await everythingOf(pkg);
    expect(stored?.dependencyEdges).toMatchObject([{ resolvedInstallId: target!.id }]);
    expect(error).toMatchObject({ code: "UPDATE_BREAKS_DEPENDENTS" });
    expect(after).toEqual(before);
  });

  it.each(KINDS)("%s: an update to the installed version replaces changed and missing files", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    const [row] = await rowsOf(pkg);
    const [dir] = digestDirs(pkg);
    const original = await readFile(path.join(dir!, "package.json"), "utf8");
    const whole = folderDigest(dir!, true);
    await writeFile(path.join(dir!, "package.json"), original.replace("Apache-2.0", "changed"));

    await update(kind, pkg, "1.0.0", ORG_B);

    expect(await readFile(path.join(dir!, "package.json"), "utf8")).toBe(original);
    expect(folderDigest(dir!, true)).toBe(whole);
    expect((await rowsOf(pkg)).map(anchorOf)).toEqual([anchorOf(row!)]);

    await rm(dir!, { recursive: true });
    await update(kind, pkg, "1.0.0", ORG_B);
    expect(folderDigest(dir!, true)).toBe(whole);
  });
});
