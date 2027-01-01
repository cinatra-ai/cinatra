import { describe, it, expect } from "vitest";
import {
  beginInstallOp,
  advanceInstallOpPhase,
  finalizeInstallOp,
  failInstallOp,
  readInstallOp,
  readInstallOpForVersion,
  readLatestInstallOpPhase,
  listUnfinalizedInstallOps,
  type InstallOpsDeps,
} from "@/lib/extension-install-ops";

// A tiny in-memory journal that emulates the SQL the store issues. It keys rows
// by (package_name, org_id) for SELECT/UPDATE-by-package and by install_op_id
// for UPDATE-by-id, mirroring the store's two access patterns — enough to assert
// phase advancement + idempotency without a Postgres.
// cinatra#158: an APPEND-ONLY in-memory journal — one row per install_op_id —
// that emulates the SQL the store now issues: INSERT … ON CONFLICT (install_op_id)
// DO UPDATE (begin), UPDATE … WHERE install_op_id (advance), the finalize
// supersession transaction (SELECT self, UPDATE demote-prior-finalized, UPDATE
// promote-self), the anchor/latest reads, and the unfinalized sweep. The unique
// partial-finalized index is enforced manually so a buggy double-finalize throws.
function makeFakeDeps(): { deps: InstallOpsDeps; rows: () => Array<Record<string, unknown>> } {
  const store: Array<Record<string, unknown>> = [];
  let seq = 0;
  const orgMatch = (row: Record<string, unknown>, pkg: string, sqlOrgNull: boolean, orgVal: unknown) =>
    row.package_name === pkg && (sqlOrgNull ? row.org_id === null : row.org_id === orgVal);

  const query: InstallOpsDeps["query"] = async <T,>(text: string, values?: readonly unknown[]) => {
    const v = values ?? [];
    const sqlOrgNull = /org_id IS NULL/.test(text);
    if (/^INSERT/.test(text)) {
      // begin: INSERT ... ON CONFLICT (install_op_id) DO UPDATE ... WHERE phase NOT IN (terminal).
      // cinatra#1040 S3: the INSERT now carries the version column ($6; the
      // column default '0.0.0' is passed explicitly by the store).
      const [install_op_id, package_name, org_id, phase, digest, version, category] = v as unknown[];
      const existing = store.find((r) => r.install_op_id === install_op_id);
      if (existing) {
        // TERMINAL-PRESERVING: the conflict WHERE skips a terminal row (no RETURNING
        // row → the caller re-reads by id). Mirror that here.
        const TERMINAL = ["finalized", "superseded", "failed", "rolled_back"];
        if (TERMINAL.includes(existing.phase as string)) return [] as T[];
        Object.assign(existing, { phase, digest: digest ?? null, updated_at: `t${seq++}` });
        return [existing] as T[];
      }
      const row = { install_op_id, package_name, org_id, phase, digest: digest ?? null, version: version ?? "0.0.0", started_at: `t${seq}`, updated_at: `t${seq++}`,
        category: category ? (JSON.parse(category as string) as unknown) : null };
      store.push(row);
      return [row] as T[];
    }
    if (/^\s*SELECT category/.test(text)) {
      // readInstallCategory (cinatra#7137): by the two columns the statement names, the newest row first.
      const named = /WHERE (\w+) = \$1 AND (\w+) = \$2/.exec(text);
      const column = (r: object, name: string) => (r as Record<string, unknown>)[name];
      const rows = store.filter((r) => named !== null && column(r, named[1]) === v[0] && column(r, named[2]) === v[1]);
      if (/ORDER BY updated_at DESC/.test(text)) rows.sort((x, y) => String(y.updated_at).localeCompare(String(x.updated_at)));
      return rows as T[];
    }
    if (/^\s*SELECT/.test(text) && /WHERE install_op_id = \$1 LIMIT 1/.test(text)) {
      // finalize self-read: SELECT ... WHERE install_op_id = $1.
      const row = store.find((r) => r.install_op_id === v[0]);
      return (row ? [row] : []) as T[];
    }
    if (/^\s*SELECT/.test(text) && /phase <> ALL\(\$1/.test(text)) {
      // listUnfinalizedInstallOps: WHERE phase <> ALL($1) AND updated_at < ... ORDER BY updated_at ASC.
      const terminal = v[0] as string[];
      return store
        .filter((r) => !terminal.includes(r.phase as string))
        .sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at))) as T[];
    }
    if (/^\s*SELECT/.test(text) && /AND version = \$2 AND/.test(text)) {
      // readInstallOpForVersion (cinatra#1040 S3): WHERE package_name=$1 AND
      // version=$2 AND <org> — one version namespace only.
      const pkg = v[0] as string;
      const version = v[1] as string;
      const matching = store.filter(
        (r) => r.version === version && orgMatch(r, pkg, sqlOrgNull, v[2]),
      );
      if (matching.length === 0) return [] as T[];
      const fin = matching.find((r) => r.phase === "finalized");
      const latest = [...matching].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
      return [fin ?? latest] as T[];
    }
    if (/^\s*SELECT/.test(text)) {
      // versionless anchor / latest read: finalized first, then the LEGACY
      // '0.0.0' namespace first among finalized (cinatra#1040 S3), then newest.
      const pkg = v[0] as string;
      const matching = store.filter((r) => orgMatch(r, pkg, sqlOrgNull, v[1]));
      if (matching.length === 0) return [] as T[];
      const fins = matching
        .filter((r) => r.phase === "finalized")
        .sort((a, b) => {
          const legacy = Number(b.version === "0.0.0") - Number(a.version === "0.0.0");
          if (legacy !== 0) return legacy;
          return String(b.updated_at).localeCompare(String(a.updated_at));
        });
      const latest = [...matching].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
      return [fins[0] ?? latest] as T[];
    }
    if (/^\s*UPDATE/.test(text) && /SET phase = 'superseded'/.test(text)) {
      // finalize demote: demote the prior finalized op for self's scope (install_op_id <> $1).
      const selfId = v[0];
      const self = store.find((r) => r.install_op_id === selfId);
      if (!self) return [] as T[];
      for (const r of store) {
        if (
          r.install_op_id !== selfId &&
          orgMatch(r, self.package_name as string, self.org_id === null, self.org_id) &&
          r.version === self.version && // cinatra#1040 S3: demote is version-scoped
          r.phase === "finalized"
        ) {
          r.phase = "superseded";
        }
      }
      return [] as T[];
    }
    if (/^\s*UPDATE/.test(text) && /SET phase = 'finalized'/.test(text)) {
      // finalize promote: SET phase='finalized' WHERE install_op_id = $1.
      const row = store.find((r) => r.install_op_id === v[0]);
      if (!row) return [] as T[];
      // Enforce the partial-unique-on-finalized invariant (one finalized per scope).
      const dupe = store.find(
        (r) => r !== row && r.phase === "finalized" && r.version === row.version && orgMatch(r, row.package_name as string, row.org_id === null, row.org_id),
      );
      if (dupe) { const e = new Error("duplicate finalized") as Error & { code?: string }; e.code = "23505"; throw e; }
      row.phase = "finalized";
      row.updated_at = `t${seq++}`;
      return [row] as T[];
    }
    if (/^\s*UPDATE/.test(text)) {
      // advance path: SET phase = $1 [, digest = $2] WHERE install_op_id = $N.
      const phase = v[0];
      const hasDigest = /digest = \$2/.test(text);
      const opId = hasDigest ? v[2] : v[1];
      const row = store.find((r) => r.install_op_id === opId);
      if (!row) return [] as T[];
      // The partial-unique-on-finalized index rejects a second finalized for a scope
      // (a raw advance to finalized that bypasses the supersession seam trips it).
      if (phase === "finalized") {
        const dupe = store.find(
          (r) => r !== row && r.phase === "finalized" && r.version === row.version && orgMatch(r, row.package_name as string, row.org_id === null, row.org_id),
        );
        if (dupe) { const e = new Error("duplicate finalized") as Error & { code?: string }; e.code = "23505"; throw e; }
      }
      row.phase = phase;
      if (hasDigest) row.digest = v[1] ?? null;
      row.updated_at = `t${seq++}`;
      return [row] as T[];
    }
    return [] as T[];
  };

  return { deps: { query }, rows: () => store };
}

describe("extension-install-ops journal store", () => {
  it("beginInstallOp inserts a row at the 'materialized' phase by default", async () => {
    const { deps } = makeFakeDeps();
    const op = await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    expect(op.phase).toBe("materialized");
    expect(op.installOpId).toBe("op1");
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase:"materialized" });
  });

  it("advanceInstallOpPhase moves the row through granted → finalized", async () => {
    const { deps } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await advanceInstallOpPhase({ installOpId: "op1", phase: "granted" }, deps);
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase:"granted" });
    await finalizeInstallOp("op1", deps);
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase:"finalized" });
  });

  it("failInstallOp marks the row 'failed'", async () => {
    const { deps } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await failInstallOp("op1", deps);
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase:"failed" });
  });

  it("cinatra#158: APPEND-ONLY — a NEW attempt APPENDS a row and never destroys the prior finalized op; the anchor stays the finalized op", async () => {
    const { deps, rows } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await finalizeInstallOp("op1", deps);
    // a fresh attempt for the same package APPENDS a second row (does NOT reset op1)
    const op2 = await beginInstallOp({ installOpId: "op2", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    expect(rows().length).toBe(2);
    expect(op2.installOpId).toBe("op2");
    expect(op2.phase).toBe("materialized");
    // op1 is UNTOUCHED — still finalized — and is the anchor (readInstallOp prefers finalized).
    expect(rows().find((r) => r.install_op_id === "op1")).toMatchObject({ phase: "finalized" });
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase: "finalized", installOpId: "op1" });
  });

  it("cinatra#158: a re-begin of the SAME op id resets THAT row (idempotent resume); a finalize supersedes the prior finalized op", async () => {
    const { deps, rows } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await finalizeInstallOp("op1", deps);
    // op2 is a SUCCESSFUL update: finalize demotes op1 → superseded, promotes op2.
    await beginInstallOp({ installOpId: "op2", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await finalizeInstallOp("op2", deps);
    expect(rows().find((r) => r.install_op_id === "op1")).toMatchObject({ phase: "superseded" });
    expect(rows().find((r) => r.install_op_id === "op2")).toMatchObject({ phase: "finalized" });
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase: "finalized", installOpId: "op2" });
    // TERMINAL-PRESERVING (codex diff finding): a re-begin of op2 (now finalized)
    // PRESERVES it — it never downgrades the live anchor back to materialized — and
    // never inserts a 3rd row.
    const reBegun = await beginInstallOp({ installOpId: "op2", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    expect(reBegun.phase).toBe("finalized");
    expect(rows().filter((r) => r.install_op_id === "op2")).toHaveLength(1);
  });

  it("cinatra#158: a re-begin of an IN-FLIGHT (non-terminal) op id resets THAT row (idempotent resume)", async () => {
    const { deps, rows } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await advanceInstallOpPhase({ installOpId: "op1", phase: "granted" }, deps);
    // re-begin a non-terminal op resets it to materialized (a resumed attempt).
    const reBegun = await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    expect(reBegun.phase).toBe("materialized");
    expect(rows().filter((r) => r.install_op_id === "op1")).toHaveLength(1);
  });

  it("keeps org-scoped and global journal rows separate", async () => {
    const { deps, rows } = makeFakeDeps();
    await beginInstallOp({ installOpId: "g", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await beginInstallOp({ installOpId: "o", packageName: "@cinatra-ai/foo", orgId: "org1" }, deps);
    expect(rows().length).toBe(2);
    await advanceInstallOpPhase({ installOpId: "o", phase: "finalized" }, deps);
    expect(await readInstallOp("@cinatra-ai/foo", null, deps)).toMatchObject({ phase:"materialized" });
    expect(await readInstallOp("@cinatra-ai/foo", "org1", deps)).toMatchObject({ phase:"finalized" });
  });

  it("readInstallOp returns null when no journal row exists", async () => {
    const { deps } = makeFakeDeps();
    expect(await readInstallOp("@cinatra-ai/missing", null, deps)).toBeNull();
  });

  it("cinatra#158: finalize is the SUPERSESSION seam — a concurrent double-finalize is refused by the partial-unique invariant (23505)", async () => {
    const { deps } = makeFakeDeps();
    await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await finalizeInstallOp("op1", deps);
    // op2 finalize demotes op1 then promotes op2 — only ONE finalized at a time.
    await beginInstallOp({ installOpId: "op2", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await finalizeInstallOp("op2", deps);
    // Direct double-promote without demote would trip the unique index (the
    // supersession seam prevents it; a raw advance does not run the demote).
    await beginInstallOp({ installOpId: "op3", packageName: "@cinatra-ai/foo", orgId: null }, deps);
    await expect(advanceInstallOpPhase({ installOpId: "op3", phase: "finalized" }, deps)).rejects.toThrow(/duplicate finalized/);
  });

  describe("readLatestInstallOpPhase (the non-finalized-window reader, cinatra#158)", () => {
    it("returns 'finalized' (healthy) whenever a finalized op exists — even with a newer terminalized attempt", async () => {
      const { deps } = makeFakeDeps();
      await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await finalizeInstallOp("op1", deps);
      // a newer FAILED attempt is terminalized — must NOT make the row look broken.
      await beginInstallOp({ installOpId: "op2", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await failInstallOp("op2", deps);
      await advanceInstallOpPhase({ installOpId: "op2", phase: "rolled_back" }, deps);
      expect(await readLatestInstallOpPhase("@cinatra-ai/foo", null, deps)).toBe("finalized");
    });

    it("returns the in-flight phase when NO finalized op exists (non-finalized window → rollbackable)", async () => {
      const { deps } = makeFakeDeps();
      await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await advanceInstallOpPhase({ installOpId: "op1", phase: "granted" }, deps);
      expect(await readLatestInstallOpPhase("@cinatra-ai/foo", null, deps)).toBe("granted");
    });

    it("returns the latest TERMINAL phase when the install only ever rolled back (still non-anchorable)", async () => {
      const { deps } = makeFakeDeps();
      await beginInstallOp({ installOpId: "op1", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await failInstallOp("op1", deps);
      await advanceInstallOpPhase({ installOpId: "op1", phase: "rolled_back" }, deps);
      expect(await readLatestInstallOpPhase("@cinatra-ai/foo", null, deps)).toBe("rolled_back");
    });

    it("returns null when no journal row exists at all", async () => {
      const { deps } = makeFakeDeps();
      expect(await readLatestInstallOpPhase("@cinatra-ai/missing", null, deps)).toBeNull();
    });
  });

  describe("listUnfinalizedInstallOps (boot-orphan sweep, cinatra#158)", () => {
    it("returns EVERY non-terminal op and EXCLUDES finalized/superseded/failed/rolled_back (terminal)", async () => {
      const { deps } = makeFakeDeps();
      // a finalized anchor + a superseded prior + a stuck non-terminal attempt.
      await beginInstallOp({ installOpId: "old", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await finalizeInstallOp("old", deps);
      await beginInstallOp({ installOpId: "new", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await finalizeInstallOp("new", deps); // demotes "old" → superseded
      await beginInstallOp({ installOpId: "stuck", packageName: "@cinatra-ai/foo", orgId: null }, deps);
      await advanceInstallOpPhase({ installOpId: "stuck", phase: "preflighted" }, deps);
      const unfinalized = await listUnfinalizedInstallOps(0, deps);
      const ids = unfinalized.map((o) => o.installOpId).sort();
      // Only the stuck non-terminal op is swept; finalized + superseded are never swept.
      expect(ids).toEqual(["stuck"]);
    });
  });
});

// cinatra#1040 S3 — VERSION-NAMESPACED journal ops (side-by-side installs).
describe("extension-install-ops — version namespaces (#1040 S3)", () => {
  const PKG = "@cinatra-ai/shared";

  it("a version-scoped finalize NEVER demotes the legacy/default ('0.0.0') anchor — and vice versa", async () => {
    const { deps } = makeFakeDeps();
    // The default install's journal (legacy versionless writer → '0.0.0').
    await beginInstallOp({ installOpId: "def-op", packageName: PKG, orgId: null }, deps);
    await finalizeInstallOp("def-op", deps);
    // A side-by-side install at 2.0.0 journals + finalizes in ITS namespace.
    await beginInstallOp({ installOpId: "sbs-op", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    await finalizeInstallOp("sbs-op", deps);
    // BOTH anchors remain finalized (partial-unique is per (pkg, org, version)).
    expect((await readInstallOpForVersion(PKG, null, "2.0.0", deps))?.phase).toBe("finalized");
    const legacy = await readInstallOp(PKG, null, deps);
    expect(legacy?.installOpId).toBe("def-op");
    expect(legacy?.phase).toBe("finalized");
    // A SECOND side-by-side attempt at the SAME version supersedes only its sibling.
    await beginInstallOp({ installOpId: "sbs-op-2", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    await finalizeInstallOp("sbs-op-2", deps);
    expect((await readInstallOpForVersion(PKG, null, "2.0.0", deps))?.installOpId).toBe("sbs-op-2");
    expect((await readInstallOp(PKG, null, deps))?.installOpId).toBe("def-op");
  });

  it("the VERSIONLESS anchor read prefers the '0.0.0' legacy namespace among multiple finalized ops (trust gate stays on the default)", async () => {
    const { deps } = makeFakeDeps();
    // Side-by-side finalizes FIRST (newer updated_at would win a naive read).
    await beginInstallOp({ installOpId: "sbs-op", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    await finalizeInstallOp("sbs-op", deps);
    await beginInstallOp({ installOpId: "def-op", packageName: PKG, orgId: null }, deps);
    await finalizeInstallOp("def-op", deps);
    // Re-finalize order shuffled: make the side-by-side row the most recent.
    await beginInstallOp({ installOpId: "sbs-op-2", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    await finalizeInstallOp("sbs-op-2", deps);
    const anchor = await readInstallOp(PKG, null, deps);
    expect(anchor?.installOpId).toBe("def-op");
  });

  it("readInstallOpForVersion observes ONLY its version namespace (fresh-install semantics for a new side-by-side pin)", async () => {
    const { deps } = makeFakeDeps();
    await beginInstallOp({ installOpId: "def-op", packageName: PKG, orgId: null }, deps);
    await finalizeInstallOp("def-op", deps);
    expect(await readInstallOpForVersion(PKG, null, "2.0.0", deps)).toBeNull();
    await beginInstallOp({ installOpId: "sbs-op", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    expect((await readInstallOpForVersion(PKG, null, "2.0.0", deps))?.phase).toBe("materialized");
    expect((await readInstallOpForVersion(PKG, null, "3.0.0", deps))).toBeNull();
  });

  it("version namespaces are org-scoped too (an org side-by-side op never shadows the global one)", async () => {
    const { deps } = makeFakeDeps();
    await beginInstallOp({ installOpId: "g", packageName: PKG, orgId: null, version: "2.0.0" }, deps);
    await beginInstallOp({ installOpId: "o", packageName: PKG, orgId: "org1", version: "2.0.0" }, deps);
    await finalizeInstallOp("g", deps);
    await finalizeInstallOp("o", deps);
    expect((await readInstallOpForVersion(PKG, null, "2.0.0", deps))?.installOpId).toBe("g");
    expect((await readInstallOpForVersion(PKG, "org1", "2.0.0", deps))?.installOpId).toBe("o");
  });
});

// cinatra#7137: the category belongs to the version, so the journal keeps it beside the digest.
describe("the category of a journaled version", () => {
  it("is written beside the digest and read by it, whatever organization journaled it", async () => {
    const { deps, rows } = makeFakeDeps();
    const op = (name: string, is: string) => ({ installOpId: `op-${name}`, packageName: "@made-up/a", orgId: "org-1", digest: `digest-${name}`, category: { is } });
    await beginInstallOp(op("first", "parcel"), deps);
    expect(rows()[0].category).toEqual({ is: "parcel" });
    await beginInstallOp(op("second", "night-mail"), deps);
    await finalizeInstallOp("op-second", deps);
    const { readInstallCategory } = await import("@/lib/extension-install-ops");
    expect(await readInstallCategory("@made-up/a", "digest-first", deps)).toEqual({ is: "parcel" });
    expect(await readInstallCategory("@made-up/a", "digest-second", deps)).toEqual({ is: "night-mail" });
    expect(await readInstallCategory("@made-up/a", "digest-unknown", deps)).toBeNull();
    expect(await readInstallCategory("@made-up/b", "digest-first", deps)).toBeNull();
    // The same bytes journaled again: the newest row counts.
    await beginInstallOp({ ...op("first", "night-mail"), installOpId: "op-again" }, deps);
    expect(await readInstallCategory("@made-up/a", "digest-first", deps)).toEqual({ is: "night-mail" });
  });
});
