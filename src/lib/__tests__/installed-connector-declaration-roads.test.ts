// cinatra#5317, step 1 — the install record gets a place for a connector's
// declared connection fields, filled on every road where the access declaration
// is stamped. This file holds the schema (fresh bootstrap and the upgrade twin),
// the install finalize seam with its rollback, and the reading the dev setup
// uses; the boot road is in static-bundle-lifecycle-connection-declaration.test.ts.
// Every package is made up.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const REPO_ROOT = path.resolve(__dirname, "../../..");
const NAME = "@made-up/probe-connector";
const DECLARED = { mcpPrimitivePrefixes: ["probe_"], connectionConfigurationOnly: false };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function madeUpPackage(kind: string, cinatra: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "installed-connector-declaration-"));
  roots.push(dir);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: NAME, version: "1.0.0", cinatra: { kind, ...cinatra } }));
  // cinatra#5421: the install runs the manifest rules, which ask a connector for its access declaration.
  if (kind === "connector") {
    mkdirSync(path.join(dir, "cinatra"));
    writeFileSync(path.join(dir, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }));
  }
  return dir;
}

async function optional<T>(specifier: string): Promise<Partial<T>> {
  return (await import(/* @vite-ignore */ specifier).catch(() => ({}))) as Partial<T>;
}

describe("the schema", () => {
  it("a fresh database gets the column with the installed_extension table", async () => {
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const texts = buildCreateStoreSchemaQueries("cinatra").map((q: { text: string }) => q.text);
    const create = texts.findIndex((t: string) => /CREATE TABLE IF NOT EXISTS "cinatra"\."installed_extension"/.test(t));
    const column = texts.findIndex((t: string) =>
      /ALTER TABLE "cinatra"\."installed_extension" ADD COLUMN IF NOT EXISTS connector_connection_declaration jsonb/.test(t),
    );
    expect(create).toBeGreaterThanOrEqual(0);
    expect(column).toBeGreaterThan(create);
  });

  it("an upgraded database gets the same column from its twin migration, listed in the ledger", async () => {
    const file = "migrations/core/core__0145_installed-connector-connection-declaration.mjs";
    expect(existsSync(path.join(REPO_ROOT, file))).toBe(true);
    const migration = await import(/* @vite-ignore */ path.join(REPO_ROOT, file));
    expect(migration.buildUpSql("cinatra")).toEqual([
      'ALTER TABLE "cinatra"."installed_extension" ADD COLUMN IF NOT EXISTS connector_connection_declaration jsonb',
    ]);
    expect(migration.buildDownSql("cinatra")).toEqual([
      'ALTER TABLE "cinatra"."installed_extension" DROP COLUMN IF EXISTS connector_connection_declaration',
    ]);
    const ledger = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "migrations/manifest.d/core__0145_installed-connector-connection-declaration.json"), "utf8"),
    );
    expect(ledger).toMatchObject({ seq: "0145", file: file.replace("migrations/", ""), destructive: false });
  });
});

type Capture = {
  captureConnectorConnectionDeclaration: (
    deps: object,
    input: { packageName: string; orgId: string | null; storeDir: string; isUpdate: boolean },
  ) => Promise<{ persist(): Promise<void>; restore(onFailure: (r: string) => void): Promise<void> }>;
  readConnectorConnectionDeclarationFromStore: (storeDir: string) => Promise<unknown>;
};

describe("reading the declaration of a materialized package (install finalize and dev setup)", () => {
  it("reads a connector's declared fields, null for a connector that declares none, nothing for another kind", async () => {
    const { readConnectorConnectionDeclarationFromStore: read } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    expect(typeof read).toBe("function");
    expect(await read!(madeUpPackage("connector", DECLARED))).toEqual(DECLARED);
    expect(await read!(madeUpPackage("connector", {}))).toBeNull();
    expect(await read!(madeUpPackage("agent", DECLARED))).toBeUndefined();
    expect(await read!(path.join(tmpdir(), "no-such-package-dir-5317"))).toBeUndefined();
  });
});

describe("the install finalize seam", () => {
  function deps(prior: Record<string, unknown> | null = null) {
    const persisted: unknown[] = [];
    return {
      persisted,
      deps: {
        persistConnectorConnectionDeclaration: vi.fn(async (p: { declaration: unknown }) => {
          persisted.push(p.declaration);
        }),
        readCurrentConnectorConnectionDeclaration: vi.fn(async () => prior),
      },
    };
  }

  it("stamps the NEW declaration of a connector at the finalize seam", async () => {
    const { captureConnectorConnectionDeclaration: capture } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    expect(typeof capture).toBe("function");
    const d = deps();
    const at = await capture!(d.deps, { packageName: NAME, orgId: null, storeDir: madeUpPackage("connector", DECLARED), isUpdate: false });
    expect(d.persisted).toEqual([]);
    await at.persist();
    expect(d.deps.persistConnectorConnectionDeclaration).toHaveBeenCalledWith({ packageName: NAME, orgId: null, declaration: DECLARED });
  });

  it("a failed UPDATE puts the prior value back; a fresh install has nothing to put back", async () => {
    const { captureConnectorConnectionDeclaration: capture } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    const prior = { mcpPrimitivePrefixes: ["old_"] };
    const update = deps(prior);
    const at = await capture!(update.deps, { packageName: NAME, orgId: "org-1", storeDir: madeUpPackage("connector", DECLARED), isUpdate: true });
    await at.persist();
    await at.restore(() => undefined);
    expect(update.persisted).toEqual([DECLARED, prior]);

    const fresh = deps();
    const atFresh = await capture!(fresh.deps, { packageName: NAME, orgId: null, storeDir: madeUpPackage("connector", DECLARED), isUpdate: false });
    await atFresh.persist();
    await atFresh.restore(() => undefined);
    expect(fresh.persisted).toEqual([DECLARED]);
  });

  it("a package of another kind is not stamped", async () => {
    const { captureConnectorConnectionDeclaration: capture } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    const d = deps();
    const at = await capture!(d.deps, { packageName: NAME, orgId: null, storeDir: madeUpPackage("skill", DECLARED), isUpdate: true });
    await at.persist();
    await at.restore(() => undefined);
    expect(d.deps.persistConnectorConnectionDeclaration).not.toHaveBeenCalled();
    expect(d.deps.readCurrentConnectorConnectionDeclaration).not.toHaveBeenCalled();
  });

  // cinatra#7137: the category is among the fields, and a lost answer is no proof of no write.
  // red-first-expect: to deeply equal [ { …
  it("an update whose write lands but gets no answer puts the prior value back", async () => {
    const { captureConnectorConnectionDeclaration: capture } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    const prior = { mcpPrimitivePrefixes: ["old_"] };
    const written: unknown[] = [];
    const at = await capture!(
      {
        persistConnectorConnectionDeclaration: async (p: { declaration: unknown }) => {
          written.push(p.declaration);
          if (written.length === 1) throw new Error("connection lost");
        },
        readCurrentConnectorConnectionDeclaration: async () => prior,
      },
      { packageName: NAME, orgId: null, storeDir: madeUpPackage("connector", DECLARED), isUpdate: true },
    );
    await expect(at.persist()).rejects.toThrow("connection lost");
    await at.restore(() => undefined);
    expect(written).toEqual([DECLARED, prior]);
  });

  it("a failed put-back is reported, never thrown", async () => {
    const { captureConnectorConnectionDeclaration: capture } = await optional<Capture>(
      "@/lib/extension-install-canonical-row-deps",
    );
    let calls = 0;
    const at = await capture!(
      {
        persistConnectorConnectionDeclaration: async () => {
          calls += 1;
          if (calls > 1) throw new Error("db down");
        },
        readCurrentConnectorConnectionDeclaration: async () => null,
      },
      { packageName: NAME, orgId: null, storeDir: madeUpPackage("connector", DECLARED), isUpdate: true },
    );
    await at.persist();
    const reasons: string[] = [];
    await at.restore((r) => reasons.push(r));
    expect(reasons).toEqual(["db down"]);
  });

  it("the default install deps write and capture the column on the install's own row", async () => {
    const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
    const made = makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (u: string) => u }) as Record<string, unknown>;
    expect(typeof made.persistConnectorConnectionDeclaration).toBe("function");
    expect(typeof made.readCurrentConnectorConnectionDeclaration).toBe("function");
  });

  it("the install pipeline stamps the declaration of an installed connector", async () => {
    const { installExtensionFromRegistry, makeTestInstallPipelineDeps } = await import("@/lib/extension-install-pipeline");
    const { sriForBytes } = await import("@/lib/extension-package-store-core");
    const storeDir = madeUpPackage("connector", DECLARED);
    const integrity = sriForBytes(Buffer.from("made-up-tarball"));
    const persistConnectorConnectionDeclaration = vi.fn(async () => undefined);
    await installExtensionFromRegistry(
      { packageName: NAME, version: "1.0.0", orgId: null },
      {
        ...makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: async () => ({ storeDir, digest: "dgst", integrity, contentHash: "ch" }),
        persistConnectorConnectionDeclaration,
      } as Parameters<typeof installExtensionFromRegistry>[1],
    );
    expect(persistConnectorConnectionDeclaration).toHaveBeenCalledWith({ packageName: NAME, orgId: null, declaration: DECLARED });
  });
});
