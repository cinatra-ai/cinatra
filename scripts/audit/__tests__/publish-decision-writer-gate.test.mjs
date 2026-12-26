// Tests for the publish decision writer guard (cinatra#6424, first stage): only
// the publish decision store writes the publish decision table, and only the
// decision consumption writes the table of used decisions. Every fixture case
// reads a made-up tree (a made-up schema in the place the guard anchors it, and
// made-up modules); one test runs the guard over the real tree (the test of
// record: this file runs in the root suite).
// red-first-expect: publish-decision-writer-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GATE_REL, PUBLISH_DECISION_TABLES, RECORDED_REL, REPO_ROOT, SCHEMA_REL, runCheck } from "../publish-decision-writer-gate.mjs";
import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const [DECISIONS, USED] = PUBLISH_DECISION_TABLES;

const SCHEMA = `
export const agentRunPublishDecisions = cinatraSchema.table("agent_run_publish_decisions", { id: text("id").primaryKey() });
export const artifactReviewActionConsumptions = cinatraSchema.table("artifact_review_action_consumptions", { gateId: text("gate_id").primaryKey() });
`;
// The one writers, each writing its own table.
const STORE = `
import { agentRunPublishDecisions } from "./schema";
export async function releaseDecision(db: any, id: string) {
  await db.update(agentRunPublishDecisions).set({ status: "released" }).where({ id });
}
`;
const CONSUMPTION = `
import { artifactReviewActionConsumptions } from "./schema";
export async function useDecisionOnce(tx: any, gateId: string) {
  await tx.insert(artifactReviewActionConsumptions).values({ gateId }).onConflictDoNothing();
}
`;
const EMPTY = { note: "fixture", writes: [] };

function treeFiles(extra = {}, recorded = EMPTY) {
  return { [SCHEMA_REL]: SCHEMA, [DECISIONS.writer]: STORE, [USED.writer]: CONSUMPTION, [RECORDED_REL]: recorded, ...extra };
}

function makeRoot(files) {
  const at = mkdtempSync(join(tmpdir(), "publish-decision-writer-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(files)) writeFile(join(at, rel), value);
  git(at, "init", "-q");
  git(at, "add", "-A");
  return at;
}

const check = (extra, recorded) => runCheck({ repoRoot: makeRoot(treeFiles(extra, recorded)), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");

describe("one writer per publish decision table", () => {
  it("the one writers of both tables, and reads anywhere, pass", () => {
    const r = check({
      "src/lib/example/decision-reader.ts": `
import { agentRunPublishDecisions, artifactReviewActionConsumptions } from "@cinatra-ai/agents/schema";
export async function read(db: any) {
  const d = agentRunPublishDecisions;
  await db.select().from(d);
  await db.execute(\`SELECT 1 FROM "cinatra"."artifact_review_action_consumptions" WHERE gate_id = $1\`);
  return db.select().from(artifactReviewActionConsumptions);
}
`,
    });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.writesOutside).toBe(0);
  }, 60_000);

  it("a second writer of the publish decision table fails, also through a same-file alias", () => {
    const r = check({
      "src/app/example/publish-dialog-actions.ts": `"use server";
import { agentRunPublishDecisions } from "@cinatra-ai/agents/schema";
export async function allowFromMyDialog(db: any, id: string) {
  const d = agentRunPublishDecisions;
  await db.update(d).set({ status: "released" }).where({ id });
}
`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("writes agent_run_publish_decisions");
    expect(text(r)).toContain("src/app/example/publish-dialog-actions.ts:5 [UPDATE]");
    expect(text(r)).toContain(`Route the write through ${DECISIONS.writer}`);
  }, 60_000);

  it("a second writer of the table of used decisions fails, also in raw SQL", () => {
    const r = check({
      "packages/example/src/mark-used.ts": `
export async function markUsed(client: any, schema: string, gateId: string) {
  await client.query(\`INSERT INTO "\${schema}"."artifact_review_action_consumptions" (gate_id) VALUES ($1)\`, [gateId]);
}
`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("writes artifact_review_action_consumptions");
    expect(text(r)).toContain("packages/example/src/mark-used.ts:3 [INSERT INTO]");
    expect(text(r)).toContain(`Route the write through ${USED.writer}`);
  }, 60_000);

  it("each writer owns only its own table", () => {
    const r = check({ [DECISIONS.writer]: STORE + CONSUMPTION.replace("import { artifactReviewActionConsumptions } from \"./schema\";", "import { artifactReviewActionConsumptions as used } from \"./schema\";").replace("insert(artifactReviewActionConsumptions)", "insert(used)") });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${DECISIONS.writer}`);
    expect(text(r)).toContain("writes artifact_review_action_consumptions");
  }, 60_000);

  it("tests and migrations are not read", () => {
    const r = check({
      "src/lib/example/__tests__/seed.test.ts": `await db.insert(agentRunPublishDecisions).values({});`,
      "src/lib/migrations/0001.ts": `await client.query("UPDATE agent_run_publish_decisions SET status = 'expired'");`,
    });
    expect(r.ok, text(r)).toBe(true);
  }, 60_000);

  it("raw SQL in upper case, and a MERGE INTO, are writes", () => {
    const r = check({
      "src/lib/example/upper.ts": `
export async function closeAll(client: any) {
  await client.query("UPDATE AGENT_RUN_PUBLISH_DECISIONS SET status = 'expired'");
}
`,
      "packages/example/src/merge.ts": `
export async function upsertUsed(client: any) {
  await client.query(\`MERGE INTO artifact_review_action_consumptions AS u USING incoming AS i ON u.gate_id = i.gate_id
    WHEN NOT MATCHED THEN INSERT (gate_id) VALUES (i.gate_id)\`);
}
`,
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("src/lib/example/upper.ts:3 [UPDATE]");
    expect(text(r)).toContain("packages/example/src/merge.ts:3 [MERGE INTO]");
  }, 60_000);

  it("only SQL counts: a verb in a message or behind EXPLAIN is no write; a statement after ; or ( is", () => {
    const quiet = check({
      "src/lib/example/messages.ts": `
import { agentRunPublishDecisions } from "@cinatra-ai/agents/schema";
export async function guardRail(db: any) {
  if (!db) throw new Error("Never UPDATE agent_run_publish_decisions directly; call the store");
  await db.execute(sql\`EXPLAIN UPDATE \${agentRunPublishDecisions} SET status = 'expired'\`);
  return true;
}
`,
    });
    expect(quiet.ok, text(quiet)).toBe(true);
    expect(quiet.counts.writesOutside).toBe(0);
    const loud = check({
      "src/lib/example/statements.ts": `
export async function sweep(client: any) {
  await client.query(\`SELECT 1; DELETE FROM agent_run_publish_decisions WHERE status = 'expired'\`);
  await client.query(\`WITH gone AS (DELETE FROM artifact_review_action_consumptions RETURNING gate_id) SELECT count(*) FROM gone\`);
}
`,
    });
    expect(loud.ok).toBe(false);
    expect(text(loud)).toContain("writes agent_run_publish_decisions");
    expect(text(loud)).toContain("writes artifact_review_action_consumptions");
  }, 60_000);

  it("fixtures and end-to-end trees are not read, as in the call check", () => {
    const r = check({
      "src/lib/example/fixtures/seed.ts": `await db.insert(agentRunPublishDecisions).values({});`,
      "packages/example/e2e/setup.ts": `await client.query("UPDATE agent_run_publish_decisions SET status = 'released'");`,
    });
    expect(r.ok, text(r)).toBe(true);
  }, 60_000);

  it("a table the schema no longer declares under its symbol is a scanner error, never a pass", () => {
    const r = check({ [SCHEMA_REL]: SCHEMA.replace("agentRunPublishDecisions =", "publishDecisionRows =") });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("scanner error (never a pass)");
    expect(text(r)).toContain("no longer declares `agentRunPublishDecisions`");
  }, 60_000);
});

describe("the list", () => {
  const SECOND = { "src/lib/example/second-writer.ts": `import { agentRunPublishDecisions } from "./schema";\nexport const close = (db: any) => db.delete(agentRunPublishDecisions);\n` };
  const ENTRY = { file: "src/lib/example/second-writer.ts", table: "agent_run_publish_decisions", issue: "cinatra#1" };

  it("a recorded write passes; a listed write that is gone fails until its entry is removed (the list only shrinks)", () => {
    const known = check(SECOND, { ...EMPTY, writes: [ENTRY] });
    expect(known.ok, text(known)).toBe(true);
    const gone = check({}, { ...EMPTY, writes: [ENTRY] });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain("- src/lib/example/second-writer.ts writes agent_run_publish_decisions");
  }, 60_000);

  it("an entry without its issue, or of another table, makes the list not well formed", () => {
    const r = check({}, { ...EMPTY, writes: [{ file: "a.ts", table: "agent_runs" }] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("writes[0] names no issue");
    expect(text(r)).toContain("which is no publish decision table");
  }, 60_000);

  it("against the base branch a new entry fails, a removed one passes", () => {
    const run = (base, head, extra = {}) => {
      const f = makeFloorRepo({ base: { ...treeFiles({}, base), [GATE_REL]: "// the guard\n" }, head: treeFiles(extra, head) });
      roots.push(f.root);
      return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run(EMPTY, { ...EMPTY, writes: [ENTRY] }, SECOND);
    expect(grown.ok).toBe(false);
    expect(text(grown)).toContain("src/lib/example/second-writer.ts writes agent_run_publish_decisions (new)");
    const removed = run({ ...EMPTY, writes: [ENTRY] }, EMPTY);
    expect(removed.ok, text(removed)).toBe(true);
  }, 60_000);
});

describe("the real tree", () => {
  it("the guard passes over core (the test of record)", () => {
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.filesRead).toBeGreaterThan(1000);
  }, 120_000);
});
