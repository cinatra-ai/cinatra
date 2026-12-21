/**
 * The optional start key of `agent_run`, on a real database (cinatra#6285 step 4).
 *
 * `agent_run` binds a caller's key to (organization, caller scope, key) and
 * stores only the digest `deriveAgentRunStartKey` makes. Everything after that
 * is the run creator's own idempotency: the global partial-unique index
 * `agent_runs_idempotency_key_uniq` and the 23505 re-read in `createAgentRun`.
 * What a stub cannot answer is whether the launch fence really answers a
 * repeated or CONCURRENT start with the first run and starts nothing, so this
 * suite drives the real `launchAgentRun` over the real store.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-idempotency).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { deriveAgentRunStartKey } from "../agent-run-start-key";

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);
const q = (s: string) => s.replaceAll('"', '""');

// Org ids unique to this file, seeded and removed here.
const ORG_ONE = "org-start-key-1";
const ORG_TWO = "org-start-key-2";
const ORG_IDS = [ORG_ONE, ORG_TWO];
const authority = (orgId: string) => ({ orgId, can: () => true });

beforeAll(async () => {
  if (!hasDb) return;
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  for (const orgId of ORG_IDS) {
    await c.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
      [orgId, orgId, orgId],
    );
  }
  await c.end();
}, 30_000);

afterAll(async () => {
  if (!hasDb) return;
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  for (const orgId of ORG_IDS) {
    await c.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
  }
  await c.end();
});

async function makeTemplate(orgId: string): Promise<string> {
  const { createAgentTemplate } = await import("../store");
  const templateId = `t_${randomUUID()}`;
  await createAgentTemplate({
    id: templateId,
    name: `start-key-${randomUUID().slice(0, 8)}`,
    sourceNl: "test",
    compiledPlan: [],
    inputSchema: {},
    approvalPolicy: { steps: [] },
    orgId,
  });
  return templateId;
}

/** One headless start through the real launch fence; the caller owns the job. */
async function start(orgId: string, templateId: string, storedKey?: string) {
  const { launchAgentRun } = await import("../lifecycle-coordinator");
  const id = `r_${randomUUID()}`;
  const answer = await launchAgentRun({
    producer: "chat_or_widget_dispatch",
    frame: null,
    authority: authority(orgId) as never,
    dispatch: { kind: "caller_dispatches", why: "the test owns the job" },
    create: {
      kind: "full",
      input: { id, templateId, inputParams: {}, orgId, ...(storedKey ? { idempotencyKey: storedKey } : {}) },
    },
  });
  if (answer.carrier.kind !== "run") throw new Error("not a run carrier");
  return { mintedId: id, run: answer.carrier.run, status: answer.status };
}

async function countRuns(storedKey: string): Promise<number> {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  try {
    const res = await c.query(
      `SELECT count(*)::int AS n FROM "${q(SCHEMA)}"."agent_runs" WHERE idempotency_key = $1`,
      [storedKey],
    );
    return res.rows[0].n as number;
  } finally {
    await c.end();
  }
}

describe.skipIf(!hasDb)("agent_run start key — one run per key and caller (cinatra#6285)", () => {
  it("the same key twice yields one run; the second start answers with the first", async () => {
    const templateId = await makeTemplate(ORG_ONE);
    const key = deriveAgentRunStartKey(ORG_ONE, "user:u-1", `task-${randomUUID()}`);
    const first = await start(ORG_ONE, templateId, key);
    const second = await start(ORG_ONE, templateId, key);
    expect(first.run.id).toBe(first.mintedId);
    expect(second.run.id).toBe(first.run.id);
    expect(second.run.id).not.toBe(second.mintedId);
    expect(await countRuns(key)).toBe(1);
  });

  it("concurrent starts with the same key yield one run", async () => {
    const templateId = await makeTemplate(ORG_ONE);
    const key = deriveAgentRunStartKey(ORG_ONE, "user:u-1", `task-${randomUUID()}`);
    const answers = await Promise.all(Array.from({ length: 8 }, () => start(ORG_ONE, templateId, key)));
    const ids = new Set(answers.map((a) => a.run.id));
    expect(ids.size).toBe(1);
    expect(answers.filter((a) => a.run.id === a.mintedId)).toHaveLength(1);
    expect(await countRuns(key)).toBe(1);
  });

  it("different keys yield two runs", async () => {
    const templateId = await makeTemplate(ORG_ONE);
    const a = await start(ORG_ONE, templateId, deriveAgentRunStartKey(ORG_ONE, "user:u-1", `task-${randomUUID()}`));
    const b = await start(ORG_ONE, templateId, deriveAgentRunStartKey(ORG_ONE, "user:u-1", `task-${randomUUID()}`));
    expect(a.run.id).not.toBe(b.run.id);
  });

  it("no key behaves as before: every start creates a run", async () => {
    const templateId = await makeTemplate(ORG_ONE);
    const a = await start(ORG_ONE, templateId);
    const b = await start(ORG_ONE, templateId);
    expect(a.run.id).toBe(a.mintedId);
    expect(b.run.id).toBe(b.mintedId);
    expect(a.run.idempotencyKey).toBeNull();
  });

  it("the same caller key in another organization never returns the first organization's run", async () => {
    const callerKey = `task-${randomUUID()}`;
    const templateOne = await makeTemplate(ORG_ONE);
    const templateTwo = await makeTemplate(ORG_TWO);
    const keyOne = deriveAgentRunStartKey(ORG_ONE, "user:u-1", callerKey);
    const keyTwo = deriveAgentRunStartKey(ORG_TWO, "user:u-1", callerKey);
    expect(keyTwo).not.toBe(keyOne);
    const one = await start(ORG_ONE, templateOne, keyOne);
    const two = await start(ORG_TWO, templateTwo, keyTwo);
    expect(two.run.id).not.toBe(one.run.id);
    expect(two.run.orgId).toBe(ORG_TWO);
    const { readAgentRunByIdempotencyKey } = await import("../store");
    expect(await readAgentRunByIdempotencyKey(keyOne, ORG_TWO)).toBeNull();
    expect((await readAgentRunByIdempotencyKey(keyOne, ORG_ONE))?.id).toBe(one.run.id);
  });

  it("another person's identical key in the same organization starts a run of its own", async () => {
    const callerKey = `task-${randomUUID()}`;
    const templateId = await makeTemplate(ORG_ONE);
    const mine = await start(ORG_ONE, templateId, deriveAgentRunStartKey(ORG_ONE, "user:u-1", callerKey));
    const theirs = await start(ORG_ONE, templateId, deriveAgentRunStartKey(ORG_ONE, "user:u-2", callerKey));
    expect(theirs.run.id).not.toBe(mine.run.id);
  });
});
