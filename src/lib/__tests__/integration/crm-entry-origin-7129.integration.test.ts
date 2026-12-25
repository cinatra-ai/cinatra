/**
 * core__0154 and the demo entries on a real schema (cinatra#7129): what goes with
 * an entry that names no CRM, what stays, and that the demo entries are written
 * and survive the migration.
 *
 * Needs a scratch SUPABASE_DB_URL; skips itself without one:
 *   CINATRA_DB_INTEGRATION_TESTS=1 SUPABASE_DB_URL=<scratch DSN> \
 *     pnpm exec vitest run src/lib/__tests__/integration/crm-entry-origin-7129.integration.test.ts
 */
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import type { Client } from "pg";

import { connect, createTestSchema, dropSchema, insertObject } from "./_fixture";
import { buildPurgeSql } from "../../../../migrations/core/core__0154_remove-crm-entries-without-origin.mjs";
import { seedDemoCrmEntries } from "../../../../scripts/lib/seed-demo-crm-entries.mjs";

const suite = process.env.SUPABASE_DB_URL ? describe : describe.skip;
const CONTACT = "@cinatra-ai/entity-contacts:contact";
const ACCOUNT = "@cinatra-ai/entity-accounts:account";
const LIST = "@cinatra-ai/lists:list";

suite("entries without a CRM are removed once", () => {
  let client: Client;
  let schema = "";
  const put = (id: string, type: string, data: unknown) =>
    insertObject(client, schema, { id, type, data, orgId: "org-1", ownerLevel: "organization", ownerId: "org-1", visibility: "organization" });
  const ids = async (sql: string) => (await client.query(sql)).rows.map((r) => r.id);
  const migrate = async () => {
    await client.query("BEGIN");
    for (const sql of buildPurgeSql(schema)) await client.query(sql);
    await client.query("COMMIT");
  };

  beforeAll(async () => {
    client = await connect();
    schema = await createTestSchema(client);
  });
  afterAll(async () => {
    if (schema) await dropSchema(client, schema);
    await client?.end();
  });

  it("takes the entry and what names it, and leaves everything else", async () => {
    await put("old-contact", CONTACT, { external_id: "7", name: "Ada" });
    await put("old-account", ACCOUNT, { external_id: "7", external_source: "", name: "Company" });
    await put("new-contact", CONTACT, { external_id: "7", external_source: "@example/crm-one", name: "Ada" });
    await put("other-kind", "@fixture-scope/fixture:note", { external_id: "7" });
    await put("list-1", LIST, { name: "L", membership: { kind: "static", memberRefs: [
      { objectType: CONTACT, objectId: "new-contact" }, { objectType: CONTACT, objectId: "old-contact" } ] } });
    await put("list-2", LIST, { name: "L2", membership: { kind: "static", memberRefs: [{ objectType: ACCOUNT, objectId: "old-account" }] } });
    await put("list-3", LIST, { name: "no members field" });
    await client.query(`UPDATE "${schema}".objects SET parent_id = 'old-account', parent_type = 'x' WHERE id = 'other-kind'`);
    // cs-only touched the old entry alone, cs-both also touched a surviving row.
    for (const cs of ["cs-only", "cs-both"]) {
      await client.query(`INSERT INTO "${schema}".change_set (id) VALUES ($1)`, [cs]);
    }
    for (const [id, cs, object, sequence] of [
      ["ev-1", "cs-only", "old-contact", 1], ["ev-2", "cs-both", "old-contact", 1], ["ev-3", "cs-both", "other-kind", 2],
    ]) {
      await client.query(
        `INSERT INTO "${schema}".object_change_event
           (id, change_set_id, object_id, sequence, object_type, operation, history_effect, result_version, idempotency_key, event_checksum)
         VALUES ($1, $2, $3, $4, 'x', 'create', 'x', 1, $1, 'x')`,
        [id, cs, object, sequence],
      );
    }

    await migrate();

    expect(await ids(`SELECT id FROM "${schema}".objects ORDER BY id`)).toEqual(["list-1", "list-2", "list-3", "new-contact", "other-kind"]);
    const lists = await client.query(`SELECT id, data FROM "${schema}".objects WHERE type = $1 ORDER BY id`, [LIST]);
    expect(lists.rows.map((r) => r.data.membership?.memberRefs)).toEqual([[{ objectType: CONTACT, objectId: "new-contact" }], [], undefined]);
    expect((await client.query(`SELECT parent_id FROM "${schema}".objects WHERE id = 'other-kind'`)).rows[0].parent_id).toBeNull();
    expect(await ids(`SELECT id FROM "${schema}".object_change_event`)).toEqual(["ev-3"]);
    expect(await ids(`SELECT id FROM "${schema}".change_set`)).toEqual(["cs-both"]);
  });

  it("writes the demo entries again without a second row, and a second run removes nothing", async () => {
    const companies = [{ id: "acc-one", companyName: "Company One", founderContacts: [{ id: "acc-one-c0", name: "Ada" }] }];
    const seed = () => seedDemoCrmEntries({ q: (sql: string, p: unknown[]) => client.query(sql, p), schema, orgId: "org-1", createdBy: "usr-1", companies, log: () => {} });
    await seed();
    await seed();
    const before = await ids(`SELECT id FROM "${schema}".objects ORDER BY id`);
    expect(before.filter((id) => id.startsWith("obj-demo-"))).toEqual(["obj-demo-account-acc-one", "obj-demo-contact-acc-one-c0"]);
    await migrate();
    expect(await ids(`SELECT id FROM "${schema}".objects ORDER BY id`)).toEqual(before);
  });
});
