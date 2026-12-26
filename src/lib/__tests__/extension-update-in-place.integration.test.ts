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
/** Runs on either side of a held write. */
const writes = vi.hoisted(() => ({
  before: async (): Promise<void> => undefined,
  after: async (): Promise<void> => undefined,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>();
  return {
    ...real,
    readInstalledExtensionsByPackageName: async (packageName: string) => {
      if (reads.at > 0 && --reads.at === 0) await reads.before();
      return real.readInstalledExtensionsByPackageName(packageName);
    },
    withInstalledRowHeld: async (...args: Parameters<typeof real.withInstalledRowHeld>) => {
      await writes.before();
      const result = await real.withInstalledRowHeld(...args);
      await writes.after();
      return result;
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
/** Runs before the registry hands out the next package file. */
let beforeDownload: (() => Promise<void>) | null = null;

function serveRegistry(): Promise<void> {
  server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://registry").pathname.slice(1));
    const [name, file] = pathname.split("/-/");
    const versions = published.get(name!);
    if (!versions) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"error":"not found"}');
    }
    if (file) {
      const hit = [...versions].find(([v]) => file.endsWith(`-${v}.tgz`));
      if (!hit) return res.writeHead(404).end();
      const first = beforeDownload;
      beforeDownload = null;
      return void (first?.() ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(hit[1].tarball);
      });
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
  over: { claim?: string; register?: string; brokenFlow?: boolean; declareKind?: Kind; dependencies?: unknown[] } = {},
): Promise<void> {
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
        ...(over.claim && { objectTypes: [{ type: over.claim, claim: "dedicated", schema: { type: "object" } }] }),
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
  // A second checkout during a hold must fail instead of hanging the suite.
  pool = new Pool({ connectionString: DB_URL, max: 1, connectionTimeoutMillis: 10_000 });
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
  writes.before = async () => undefined;
  writes.after = async () => undefined;
  beforeDownload = null;
});

async function install(
  kind: Kind,
  pkg: string,
  orgId: string,
  rowOwnership?: { ownerLevel: string; ownerId: string | null; organizationId: string | null },
  version = "1.0.0",
) {
  if (kind === "connector") {
    // An administrator has approved the ports the connector asks for.
    const { recordRequestedGrant, approveGrant } = await import("@/lib/extension-host-port-grants");
    const scope = {
      packageName: pkg,
      orgId: rowOwnership ? rowOwnership.organizationId : orgId,
      requestedPorts: CONNECTOR_PORTS,
    };
    await recordRequestedGrant(scope);
    await approveGrant({ ...scope, approvedPorts: CONNECTOR_PORTS, approvedBy: "admin" });
  }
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

/** What another process does meanwhile: removes the installation, installs the package again. */
async function installedAgainMeanwhile(kind: Kind, packageName: string): Promise<string> {
  const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
  const [row] = await rowsOf(packageName);
  await lifecycle.deleteScopedCanonicalRow(row!.id);
  const { revokeDelegatedChatAdmissionsForPackage } = await import("@/lib/delegated-chat-admission-store");
  expect(await revokeDelegatedChatAdmissionsForPackage(packageName)).toBe(true);
  const id = `iext_again_${++n}`;
  await lifecycle.installExtensionManifest(
    {
      id,
      packageName,
      ownerLevel: "workspace",
      ownerId: "__platform__",
      organizationId: null,
      kind,
      source: { ...row!.source, version: "1.0.0" } as never,
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
    },
    { actor: { source: "test" }, reason: "installed again" },
  );
  return id;
}

describeDb("an update stays on the installation it updates (cinatra#7108)", () => {
  it.each(KINDS)("%s: two packages can update concurrently on one canonical connection", async (kind) => {
    const packages = [nameOf(kind), nameOf(kind)];
    for (const pkg of packages) {
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, WORKSPACE);
      await publish(kind, pkg, "2.0.0");
    }
    await Promise.all(packages.map((pkg) => update(kind, pkg, "2.0.0", ORG_A)));
    for (const pkg of packages) expect(await servedVersion(kind, pkg, null)).toBe("2.0.0");
  });

  describe("while an installed row is held", () => {
    async function fixture() {
      const packageName = nameOf("connector");
      await publish("connector", packageName, "1.0.0");
      await install("connector", packageName, ORG_A, WORKSPACE);
      const id = (await rowsOf(packageName))[0]!.id;
      const { readInstalledExtensionById, withInstalledRowHeld } = await import("@cinatra-ai/extensions/canonical-store");
      const { recordExtensionConnectorConnectionDeclaration } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const declaration = { mcpPrimitivePrefixes: ["held_"] };
      return {
        packageName,
        declaration,
        hold: <T>(run: () => Promise<T>) => withInstalledRowHeld({ id, packageName, organizationId: null }, run),
        read: async () => (await readInstalledExtensionById(id))!.connectorConnectionDeclaration,
        write: () => recordExtensionConnectorConnectionDeclaration(id, declaration, {
          actor: { source: "test" }, reason: "held write",
        }),
      };
    }

    it("reads its own writes, including in a nested hold, and rolls them back on failure", async () => {
      const { hold, read, write, declaration } = await fixture();
      const before = await read();
      expect(before).not.toEqual(declaration);
      await expect(hold(async () => {
        await write();
        expect(await read()).toEqual(declaration);
        expect(await hold(read)).toEqual(declaration);
        throw new Error("cancel update");
      })).rejects.toThrow("cancel update");
      expect(await read()).toEqual(before);
    });

    it("refuses to commit after a swallowed query error", async () => {
      const { hold, read, write } = await fixture();
      const before = await read();
      const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
      await expect(hold(async () => {
        await write();
        // PostgreSQL rejects a NUL in a text parameter.
        await readInstalledExtensionById("bad\0id").catch(() => undefined);
      })).rejects.toThrow(/select 1|transaction is aborted/i);
      expect(await read()).toEqual(before);
    });

    it("uses the pool when detached work resumes after release", async () => {
      const { hold, read, write, declaration } = await fixture();
      const gate = Promise.withResolvers<void>();
      let later!: ReturnType<typeof read>;
      await hold(async () => {
        later = gate.promise.then(read);
        await write();
      });
      const acquired = vi.fn();
      pool.once("acquire", acquired);
      gate.resolve();
      expect(await later).toEqual(declaration);
      expect(acquired).toHaveBeenCalledOnce();
    });

    it.each([false, true])("signals after release (rollback %s)", async (rollback) => {
      const { hold, write, packageName } = await fixture();
      const { onInstalledExtensionChanged } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const signals: boolean[] = [];
      const released = vi.fn();
      const unsubscribe = onInstalledExtensionChanged((change) => {
        if (change.packageName === packageName) signals.push(released.mock.calls.length > 0);
      });
      try {
        const result = hold(async () => {
          pool.once("release", released);
          await hold(write);
          expect(signals).toEqual([]);
          if (rollback) throw new Error("cancel update");
        });
        if (rollback) await expect(result).rejects.toThrow("cancel update");
        else await result;
        expect(signals).toEqual([true]);
      } finally {
        unsubscribe();
      }
    });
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
      await publish(kind, pkg, "2.0.0");
      const before = await everythingOf(pkg);
      expect(before.rows).toMatchObject([{ status: "archived" }]);
      expect(before.files).toHaveLength(1);

      await expect(update(kind, pkg, "2.0.0", ORG_A)).rejects.toThrow(/is archived\. Activate it first/);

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
    await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow("the rows cannot be read");
    expect(await everythingOf(pkg)).toEqual(before);
  });

  it.each(KINDS)("%s: an installation that is archived while its update starts is not brought back", async (kind) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    await publish(kind, pkg, "2.0.0");
    const [row] = await rowsOf(pkg);
    const files = (await everythingOf(pkg)).files;
    // Between the read that chose the row and the read before the first write.
    reads.before = async () => {
      const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      await transitionExtensionLifecycle(row!.id, "archive", { actor: { source: "test" }, reason: "archived meanwhile" });
    };
    reads.at = 2;
    await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);
    const after = await everythingOf(pkg);
    expect(after.rows).toMatchObject([{ status: "archived", source: { version: "1.0.0" } }]);
    expect(after.files).toEqual(files);
  });

  it.each([
    ["artifact", "projectFinalizedArtifactInstall"],
    ["connector", "admitInstalledChatTools"],
  ] as const)("%s: a failed hold after finalize leaves the update successful", async (kind, step) => {
    const pkg = nameOf(kind);
    await publish(kind, pkg, "1.0.0");
    await install(kind, pkg, ORG_A, WORKSPACE);
    await publish(kind, pkg, "2.0.0");

    const failure = new Error("connection unavailable");
    writes.before = async () => {
      const { rowCount } = await db.query(
        `SELECT 1 FROM ${T("extension_install_ops")} WHERE package_name = $1 AND phase = 'superseded'`, [pkg],
      );
      if (!rowCount) return;
      writes.before = async () => undefined;
      throw failure;
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await update(kind, pkg, "2.0.0", ORG_B);
      expect(await rowsOf(pkg)).toMatchObject([{ status: "active", source: { version: "2.0.0" } }]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`${step} failed for ${pkg}`), failure);
    } finally {
      log.mockRestore();
    }
  });

  describe("when another process removes the installation and installs the package again", () => {
    it.each(KINDS)("%s: before the files are fetched, the new installation stays as it is", async (kind) => {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, WORKSPACE);
      await publish(kind, pkg, "2.0.0");
      let again: Awaited<ReturnType<typeof everythingOf>> | null = null;
      // After the update's last own look at the row, before the activation's.
      reads.before = async () => {
        await installedAgainMeanwhile(kind, pkg);
        again = await everythingOf(pkg);
      };
      reads.at = 3;

      await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);

      expect(again).not.toBeNull();
      expect(await everythingOf(pkg)).toEqual(again);
    });

    it.each(KINDS)("%s: while the files are fetched, the new installation keeps its records", async (kind) => {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0");
      await install(kind, pkg, ORG_A, WORKSPACE);
      await publish(kind, pkg, "2.0.0");
      let again: Awaited<ReturnType<typeof everythingOf>> | null = null;
      beforeDownload = async () => {
        await installedAgainMeanwhile(kind, pkg);
        again = await everythingOf(pkg);
      };

      await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);

      expect(again).not.toBeNull();
      // The fetched files stay in the store; no installation names them.
      const before = again as unknown as Awaited<ReturnType<typeof everythingOf>>;
      expect({ ...(await everythingOf(pkg)), files: before.files }).toEqual(before);
      // The check before the commit may have started the new code apart; it answers nobody.
      if (kind === "connector") expect(await answersWith(pkg)).toBe("1.0.0");
      else expect(await servedVersion(kind, pkg, null)).toBe("1.0.0");
    });

    it.each(["skill", "agent", "artifact"] as Kind[])(
      "%s: after the files are in place, the new installation's own tables are not written",
      async (kind) => {
        const pkg = nameOf(kind);
        await publish(kind, pkg, "1.0.0");
        await install(kind, pkg, ORG_A, WORKSPACE);
        await publish(kind, pkg, "2.0.0");
        let again: Awaited<ReturnType<typeof everythingOf>> | null = null;
        writes.before = async () => {
          const done = (await everythingOf(pkg)).ops.filter((o) => o.phase === "finalized" || o.phase === "superseded");
          if (again || done.length < 2) return;
          await installedAgainMeanwhile(kind, pkg);
          again = await everythingOf(pkg);
        };

        await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);

        expect(again).not.toBeNull();
        expect(await everythingOf(pkg)).toEqual(again);
      },
    );

    it("artifact: replacement after finalize keeps its own claims", async () => {
      const pkg = nameOf("artifact");
      const type = `${pkg}:note`;
      await publish("artifact", pkg, "1.0.0", { claim: type });
      await install("artifact", pkg, ORG_A, WORKSPACE);
      expect((await everythingOf(pkg)).claims).toMatchObject([{ status: "active", object_type_id: type }]);
      await publish("artifact", pkg, "2.0.0", { claim: `${pkg}:report` });

      let again: Awaited<ReturnType<typeof everythingOf>> | null = null;
      writes.after = async () => {
        const { rows } = await db.query(
          `SELECT phase FROM ${T("extension_install_ops")} WHERE package_name = $1`, [pkg],
        );
        if (!rows.some((o) => o.phase === "superseded") || !rows.some((o) => o.phase === "finalized")) return;
        writes.after = async () => undefined;
        const { retireArtifactExtensionClaims } = await import("@/lib/objects/artifact-claim-lifecycle");
        const { runInstallAnchorClaimActivation } = await import("@/lib/objects/artifact-claim-install-anchor");
        const scope = { scope: "platform", extensionPackage: pkg, extensionVersion: "1.0.0" };
        retireArtifactExtensionClaims({ ...scope, actor: "system" });
        const installId = await installedAgainMeanwhile("artifact", pkg);
        runInstallAnchorClaimActivation({ ...scope, installId, claims: [{ type, claim: "dedicated" }] });
        again = await everythingOf(pkg);
        expect(again.claims).toContainEqual(expect.objectContaining({ install_id: installId, status: "active" }));
      };

      await expect(update("artifact", pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);
      expect(again).not.toBeNull();
      expect(await everythingOf(pkg)).toEqual(again);
    });

    it("connector: replacement after activation prevents admission of the stale tool", async () => {
      const pkg = nameOf("connector");
      const publishTool = (version: string) => publish("connector", pkg, version, {
        register: `export function register(ctx) {
          ${answering(pkg, version)}
          ctx.mcp.registerTool({ name: "x7108_notes_get", delegatedChat: "read",
            annotations: { readOnlyHint: true }, handler: async () => ({}) });
        }`,
      });
      await publishTool("1.0.0");
      await install("connector", pkg, ORG_A, WORKSPACE);
      expect((await everythingOf(pkg)).admissions).toMatchObject([
        { resolvedVersion: "1.0.0", admittedClass: "read", revoked: false },
      ]);
      await publishTool("2.0.0");

      let again: Awaited<ReturnType<typeof everythingOf>> | null = null;
      writes.before = async () => {
        if (again || (await answersWith(pkg)) !== "2.0.0") return;
        const { installedExtensionChatDeclarations } = await import("@/lib/extension-mcp-registry");
        expect(installedExtensionChatDeclarations(pkg, "2.0.0")).toHaveLength(1);
        await installedAgainMeanwhile("connector", pkg);
        again = await everythingOf(pkg);
        expect(again.admissions).toMatchObject([{ resolvedVersion: "1.0.0", revoked: true }]);
      };

      await expect(update("connector", pkg, "2.0.0", ORG_B)).rejects.toThrow(/is no longer there/);
      expect(again).not.toBeNull();
      expect(await everythingOf(pkg)).toEqual(again);
    });

    it("a removal waits for a write that is under way", async () => {
      const pkg = nameOf("skill");
      await publish("skill", pkg, "1.0.0");
      await install("skill", pkg, ORG_A, WORKSPACE);
      const [row] = await rowsOf(pkg);
      const { withInstalledRowHeld } = await import("@cinatra-ai/extensions/canonical-store");
      const order: string[] = [];
      let removal: Promise<void> = Promise.resolve();
      await withInstalledRowHeld({ id: row!.id, packageName: pkg, organizationId: null }, async () => {
        // Another connection takes the lock that a deletion takes.
        removal = db
          .query(`SELECT id FROM ${T("installed_extension")} WHERE id = $1 FOR UPDATE`, [row!.id])
          .then(() => void order.push("removed"));
        await new Promise((resolve) => setTimeout(resolve, 300));
        order.push("written");
      });
      await removal;
      expect(order).toEqual(["written", "removed"]);
    });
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

    await expect(update("agent", pkg, "2.0.0", ORG_A)).rejects.toThrow();

    expect(await rowsOf(pkg)).toMatchObject([{ status: "active", source: { version: "1.0.0" } }]);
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
    const needs = (packageName: string, requirement: "required" | "optional", range = "^1.0.0") => ({
      packageName,
      kind: "artifact" as const,
      edgeType: "runtime" as const,
      requirement,
      versionConstraint: { kind: "semver-range" as const, range },
    });
    /** A row of the image, at the platform level. */
    async function bundledRow(kind: Kind, packageName: string, dependencies: ReturnType<typeof needs>[]) {
      const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const id = `iext_bundled_${++n}`;
      await installExtensionManifest(
        {
          id,
          packageName,
          ownerLevel: "platform",
          ownerId: null,
          organizationId: null,
          kind,
          source: { type: "bundled", packageName, version: "1.0.0" },
          requiredInProd: false,
          dependencies,
          manifestHash: null,
        },
        { actor: { source: "test" }, reason: "bundled" },
      );
      return id;
    }
    const pinEdgesOf = (fromId: string, toId: string) =>
      db.query(`UPDATE ${T("extension_dependency_edge")} SET resolved_install_id = $2 WHERE dependent_install_id = $1`, [
        fromId,
        toId,
      ]);
    async function edgesOfRow(id: string): Promise<string[]> {
      const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
      return (await readInstalledExtensionById(id))!.dependencies.map((d) => d.packageName);
    }
    async function twoRows(kind: Kind) {
      const pkg = nameOf(kind);
      await publish(kind, pkg, "1.0.0", { dependencies: [needs("@x7108/needed-by-one", "optional")] });
      await install(kind, pkg, ORG_A, WORKSPACE);
      const bundled = await bundledRow(kind, pkg, [needs("@x7108/needed-by-the-image", "optional")]);
      const installed = (await rowsOf(pkg)).find((r) => r.id !== bundled)!.id;
      const dependent = await bundledRow("artifact", nameOf("artifact"), [needs(pkg, "required")]);
      await publish(kind, pkg, "2.0.0", { dependencies: [needs("@x7108/needed-by-two", "optional")] });
      return { pkg, bundled, installed, dependent };
    }

    /** An administrator of one organization, with no standing over the whole system. */
    const orgAdminOf = (orgId: string) =>
      ({ actorType: "human", source: "ui", userId: `org-admin-${orgId}`, orgId, orgRole: "org_admin" }) as Actor;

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

    it.each(KINDS)("%s: an update of the workspace installation leaves the bundled row, its dependencies and its dependents alone", async (kind) => {
      const { pkg, bundled, installed, dependent } = await twoRows(kind);
      expect((await pinEdgesOf(dependent, bundled)).rowCount).toBe(1);
      const before = (await rowsOf(pkg)).find((r) => r.id === bundled);

      await update(kind, pkg, "2.0.0", ORG_B);

      const after = await rowsOf(pkg);
      expect(after.find((r) => r.id === installed)).toMatchObject({ source: { version: "2.0.0" } });
      expect(after.find((r) => r.id === bundled)).toEqual(before);
      expect(await edgesOfRow(installed)).toEqual(["@x7108/needed-by-two"]);
      expect(await edgesOfRow(bundled)).toEqual(["@x7108/needed-by-the-image"]);
    });

    it("connector: the bundled row of a connector this image ships keeps what it declares", async () => {
      // Whichever connector this image ships: only for one on that list is there a
      // declaration of the image to be written. Its own version and the next one stay inside
      // the range a required connector is pinned to.
      const { STATIC_EXTENSION_RECORDS } = await import("@/lib/generated/extensions.server");
      // (One without a fixed access scope: the made-up package declares an open one.)
      const shipped = STATIC_EXTENSION_RECORDS.find(
        (r) => r.kind === "connector" && !JSON.stringify(r.accessConfig ?? {}).includes('"only"'),
      )!;
      const pkg = shipped.packageName;
      const now = shipped.version!;
      const next = now.replace(/\d+$/, (patch) => String(Number(patch) + 1));
      await publish("connector", pkg, now);
      await install("connector", pkg, ORG_A, WORKSPACE, now);
      const bundled = await bundledRow("connector", pkg, []);
      const { recordExtensionConnectorConnectionDeclaration } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionConnectorConnectionDeclaration(
        bundled,
        { mcpPrimitivePrefixes: ["earlier_"] },
        { actor: { source: "test" }, reason: "an earlier image" },
      );
      const before = (await rowsOf(pkg)).find((r) => r.id === bundled);
      await publish("connector", pkg, next);

      await update("connector", pkg, next, ORG_B);

      const after = await rowsOf(pkg);
      expect(after.find((r) => r.id === bundled)).toEqual(before);
      expect(after.find((r) => r.id !== bundled)).toMatchObject({ source: { version: next } });
    });

    it.each(KINDS)("%s: a dependent of the workspace installation still blocks its update", async (kind) => {
      const { pkg, installed, dependent } = await twoRows(kind);
      expect((await pinEdgesOf(dependent, installed)).rowCount).toBe(1);
      const before = await everythingOf(pkg);
      await expect(update(kind, pkg, "2.0.0", ORG_B)).rejects.toThrow(/would break 1 installed dependent/);
      expect(await everythingOf(pkg)).toEqual(before);
    });

    it.each(KINDS)("%s: an update that names the bundled row is refused and never writes the workspace installation", async (kind) => {
      const { pkg, installed, dependent } = await twoRows(kind);
      await pinEdgesOf(dependent, installed);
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
    await publish("artifact", pkg, "2.0.0");
    const before = await everythingOf(pkg);

    await expect(update("artifact", pkg, "2.0.0", ORG_B)).rejects.toThrow(/would break 1 installed dependent/);

    expect(await everythingOf(pkg)).toEqual(before);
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
