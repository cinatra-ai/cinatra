import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { connect, createTestSchema, dropSchema, type Pg } from "./_fixture";
import { down, up } from "../../../../migrations/core/core__0166_website-connection-workspace.mjs";
import * as bridge from "@/lib/postgres-sync";
import { exchangeInstallCode, mintInstallCode, sha256Base64Url } from "@/lib/connect-provisioning";
import { consumeAuthorizationCode, listActiveConnectSites, revokeConnectSiteRow } from "@/lib/connect-sites-store";
import { validateConnectServerCredential } from "@/lib/widget-stream-auth";
import { createPreviewCaptureDeps } from "@/lib/artifacts/registered-page-render";

// Use the fixture's isolated bootstrap and the real synchronous store. The
// identity and role boundaries need no shared public auth tables.
let schema: string;
let db: Pg;
const admins = [
  { userId: "admin-a", activeOrganizationId: "org-a" },
  { userId: "admin-b", activeOrganizationId: "org-b" },
];
vi.mock("@/lib/postgres-config", () => ({
  get postgresSchema() { return schema; },
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL,
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: async (id: string) => admins.some((admin) => admin.userId === id),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  ensureInstanceId: async () => ({ instanceId: "test-instance" }),
}));
vi.mock("@/lib/webhook-secret-service", () => ({}));
vi.mock("@/lib/database", () => ({}));

beforeAll(async () => {
  db = await connect();
  schema = await createTestSchema(db);
  await db.query(`SET search_path TO "${schema}"`);
});
afterAll(async () => {
  if (schema) await dropSchema(db, schema);
  await db?.end();
});

const client = "wordpress";
async function mint(widgetOrigin: string, admin: typeof admins[number]) {
  const grant = await mintInstallCode({ client, widgetOrigin, adminUserId: admin.userId });
  if (!grant.ok) throw new Error(grant.reason);
  return grant.installCode;
}
async function redeem(installCode: string) {
  const result = await exchangeInstallCode({
    client, installCode, webhookSecret: "test-placeholder", tokenBrokerAvailable: false,
  });
  if (!result.ok) throw new Error("exchange refused");
  return result.response;
}
async function exchange(widgetOrigin: string, admin: typeof admins[number]) {
  return redeem(await mint(widgetOrigin, admin));
}
function accepts(requestOrigin: string, credential: string) {
  return validateConnectServerCredential({ credential, expectedClient: client, requestOrigin }) !== null;
}

it("rotates the workspace site across administrators and lists it for page capture", async () => {
  const origin = "https://rotate.test";
  expect(admins[0].activeOrganizationId).not.toBe(admins[1].activeOrganizationId);
  const first = await exchange(origin, admins[0]);
  const second = await exchange(origin, admins[1]);
  expect(second.siteId).toBe(first.siteId);
  expect(listActiveConnectSites().filter((s) => s.widgetOrigin === origin)).toMatchObject([
    { siteId: first.siteId, adminUserId: admins[1].userId, credentialVersion: 2 },
  ]);
  expect(accepts(origin, first.credential)).toBe(false);
  expect(accepts(origin, second.credential)).toBe(true);
  expect(await createPreviewCaptureDeps().listRegisteredSites()).toContainEqual({
    siteId: first.siteId, client, origin,
  });
});

it("leaves exactly one accepted credential when exchanges race", async () => {
  const origin = "https://race.test";
  const spy = vi.spyOn(bridge, "runPostgresQueriesSync");
  const codes = [await mint(origin, admins[0]), await mint(origin, admins[1])];
  const pair = await Promise.all(codes.map(redeem));
  const writes = spy.mock.calls.flatMap(([input]) => input.queries)
    .filter((q) => q.text.includes("INSERT INTO") && q.text.includes(".connect_sites"));
  spy.mockRestore();
  function checkWinner() {
    expect(listActiveConnectSites().filter((s) => s.widgetOrigin === origin)).toHaveLength(1);
    expect(pair[0].siteId).toBe(pair[1].siteId);
    expect(pair.filter((r) => accepts(origin, r.credential))).toHaveLength(1);
  }
  checkWinner();

  // The synchronous bridge serializes writes on one JS thread. Race the two
  // actual exchange statements on independent connections against that site.
  expect(writes).toHaveLength(2);
  const other = await connect();
  try {
    await Promise.all(writes.map((q, i) => (i ? other : db).query(q.text, q.values)));
    checkWinner();
  } finally {
    await other.end();
  }
});

it("a code is used once, before it expires and only for its own kind", async () => {
  const consume = (code: string, grantType: "auth_code" | "install_code") =>
    consumeAuthorizationCode({ codeHash: sha256Base64Url(code), grantType });
  const origin = "https://codes.test";
  const once = await mint(origin, admins[0]);
  expect(consume(once, "auth_code")).toBeNull();
  const spy = vi.spyOn(bridge, "runPostgresQueriesSync");
  expect(consume(once, "install_code")?.widgetOrigin).toBe(origin);
  const [write] = spy.mock.calls.flatMap(([input]) => input.queries);
  spy.mockRestore();
  expect(consume(once, "install_code")).toBeNull();

  const expired = await mint(origin, admins[0]);
  await db.query("UPDATE connect_authorization_codes SET expires_at = now() - interval '1 second' WHERE code_hash = $1", [sha256Base64Url(expired)]);
  expect(consume(expired, "install_code")).toBeNull();

  // The same statement from two connections at the same moment: one gets the code.
  const raced = sha256Base64Url(await mint(origin, admins[0]));
  const other = await connect();
  try {
    const rows = await Promise.all([db, other].map((connection) => connection.query(write.text, [raced, "install_code"])));
    expect(rows.map((result) => result.rowCount).sort()).toEqual([0, 1]);
  } finally {
    await other.end();
  }
});

it("a website that was disconnected gets a new connection", async () => {
  const origin = "https://again.test";
  const first = await exchange(origin, admins[0]);
  expect(revokeConnectSiteRow({ siteId: first.siteId, actor: admins[0].userId })).toBe(true);
  expect(accepts(origin, first.credential)).toBe(false);
  const second = await exchange(origin, admins[0]);
  expect(second.siteId).not.toBe(first.siteId);
  expect(listActiveConnectSites().filter((s) => s.widgetOrigin === origin)).toMatchObject([
    { siteId: second.siteId, credentialVersion: 1 },
  ]);
});

async function migrate(direction: typeof up) {
  const statements: string[] = [];
  direction({ sql: (sql: string) => statements.push(sql) });
  await db.query("BEGIN");
  try {
    for (const sql of statements) await db.query(sql);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
async function orgColumns() {
  return (await db.query(`SELECT table_name, is_nullable FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name = 'org_id'
      AND table_name IN ('connect_sites','connect_authorization_codes','widget_auth_transactions')
    ORDER BY table_name`)).rows;
}
async function counts() {
  return (await db.query(`SELECT
    (SELECT count(*)::int FROM connect_sites) AS sites,
    (SELECT count(*)::int FROM connect_authorization_codes) AS codes,
    (SELECT count(*)::int FROM widget_auth_transactions) AS transactions,
    (SELECT array_agg(binding_id ORDER BY binding_id) FROM webhook_secret_bindings) AS bindings`)).rows[0];
}
const transaction = `INSERT INTO widget_auth_transactions
  (txn_id,site_id,client,site_origin,agent_slug,instance_id,code_challenge,state,expires_at)
  SELECT gen_random_uuid(),site_id,client,widget_origin,'agent','instance','challenge','state',now()+interval '1 hour'
  FROM connect_sites LIMIT 1`;

it("clears only old connections and their bindings, preserves new writes on replay and restores the old schema", async () => {
  await db.query("DELETE FROM connect_sites; DELETE FROM connect_authorization_codes");
  await migrate(down);
  await db.query(`
    INSERT INTO connect_sites (site_id,client,widget_origin,credential_hash,credential_version,org_id)
      SELECT gen_random_uuid(),'wordpress','https://old.test','fixture',1,org FROM (VALUES ('a'),('b')) AS orgs(org);
    INSERT INTO webhook_secret_bindings
      (binding_id,vendor,slug,hook,site_id,current_secret_ciphertext,current_secret_iv)
      SELECT 'old','test','test','hook',site_id,'fixture','fixture' FROM connect_sites LIMIT 1;
    INSERT INTO webhook_secret_bindings
      (binding_id,vendor,slug,hook,site_id,current_secret_ciphertext,current_secret_iv)
      VALUES ('other','test','test','hook',gen_random_uuid(),'fixture','fixture');
    INSERT INTO connect_authorization_codes (code_hash,grant_type,client,widget_origin,org_id,expires_at)
      VALUES ('fixture','install_code','wordpress','https://old.test','a',now()+interval '1 hour');
    INSERT INTO widget_auth_transactions
      (txn_id,site_id,client,site_origin,agent_slug,instance_id,code_challenge,state,org_id,expires_at)
      SELECT gen_random_uuid(),site_id,client,widget_origin,'agent','instance','challenge','state',org_id,now()
      FROM connect_sites LIMIT 1;
  `);
  expect(await counts()).toEqual({ sites: 2, codes: 1, transactions: 1, bindings: ["old", "other"] });
  await migrate(up);
  expect(await orgColumns()).toEqual([]);
  const indexes = await db.query("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'connect_sites'");
  expect(indexes.rows.map((row) => row.indexname)).not.toContain("connect_sites_org_idx");
  expect(indexes.rows.find((row) => row.indexname === "connect_sites_active_uniq")?.indexdef)
    .toMatch(/UNIQUE INDEX .*\(client, widget_origin\) WHERE \(revoked_at IS NULL\)/);
  expect(await counts()).toEqual({ sites: 0, codes: 0, transactions: 0, bindings: ["other"] });
  const result = await exchange("https://new.test", admins[0]);
  await db.query(transaction);
  await migrate(up);
  expect(await counts()).toEqual({ sites: 1, codes: 1, transactions: 1, bindings: ["other"] });
  expect(accepts("https://new.test", result.credential)).toBe(true);
  await migrate(down);
  expect(await orgColumns()).toEqual([
    { table_name: "connect_authorization_codes", is_nullable: "YES" },
    { table_name: "connect_sites", is_nullable: "YES" },
    { table_name: "widget_auth_transactions", is_nullable: "NO" },
  ]);
  expect((await counts()).transactions).toBe(0);
  expect((await db.query("SELECT to_regclass('connect_sites_org_idx') AS idx")).rows[0].idx).toBeTruthy();
  await migrate(up);
  expect(await orgColumns()).toEqual([]);
  expect(await counts()).toEqual({ sites: 0, codes: 0, transactions: 0, bindings: ["other"] });
});
