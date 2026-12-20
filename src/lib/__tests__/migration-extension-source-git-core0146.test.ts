// cinatra#5070 — the stored extension source kind `github` becomes the
// host-neutral kind `git`, which carries its host. One data migration
// (migrations/core/core__0146_extension-source-git-kind.mjs) rewrites the rows
// of the old shape; the validators then refuse the old kind, so no second
// reader is kept. This file holds the statements' shape, the ledger entry and
// the validators' answer on a row of each shape; the statements run on rows of
// both shapes in integration/extension-source-git-kind-core0146.integration.test.ts
// (database-gated).
//
// The migration module is read with a guarded import so that this file loads
// where the module does not exist yet, and its tests fail by assertion there.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { isExtensionSource, validateExtensionSource } from "@cinatra-ai/extensions/canonical-types";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const MIGRATION = "migrations/core/core__0146_extension-source-git-kind.mjs";
const FRAGMENT = "migrations/manifest.d/core__0146_extension-source-git-kind.json";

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

const OLD = {
  type: "github",
  repo: "made-up-org/made-up-pack",
  ref: "main",
  resolvedSha: "a".repeat(40),
  contentDigest: "b".repeat(64),
};

describe("core__0146 artifact shape", () => {
  it("up() rewrites only rows still of the old kind: type to git, host added, nothing else touched", async () => {
    const { up, buildUpSql } = await load();
    const sql = statements(up);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/^UPDATE installed_extension SET source = /);
    expect(sql[0]).toContain(`jsonb_set(source, '{type}', '"git"'::jsonb)`);
    expect(sql[0]).toContain(`jsonb_build_object('host', 'github.com')`);
    expect(sql[0]).toMatch(/WHERE source->>'type' = 'github';$/);
    expect(buildUpSql?.("cinatra")[0]).toContain('"cinatra"."installed_extension"');
  });

  it("down() restores the old kind only for git rows on the host the old kind stood for", async () => {
    const { down } = await load();
    const [sql] = statements(down);
    expect(sql).toContain(`jsonb_set(source - 'host', '{type}', '"github"'::jsonb)`);
    expect(sql).toContain(`WHERE source->>'type' = 'git' AND source->>'host' = 'github.com'`);
  });

  it("ships its append-only ledger entry (seq 0146)", () => {
    const entry = JSON.parse(readFileSync(path.join(REPO_ROOT, FRAGMENT), "utf8"));
    expect(entry).toMatchObject({
      seq: "0146",
      file: "core/core__0146_extension-source-git-kind.mjs",
      destructive: false,
      tables: ["installed_extension"],
    });
  });
});

describe("after the rewrite the validators read the new shape and refuse the old one", () => {
  it("accepts a rewritten row", () => {
    const rewritten = { ...OLD, type: "git", host: "github.com" };
    expect(isExtensionSource(rewritten)).toBe(true);
    expect(validateExtensionSource(rewritten)).toEqual([]);
  });

  it("refuses a row of the old kind with a message that names the migration", () => {
    expect(isExtensionSource(OLD)).toBe(false);
    const errors = validateExtensionSource(OLD);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/'github' is retired/);
    expect(errors[0]).toMatch(/core__0146/);
  });
});
