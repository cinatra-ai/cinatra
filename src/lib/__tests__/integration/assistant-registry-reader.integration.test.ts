/**
 * AC#5 (cinatra#1874 Epic #1873 W1) — the registry reader's audience filter,
 * archive-hiding, and bare-name-fallback exclusion proven against REAL Postgres.
 *
 * The reader (`readAssistantRegistryForActor`) resolves against `betterAuthDb`,
 * whose drizzle tables are qualified to `SUPABASE_SCHEMA` (read at import). So the
 * test provisions a dedicated schema, sets `SUPABASE_SCHEMA` to it, and
 * DYNAMICALLY imports the reader AFTER — ES imports hoist above top-level env
 * assignments, so a static import would bind the default schema. Self-skips
 * without a real SUPABASE_DB_URL (same contract as the sibling integration tests).
 *
 * Coverage (each audience subject_kind exercised; in-audience visible /
 * out-of-audience invisible):
 *   - workspace | admin | organization | team | project grants;
 *   - the builtin Cinatra descriptor is ALWAYS visible (no audience row);
 *   - an ARCHIVED install is invisible while its principal (+ dormant template)
 *     survives; an active install with a NULL declaration is invisible;
 *   - bare-name fallback resolves a standalone handle but NOT an origin='extension'
 *     one (no resurrection of an uninstalled package via a stale handle).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { samplePackage, sampleDeclaration } from "../sample-assistant-fixture";
import { Client } from "pg";
import { assistantHandleSchemaQueries } from "@/lib/assistant-thread-schema";
import { assistantRegistrySchemaQueries, assistantPauseSchemaQueries, BUILTIN_ASSISTANT_ALIAS } from "@/lib/assistant-registry-schema";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  typeof dbUrl === "string" &&
  dbUrl.length > 0 &&
  !isPlaceholderDbUrl(dbUrl) &&
  !dbUrl.includes("build:build@127.0.0.1:5432/build");

const maybe = hasDb ? describe : describe.skip;

type Reader = typeof import("@/lib/assistant-registry-reader");

maybe("AC#5 — registry reader audience filter (live)", () => {
  const schema = `reg_read_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  let admin: Client;
  let reader: Reader;

  // Full-audience actor context (member of every seam) — flip individual sets
  // per assertion by passing a narrower ctx.
  const ORG = "org-A";
  const TEAM = "team-A";
  const PROJ = "proj-A";

  function ctx(over: Partial<import("@/lib/assistant-registry-reader").AssistantAudienceContext> = {}) {
    return {
      userId: "actor-1",
      isPlatformAdmin: false,
      orgIds: new Set<string>(),
      teamIds: new Set<string>(),
      projectIds: new Set<string>(),
      ...over,
    };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: dbUrl });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);

    // Registry tables from the shared bootstrap leaf builders (incl. the
    // principal-keyed pause table the reader now fail-closes on — cinatra#1880 W5).
    for (const q of [
      ...assistantHandleSchemaQueries(schema),
      ...assistantRegistrySchemaQueries(schema),
      ...assistantPauseSchemaQueries(schema),
    ]) {
      if (q.text.trim().toUpperCase().startsWith("INSERT")) continue; // control our own seed
      await admin.query(q.text);
    }
    // Minimal agent_templates + installed_extension — exactly the columns the
    // reader reads (faithful subset).
    await admin.query(`CREATE TABLE "${schema}".agent_templates (
      id text PRIMARY KEY,
      name text,
      description text,
      package_name text,
      agent_kind text NOT NULL DEFAULT 'executor',
      assistant_config text,
      assistant_user_id text,
      status text
    )`);
    await admin.query(`CREATE TABLE "${schema}".installed_extension (
      id text PRIMARY KEY,
      package_name text NOT NULL,
      kind text NOT NULL,
      status text NOT NULL DEFAULT 'active',
      assistant_declaration jsonb
    )`);

    process.env.SUPABASE_SCHEMA = schema;
    reader = await import("@/lib/assistant-registry-reader");
  });

  afterAll(async () => {
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await admin.end();
    }
  });

  beforeEach(async () => {
    await admin.query(
      `TRUNCATE "${schema}".assistant_handles, "${schema}".assistant_tag_alias,
       "${schema}".assistant_audience, "${schema}".assistant_pause,
       "${schema}".agent_templates, "${schema}".installed_extension`,
    );
  });

  /** Seed a fully-installed assistant: template + principal handle + installed row
   *  (active, declaration NOT NULL) + optional aliases. Returns the principal id. */
  async function seedAssistant(opts: {
    pkg: string;
    handle: string;
    origin?: "extension" | "standalone";
    status?: "active" | "archived" | "locked";
    declaration?: unknown; // null → not a stamped assistant install
    installed?: boolean; // false → no installed_extension row at all
    aliases?: string[];
    audience?: Array<{ kind: string; id?: string | null }>;
  }): Promise<string> {
    const principal = `p-${randomUUID()}`;
    await admin.query(
      `INSERT INTO "${schema}".agent_templates (id, name, package_name, agent_kind, assistant_config, assistant_user_id, status)
       VALUES ($1,$2,$3,'assistant','{}',$4,'published')`,
      [`tpl-${randomUUID()}`, opts.handle, opts.pkg, principal],
    );
    await admin.query(
      `INSERT INTO "${schema}".assistant_handles (assistant_user_id, handle, origin, package_name)
       VALUES ($1,$2,$3,$4)`,
      [principal, opts.handle, opts.origin ?? "extension", opts.pkg],
    );
    if (opts.installed !== false) {
      const decl = opts.declaration === undefined ? { formatVersion: 1 } : opts.declaration;
      await admin.query(
        `INSERT INTO "${schema}".installed_extension (id, package_name, kind, status, assistant_declaration)
         VALUES ($1,$2,'agent',$3,$4)`,
        [`ie-${randomUUID()}`, opts.pkg, opts.status ?? "active", decl === null ? null : JSON.stringify(decl)],
      );
    }
    for (const a of opts.aliases ?? []) {
      await admin.query(
        `INSERT INTO "${schema}".assistant_tag_alias (alias, package_name, source) VALUES ($1,$2,'manifest')`,
        [a, opts.pkg],
      );
    }
    for (const g of opts.audience ?? []) {
      await admin.query(
        `INSERT INTO "${schema}".assistant_audience (package_name, subject_kind, subject_id) VALUES ($1,$2,$3)`,
        [opts.pkg, g.kind, g.id ?? null],
      );
    }
    return principal;
  }

  /** Seed the boot-seeded builtin Cinatra in its RULED shape (template + handle,
   *  NO installed row, NO builtin alias): the built-in's ONE tag is its resolving
   *  handle `cinatra` (owner ruling 2026-07-23 (groganz)). */
  async function seedBuiltinCinatra(): Promise<void> {
    const principal = `p-cinatra-${randomUUID()}`;
    await admin.query(
      `INSERT INTO "${schema}".agent_templates (id, name, package_name, agent_kind, assistant_config, assistant_user_id, status)
       VALUES ($1,'Cinatra',$2,'assistant','{}',$3,'published')`,
      [`tpl-cinatra`, BUILTIN_ASSISTANT_ALIAS.packageName, principal],
    );
    await admin.query(
      `INSERT INTO "${schema}".assistant_handles (assistant_user_id, handle, origin, package_name)
       VALUES ($1,'cinatra','standalone',$2)`,
      [principal, BUILTIN_ASSISTANT_ALIAS.packageName],
    );
  }

  it.each([
    ["workspace", { kind: "workspace", id: null }, {}],
    ["admin", { kind: "admin", id: null }, { isPlatformAdmin: true }],
    ["organization", { kind: "organization", id: ORG }, { orgIds: new Set([ORG]) }],
    ["team", { kind: "team", id: TEAM }, { teamIds: new Set([TEAM]) }],
    ["project", { kind: "project", id: PROJ }, { projectIds: new Set([PROJ]) }],
  ] as const)(
    "%s grant: in-audience actor sees it, out-of-audience actor sees NO trace",
    async (label, grant, inCtx) => {
      const pkg = `@x/${label}-assistant`;
      const handle = `${label}bot`;
      await seedAssistant({
        pkg,
        handle,
        audience: [{ kind: grant.kind, id: grant.id }],
      });

      // In-audience: visible.
      const seen = await reader.readAssistantRegistryForActor(ctx(inCtx as object));
      expect(seen.map((e) => e.handle)).toContain(handle);

      // Out-of-audience: a bare actor (no memberships, not admin) sees NOTHING.
      const bare = await reader.readAssistantRegistryForActor(ctx());
      if (label === "workspace") {
        // workspace is universal — the bare actor is still IN.
        expect(bare.map((e) => e.handle)).toContain(handle);
      } else {
        expect(bare.map((e) => e.handle)).not.toContain(handle);
      }
    },
  );

  it("builtin Cinatra is ALWAYS visible (no audience row) even to a bare actor", async () => {
    await seedBuiltinCinatra();
    await seedAssistant({ pkg: "@x/team-only", handle: "teambot", audience: [{ kind: "team", id: TEAM }] });

    const entries = await reader.readAssistantRegistryForActor(ctx());
    // The built-in's ONE tag is its resolving handle `cinatra` (@cinatra); it
    // carries NO builtin alias (owner ruling 2026-07-23 (groganz)).
    const cinatra = entries.find((e) => e.handle === "cinatra");
    expect(cinatra).toBeTruthy();
    expect(cinatra?.isBuiltin).toBe(true);
    expect(cinatra?.aliases).not.toContain("cinatra");
    // the team-gated one is NOT visible to the bare actor
    expect(entries.map((e) => e.handle)).not.toContain("teambot");
  });

  it("ARCHIVED install is invisible, but the principal (+ dormant template) survive", async () => {
    const principal = await seedAssistant({
      pkg: "@x/archived",
      handle: "ghostbot",
      status: "archived",
      audience: [{ kind: "workspace" }],
    });

    const entries = await reader.readAssistantRegistryForActor(ctx());
    expect(entries.map((e) => e.handle)).not.toContain("ghostbot");

    // Principal + template rows are untouched (attribution survives).
    const h = await admin.query(`SELECT 1 FROM "${schema}".assistant_handles WHERE assistant_user_id=$1`, [principal]);
    const t = await admin.query(`SELECT 1 FROM "${schema}".agent_templates WHERE assistant_user_id=$1`, [principal]);
    expect(h.rowCount).toBe(1);
    expect(t.rowCount).toBe(1);
  });

  it("keeps a declared install invisible without an adopted principal or audience", async () => {
    await admin.query(
      `INSERT INTO "${schema}".installed_extension (id, package_name, kind, assistant_declaration)
       VALUES ($1, $2, 'agent', $3)`,
      [randomUUID(), samplePackage, JSON.stringify(sampleDeclaration)],
    );
    const entries = await reader.readAssistantRegistryForActor(ctx());
    expect(entries.map((entry) => entry.packageName)).not.toContain(samplePackage);
  });

  it("an active install with a NULL declaration is not an assistant entry", async () => {
    await seedAssistant({ pkg: "@x/nodecl", handle: "nodeclbot", declaration: null, audience: [{ kind: "workspace" }] });
    const entries = await reader.readAssistantRegistryForActor(ctx());
    expect(entries.map((e) => e.handle)).not.toContain("nodeclbot");
  });

  it("projects the DECLARED delivery channel onto the visible entry (AC#2)", async () => {
    await seedAssistant({
      pkg: "@x/webhooked",
      handle: "webhookbot",
      declaration: { formatVersion: 1, assistant: { delivery: { kind: "webhook" } } },
      audience: [{ kind: "workspace" }],
    });
    // The host stamps the RESOLVED declaration envelope
    // `{ formatVersion, block, assistantConfig }`; the reader projects
    // `block.delivery.kind` ONLY from a recognized-version envelope. Seed the
    // complete stamped shape the finalize seam persists.
    await admin.query(
      `UPDATE "${schema}".installed_extension SET assistant_declaration=$1 WHERE package_name=$2`,
      [
        JSON.stringify({
          formatVersion: 1,
          block: {
            abiVersion: 1,
            displayName: "Webhooked",
            preferredTag: "webhookbot",
            persona: "x",
            skillBundle: [],
            launch: { kind: "local" },
            delivery: { kind: "webhook" },
          },
          assistantConfig: {},
        }),
        "@x/webhooked",
      ],
    );
    const entries = await reader.readAssistantRegistryForActor(ctx());
    const e = entries.find((x) => x.handle === "webhookbot");
    expect(e?.delivery).toBe("webhook");
    // The builtin (no declaration) is the host-runtime default.
    await seedBuiltinCinatra();
    const withBuiltin = await reader.readAssistantRegistryForActor(ctx());
    expect(withBuiltin.find((x) => x.handle === "cinatra")?.delivery).toBe("host-runtime");
  });

  it("reads what ONE principal declares: name, stored config, delivery (cinatra#7915)", async () => {
    const outside = await seedAssistant({
      pkg: "@x/outside",
      handle: "outsidebot",
      declaration: { formatVersion: 1, block: { delivery: { kind: "mcp-poll" } } },
    });
    const archived = await seedAssistant({
      pkg: "@x/put-away",
      handle: "putawaybot",
      status: "archived",
      declaration: { formatVersion: 1, block: { delivery: { kind: "webhook" } } },
    });
    const builtIn = await seedAssistant({ pkg: "@x/built-in", handle: "builtinbot", installed: false });

    // No audience row is seeded: the caller already has the assistant.
    expect(await reader.readAssistantDeclarationByPrincipalId(outside)).toEqual({
      name: "outsidebot",
      assistantConfig: "{}",
      delivery: "mcp-poll",
    });
    expect((await reader.readAssistantDeclarationByPrincipalId(archived))?.delivery).toBe("host-runtime");
    expect((await reader.readAssistantDeclarationByPrincipalId(builtIn))?.delivery).toBe("host-runtime");
    // An agent of the other kind, and an unknown principal, are no assistant.
    await admin.query(`UPDATE "${schema}".agent_templates SET agent_kind='executor' WHERE assistant_user_id=$1`, [builtIn]);
    expect(await reader.readAssistantDeclarationByPrincipalId(builtIn)).toBeNull();
    expect(await reader.readAssistantDeclarationByPrincipalId("nobody")).toBeNull();
  });

  it("aliases are attached to the visible entry (sorted, deduped)", async () => {
    await seedAssistant({
      pkg: "@x/aliased",
      handle: "aliasbot",
      aliases: ["zeta", "alpha"],
      audience: [{ kind: "workspace" }],
    });
    const entries = await reader.readAssistantRegistryForActor(ctx());
    const e = entries.find((x) => x.handle === "aliasbot");
    expect(e?.aliases).toEqual(["alpha", "zeta"]);
  });

  it("bare-name fallback resolves a standalone handle but EXCLUDES origin='extension'", async () => {
    const standalone = await seedAssistant({
      pkg: "@x/standalone",
      handle: "keeper",
      origin: "standalone",
      audience: [{ kind: "workspace" }],
    });
    const ext = await seedAssistant({
      pkg: "@x/uninstalled-ext",
      handle: "zombie",
      origin: "extension",
      installed: false, // uninstalled: no installed_extension row, but the handle survives
      audience: [{ kind: "workspace" }],
    });

    expect(await reader.resolveAssistantBareName("keeper")).toBe(standalone);
    // The surviving extension handle must NOT be resurrected by bare name.
    expect(await reader.resolveAssistantBareName("zombie")).toBeNull();
    // sanity: the extension handle row genuinely still exists.
    const row = await admin.query(`SELECT 1 FROM "${schema}".assistant_handles WHERE assistant_user_id=$1`, [ext]);
    expect(row.rowCount).toBe(1);
    // and a name that normalizes to nothing is null.
    expect(await reader.resolveAssistantBareName("   ")).toBeNull();
  });
});
