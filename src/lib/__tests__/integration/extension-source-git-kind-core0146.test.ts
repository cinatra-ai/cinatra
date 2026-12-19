/**
 * cinatra#5070 — the stored extension source kind `github` becomes the
 * host-neutral kind `git`, which carries its host. One data migration
 * (migrations/core/core__0146_extension-source-git-kind.mjs) rewrites the rows
 * of the old shape; the validators then refuse the old kind, so no second
 * reader is kept.
 *
 * The no-DB assertions always run: the statement's shape, the ledger entry, and
 * the validators' answer on a row of each shape. The DB-gated suite runs the
 * real statements on rows of BOTH shapes (the old `github` kind with and without
 * a staged snapshot path, and the kinds that must not change) and proves what
 * stays, what is rewritten, the re-run, and the way back. It skips without a
 * real SUPABASE_DB_URL (same contract as the sibling integration tests); the
 * extension-lifecycle-db-tests job provides one.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Client } from "pg";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { isExtensionSource, validateExtensionSource } from "@cinatra-ai/extensions/canonical-types";
import {
  buildDownSql,
  buildUpSql,
  down,
  up,
} from "../../../../migrations/core/core__0146_extension-source-git-kind.mjs";
import { readManifestUnion } from "../../../../migrations/manifest-reader.mjs";

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  typeof dbUrl === "string" &&
  dbUrl.length > 0 &&
  !isPlaceholderDbUrl(dbUrl) &&
  !dbUrl.includes("build:build@127.0.0.1:5432/build");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

type SqlCapture = (pgm: { sql: (s: string) => void }) => void;
function statements(fn: unknown): string[] {
  const out: string[] = [];
  (fn as SqlCapture)({ sql: (s: string) => out.push(s) });
  return out;
}

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);
const OLD_WITH_PATH = {
  type: "github",
  repo: "made-up-org/made-up-pack",
  ref: "main",
  resolvedSha: SHA,
  path: `${DIGEST}.tgz`,
  contentDigest: DIGEST,
  activeDigest: "c".repeat(128),
  integrity: "sha512-made-up",
  contentHash: "d".repeat(64),
};
const OLD_BARE = { type: "github", repo: "made-up-org/other-pack", ref: "v1", resolvedSha: SHA };
const OTHER_HOST_GIT = {
  type: "git",
  host: "git.example.test",
  repo: "made-up-org/third-pack",
  ref: "main",
  resolvedSha: SHA,
};
const LOCAL = { type: "local", path: "snapshots/x.tgz", resolvedCommitOrTreeHash: "abc123" };
const VERDACCIO = {
  type: "verdaccio",
  registryUrl: "https://registry.example.test",
  packageName: "@made-up/pack",
  version: "1.0.0",
  integrity: "sha512-x",
};

describe("core__0146 artifact shape (no DB needed)", () => {
  it("up() rewrites only rows still of the old kind: type to git, host added, nothing else touched", () => {
    const [sql] = statements(up);
    expect(statements(up)).toHaveLength(1);
    expect(sql).toMatch(/^UPDATE installed_extension SET source = /);
    expect(sql).toContain(`jsonb_set(source, '{type}', '"git"'::jsonb)`);
    expect(sql).toContain(`jsonb_build_object('host', 'github.com')`);
    expect(sql).toMatch(/WHERE source->>'type' = 'github';$/);
    // schema-qualified form for the DB-gated runner below
    expect(buildUpSql("cinatra")[0]).toContain('"cinatra"."installed_extension"');
  });

  it("down() restores the old kind only for git rows on the host the old kind stood for", () => {
    const [sql] = statements(down);
    expect(sql).toContain(`jsonb_set(source - 'host', '{type}', '"github"'::jsonb)`);
    expect(sql).toContain(`WHERE source->>'type' = 'git' AND source->>'host' = 'github.com'`);
  });

  it("ships its append-only ledger entry (union ledger seq 0146)", () => {
    const { entries, errors } = readManifestUnion(path.join(REPO_ROOT, "migrations")) as {
      entries: Array<{ seq: string; file: string; destructive: boolean; tables: string[] }>;
      errors: string[];
    };
    expect(errors).toEqual([]);
    const entry = entries.find((m) => m.seq === "0146");
    expect(entry).toBeDefined();
    expect(entry?.file).toBe("core/core__0146_extension-source-git-kind.mjs");
    expect(entry?.destructive).toBe(false);
    expect(entry?.tables).toEqual(["installed_extension"]);
  });

  it("after the rewrite the validators accept the new shape and refuse the old one with a clear message", () => {
    const rewritten = { ...OLD_WITH_PATH, type: "git", host: "github.com" };
    expect(isExtensionSource(rewritten)).toBe(true);
    expect(validateExtensionSource(rewritten)).toEqual([]);
    expect(isExtensionSource(OLD_WITH_PATH)).toBe(false);
    const errors = validateExtensionSource(OLD_WITH_PATH);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/'github' is retired/);
    expect(errors[0]).toMatch(/core__0146/);
  });
});

describe.skipIf(!hasDb)("core__0146 on rows of both shapes (DB-gated)", () => {
  let client: Client;
  let schema: string;

  const insert = (id: string, name: string, source: unknown) =>
    client.query(
      `INSERT INTO "${schema}".installed_extension
         (id, package_name, owner_level, owner_id, organization_id, kind, status, source, required_in_prod, manifest_hash, version)
       VALUES ($1,$2,'platform','__platform__',null,'skill','active',$3::jsonb,false,null,'0.0.0')`,
      [id, name, JSON.stringify(source)],
    );

  const sources = async (): Promise<Map<string, Record<string, unknown>>> => {
    const res = await client.query(`SELECT id, source FROM "${schema}".installed_extension ORDER BY id`);
    return new Map(res.rows.map((r: { id: string; source: Record<string, unknown> }) => [r.id, r.source]));
  };

  async function run(sqlList: string[]): Promise<void> {
    for (const sql of sqlList) await client.query(sql);
  }

  beforeAll(async () => {
    client = new Client({ connectionString: dbUrl });
    await client.connect();
    schema = `cinatra_src_git_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await client.query(`CREATE SCHEMA "${schema}"`);
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema), {
      additionalHeads: ["DO $$ ", "DO $$\n", "DELETE", "UPDATE"],
    });
    await insert("iext_old_path", "@made-up/old-with-path", OLD_WITH_PATH);
    await insert("iext_old_bare", "@made-up/old-bare", OLD_BARE);
    await insert("iext_git_other", "@made-up/git-other-host", OTHER_HOST_GIT);
    await insert("iext_local", "@made-up/local", LOCAL);
    await insert("iext_verdaccio", "@made-up/verdaccio", VERDACCIO);
  });

  afterAll(async () => {
    if (schema) await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  });

  it("rewrites the old kind to git with host github.com, keeps every other field, leaves the other kinds alone", async () => {
    await run(buildUpSql(schema));
    const after = await sources();

    expect(after.get("iext_old_path")).toEqual({ ...OLD_WITH_PATH, type: "git", host: "github.com" });
    expect(after.get("iext_old_bare")).toEqual({ ...OLD_BARE, type: "git", host: "github.com" });
    // a git row that already has a host, a local row and a registry row are not touched
    expect(after.get("iext_git_other")).toEqual(OTHER_HOST_GIT);
    expect(after.get("iext_local")).toEqual(LOCAL);
    expect(after.get("iext_verdaccio")).toEqual(VERDACCIO);

    // every rewritten row reads under the new validators; none carries the old kind
    for (const [id, src] of after) {
      expect({ id, kind: src.type }).not.toEqual({ id, kind: "github" });
      expect(validateExtensionSource(src), id).toEqual([]);
    }
  });

  it("runs again as a no-op", async () => {
    const before = await sources();
    await run(buildUpSql(schema));
    expect(await sources()).toEqual(before);
  });

  it("goes back for the rows it wrote and leaves a git row on another host as it is", async () => {
    await run(buildDownSql(schema));
    const after = await sources();
    expect(after.get("iext_old_path")).toEqual(OLD_WITH_PATH);
    expect(after.get("iext_old_bare")).toEqual(OLD_BARE);
    expect(after.get("iext_git_other")).toEqual(OTHER_HOST_GIT);
    expect(after.get("iext_local")).toEqual(LOCAL);
  });
});
