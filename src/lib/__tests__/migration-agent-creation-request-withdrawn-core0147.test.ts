// cinatra#6427 — the status check of agent_creation_request takes the author's
// final status `withdrawn` (migrations/core/core__0147_agent-creation-request-withdrawn.mjs).
// This file holds the statements' shape and the ledger entry; the statements were
// run on a table with the old check, where they widen it once and keep refusing
// an unknown status.
//
// The migration module is read with a guarded import so that this file loads
// where the module does not exist yet, and its tests fail by assertion there.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const MIGRATION = "migrations/core/core__0147_agent-creation-request-withdrawn.mjs";
const FRAGMENT = "migrations/manifest.d/core__0147_agent-creation-request-withdrawn.json";

type Migration = {
  up?: (pgm: { sql: (s: string) => void }) => void;
  down?: (pgm: { sql: (s: string) => void }) => void;
  buildUpSql?: (schema?: string) => string[];
};

async function load(): Promise<Migration> {
  return (await import(/* @vite-ignore */ path.join(REPO_ROOT, MIGRATION)).catch(() => ({}))) as Migration;
}

function statements(fn: Migration["up"]): string[] {
  const out: string[] = [];
  expect(fn, "the migration module exports it").toBeTypeOf("function");
  fn!({ sql: (s: string) => out.push(s) });
  return out;
}

describe("core__0147 — agent_creation_request takes the status withdrawn", () => {
  it("up widens the status check once, keeping every status it admitted", async () => {
    const [sql, ...rest] = statements((await load()).up);
    expect(rest).toEqual([]);
    expect(sql).toMatch(/pg_get_constraintdef\(c\.oid\) LIKE '%withdrawn%'\) THEN/);
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS acr_status_chk/);
    expect(sql).toContain(
      "ADD CONSTRAINT acr_status_chk CHECK (status IN ('draft','proposed','approved','rejected','published','withdrawn'))",
    );
    expect(sql).not.toMatch(/\b(DELETE|UPDATE)\b/);
  });

  it("names the schema when one is given", async () => {
    const [sql] = (await load()).buildUpSql?.('app"x') ?? [];
    expect(sql).toContain('ALTER TABLE "app""x"."agent_creation_request"');
  });

  it("down restores the old check NOT VALID, so withdrawn rows are kept", async () => {
    const sql = statements((await load()).down).join("\n");
    expect(sql).toContain(
      "CHECK (status IN ('draft','proposed','approved','rejected','published')) NOT VALID",
    );
    expect(sql).not.toMatch(/\b(DELETE|UPDATE)\b/);
  });

  it("the ledger fragment names the module and the table, and marks the constraint replacement", () => {
    const fragment = JSON.parse(readFileSync(path.join(REPO_ROOT, FRAGMENT), "utf8")) as Record<string, unknown>;
    expect(fragment).toMatchObject({
      seq: "0147",
      file: "core/core__0147_agent-creation-request-withdrawn.mjs",
      destructive: true,
      tables: ["agent_creation_request"],
    });
  });
});
