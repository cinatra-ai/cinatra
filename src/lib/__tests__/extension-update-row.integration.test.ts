// cinatra#9267: "Update" in the settings of an extension and "Update now" on its card are one
// action. Here it runs as it is, with the real choice of the row and the real installation, from a
// registry of this test into a real database. Only the signed-in person is given.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import * as tar from "tar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const person = vi.hoisted(() => ({ role: "admin" }));
const ORG = "org-update";
const OTHER_ORG = "org-other";

vi.mock("@/lib/background-jobs", async (original) => ({
  ...await original<Record<string, unknown>>(),
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => ({
    user: { id: "user-update", role: person.role, image: "a.png" }, session: { activeOrganizationId: "org-update" },
  }) } },
  ensureAssistantBootstrap: async () => {},
  ensureInitialAdminBootstrap: async () => false,
  ensureGoogleAvatarSync: async () => false,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => new Map() }));
vi.mock("next/cache", async (original) => ({ ...await original<Record<string, unknown>>(), revalidatePath: vi.fn() }));
vi.mock("next/navigation", async (original) => ({
  ...await original<Record<string, unknown>>(),
  redirect: (to: string) => { throw new Error("to " + to); },
}));

const connectionString = process.env.SUPABASE_DB_URL;
const hasDb = !!connectionString && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_EXTENSION_TABLES_REALDB) throw new Error("Set SUPABASE_DB_URL");
const schema = "update_" + randomUUID().replaceAll("-", "");
if (hasDb) process.env.SUPABASE_SCHEMA = schema;

const WORKSPACE = { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } as const;
// Where an installation without an organization puts an extension. It reaches everyone too.
const PLATFORM = { ownerLevel: "platform", ownerId: null, organizationId: null } as const;
const organization = (id: string) => ({ ownerLevel: "organization", ownerId: id, organizationId: id }) as const;
const LIST = "to /configuration/extensions/installations";
const FROM = [
  { from: "the settings", returnTo: "settings", end: undefined },
  { from: "the card", returnTo: undefined, end: LIST },
] as const;
const REFUSED = { ok: false, category: "unrecoverable", reference: expect.stringMatching(/^REF-/) };

describe.skipIf(!hasDb)("one press of Update", () => {
  const db = new Client({ connectionString });
  const versions = new Map<string, Record<string, unknown>>();
  const tarballs = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url!, "http://localhost").pathname.slice(1));
    const tarball = tarballs.get(name);
    if (tarball) return res.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
    const releases = versions.get(name);
    if (!releases) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ name, versions: releases, "dist-tags": { latest: Object.keys(releases).at(-1) } }));
  });
  let work: string;
  let registryUrl: string;

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "update-registry-"));
    server.listen(0, "localhost");
    await once(server, "listening");
    registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      CINATRA_GATEKEPT_INSTALL: "false",
      CINATRA_EXTENSION_DATA_ROOT: path.join(work, "store"),
      CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL: registryUrl,
      CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN: "read-token",
      CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE: "scope-based",
      CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP: "true",
      CINATRA_AGENT_REGISTRY_URL: registryUrl,
      CINATRA_AGENT_REGISTRY_TOKEN: "read-token",
    });
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    // The sign-in library owns these tables. The columns match extension-artifact-reads, which shares the database.
    await db.query(`CREATE TABLE IF NOT EXISTS public."user" (id text PRIMARY KEY, username text, name text NOT NULL,
      email text NOT NULL, "emailVerified" boolean NOT NULL)`);
    await db.query(`CREATE TABLE IF NOT EXISTS public."organization" (id text PRIMARY KEY, slug text NOT NULL,
      name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int)`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
    Object.assign(globalThis, { __cinatraPostgresSchemaInitialized: true });
    await import("@/lib/extensions");
  });

  afterAll(async () => {
    globalThis.__cinatraPostgresSchemaInitialized = undefined;
    await globalThis.__cinatraCanonicalManifestPool?.end();
    globalThis.__cinatraCanonicalManifestPool = undefined;
    try {
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await db.end();
      server.closeAllConnections();
      server.close();
      if (work) await rm(work, { recursive: true, force: true });
    }
  });

  beforeEach(() => { person.role = "admin"; });

  async function publish(name: string, version: string, requires: string[] = [], kind: "artifact" | "agent" = "artifact", from = "0.0.0") {
    const root = await mkdtemp(path.join(work, "pack-"));
    const slug = name.split("/")[1]!;
    const manifest = {
      name, version, description: slug, license: "Apache-2.0",
      cinatra: kind === "agent" ? {
        kind, type: "flow", packageType: "agent", manifestVersion: 1,
        sourceTemplateId: slug, sourceVersionId: slug + version, sourceVersionNumber: 1,
        riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null,
      } : {
        apiVersion: "cinatra.ai/v1", kind,
        artifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
        dependencies: requires.map((packageName) => ({
          packageName, kind: packageName.endsWith("-helper") ? "agent" : "artifact", edgeType: "runtime", requirement: "required",
          versionConstraint: { kind: "semver-range", range: `>=${from}` },
        })),
      },
    };
    await mkdir(path.join(root, "package/cinatra"), { recursive: true });
    await writeFile(path.join(root, "package/package.json"), JSON.stringify(manifest));
    if (kind === "agent") {
      const node = (id: string, component_type: string) => ({ component_type, id, name: id, inputs: [], outputs: [] });
      await writeFile(path.join(root, "package/cinatra/oas.json"), JSON.stringify({
        agentspec_version: "26.1.0", component_type: "Flow", id: slug, name: slug, description: slug,
        metadata: { cinatra: { packageName: name, packageVersion: version, type: "flow" } },
        inputs: [], outputs: [], start_node: { $component_ref: "start" },
        nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
        control_flow_connections: [{ component_type: "ControlFlowEdge", id: "edge", name: "edge",
          from_node: { $component_ref: "start" }, to_node: { $component_ref: "end" } }],
        data_flow_connections: [],
        $referenced_components: { start: node("start", "StartNode"), end: node("end", "EndNode") },
      }));
    }
    const file = path.join(root, "package.tgz");
    await tar.c({ gzip: true, cwd: root, file }, ["package"]);
    const bytes = await readFile(file);
    const key = `${name}/-/${slug}-${version}.tgz`;
    tarballs.set(key, bytes);
    const dist = {
      tarball: `${registryUrl}/${key}`,
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      shasum: createHash("sha1").update(bytes).digest("hex"),
    };
    versions.set(name, { ...versions.get(name), [version]: { ...manifest, dist } });
    return { packageName: name, version, registryUrl };
  }

  /** Installs 0.4.2 at a place; 0.5.0 is then there to update to. */
  async function installed(name: string, place: typeof WORKSPACE | typeof PLATFORM | ReturnType<typeof organization>) {
    const ref = await publish(name, "0.4.2");
    const { extensionRegistry } = await import("@/lib/extensions");
    const actor = { actorType: "human", source: "ui", userId: "user-update" } as Actor;
    await extensionRegistry.install("artifact", ref, { ...actor, orgId: place.organizationId ?? undefined }, { rowOwnership: place });
    await publish(name, "0.5.0");
    return rows(name);
  }

  /** A second version beside the extension, for another extension that needs it. */
  async function copy(name: string, place: typeof PLATFORM | ReturnType<typeof organization>) {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await installExtensionManifest({
      id: "iext_" + randomUUID().slice(0, 12), packageName: name, kind: "artifact", status: "active", isDefault: false,
      ...place,
      source: { type: "verdaccio", packageName: name, version: "0.3.0", registryUrl, integrity: "sha512-" + createHash("sha512").digest("base64") },
      requiredInProd: false, dependencies: [], manifestHash: null,
    } as Parameters<typeof installExtensionManifest>[0], { actor: { source: "test" }, reason: "test" });
    return (await rows(name)).find((row) => row.version === "0.3.0")!;
  }

  async function bundled(name: string) {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    await installExtensionManifest({
      id: "iext_" + randomUUID().slice(0, 12), packageName: name, kind: "artifact", status: "active",
      ownerLevel: "platform", ownerId: null, organizationId: null, source: staticBundleAnchorSource(name, "0.4.2"),
      requiredInProd: false, dependencies: [], manifestHash: null,
    }, { actor: { source: "test" }, reason: "test" });
    return (await rows(name))[0]!;
  }

  async function archive(id: string) {
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(id, "archive", { actor: { source: "test" }, reason: "test" });
  }

  async function rows(name: string) {
    return (await db.query(`SELECT id, organization_id AS org, owner_level AS level, status, source->>'type' AS source,
      source->>'version' AS version FROM "${schema}".installed_extension WHERE package_name = $1 ORDER BY created_at, id`, [name])).rows;
  }

  /** Presses the button: on the settings page, or on the card. What ends in another page answers with its address. */
  async function press(packageName: string, returnTo?: "settings", packageVersion = "0.5.0") {
    const { updateExtensionPackageFormAction } = await import("@cinatra-ai/extensions/actions");
    return updateExtensionPackageFormAction({ packageName, packageVersion, ...(returnTo ? { returnTo } : {}) })
      .catch((error: Error) => error.message);
  }

  it.each(FROM)("updates the row of the whole workspace in its place, from $from", async ({ returnTo, end }) => {
    const name = `@x9267/workspace-${returnTo ?? "card"}`;
    const [before, ...more] = await installed(name, WORKSPACE);
    expect([before, more]).toEqual([expect.objectContaining({ org: null, level: "workspace", version: "0.4.2" }), []]);
    // What the new version needs in addition is for the whole workspace too.
    const extra = await publish(`${name}-extra`, "1.0.0");
    await publish(name, "0.5.0", [extra.packageName]);
    expect(await press(name, returnTo)).toBe(end);
    expect(await rows(name)).toEqual([{ ...before, version: "0.5.0" }]);
    expect(await rows(extra.packageName)).toEqual([expect.objectContaining({ org: null, level: "workspace", version: "1.0.0" })]);
  });

  // The bundled row describes the image. An update overrides it; static-bundle-anchor.ts has the rule.
  it("leaves the bundled row as it is and keeps one row beside it, also after the next update", async () => {
    const name = "@x9267/bundled";
    const image = await bundled(name);
    await publish(name, "0.5.0");
    expect(await press(name, "settings")).toBeUndefined();
    const [, update, ...more] = await rows(name);
    expect([update, more]).toEqual([expect.objectContaining({ org: ORG, source: "verdaccio", version: "0.5.0" }), []]);
    await publish(name, "0.6.0");
    expect(await press(name, "settings", "0.6.0")).toBeUndefined();
    expect(await rows(name)).toEqual([image, { ...update, version: "0.6.0" }]);
  });

  it("does nothing for an organization's administrator without the role for the workspace", async () => {
    const before = await installed("@x9267/no-role", WORKSPACE);
    person.role = "user";
    expect(await press("@x9267/no-role", "settings")).toBe("to /not-authorized");
    expect(await rows("@x9267/no-role")).toEqual(before);
  });

  it("never touches the row of another organization", async () => {
    const name = "@x9267/other";
    const other = await installed(name, organization(OTHER_ORG));
    expect(await press(name, "settings")).toEqual(REFUSED);
    expect(await rows(name)).toEqual(other);
    await installed(name, organization(ORG));
    expect(await press(name, "settings")).toBeUndefined();
    expect((await rows(name)).map(({ org, version }) => [org, version])).toEqual([[OTHER_ORG, "0.4.2"], [ORG, "0.5.0"]]);
  });

  it.each(FROM)("leaves an archived extension archived, from $from", async ({ returnTo }) => {
    const name = `@x9267/archived-${returnTo ?? "card"}`;
    const [before] = await installed(name, WORKSPACE);
    await archive(before!.id);
    expect(await press(name, returnTo)).toEqual(REFUSED);
    expect(await rows(name)).toEqual([{ ...before, status: "archived" }]);
  });

  // A second version for other extensions stands beside the main row: at its organization, or at the platform for the
  // whole workspace. It is not the extension, and an update leaves it as it is.
  it.each([
    { main: "the organization's", image: false, at: organization(ORG), archived: false, second: organization(ORG), row: "organization active 0.5.0" },
    { main: "the workspace's", image: false, at: WORKSPACE, archived: false, second: PLATFORM, row: "workspace active 0.5.0" },
    { main: "the bundled", image: true, at: null, archived: false, second: PLATFORM, row: "organization active 0.5.0" },
    { main: "the archived one of the organization beside the bundled", image: true, at: organization(ORG), archived: true, second: organization(ORG), row: "organization active 0.5.0" },
    { main: "the archived one of the organization", image: false, at: organization(ORG), archived: true, second: organization(ORG), row: null },
    { main: "the archived one of the workspace", image: false, at: WORKSPACE, archived: true, second: PLATFORM, row: null },
  ])("beside a live second version, the main row is $main", async ({ main, image, at, archived, second, row }) => {
    const name = "@x9267/second-" + main.replace(/[^a-z]+/g, "-");
    if (image) await bundled(name);
    const old = at && (await installed(name, at)).at(-1)!;
    await copy(name, second);
    if (!at) await publish(name, "0.5.0");
    if (archived) await archive(old!.id);
    const before = await rows(name);

    expect(await press(name, "settings")).toEqual(row ? undefined : REFUSED);
    const after = await rows(name);
    expect(after.filter((r) => r.id !== old?.id && before.some((b) => b.id === r.id))).toEqual(before.filter((r) => r.id !== old?.id));
    const updated = after.filter((r) => !before.some((b) => isDeepStrictEqual(b, r)));
    expect(updated.map((r) => `${r.level} ${r.status} ${r.version}`)).toEqual(row ? [row] : []);
  });

  // "Roll back to bundled" archives the workspace's row; the organization's was archived when that one came.
  it.each(FROM)("updates beside the bundled version after a return to it, from $from", async ({ returnTo, end }) => {
    const name = `@x9267/returned-${returnTo ?? "card"}`;
    const image = await bundled(name);
    await installed(name, organization(ORG));
    await installed(name, WORKSPACE);
    const workspace = (await rows(name)).find((row) => row.level === "workspace");
    await archive(workspace!.id);
    const before = await rows(name);
    expect(before.map(({ level, status }) => [level, status])).toEqual([["platform", "active"], ["organization", "archived"], ["workspace", "archived"]]);
    expect(await press(name, returnTo)).toBe(end);
    expect(await rows(name)).toEqual([image, { ...before[1], status: "active", version: "0.5.0" }, before[2]]);
  });

  // An agent stands at the organization of the person who installs it, never silently for everyone.
  it.each([
    { state: "is not there yet", at: undefined, needed: "1.0.0", then: organization(ORG) },
    { state: "is not there yet, and the extension stands at the platform", root: PLATFORM, at: undefined, needed: "1.0.0", then: organization(ORG) },
    { state: "stands there already", at: organization(ORG), needed: "1.0.0", then: organization(ORG) },
    { state: "stands there with an older version", at: organization(ORG), needed: "2.0.0", then: organization(ORG) },
    { state: "stands for the whole workspace with an older version", at: WORKSPACE, needed: "2.0.0", then: WORKSPACE },
  ])("finds or installs an agent that the new version needs at the own organization: it $state", async ({ root = WORKSPACE, at, needed, then }) => {
    const name = `@x9267/with-agent-${root.ownerLevel}-${at?.ownerLevel}-${needed[0]}`;
    const agent = `${name}-helper`;
    await installed(name, root);
    const ref = await publish(agent, "1.0.0", [], "agent");
    if (at) {
      const { extensionRegistry } = await import("@/lib/extensions");
      await extensionRegistry.install("agent", ref, { actorType: "human", source: "ui", userId: "user-update", orgId: ORG } as Actor, { rowOwnership: at });
    }
    const before = await rows(agent);
    if (needed !== "1.0.0") await publish(agent, needed, [], "agent");
    await publish(name, "0.5.0", [agent], "artifact", needed);
    expect(await press(name, "settings")).toBeUndefined();
    expect(await rows(name)).toEqual([expect.objectContaining({ level: root.ownerLevel, version: "0.5.0" })]);
    expect(await rows(agent)).toEqual([
      expect.objectContaining({ ...before[0], org: then.organizationId, level: then.ownerLevel, status: "active", version: needed }),
    ]);
  });

  // As each installation for the whole workspace: what an organization had for itself is archived.
  // The bundled row stands at the platform, so nothing is installed there, also for an extension that stands there.
  it.each([
    { root: WORKSPACE, state: "archived" },
    { root: WORKSPACE, state: "live" },
    { root: PLATFORM, state: "live" },
  ])("installs for an extension at the $root.ownerLevel beside a bundled row that is too old, with the $state row of an organization, and updates its own row the next time", async ({ root, state }) => {
    const name = `@x9267/with-bundled-${root.ownerLevel}-${state}`;
    const extra = `${name}-extra`;
    await installed(name, root);
    const image = await bundled(extra);
    const [, own] = await installed(extra, organization(ORG));
    if (state === "archived") await archive(own!.id);
    const before = [image, { ...own, status: "archived" }];
    await publish(name, "0.5.0", [extra], "artifact", "0.5.0");
    expect(await press(name, "settings")).toBeUndefined();
    const [added, ...more] = (await rows(extra)).slice(before.length);
    expect([added, more]).toEqual([expect.objectContaining({ org: null, level: "workspace", status: "active", version: "0.5.0" }), []]);
    await publish(extra, "0.6.0");
    await publish(name, "0.6.0", [extra], "artifact", "0.6.0");
    expect(await press(name, "settings", "0.6.0")).toBeUndefined();
    expect(await rows(extra)).toEqual([...before, { ...added, version: "0.6.0" }]);
  });

  it("takes back the row that it created beside a bundled one when the extension itself fails after it", async () => {
    const name = "@x9267/fails-after";
    const extra = `${name}-extra`;
    const before = await installed(name, WORKSPACE);
    const image = await bundled(extra);
    await publish(extra, "0.5.0");
    await publish(name, "0.5.0", [extra], "artifact", "0.5.0");
    tarballs.set(`${name}/-/fails-after-0.5.0.tgz`, Buffer.from("not the published file"));
    expect(await press(name, "settings")).toEqual(REFUSED);
    expect([await rows(name), await rows(extra)]).toEqual([before, [image]]);
  });

  it("refuses a version that another extension of the workspace cannot work with", async () => {
    const name = "@x9267/needed";
    const before = await installed(name, WORKSPACE);
    const ref = await publish(`${name}-by`, "1.0.0", [name], "artifact", "0.4.0 <0.5.0");
    const { extensionRegistry } = await import("@/lib/extensions");
    await extensionRegistry.install("artifact", ref, { actorType: "human", source: "ui", userId: "user-update" } as Actor, { rowOwnership: WORKSPACE });
    expect(await press(name, "settings")).toEqual(REFUSED);
    expect(await rows(name)).toEqual(before);
  });
});
