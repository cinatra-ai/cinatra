/**
 * cinatra#7121: "may this person, or everyone in this area, use this connector?"
 * asked of a real database: the installed records written by the lifecycle
 * primitive, the access rule by the install contract, and the person read from
 * the membership tables. Nothing here is a stand-in, so a query that names no
 * order, or a join that keeps somebody who left, is seen here.
 *
 * CI runs this tier in "Presence-degraded root integration suites"
 * (`scripts/ci/required-only-root-integration-suite.list.json`). By hand:
 *   SUPABASE_DB_URL=<a scratch database> node scripts/apply-public-schema.mjs
 *   SUPABASE_DB_URL=<the same> pnpm test:install-semantics
 *
 * The question's module is new and is loaded in the setup.
 * red-first-expect: Cannot find module '/src/lib/connector-use-access'
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { PLATFORM_OWNER_SENTINEL } from "@cinatra-ai/extensions/canonical-types";
import type { ConnectorUseSubject, HostConnectorAccessService } from "@cinatra-ai/sdk-extensions";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_connector_use_7121";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

const run = randomUUID().slice(0, 8);
const ORG = `org-${run}`;
const OTHER_ORG = `other-org-${run}`;
const TEAM = `team-${run}`;
const PKG = "@example/provider-connector";
const user = (name: string) => `${name}-${run}`;
const PEOPLE = ["member", "admin", "outsider", "alone", "operator"].map(user);

let client: Client;
let lifecycle: typeof import("@cinatra-ai/extensions/lifecycle-primitive");
let canonicalStore: typeof import("@cinatra-ai/extensions/canonical-store");
let accessContract: typeof import("@cinatra-ai/extensions/install-access-contract");
let mayUseConnector: HostConnectorAccessService["mayUseConnector"];

const meta = { actor: { source: "dispatcher" as const, userId: "u-7121" }, reason: "cinatra#7121 fixture" };
const person = (name: string): ConnectorUseSubject => ({ kind: "person", userId: user(name) });
const organization: ConnectorUseSubject = { kind: "organization" };
const ask = (subject: ConnectorUseSubject) => mayUseConnector({ packageName: PKG, orgId: ORG, subject });

/** One installed version, with the declaration of its package; a rule only when one is given. */
async function install(version: string, isDefault: boolean, declared: "admin" | "workspace", tokens?: string[], owner: "organization" | "workspace" = "organization") {
  const id = `iext_${randomUUID().slice(0, 12)}`;
  await lifecycle.installExtensionManifest(
    {
      id,
      packageName: PKG,
      ...(owner === "organization"
        ? { ownerLevel: "organization", ownerId: ORG, organizationId: ORG }
        : { ownerLevel: "workspace", ownerId: PLATFORM_OWNER_SENTINEL, organizationId: null }),
      kind: "connector",
      source: { type: "verdaccio", registryUrl: "http://localhost:4873", packageName: PKG, version, integrity: "sha512-x" },
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
      status: "active",
      version,
      isDefault,
    } as never,
    meta,
  );
  await lifecycle.recordExtensionAccessDeclaration(
    id,
    { formatVersion: 1, mode: "default", scope: declared, source: "declared" },
    meta,
  );
  if (tokens) {
    await accessContract.setExtensionInstallAccess({
      kind: "connector",
      resourceId: id,
      policy: {
        runListVisibility: tokens,
        runDataVisibility: tokens,
        runExecuteVisibility: tokens,
        allowRunSharing: false,
      },
      installedByUserId: "u-7121",
    } as never);
  }
  return id;
}

const setRole = (name: string, role: string) =>
  client.query(`UPDATE public."member" SET role = $1 WHERE "userId" = $2 AND "organizationId" = $3`, [
    role,
    user(name),
    ORG,
  ]);

async function forgetPeople() {
  await client.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [TEAM]);
  await client.query(`DELETE FROM public."team" WHERE id = $1`, [TEAM]);
  await client.query(`DELETE FROM public."member" WHERE "userId" = ANY($1)`, [PEOPLE]);
  await client.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [PEOPLE]);
  await client.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[ORG, OTHER_ORG]]);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env.BETTER_AUTH_SECRET ||= "test-only-placeholder-7121";

  client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await client.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  canonicalStore = await import("@cinatra-ai/extensions/canonical-store");
  lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive");
  accessContract = await import("@cinatra-ai/extensions/install-access-contract");
  ({ mayUseConnector } = await import("@/lib/connector-use-access"));
}, 180_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await forgetPeople();
  await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await client.end();
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

async function removeInstalls() {
  // The default one last: the lifecycle keeps it while another version stands beside it.
  const rows = await canonicalStore.readInstalledExtensionsByPackageName(PKG);
  for (const row of rows.sort((a, b) => Number(a.isDefault) - Number(b.isDefault))) {
    await lifecycle.deleteScopedCanonicalRow(row.id);
  }
}

beforeEach(async () => {
  if (!HAS_DB) return;
  await removeInstalls();
  await forgetPeople();
  for (const id of [ORG, OTHER_ORG]) {
    await client.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [id]);
  }
  for (const id of PEOPLE) {
    await client.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified", role) VALUES ($1, $1, $1, true, $2)`,
      [id, id === user("operator") ? "user,admin" : "user"],
    );
  }
  for (const [name, org, role] of [
    ["member", ORG, "member"],
    ["admin", ORG, "admin"],
    ["outsider", OTHER_ORG, "owner"],
  ]) {
    await client.query(
      `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`,
      [randomUUID(), org, user(name), role],
    );
  }
  await client.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [
    TEAM,
    ORG,
  ]);
});

describe.skipIf(!HAS_DB)("mayUseConnector on real rows: two versions of one connector", () => {
  const versions = [
    () => install("1.0.0", true, "admin", [`team:${TEAM}`]),
    () => install("2.0.0", false, "workspace"),
  ];

  it("the rule of the default one answers, whichever was installed first or written last", async () => {
    for (const order of [versions, [...versions].reverse()]) {
      const ids: string[] = [];
      for (const add of order) ids.push(await add());
      // Each update moves its row behind the other one.
      for (const touched of [null, ...ids]) {
        if (touched) {
          const declaration = (await canonicalStore.readInstalledExtensionById(touched))!.accessDeclaration!;
          await lifecycle.recordExtensionAccessDeclaration(touched, declaration, meta);
        }
        for (const subject of [person("member"), organization]) {
          expect(await ask(subject)).toMatchObject({ allowed: false, reason: "not_open" });
        }
        expect(await ask({ kind: "team", teamId: TEAM })).toEqual({ allowed: true });
      }
      await removeInstalls();
    }
  });

  // The other version declares itself open to all and has no rule of its own.
  it.each([
    ["archived", (id: string) => lifecycle.transitionExtensionLifecycle(id, "archive", meta)],
    ["uninstalled", (id: string) => lifecycle.transitionExtensionLifecycle(id, "uninstall", meta)],
    ["deleted", (id: string) => lifecycle.deleteScopedCanonicalRow(id)],
  ])("the other one does not take over when the default one is %s", async (_state, remove) => {
    for (const owner of ["organization", "workspace"] as const) {
      const id = await install("1.0.0", true, "admin", [`team:${TEAM}`], owner);
      await install("2.0.0", false, "workspace", undefined, owner);
      for (const removed of [false, true]) {
        if (removed) await remove(id);
        for (const subject of [person("member"), organization]) {
          expect(await ask(subject), owner).toMatchObject({
            allowed: false,
            reason: removed ? "not_installed" : "not_open",
          });
        }
        for (const subject of [person("operator"), { kind: "team", teamId: TEAM } as const]) {
          expect((await ask(subject)).allowed, owner).toBe(!removed);
        }
      }
      await removeInstalls();
    }
  });
});

describe.skipIf(!HAS_DB)("mayUseConnector on real rows: the person", () => {
  it("only a member, or a platform administrator, is let in by a rule open to all", async () => {
    await install("1.0.0", true, "workspace");
    for (const name of ["member", "admin", "operator"]) expect(await ask(person(name)), name).toEqual({ allowed: true });
    for (const name of ["outsider", "alone", "nobody"]) {
      expect(await ask(person(name)), name).toMatchObject({ allowed: false, reason: "not_a_member" });
    }
  });

  it("who leaves the organization, or its administration, is refused at the next question", async () => {
    await install("1.0.0", true, "admin");
    expect(await ask(person("admin"))).toEqual({ allowed: true });
    await setRole("admin", "member");
    expect(await ask(person("admin"))).toMatchObject({ allowed: false, reason: "administrators_only" });

    await removeInstalls();
    await install("1.0.0", true, "workspace");
    expect(await ask(person("member"))).toEqual({ allowed: true });
    await client.query(`DELETE FROM public."member" WHERE "userId" = $1`, [user("member")]);
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_a_member" });
  });

  it("a rule for a team admits its members from the moment they join it", async () => {
    await install("1.0.0", true, "admin", [`team:${TEAM}`]);
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_open" });
    await client.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1, $2, $3, now())`, [
      randomUUID(),
      TEAM,
      user("member"),
    ]);
    expect(await ask(person("member"))).toEqual({ allowed: true });
  });
});
