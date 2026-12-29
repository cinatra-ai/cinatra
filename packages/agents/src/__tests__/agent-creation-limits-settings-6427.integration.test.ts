/**
 * cinatra#6427 — the limits on agent proposals as an administrator sees and
 * sets them, against a real Postgres:
 *   - a save changes the four limits in the row as it is stored now, past the
 *     cache of this process, and keeps what others wrote;
 *   - the limits and their audit record are there together or not at all;
 *   - the review count reads every request of an author, on the screen and in
 *     the limit check alike.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

// The refusal under test comes before the review; a call that gets past it ends here.
const review = vi.hoisted(() => ({ handleAgentCreationReview: vi.fn(async () => ({ ok: true, findings: [] })) }));
vi.mock("../agent-creation-review", () => review);

import { changeConnectorConfigWithRecord } from "@/lib/connector-config-change";
import { readConnectorConfigFromDatabase } from "@/lib/database";
import { readAgentCreationLimitsOverview, writeAgentCreationLimits } from "../mcp/agent-creation-limits-settings";
import { handleAgentCreationRequestPropose } from "../mcp/agent-creation-request-handlers";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const hasDb = Boolean(process.env.CINATRA_TEST_DB_URL);
const KEY = "connector_config:agent_creation";
const VALUES = {
  maxOpenProposalsPerAuthor: "7",
  maxOpenProposalsPerOrganization: "40",
  maxReviewsPerAuthorPerWindow: "12",
  reviewWindowMinutes: "60",
};
const SAVED = {
  maxOpenProposalsPerAuthor: 7,
  maxOpenProposalsPerOrganization: 40,
  maxReviewsPerAuthorPerWindow: 12,
  reviewWindowMinutes: 60,
};

describe.skipIf(!hasDb)("cinatra#6427 — an administrator sees and sets the proposal limits", () => {
  const pool = new Pool({ connectionString: DB_URL, max: 1 });
  afterAll(() => pool.end());
  const pg = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

  let org: string;
  const save = (values: Record<string, unknown> = VALUES) =>
    writeAgentCreationLimits({ orgId: org, actorUserId: "user-admin", values });
  /** What another process writes: this one's cache does not hear of it. */
  const storeSetting = (raw: string) =>
    pg(
      `INSERT INTO cinatra.metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [KEY, raw],
    );
  const stored = async () =>
    ((await pg(`SELECT value FROM cinatra.metadata WHERE key = $1`, [KEY]))[0] as { value: string } | undefined)?.value;
  const records = () =>
    pg(
      `SELECT actor_principal_id, operation, decision, metadata FROM cinatra.audit_events
        WHERE resource_type = 'agent_creation_limits' AND organization_id = $1`,
      [org],
    );
  /** `count` decided requests of the author, each with one review run a minute ago. */
  const reviewed = (authorId: string, count: number) =>
    pg(
      `INSERT INTO cinatra.agent_creation_request
         (id, org_id, author_id, package_slug, package_name, package_version, status, proposal_snapshot, review_report, snapshot_hash, resolved_approver_ids)
       SELECT gen_random_uuid()::text, $1, $2, 'tide-notes', '@quarry/tide-notes', '0.1.' || n, 'rejected', '{}'::jsonb,
              jsonb_build_object('reviewRuns', jsonb_build_array($3::text)), 'hash', '[]'::jsonb
         FROM generate_series(1, $4::int) n`,
      [org, authorId, new Date(Date.now() - 60_000).toISOString(), count],
    );

  beforeEach(async () => {
    org = `org-${randomUUID()}`;
    await pg(`DELETE FROM cinatra.metadata WHERE key = $1`, [KEY]);
    // Every case starts with an empty cache of the setting.
    (globalThis as { __cinatraConnectorConfigCache?: Map<string, unknown> }).__cinatraConnectorConfigCache?.clear();
  });

  it("a save keeps what another process wrote since this one read the setting, and records the change", async () => {
    await storeSetting(JSON.stringify({ allowSelfApproval: false, maxOpenProposalsPerAuthor: 3 }));
    expect(readConnectorConfigFromDatabase("agent_creation", {})).toMatchObject({ allowSelfApproval: false });
    await storeSetting(JSON.stringify({ allowSelfApproval: true, maxOpenProposalsPerAuthor: 4 }));

    expect(await save()).toEqual({ ok: true, limits: SAVED });

    expect(JSON.parse((await stored())!)).toEqual({ allowSelfApproval: true, ...SAVED });
    const overview = readAgentCreationLimitsOverview(org);
    expect(overview.limits).toEqual(SAVED);
    expect(await records()).toEqual([
      {
        actor_principal_id: "user-admin",
        operation: "update",
        decision: "allowed",
        metadata: { before: { ...overview.defaults, maxOpenProposalsPerAuthor: 4 }, after: SAVED },
      },
    ]);
  });

  it("the screen shows the limits stored now, also right after this process read older ones", async () => {
    await storeSetting(JSON.stringify({ maxOpenProposalsPerAuthor: 3 }));
    expect(readAgentCreationLimitsOverview(org).limits.maxOpenProposalsPerAuthor).toBe(3);
    // As a save whose answer was lost and that was kept a moment later, or one of another process.
    await storeSetting(JSON.stringify(SAVED));
    expect(readAgentCreationLimitsOverview(org).limits).toEqual(SAVED);
  });

  it("a change that lands between the read and the write is kept: the setting is read again", async () => {
    await storeSetting(JSON.stringify({ allowSelfApproval: false }));
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const recordKey = `uat6427:${org}`;
    const seen: unknown[] = [];
    changeConnectorConfigWithRecord("agent_creation", (value) => {
      seen.push(value);
      if (seen.length === 1) {
        runPostgresQueriesSync({
          connectionString: DB_URL,
          queries: [
            {
              text: `UPDATE cinatra.metadata SET value = $2 WHERE key = $1`,
              values: [KEY, JSON.stringify({ allowSelfApproval: true })],
            },
          ],
        });
      }
      return {
        value: { ...(value as object), maxOpenProposalsPerAuthor: 7 },
        record: (when) => ({
          text: `INSERT INTO cinatra.metadata (key, value) SELECT $1::text, '1' WHERE EXISTS (SELECT 1 FROM ${when})`,
          values: [recordKey],
        }),
      };
    });
    expect(seen).toEqual([{ allowSelfApproval: false }, { allowSelfApproval: true }]);
    expect(JSON.parse((await stored())!)).toEqual({ allowSelfApproval: true, maxOpenProposalsPerAuthor: 7 });
    expect(await pg(`DELETE FROM cinatra.metadata WHERE key = $1 RETURNING value`, [recordKey])).toEqual([{ value: "1" }]);
  });

  it("the first save, with no setting stored yet, records the defaults as the values before", async () => {
    expect(await save()).toEqual({ ok: true, limits: SAVED });
    expect(JSON.parse((await stored())!)).toEqual(SAVED);
    const [record] = (await records()) as Array<{ metadata: unknown }>;
    expect(record?.metadata).toEqual({ before: readAgentCreationLimitsOverview(org).defaults, after: SAVED });
  });

  it("a setting that others change at every try is given up after eight, with nothing saved", async () => {
    await storeSetting(JSON.stringify({ turn: 0 }));
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    let tries = 0;
    expect(() =>
      changeConnectorConfigWithRecord("agent_creation", (value) => {
        tries += 1;
        runPostgresQueriesSync({
          connectionString: DB_URL,
          queries: [{ text: `UPDATE cinatra.metadata SET value = $2 WHERE key = $1`, values: [KEY, JSON.stringify({ turn: tries })] }],
        });
        return {
          value: { ...(value as object), maxOpenProposalsPerAuthor: 7 },
          record: (when) => ({
            text: `INSERT INTO cinatra.metadata (key, value) SELECT $1::text, '1' WHERE EXISTS (SELECT 1 FROM ${when})`,
            values: [`uat6427:${org}`],
          }),
        };
      }),
    ).toThrow(/changed by others at the same time; nothing was saved/);
    expect(tries).toBe(8);
    expect(JSON.parse((await stored())!)).toEqual({ turn: 8 });
    expect(await pg(`SELECT value FROM cinatra.metadata WHERE key = $1`, [`uat6427:${org}`])).toEqual([]);
  });

  it("limits whose record cannot be written are not saved", async () => {
    const before = JSON.stringify({ allowSelfApproval: true });
    await storeSetting(before);
    await pg(
      `ALTER TABLE cinatra.audit_events ADD CONSTRAINT no_limits_6427 CHECK (resource_type <> 'agent_creation_limits') NOT VALID`,
    );
    try {
      expect(await save()).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^Nothing was saved: .*no_limits_6427/),
      });
    } finally {
      await pg(`ALTER TABLE cinatra.audit_events DROP CONSTRAINT no_limits_6427`);
    }
    expect(await stored()).toBe(before);
    expect(await records()).toEqual([]);
  });

  it("a save whose answer is lost does not say that nothing was saved", async () => {
    await storeSetting("{}");
    // The connection ends while the record is written: this process cannot know what the database kept.
    await pg(`CREATE OR REPLACE FUNCTION cinatra.uat6427_lost() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$`);
    await pg(`CREATE TRIGGER uat6427_lost AFTER INSERT ON cinatra.audit_events FOR EACH ROW
      WHEN (NEW.resource_type = 'agent_creation_limits') EXECUTE FUNCTION cinatra.uat6427_lost()`);
    try {
      expect(await save()).toEqual({ ok: false, unknown: true });
    } finally {
      await pg(`DROP TRIGGER uat6427_lost ON cinatra.audit_events`);
      await pg(`DROP FUNCTION cinatra.uat6427_lost()`);
    }
  });

  it.each(["[1]", "null", "{not json"])(
    "a stored setting that is not an object (%s) stops the save and stays",
    async (raw) => {
      await storeSetting(raw);
      expect(await save()).toMatchObject({ ok: false, error: expect.stringMatching(/^Nothing was saved: /) });
      expect(await stored()).toBe(raw);
      expect(await records()).toEqual([]);
    },
  );

  it.each(["0", "-1", "2.5", "", "abc", "1001"])(
    "a value that is not a whole number from 1 to its ceiling (%j) is refused by its field",
    async (bad) => {
      expect(await save({ ...VALUES, maxOpenProposalsPerAuthor: bad })).toMatchObject({
        ok: false,
        field: "maxOpenProposalsPerAuthor",
      });
      expect(await stored()).toBeUndefined();
      expect(await records()).toEqual([]);
    },
  );

  it("counts every review of an author with more than 200 requests, on the screen and in the limit check", async () => {
    await storeSetting(JSON.stringify({ maxReviewsPerAuthorPerWindow: 205 }));
    await reviewed("user-fennel", 205);
    await reviewed("user-moss", 2);

    expect(readAgentCreationLimitsOverview(org).use.mostReviewsByOneAuthorInWindow).toBe(205);
    const propose = async () =>
      (await handleAgentCreationRequestPropose({
        primitiveName: "agent_creation_request_propose",
        input: {
          packageSlug: "tide-notes",
          packageName: "@quarry/tide-notes",
          packageVersion: "0.2.0",
          oas: { agentspec_version: "26.1.0", component_type: "Flow" },
          packageJson: { name: "@quarry/tide-notes", version: "0.2.0" },
          skillMd: null,
        },
        actor: { actorType: "human", source: "ui", userId: "user-fennel", organizationId: org },
        mode: "deterministic",
      } as never)) as { limit?: string };
    expect((await propose()).limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(review.handleAgentCreationReview).not.toHaveBeenCalled();

    // One more is allowed to the same person: the two reviews of the other one are not theirs.
    await storeSetting(JSON.stringify({ maxReviewsPerAuthorPerWindow: 206 }));
    (globalThis as { __cinatraConnectorConfigCache?: Map<string, unknown> }).__cinatraConnectorConfigCache?.clear();
    expect((await propose()).limit).toBeUndefined();
    expect(review.handleAgentCreationReview).toHaveBeenCalledTimes(1);
  });

  it("shows the organization's own use: open proposals, and an author whose every filing was refused", async () => {
    await reviewed("user-fennel", 3);
    await reviewed("user-moss", 1);
    await pg(`UPDATE cinatra.agent_creation_request SET status = 'proposed' WHERE org_id = $1`, [org]);
    const run = new Date(Date.now() - 60_000).toISOString();
    await pg(`INSERT INTO cinatra.metadata (key, value) VALUES ($1, $2)`, [
      `agent_creation_blocked_review_runs:${JSON.stringify([org, "user-lark"])}`,
      JSON.stringify([run, run, run, run]),
    ]);

    expect(readAgentCreationLimitsOverview(org).use).toEqual({
      openInOrganization: 4,
      mostOpenByOneAuthor: 3,
      mostReviewsByOneAuthorInWindow: 4,
    });
    expect(readAgentCreationLimitsOverview(`org-${randomUUID()}`).use).toEqual({
      openInOrganization: 0,
      mostOpenByOneAuthor: 0,
      mostReviewsByOneAuthorInWindow: 0,
    });
  });
});
