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
const organization = (id: string) => ({ ownerLevel: "organization", ownerId: id, organizationId: id }) as const;
const LIST = "to /configuration/extensions/installations";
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

  async function publish(name: string, version: string, requires: string[] = []) {
    const root = await mkdtemp(path.join(work, "pack-"));
    const slug = name.split("/")[1]!;
    const manifest = {
      name, version, description: slug, license: "Apache-2.0",
      cinatra: {
        apiVersion: "cinatra.ai/v1", kind: "artifact",
        artifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
        dependencies: requires.map((packageName) => ({
          packageName, kind: "artifact", edgeType: "runtime", requirement: "required",
          versionConstraint: { kind: "semver-range", range: "*" },
        })),
      },
    };
    await mkdir(path.join(root, "package"));
    await writeFile(path.join(root, "package/package.json"), JSON.stringify(manifest));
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
  async function installed(name: string, place: typeof WORKSPACE | ReturnType<typeof organization>) {
    const ref = await publish(name, "0.4.2");
    const { extensionRegistry } = await import("@/lib/extensions");
    const actor = { actorType: "human", source: "ui", userId: "user-update" } as Actor;
    await extensionRegistry.install("artifact", ref, { ...actor, orgId: place.organizationId ?? undefined }, { rowOwnership: place });
    await publish(name, "0.5.0");
    return rows(name);
  }

  async function bundled(name: string) {
    const { installExtensionManifest } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
    await installExtensionManifest({
      id: "iext_" + randomUUID().slice(0, 12), packageName: name, kind: "artifact", status: "active",
      ownerLevel: "platform", ownerId: null, organizationId: null, source: staticBundleAnchorSource(name, "0.4.2"),
      requiredInProd: false, dependencies: [], manifestHash: null,
    }, { actor: { source: "test" } });
    return (await rows(name))[0]!;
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

  it.each([
    { from: "the settings", returnTo: "settings", end: undefined },
    { from: "the card", returnTo: undefined, end: LIST },
  ] as const)("updates the row of the whole workspace in its place, from $from", async ({ returnTo, end }) => {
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

  it("leaves an archived extension archived when the page was opened before", async () => {
    const name = "@x9267/archived";
    const [before] = await installed(name, WORKSPACE);
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(before!.id, "archive", { actor: { source: "test" } });
    expect(await press(name, "settings")).toEqual(REFUSED);
    expect(await rows(name)).toEqual([{ ...before, status: "archived" }]);
  });

  // After "Roll back to bundled" the card shows the bundled version and may offer the update.
  it("still updates from the card after a return to the bundled version", async () => {
    const name = "@x9267/returned";
    const image = await bundled(name);
    await publish(name, "0.5.0");
    await press(name);
    const update = (await rows(name))[1]!;
    const { transitionExtensionLifecycle } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    await transitionExtensionLifecycle(update.id, "archive", { actor: { source: "test" } });
    await publish(name, "0.6.0");
    expect(await press(name, "settings", "0.6.0")).toEqual(REFUSED);
    expect(await press(name, undefined, "0.6.0")).toBe(LIST);
    expect(await rows(name)).toEqual([image, { ...update, version: "0.6.0" }]);
  });
});
