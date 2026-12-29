import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { resolveInstallAnchor, pickSingleActiveRow, type ResolveInstallAnchorDeps } from "@/lib/extension-install-anchor";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps, type InstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { computeRequestedPortsHash } from "@/lib/extension-host-port-grants";

const REGISTRY = "https://registry.cinatra.ai";

describe("resolveInstallAnchor (closes the runtime-loader trust loop)", () => {
  const base: ResolveInstallAnchorDeps = {
    readActiveInstall: async () => ({
      status: "active",
      source: { type: "verdaccio", registryUrl: REGISTRY, integrity: "sha512-abc", contentHash: "deadbeef" },
    }),
    readGrant: async () => ({ status: "approved", approvedPorts: ["settings"], orgId: null }),
    // PRIMARY journal gate satisfied by default so the legacy cases keep asserting
    // the integrity/grant behavior; the journal-specific cases override it.
    readInstallOp: async () => ({ phase: "finalized" }),
  };

  it("returns a full anchor for an active real-pipeline install with an approved grant", async () => {
    const a = await resolveInstallAnchor("@cinatra-ai/foo", base);
    expect(a).toEqual({
      // cinatra#1392 S8: the anchor surfaces the canonical row id (null — this
      // row view omits it).
      installId: null,
      integrity: "sha512-abc",
      contentHash: "deadbeef",
      registryUrl: REGISTRY,
      trustDecision: true,
      approvedPorts: ["settings"],
      version: null,
      signature: null,
      // cinatra#158: the anchor surfaces the finalized op's digest (null when the
      // test's readInstallOp returns no digest).
      digest: null,
      // cinatra#792: the canonical row's kind (null — this row view omits it).
      kind: null,
      closureHash: null,
      // cinatra#1040 S4: the anchor now surfaces the row's default flag; a row
      // view omitting `isDefault` counts as the default (single-version/legacy).
      isDefault: true,
      // owner ruling 2026-07-23: the derived org (falls back to deps.orgId —
      // null here) and the recorded widget-auth token keys (null — this row view
      // omits the column) ride the anchor for the marketplace-install-provenance
      // arm's org-scope veto + P5.
      orgId: null,
      widgetAuthTokenKeys: null,
    });
  });

  it("returns null for a legacy/dispatcher row (placeholder integrity / no content hash)", async () => {
    expect(
      await resolveInstallAnchor("@cinatra-ai/foo", {
        ...base,
        readActiveInstall: async () => ({ status: "active", source: { type: "verdaccio", registryUrl: REGISTRY, integrity: "dispatcher-install" } }),
      }),
    ).toBeNull();
    expect(
      await resolveInstallAnchor("@cinatra-ai/foo", {
        ...base,
        readActiveInstall: async () => ({ status: "active", source: { type: "verdaccio", registryUrl: REGISTRY, integrity: "sha512-abc" } }), // no contentHash
      }),
    ).toBeNull();
  });

  it("returns null when there is no active install row", async () => {
    expect(await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readActiveInstall: async () => null })).toBeNull();
    expect(
      await resolveInstallAnchor("@cinatra-ai/foo", {
        ...base,
        readActiveInstall: async () => ({ status: "archived", source: { type: "verdaccio", integrity: "sha512-x", contentHash: "y" } }),
      }),
    ).toBeNull();
  });

  it("CAPABILITY SPLIT: a PENDING port grant keeps trustDecision TRUE (import-trusted) with ZERO approved ports", async () => {
    // The persisted host trust decision (import-trust) is DECOUPLED
    // from the port grant. An unsigned bootstrap install the pipeline left
    // `pending` must still import (trustDecision stays true) — it just carries no
    // approved ports. Tying trustDecision to grant approval (the pre-fix bug)
    // would wrongly refuse the very bootstrap package the design says must import.
    const a = await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readGrant: async () => ({ status: "pending", approvedPorts: [], orgId: null }) });
    expect(a?.trustDecision).toBe(true);
    expect(a?.approvedPorts).toEqual([]);
  });

  it("CAPABILITY SPLIT: a pending grant that names ports still yields ZERO approved ports (no silent self-grant)", async () => {
    // Defense-in-depth: even if a pending grant row somehow lists ports, an
    // unapproved grant must contribute NONE to approvedPorts.
    const a = await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readGrant: async () => ({ status: "pending", approvedPorts: ["secrets"], orgId: null }) });
    expect(a?.trustDecision).toBe(true);
    expect(a?.approvedPorts).toEqual([]);
  });

  it("approved-with-zero-ports is still trusted (no ports requested)", async () => {
    const a = await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readGrant: async () => ({ status: "approved", approvedPorts: [], orgId: null }) });
    expect(a?.trustDecision).toBe(true);
    expect(a?.approvedPorts).toEqual([]);
  });

  // PRIMARY journal gate — the install-op phase is the authority.
  it("returns null when the install-op journal phase is NOT 'finalized' (half-install)", async () => {
    for (const phase of ["materialized", "granted", "preflighted", "failed", "rolled_back"]) {
      expect(
        await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readInstallOp: async () => ({ phase }) }),
      ).toBeNull();
    }
  });

  it("returns null when there is NO install-op journal row at all", async () => {
    expect(await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readInstallOp: async () => null })).toBeNull();
  });

  it("returns null when the journal reader is absent (pure-fail-closed)", async () => {
    const { readInstallOp: _omit, ...noJournal } = base;
    void _omit;
    expect(await resolveInstallAnchor("@cinatra-ai/foo", noJournal)).toBeNull();
  });

  it("resolves a full anchor only when the journal phase is 'finalized'", async () => {
    const a = await resolveInstallAnchor("@cinatra-ai/foo", { ...base, readInstallOp: async () => ({ phase: "finalized" }) });
    expect(a?.integrity).toBe("sha512-abc");
    expect(a?.trustDecision).toBe(true);
  });

  it("threads the configured orgId to every scoped read (source + journal + grant resolve the SAME scope)", async () => {
    const seen: { active?: string | null; grant?: string | null; op?: string | null } = {};
    const anchor = await resolveInstallAnchor("@cinatra-ai/foo", {
      orgId: "org-42",
      readActiveInstall: async (_pkg, oid) => {
        seen.active = oid;
        return { status: "active", source: { type: "verdaccio", registryUrl: REGISTRY, integrity: "sha512-abc", contentHash: "ch" } };
      },
      readGrant: async (_pkg, oid) => {
        seen.grant = oid;
        return { status: "approved", approvedPorts: ["ui"], orgId: oid };
      },
      readInstallOp: async (_pkg, oid) => {
        seen.op = oid;
        return { phase: "finalized" };
      },
    });
    expect(seen).toEqual({ active: "org-42", grant: "org-42", op: "org-42" });
    expect(anchor?.trustDecision).toBe(true);
    expect(anchor?.approvedPorts).toEqual(["ui"]);
  });

  it("refuses to inherit a GLOBAL grant for an org-scoped install (no cross-scope port escalation)", async () => {
    // org-1 has an active source + finalized journal, but ONLY a global
    // (org_id IS NULL) approved grant exists — the org install is still
    // import-trusted (the install record IS the persisted decision),
    // but it must NOT inherit the global grant's PORTS.
    const anchor = await resolveInstallAnchor("@cinatra-ai/foo", {
      orgId: "org-1",
      readActiveInstall: async () => ({ status: "active", source: { type: "verdaccio", registryUrl: REGISTRY, integrity: "sha512-abc", contentHash: "ch" } }),
      readInstallOp: async () => ({ phase: "finalized" }),
      readGrant: async () => ({ status: "approved", approvedPorts: ["db", "secrets"], orgId: null }),
    });
    expect(anchor?.trustDecision).toBe(true); // import-trust is decoupled from the port grant
    expect(anchor?.approvedPorts).toEqual([]); // but ZERO ports cross the org boundary
  });
});

describe("pickSingleActiveRow (fail-closed canonical-row resolution)", () => {
  const r = (id: string, status: string, organizationId: string | null) => ({ id, status, organizationId });
  it("returns the single active row for the exact org scope", () => {
    expect(pickSingleActiveRow([r("a", "active", "org-1")], "org-1")?.id).toBe("a");
  });
  it("returns null when none match the org", () => {
    expect(pickSingleActiveRow([r("a", "active", "org-2")], "org-1")).toBeNull();
    expect(pickSingleActiveRow([], "org-1")).toBeNull();
  });
  it("fails CLOSED (null) on ambiguous >1 active rows in the same scope", () => {
    expect(pickSingleActiveRow([r("a", "active", "org-1"), r("b", "active", "org-1")], "org-1")).toBeNull();
  });
  it("ignores non-active rows when counting", () => {
    expect(pickSingleActiveRow([r("a", "active", "org-1"), r("b", "archived", "org-1")], "org-1")?.id).toBe("a");
  });
  it("matches the global (null-org) scope distinctly from any org", () => {
    expect(pickSingleActiveRow([r("g", "active", null), r("o", "active", "org-1")], null)?.id).toBe("g");
  });
});

describe("installExtensionFromRegistry — capability split (signed auto-grants; bootstrap stays pending)", () => {
  // Default deps: an UNSIGNED package from the trusted marketplace host. Under the
  // capability split this is `trusted-bootstrap` → imports, but its ports
  // stay PENDING and its DDL does not auto-run.
  function fakeDeps(overrides: Partial<InstallPipelineDeps> = {}) {
    const order: string[] = [];
    const calls = {
      provenance: [] as unknown[],
      requested: [] as unknown[],
      approved: [] as unknown[],
      journal: [] as Array<{ kind: string; phase?: string }>,
    };
    const deps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/digest", digest: "digest", integrity: "sha512-abc", contentHash: "ch" }),
      readRequestedPorts: async () => ["settings", "secrets"],
      recordProvenance: async (i) => { order.push("provenance"); calls.provenance.push(i); },
      recordRequestedGrant: async (i) => { order.push("requested"); calls.requested.push(i); },
      approveGrant: async (i) => { order.push("approved"); calls.approved.push(i); },
      beginInstallOp: async () => { order.push("begin"); calls.journal.push({ kind: "begin" }); },
      advanceInstallOpPhase: async (i) => { order.push(`phase:${i.phase}`); calls.journal.push({ kind: "advance", phase: i.phase }); },
      // cinatra#158: the happy-path finalize is the SUPERSESSION seam; record it
      // as phase:finalized so existing order/journal assertions still hold.
      finalizeInstallOp: async () => { order.push("phase:finalized"); calls.journal.push({ kind: "advance", phase: "finalized" }); },
      ...overrides,
    };
    return { deps, calls, order };
  }

  // Make a package `trusted-signed`: produce a valid Ed25519 signature over
  // {packageName, version, integrity} and register the matching public key so
  // `resolveSignatureVerdict` (read by the pipeline) returns true.
  function withSignedDeps(
    packageName: string,
    version: string,
    integrity: string,
    overrides: Partial<InstallPipelineDeps> = {},
  ) {
    const kp = generateExtensionSigningKeyPair();
    const signature = signExtension({ packageName, version, integrity }, kp.privateKeyPkcs8DerB64);
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    return fakeDeps({
      resolveIntegrity: async () => ({ integrity, registryUrl: REGISTRY, signature }),
      ...overrides,
    });
  }

  afterEach(() => {
    delete process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS;
    delete process.env.CINATRA_EXTENSION_REQUIRE_SIGNATURES;
  });

  it("threads the caller's expectedKind into the materializer (cinatra#791: kind-segregated store placement)", async () => {
    const seen: unknown[] = [];
    const { deps } = fakeDeps({
      materialize: async (i) => {
        seen.push(i.expectedKind);
        return { storeDir: "/store/foo/digest", digest: "digest", integrity: "sha512-abc", contentHash: "ch" };
      },
    });
    await installExtensionFromRegistry(
      { packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null, expectedKind: "artifact" },
      deps,
    );
    expect(seen).toEqual(["artifact"]);
  });

  it("AUTO-APPROVES a trusted-SIGNED package and carries the signature into provenance", async () => {
    const { deps, calls } = withSignedDeps("@cinatra-ai/foo", "1.0.0", "sha512-abc");
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null, actorUserId: "u1" }, deps);
    expect(r.grantStatus).toBe("approved");
    expect(calls.approved).toEqual([{ packageName: "@cinatra-ai/foo", orgId: null, approvedPorts: ["settings", "secrets"], requestedPorts: ["settings", "secrets"], approvedBy: "u1" }]);
    expect(calls.requested).toEqual([{ packageName: "@cinatra-ai/foo", orgId: null, requestedPorts: ["settings", "secrets"] }]);
    expect(calls.provenance).toHaveLength(1);
    expect(calls.provenance[0]).toMatchObject({ packageName: "@cinatra-ai/foo", integrity: "sha512-abc", contentHash: "ch", signature: expect.any(String) });
  });

  it("CAPABILITY SPLIT: an UNSIGNED bootstrap-trusted package stays PENDING (no privileged self-grant) but still finalizes", async () => {
    const { deps, calls } = fakeDeps();
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(r.grantStatus).toBe("pending");
    expect(calls.approved).toEqual([]);
    expect(calls.requested).toHaveLength(1);
    expect(calls.provenance).toHaveLength(1);
    expect(calls.journal).toEqual([
      { kind: "begin" },
      { kind: "advance", phase: "granted" },
      { kind: "advance", phase: "finalized" },
    ]);
  });

  it("CAPABILITY SPLIT: a SIGNED package runs its declared host DDL (applyMigrations)", async () => {
    const migrated: unknown[] = [];
    const { deps } = withSignedDeps("@cinatra-ai/foo", "1.0.0", "sha512-abc", {
      applyMigrations: async (i) => { migrated.push(i); },
    });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(migrated).toHaveLength(1);
  });

  it("CAPABILITY SPLIT: an UNSIGNED bootstrap package runs NO host DDL (applyMigrations NOT called)", async () => {
    const migrated: unknown[] = [];
    const { deps } = fakeDeps({ applyMigrations: async (i) => { migrated.push(i); } });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(migrated).toEqual([]);
  });

  it("writes recordProvenance LATE — AFTER the requested grant + the auto-approve, just before finalize (signed)", async () => {
    const { deps, order } = withSignedDeps("@cinatra-ai/foo", "1.0.0", "sha512-abc");
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    const provIdx = order.indexOf("provenance");
    expect(order.indexOf("requested")).toBeLessThan(provIdx);
    expect(order.indexOf("approved")).toBeLessThan(provIdx);
    expect(provIdx).toBeLessThan(order.indexOf("phase:finalized"));
    expect(order.indexOf("phase:finalized")).toBe(order.length - 1);
    expect(order.indexOf("begin")).toBeLessThan(order.indexOf("requested"));
  });

  it("drives the journal phases begin → granted → finalized in order (bootstrap)", async () => {
    const { deps, calls } = fakeDeps();
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(calls.journal).toEqual([
      { kind: "begin" },
      { kind: "advance", phase: "granted" },
      { kind: "advance", phase: "finalized" },
    ]);
  });

  it("SIGNATURE PROPAGATION: a dist-tag install binds the RESOLVED version (signature + provenance + result), not the caller's tag", async () => {
    // resolveIntegrity resolves the "latest" tag to the concrete 2.0.0 and returns
    // a signature over the RESOLVED version. Register the matching key: the verdict
    // must verify the payload bound to "2.0.0" (a payload bound to "latest" would
    // NOT verify), so an `approved` grant proves the pipeline used resolvedVersion.
    const kp = generateExtensionSigningKeyPair();
    const signature = signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-abc" }, kp.privateKeyPkcs8DerB64);
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    const { deps, calls } = fakeDeps({
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY, signature, resolvedVersion: "2.0.0" }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "latest", orgId: null, actorUserId: "u1" }, deps);
    expect(r.version).toBe("2.0.0"); // the RESOLVED version, not "latest"
    expect(r.grantStatus).toBe("approved"); // signed against the resolved-version payload
    expect(calls.provenance[0]).toMatchObject({ version: "2.0.0", signature: expect.any(String) });
  });

  it("carries an additive attestedSha256 through to recordProvenance when resolveIntegrity returns one", async () => {
    const { deps, calls } = fakeDeps({ resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY, sha256: "abc123" }) });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(calls.provenance).toEqual([
      // cinatra#792: the forward provenance write binds the materialized digest
      // as the row's DB-authoritative activeDigest.
      { packageName: "@cinatra-ai/foo", orgId: null, version: "1.0.0", registryUrl: REGISTRY, integrity: "sha512-abc", contentHash: "ch", attestedSha256: "abc123", digest: "digest" },
    ]);
  });

  it("REFUSES a package from a NON-trusted-activation-host registry before any commit", async () => {
    // This used to install and merely leave the grant pending, which is how a
    // package that could never activate ended up live. A host that does not
    // admit the registry is a refusal, not a degraded install.
    const { deps, calls } = fakeDeps({
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: "https://evil.example" }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/refused before anything was committed/i);
    expect(calls.approved).toEqual([]);
    expect(calls.provenance).toEqual([]);
  });

  it("propagates the materialized provenance into the result", async () => {
    const { deps } = fakeDeps();
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: "org1" }, deps);
    expect(r).toMatchObject({ storeDir: "/store/foo/digest", integrity: "sha512-abc", contentHash: "ch", requestedPorts: ["settings", "secrets"] });
  });

  it("works with inert journal hooks (no-op deps); signed → approved", async () => {
    // cinatra#158: the journal deps are now REQUIRED — "omitted" is expressed as the
    // test factory's inert no-op defaults rather than `undefined`.
    const noop = async () => undefined;
    const { deps } = withSignedDeps("@cinatra-ai/foo", "1.0.0", "sha512-abc", {
      beginInstallOp: noop,
      advanceInstallOpPhase: noop,
      finalizeInstallOp: noop,
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(r.grantStatus).toBe("approved");
  });
});

describe("installExtensionFromRegistry — APPEND-ONLY journal unwind on a FAILED hot-update (cinatra#158)", () => {
  // A DI-faked APPEND-ONLY install-op journal: ONE ROW PER ATTEMPT (keyed by
  // install_op_id). `beginInstallOp` APPENDS (never destroys a sibling op);
  // `finalizeInstallOp` is the SUPERSESSION seam (demote the prior finalized op for
  // the (pkg,org) to `superseded`, promote this one); `readInstallOp` is the ANCHOR
  // reader (the single finalized op, else the latest attempt). So a failed update
  // leaves the OLD finalized op INTACT with ZERO journal restore — only the NEW op
  // is terminalized.
  function fakeJournal(seed?: { installOpId: string; phase: string; digest: string | null }) {
    type Row = { installOpId: string; packageName: string; orgId: string | null; phase: string; digest: string | null; seq: number };
    const rows: Row[] = [];
    let seq = 0;
    if (seed) rows.push({ ...seed, packageName: "@cinatra-ai/foo", orgId: null, seq: seq++ });
    const begins: Array<{ installOpId: string; digest: string | null }> = [];
    const advances: Array<{ installOpId: string; phase: string }> = [];
    const scope = (pkg: string, org: string | null) => `${pkg}::${org ?? "(global)"}`;

    const journalDeps: Partial<InstallPipelineDeps> = {
      beginInstallOp: async (i) => {
        const existing = rows.find((r) => r.installOpId === i.installOpId);
        if (existing) { existing.phase = "materialized"; existing.digest = i.digest ?? null; }
        else rows.push({ installOpId: i.installOpId, packageName: i.packageName, orgId: i.orgId, phase: "materialized", digest: i.digest ?? null, seq: seq++ });
        begins.push({ installOpId: i.installOpId, digest: i.digest ?? null });
      },
      advanceInstallOpPhase: async (i) => {
        const row = rows.find((r) => r.installOpId === i.installOpId);
        if (row) { row.phase = i.phase; if (i.digest !== undefined) row.digest = i.digest; }
        advances.push({ installOpId: i.installOpId, phase: i.phase });
      },
      // SUPERSESSION seam: demote the prior finalized op for the scope, promote self.
      finalizeInstallOp: async (id) => {
        const self = rows.find((r) => r.installOpId === id);
        if (!self) throw new Error(`finalize: no row ${id}`);
        for (const r of rows) {
          if (r.installOpId !== id && scope(r.packageName, r.orgId) === scope(self.packageName, self.orgId) && r.phase === "finalized") r.phase = "superseded";
        }
        self.phase = "finalized";
        advances.push({ installOpId: id, phase: "finalized" });
      },
      // ANCHOR reader: the single finalized op for the scope, else the latest attempt.
      readInstallOp: async (pkg, org) => {
        const matching = rows.filter((r) => scope(r.packageName, r.orgId) === scope(pkg, org));
        const fin = matching.find((r) => r.phase === "finalized");
        const pick = fin ?? [...matching].sort((a, b) => b.seq - a.seq)[0];
        return pick ? { installOpId: pick.installOpId, phase: pick.phase, digest: pick.digest } : null;
      },
    };
    return { journalDeps, rows, begins, advances, scope };
  }

  function baseDeps(over: Partial<InstallPipelineDeps>): InstallPipelineDeps {
    return {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/new-digest", digest: "new-digest", integrity: "sha512-new", contentHash: "ch-new" }),
      readRequestedPorts: async () => ["settings"],
      recordProvenance: async () => {},
      recordRequestedGrant: async () => {},
      approveGrant: async () => {},
      ...over,
    };
  }

  afterEach(() => {
    delete process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS;
    delete process.env.CINATRA_EXTENSION_REQUIRE_SIGNATURES;
  });

  it("LEAVES the OLD finalized op INTACT (no journal restore) + terminalizes the NEW op when recordProvenance throws on an UPDATE", async () => {
    const { journalDeps, rows, begins, advances, scope } = fakeJournal({ installOpId: "old-op", phase: "finalized", digest: "old-digest" });
    const deps = baseDeps({
      ...journalDeps,
      recordProvenance: async () => { throw new Error("provenance write failed mid-update"); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow("provenance write failed mid-update");

    // The OLD finalized op is UNTOUCHED — still the anchor (append-only never destroyed it).
    const old = rows.find((r) => r.installOpId === "old-op");
    expect(old).toMatchObject({ phase: "finalized", digest: "old-digest" });
    // The NEW attempt's op is TERMINALIZED (rolled_back) — never mistaken for the anchor.
    const matching = rows.filter((r) => scope(r.packageName, r.orgId) === scope("@cinatra-ai/foo", null));
    const newOp = matching.find((r) => r.installOpId !== "old-op");
    expect(newOp?.phase).toBe("rolled_back");
    // The OLD op was NEVER re-begun and NEVER re-finalized (the deleted choreography).
    expect(begins).not.toContainEqual(expect.objectContaining({ installOpId: "old-op" }));
    expect(advances).not.toContainEqual({ installOpId: "old-op", phase: "finalized" });
  });

  it("restores the OLD grant on an UPDATE pre-finalize throw (separate durable state the journal does not undo)", async () => {
    const { journalDeps, rows } = fakeJournal({ installOpId: "old-op", phase: "finalized", digest: "old-digest" });
    const restoredGrants: unknown[] = [];
    const PRIOR_GRANT = {
      orgId: null,
      status: "approved",
      approvedPorts: ["settings"],
      requestedPortsHash: computeRequestedPortsHash(["settings", "secrets"]),
      approvedBy: "admin-old",
    };
    const deps = baseDeps({
      ...journalDeps,
      readRequestedPorts: async () => ["settings"],
      readGrantForScope: async () => ({ ...PRIOR_GRANT }),
      restoreGrant: async (i) => { restoredGrants.push(i); },
      recordProvenance: async () => { throw new Error("provenance write failed mid-update"); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow("provenance write failed mid-update");

    // OLD finalized op intact (no journal restore); the OLD grant row IS restored.
    expect(rows.find((r) => r.installOpId === "old-op")).toMatchObject({ phase: "finalized" });
    expect(restoredGrants).toEqual([
      {
        packageName: "@cinatra-ai/foo",
        orgId: null,
        status: "approved",
        approvedPorts: ["settings"],
        requestedPortsHash: computeRequestedPortsHash(["settings", "secrets"]),
        approvedBy: "admin-old",
      },
    ]);
  });

  it("a FRESH install pre-finalize throw does NOT restore a grant (no priorGrant captured)", async () => {
    const { journalDeps } = fakeJournal(/* no prior op */);
    const restoredGrants: unknown[] = [];
    const deps = baseDeps({
      ...journalDeps,
      readGrantForScope: async () => ({ orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: "x", approvedBy: "a" }),
      restoreGrant: async (i) => { restoredGrants.push(i); },
      recordProvenance: async () => { throw new Error("provenance write failed on fresh install"); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow("provenance write failed on fresh install");

    expect(restoredGrants, "no grant restore on a fresh-install failure").toEqual([]);
  });

  it("emits a structured operational event when a durable-restore step FAILS (cinatra#158 (d))", async () => {
    const { journalDeps } = fakeJournal({ installOpId: "old-op", phase: "finalized", digest: "old-digest" });
    const events: unknown[] = [];
    const deps = baseDeps({
      ...journalDeps,
      readGrantForScope: async () => ({ orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: computeRequestedPortsHash(["settings", "secrets"]), approvedBy: "admin-old" }),
      // The grant RESTORE itself fails → the structured event must fire.
      restoreGrant: async () => { throw new Error("grant restore failed"); },
      recordProvenance: async () => { throw new Error("provenance write failed mid-update"); },
      emitOperationalEvent: (e) => { events.push(e); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow("provenance write failed mid-update");

    expect(events).toContainEqual(
      expect.objectContaining({
        event: "install_durable_restore_failed",
        packageName: "@cinatra-ai/foo",
        step: "grant",
        scope: "pre-finalize",
      }),
    );
  });

  it("LEAVES the OLD finalized op intact when approveGrant throws on an UPDATE (signed)", async () => {
    const kp = generateExtensionSigningKeyPair();
    const signature = signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-new" }, kp.privateKeyPkcs8DerB64);
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    const { journalDeps, rows, advances } = fakeJournal({ installOpId: "old-op", phase: "finalized", digest: "old-digest" });
    const deps = baseDeps({
      ...journalDeps,
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY, signature }),
      approveGrant: async () => { throw new Error("grant approval failed mid-update"); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow("grant approval failed mid-update");

    expect(rows.find((r) => r.installOpId === "old-op")).toMatchObject({ phase: "finalized", digest: "old-digest" });
    expect(advances).not.toContainEqual({ installOpId: "old-op", phase: "finalized" });
  });

  it("terminalizes the NEW op on a FRESH install post-begin failure — leaves it for the dispatcher", async () => {
    const { journalDeps, rows, begins, advances, scope } = fakeJournal(/* no prior op */);
    const deps = baseDeps({
      ...journalDeps,
      recordProvenance: async () => { throw new Error("provenance write failed on fresh install"); },
    });

    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow("provenance write failed on fresh install");

    // No prior finalized op; THIS attempt's op is terminalized (rolled_back) — the
    // boot sweep treats it as settled, the dispatcher re-runs the pipeline via the
    // journal-aware non-finalized check. There is exactly one begin (this attempt).
    const matching = rows.filter((r) => scope(r.packageName, r.orgId) === scope("@cinatra-ai/foo", null));
    expect(matching).toHaveLength(1);
    expect(matching[0]?.phase).toBe("rolled_back");
    expect(begins).toHaveLength(1);
    expect(advances).not.toContainEqual(expect.objectContaining({ phase: "finalized" }));
  });
});

describe("installExtensionFromRegistry — hot-UPDATE probe == activation's EFFECTIVE grant (HIGH fix)", () => {
  // The pre-finalize probe (`verifyActivatableBeforeFinalize`) must receive the
  // ports the NEW digest will ACTUALLY activate with — EXACTLY what activation
  // grants AFTER `recordRequestedGrant` + the anchor's exact-scope resolution.
  // The probe reads the EXACT-(package, org)-scoped grant ROW (no global fallback)
  // and counts its ports ONLY when it is approved AND its requested-ports hash
  // still matches the in-flight request:
  //   - trusted-SIGNED (autoGrantPrivileged): requestedPorts (it self-grants them);
  //   - bootstrap, exact-org approved grant + SAME requested hash: those ports;
  //   - bootstrap, exact-org approved grant but DIFFERENT requested ports: [] (the
  //     grant will be reset to pending by recordRequestedGrant);
  //   - org install with ONLY a global grant: [] (no cross-scope inheritance);
  //   - bootstrap, no grant / dep omitted: [].
  // The probe always returns `{ supersedes:true, ok:true }` here (an UPDATE that
  // activates fine) so the install finalizes; we capture the `approvedPorts` it
  // was handed.
  const REQUESTED = ["settings", "secrets"];
  // The hash the in-flight requested ports (REQUESTED) produce — a grant carrying
  // THIS hash is "unchanged" and keeps its approval; any other hash is "changed".
  const SAME_HASH = computeRequestedPortsHash(REQUESTED);
  const DIFFERENT_HASH = computeRequestedPortsHash(["settings"]); // a prior, narrower request

  type GrantRow = { orgId: string | null; status: string; approvedPorts: string[]; requestedPortsHash: string };

  function probeCapturingDeps(over: Partial<InstallPipelineDeps> = {}) {
    const probeApprovedPorts: string[][] = [];
    const deps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/new-digest", digest: "new-digest", integrity: "sha512-new", contentHash: "ch-new" }),
      readRequestedPorts: async () => [...REQUESTED],
      recordProvenance: async () => {},
      recordRequestedGrant: async () => {},
      approveGrant: async () => {},
      // An UPDATE whose new digest activates fine — capture the ports it was probed with.
      verifyActivatableBeforeFinalize: async (i) => {
        probeApprovedPorts.push([...i.approvedPorts]);
        return { supersedes: true, ok: true };
      },
      ...over,
    };
    return { deps, probeApprovedPorts };
  }

  // The unsigned bootstrap path is opt-IN now; these tests exercise the
  // bootstrap UPDATE probe, so opt in explicitly.
  beforeEach(() => {
    process.env.CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP = "true";
  });
  afterEach(() => {
    delete process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS;
    delete process.env.CINATRA_EXTENSION_REQUIRE_SIGNATURES;
    delete process.env.CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP;
  });

  it("(b) BOOTSTRAP update, exact-org grant APPROVED + SAME requested hash → probes those approved ports (== activation)", async () => {
    // The grant's stored hash matches the in-flight request, so recordRequestedGrant
    // leaves the approval untouched → activation honors it → the probe must too.
    const readScopeCalls: Array<{ packageName: string; orgId: string | null }> = [];
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (packageName, orgId): Promise<GrantRow | null> => {
        readScopeCalls.push({ packageName, orgId });
        return { orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: SAME_HASH };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    // Bootstrap stays pending (no auto self-grant) — the intent is preserved.
    expect(r.grantStatus).toBe("pending");
    // The probe saw the EXACT-scope approved ports, NOT [].
    expect(probeApprovedPorts).toEqual([["settings"]]);
    expect(readScopeCalls).toEqual([{ packageName: "@cinatra-ai/foo", orgId: null }]);
  });

  it("(c) BOOTSTRAP update, exact-org grant APPROVED but DIFFERENT requested ports → probes [] (recordRequestedGrant will reset to pending)", async () => {
    // The in-flight request changed the requested-ports hash, so recordRequestedGrant
    // will RESET the grant to pending → activation gets no ports → the probe must be [].
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (): Promise<GrantRow | null> => ({
        orgId: null,
        status: "approved",
        approvedPorts: ["settings"],
        requestedPortsHash: DIFFERENT_HASH,
      }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.grantStatus).toBe("pending");
    expect(probeApprovedPorts).toEqual([[]]);
  });

  it("(d) ORG-scoped install with ONLY a GLOBAL grant → probes [] (no cross-scope inheritance — matches the anchor)", async () => {
    // The exact-scope reader returns the global (org_id IS NULL) row only because
    // the test stub falls back; the pipeline must REJECT it (grant.orgId !== input.orgId)
    // exactly as resolveInstallAnchor does → []. Even though it is approved + same hash.
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (): Promise<GrantRow | null> => ({
        orgId: null, // a GLOBAL grant — wrong scope for an org-scoped install
        status: "approved",
        approvedPorts: ["secrets"],
        requestedPortsHash: SAME_HASH,
      }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: "org1" }, deps);
    expect(r.grantStatus).toBe("pending");
    expect(probeApprovedPorts).toEqual([[]]); // ZERO ports cross the org boundary
  });

  it("(e) BOOTSTRAP update, NO grant row → probes [] (genuinely pending / no ports)", async () => {
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (): Promise<GrantRow | null> => null,
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.grantStatus).toBe("pending");
    expect(probeApprovedPorts).toEqual([[]]);
  });

  it("(e) BOOTSTRAP update with NO readGrantForScope dep wired (legacy) → probes [] (unchanged fallback)", async () => {
    const { deps, probeApprovedPorts } = probeCapturingDeps(); // readGrantForScope omitted
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(probeApprovedPorts).toEqual([[]]);
  });

  it("BOOTSTRAP update, exact-org grant PENDING (same hash) → probes [] (only an APPROVED grant counts)", async () => {
    // A pending grant carries the right hash but is not yet approved → activation
    // grants nothing → the probe must be [] (mirrors the anchor's status check).
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (): Promise<GrantRow | null> => ({
        orgId: null,
        status: "pending",
        approvedPorts: [],
        requestedPortsHash: SAME_HASH,
      }),
    });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(probeApprovedPorts).toEqual([[]]);
  });

  it("(a) SIGNED update (autoGrantPrivileged) → probes requestedPorts (unchanged), NOT the existing grant", async () => {
    // A trusted-signed package self-grants its requested ports this install, so the
    // probe must use requestedPorts — and must NOT consult readGrantForScope.
    const kp = generateExtensionSigningKeyPair();
    const signature = signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-new" }, kp.privateKeyPkcs8DerB64);
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    let readScopeCalled = false;
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY, signature }),
      readGrantForScope: async (): Promise<GrantRow | null> => {
        readScopeCalled = true;
        return { orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: SAME_HASH };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null, actorUserId: "u1" }, deps);
    expect(r.grantStatus).toBe("approved"); // signed → auto-granted
    expect(probeApprovedPorts).toEqual([[...REQUESTED]]);
    // The signed path uses requestedPorts directly — it never reads the existing grant.
    expect(readScopeCalled).toBe(false);
  });

  it("BOOTSTRAP update threads the orgId through to readGrantForScope (scoped resolution)", async () => {
    const readScopeCalls: Array<{ packageName: string; orgId: string | null }> = [];
    const { deps, probeApprovedPorts } = probeCapturingDeps({
      readGrantForScope: async (packageName, orgId): Promise<GrantRow | null> => {
        readScopeCalls.push({ packageName, orgId });
        // An exact-org-scoped, approved grant whose hash matches the request.
        return { orgId: "org1", status: "approved", approvedPorts: ["secrets"], requestedPortsHash: SAME_HASH };
      },
    });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: "org1" }, deps);
    expect(readScopeCalls).toEqual([{ packageName: "@cinatra-ai/foo", orgId: "org1" }]);
    expect(probeApprovedPorts).toEqual([["secrets"]]);
  });
});

// ===========================================================================
// DESIGN B — ATOMIC HOT-UPDATE WITH DURABLE-ROLLBACK-FIRST (pipeline DI).
//
// The pre-finalize probe is NO LONGER the safety boundary; the post-commit
// `activateUpdateWithRollback` is. These DI tests prove the pipeline:
//   - routes an UPDATE (prior finalized op + a superseding digest) through
//     `activateUpdateWithRollback`, NOT `activateInProcess`;
//   - CAPTURES the prior source + prior grant (BEFORE provenance overwrites them)
//     and builds a `restoreDurableAnchor` closure that re-records OLD provenance,
//     restores the OLD finalized journal op, and restores the OLD grant;
//   - surfaces `{ rolledBack:true, activated:false }` (NOT update success) when the
//     activator rolls back;
//   - leaves a FRESH install on the plain `activateInProcess` path (no rollback).
// ===========================================================================
describe("installExtensionFromRegistry — Design B durable-rollback routing + restore closure", () => {
  function updateBaseDeps(over: Partial<InstallPipelineDeps>): InstallPipelineDeps {
    return {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/new-digest", digest: "new-digest", integrity: "sha512-new", contentHash: "ch-new" }),
      readRequestedPorts: async () => ["settings"],
      recordProvenance: async () => {},
      recordRequestedGrant: async () => {},
      approveGrant: async () => {},
      beginInstallOp: async () => {},
      advanceInstallOpPhase: async () => {},
      finalizeInstallOp: async () => {},
      // A prior FINALIZED op with a DIFFERENT digest = a real superseding UPDATE.
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "old-digest" }),
      ...over,
    };
  }

  afterEach(() => {
    delete process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS;
    delete process.env.CINATRA_EXTENSION_REQUIRE_SIGNATURES;
  });

  it("UPDATE routes to activateUpdateWithRollback (NOT activateInProcess); a ROLLED-BACK update returns rolledBack:true/activated:false (NOT success)", async () => {
    let freshCalled = false;
    let updateCalled = false;
    const deps = updateBaseDeps({
      activateInProcess: async () => {
        freshCalled = true;
        return { activated: true };
      },
      activateUpdateWithRollback: async () => {
        updateCalled = true;
        // The new digest failed live activation → durable rollback to OLD.
        return { activated: false, rolledBack: true, reason: "failed:register-threw:live-only-boom" };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(updateCalled, "an UPDATE routes through the rollback activator").toBe(true);
    expect(freshCalled, "the fresh-install activator is NOT used for an update").toBe(false);
    // The install row COMMITTED (installed:true) but the UPDATE did NOT take.
    expect(r.installed).toBe(true);
    expect(r.activated).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.reason).toContain("register-threw:live-only-boom");
  });

  const COPY_OP = { installOpId: "copy-op", phase: "finalized", digest: "copy-digest", ofCopy: true };

  it("an install beside a finished copy is no update of it: the copy is not handed over as the replaced version (cinatra#8353)", async () => {
    const calls: string[] = [];
    const finalized: string[] = [];
    const deps = updateBaseDeps({
      readInstallOp: async () => COPY_OP,
      finalizeInstallOp: async (id) => void finalized.push(id),
      activateInProcess: async () => (calls.push("fresh"), { activated: false, reason: "register-threw" }),
      activateUpdateWithRollback: async () => (calls.push("update"), { activated: false, rolledBack: true }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(calls).toEqual(["fresh"]);
    expect(r).toMatchObject({ installed: true, activated: false, reason: "register-threw" });
    expect(r.rolledBack).toBeUndefined();
    expect(finalized).toHaveLength(1);
    expect(finalized).not.toContain("copy-op");
  });

  it("an install beside a finished copy that fails before the finalize gives the shared grants back as they were (cinatra#8353)", async () => {
    const grant = { orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: "copy-hash", approvedBy: "u1" };
    const restored: unknown[] = [];
    const deps = updateBaseDeps({
      readInstallOp: async () => COPY_OP,
      readGrantForScope: async () => grant as never,
      restoreGrant: async (g) => void restored.push(g),
      readWidgetAuthTokenKeys: async () => ["acme.key"],
      readOwnershipGrant: async () => ({ status: "approved", manifestBindingHash: "h", approvedBy: "u1" }) as never,
      restoreOwnershipGrant: async (g) => void restored.push(g),
      revokeOwnershipGrant: async () => void restored.push("revoked"),
      recordProvenance: async () => { throw new Error("no write"); },
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow("no write");
    expect(restored).toEqual([
      { packageName: "@cinatra-ai/foo", orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: "copy-hash", approvedBy: "u1" },
      { packageName: "@cinatra-ai/foo", orgId: null, tokenConfigKey: "acme.key", status: "approved", manifestBindingHash: "h", approvedBy: "u1" },
    ]);
  });

  // The rights a package has at one place, in memory, with the rules of the real stores:
  // a changed request resets the approval, a signed version approves its own.
  function rightsOfACopy(ports: { orgId: null; status: string; approvedPorts: string[]; requestedPortsHash: string; approvedBy: string | null }, over: Partial<InstallPipelineDeps>) {
    const keys = new Map<string, string>([["acme.kept", "pending"]]);
    const rights = { ports, keys };
    const seen: string[] = [];
    const deps = updateBaseDeps({
      readInstallOp: async () => COPY_OP,
      readRequestedPorts: async () => ["mcp"],
      readPortsOfCopies: async () => ["settings"],
      readGrantForScope: async () => ({ ...rights.ports }) as never,
      recordRequestedGrant: async (g) => {
        rights.ports = { ...ports, status: "pending", approvedPorts: [], requestedPortsHash: g.requestedPorts.join(), approvedBy: null };
      },
      approveGrant: async (g) => {
        rights.ports = { ...rights.ports, status: "approved", approvedPorts: [...g.approvedPorts], approvedBy: g.approvedBy };
      },
      restoreGrant: async (g) => {
        rights.ports = { orgId: g.orgId, status: g.status, approvedPorts: [...g.approvedPorts], requestedPortsHash: g.requestedPortsHash, approvedBy: g.approvedBy } as never;
      },
      readWidgetAuthTokenKeys: async () => ["acme.kept", "acme.added"],
      readOwnershipGrant: async (_p, _o, key) => (keys.has(key) ? { status: keys.get(key), manifestBindingHash: "h", approvedBy: null } : null) as never,
      recordRequestedOwnershipGrant: async (g) => void (keys.has(g.tokenConfigKey) || keys.set(g.tokenConfigKey, "pending")),
      approveOwnershipGrant: async (g) => void keys.set(g.tokenConfigKey, "approved"),
      restoreOwnershipGrant: async (g) => void keys.set(g.tokenConfigKey, g.status),
      revokeOwnershipGrant: async (g) => void keys.set(g.tokenConfigKey, "revoked"),
      activateInProcess: async () => (seen.push(rights.ports.status), { activated: false, reason: "register-threw" }),
      ...over,
    });
    return { rights, keys, seen, deps };
  }
  const install = (deps: InstallPipelineDeps) =>
    installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null, actorUserId: "u1" }, deps);

  for (const signed of [true, false]) {
    const signature = () => {
      const kp = generateExtensionSigningKeyPair();
      process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
      return signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-new" }, kp.privateKeyPkcs8DerB64);
    };
    // Signed: nobody approved the ports of the copy. Not signed: a person did.
    const before = { orgId: null, status: signed ? "pending" : "approved", approvedPorts: signed ? [] : ["settings"], requestedPortsHash: "settings", approvedBy: signed ? null : "admin" };
    const road = (): Partial<InstallPipelineDeps> =>
      signed ? { resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY, signature: signature() }) } : {};

    it.each<[string, Partial<InstallPipelineDeps>]>([
      ["answers that it failed", {}],
      ["throws", { activateInProcess: async () => { throw new Error("start threw"); } }],
    ])(`a ${signed ? "signed" : "not signed"} default beside a copy whose start %s leaves no rights behind (cinatra#8353)`, async (_how, over) => {
      const { rights, keys, seen, deps } = rightsOfACopy(before, { ...road(), ...over });
      expect(await install(deps)).toMatchObject({ installed: true, activated: false });
      // The new version really had other rights when it was started.
      if (!over.activateInProcess) expect(seen).toEqual([signed ? "approved" : "pending"]);
      expect(rights.ports).toEqual(before);
      expect([...keys]).toEqual([["acme.kept", "pending"], ["acme.added", "revoked"]]);
    });

    // The first attempt leaves a finished journal entry of the default, so the second looks like an update.
    it(`a ${signed ? "signed" : "not signed"} default beside a copy whose start fails twice leaves no rights behind (cinatra#8353)`, async () => {
      let op: { installOpId: string; phase: string; digest: string; ofCopy?: boolean } = COPY_OP;
      const { rights, keys, seen, deps } = rightsOfACopy(before, {
        ...road(),
        readInstallOp: async () => op,
        finalizeInstallOp: async (installOpId) => void (op = { installOpId, phase: "finalized", digest: "new-digest" }),
      });
      for (const attempt of [1, 2]) {
        expect(await install(deps)).toMatchObject({ installed: true, activated: false, digest: op.digest });
        expect(op.ofCopy).toBeUndefined();
        expect(seen).toEqual(Array(attempt).fill(signed ? "approved" : "pending"));
        expect(rights.ports).toEqual(before);
        expect([...keys]).toEqual([["acme.kept", "pending"], ["acme.added", "revoked"]]);
      }
    });

    it.each<[string, Partial<InstallPipelineDeps>]>([
      ["that starts", { activateInProcess: async () => ({ activated: true }) }],
      ["that has nothing to start", { activateInProcess: async () => ({ activated: false, nothingToStart: true, reason: "metadata-only-kind" }) }],
    ])(`a ${signed ? "signed" : "not signed"} default beside a copy %s keeps its own rights (cinatra#8353)`, async (_how, over) => {
      const { rights, keys, deps } = rightsOfACopy(before, { ...road(), ...over });
      await install(deps);
      expect(rights.ports).toMatchObject({ requestedPortsHash: "mcp,settings", status: signed ? "approved" : "pending", approvedPorts: signed ? ["mcp"] : [] });
      expect(keys.get("acme.added")).toBe(signed ? "approved" : "pending");
    });
  }

  // One row of approved ports for all versions: the copy keeps what it asks for.
  it.each<[string, boolean, string, string[], string[], string[], string, string[]]>([
    ["signed, the copy's port approved", true, "approved", ["settings"], ["settings"], ["mcp", "settings"], "approved", ["mcp", "settings"]],
    ["signed, the copy's port refused", true, "revoked", ["settings"], [], ["mcp", "settings"], "approved", ["mcp"]],
    ["not signed, a new port", false, "approved", ["settings"], ["settings"], ["mcp", "settings"], "pending", []],
    ["not signed, one port less than the version before", false, "approved", ["settings"], ["settings", "mcp", "jobs"], ["mcp", "settings"], "pending", []],
    ["not signed, a port of the copy", false, "approved", ["settings", "mcp"], ["settings", "mcp"], ["mcp", "settings"], "approved", ["settings", "mcp"]],
  ])("a default that asks for mcp beside a copy keeps the ports of the copy in the request: %s (cinatra#8353)", async (_what, signed, status, copyPorts, approvedBefore, requested, statusAfter, approvedAfter) => {
    const kp = generateExtensionSigningKeyPair();
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    const signature = signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-new" }, kp.privateKeyPkcs8DerB64);
    let ports = { orgId: null, status, approvedPorts: approvedBefore, requestedPortsHash: computeRequestedPortsHash([...copyPorts, ...approvedBefore]) };
    const asked: unknown[] = [];
    const probed: unknown[] = [];
    await install(updateBaseDeps({
      readInstallOp: async () => COPY_OP,
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY, ...(signed ? { signature } : {}) }),
      readRequestedPorts: async () => ["mcp"],
      readPortsOfCopies: async (...place) => (asked.push(place), copyPorts),
      readGrantForScope: async () => ports as never,
      recordRequestedGrant: async (g) => {
        const requestedPortsHash = computeRequestedPortsHash(g.requestedPorts);
        if (requestedPortsHash !== ports.requestedPortsHash) ports = { orgId: null, status: "pending", approvedPorts: [], requestedPortsHash };
      },
      approveGrant: async (g) => {
        expect(computeRequestedPortsHash(g.requestedPorts)).toBe(ports.requestedPortsHash);
        ports = { ...ports, status: "approved", approvedPorts: [...g.approvedPorts] };
      },
      verifyActivatableBeforeFinalize: async (i) => (probed.push(i.approvedPorts), { supersedes: false, ok: true }),
      activateInProcess: async () => ({ activated: true }),
    }));
    expect(asked).toEqual([["@cinatra-ai/foo", null]]);
    expect(ports).toEqual({ orgId: null, status: statusAfter, approvedPorts: approvedAfter, requestedPortsHash: computeRequestedPortsHash(requested) });
    // The trial start gets what will be approved for the package.
    expect(probed).toEqual([signed ? ["mcp"] : approvedAfter]);
  });

  // A copy that asks for no ports has no record of them.
  it("a signed default beside a copy without a ports record: a failed start leaves no approved port, a good one keeps its own (cinatra#8353)", async () => {
    const kp = generateExtensionSigningKeyPair();
    process.env.CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS = kp.publicKeyDerB64;
    const signature = signExtension({ packageName: "@cinatra-ai/foo", version: "2.0.0", integrity: "sha512-new" }, kp.privateKeyPkcs8DerB64);
    for (const activated of [false, true]) {
      let ports: { status: string; approvedPorts: string[]; requested: string[] } | null = null;
      const seen: unknown[] = [];
      await install(updateBaseDeps({
        readInstallOp: async () => COPY_OP,
        resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: REGISTRY, signature }),
        readRequestedPorts: async () => ["settings", "mcp"],
        readGrantForScope: async () => ports as never,
        recordRequestedGrant: async (g) => void (ports = { status: "pending", approvedPorts: [], requested: [...g.requestedPorts] }),
        approveGrant: async (g) => void (ports = { ...ports!, status: "approved", approvedPorts: [...g.approvedPorts] }),
        activateInProcess: async () => (seen.push(ports), activated ? { activated } : { activated, reason: "register-threw" }),
      }));
      const approved = { status: "approved", approvedPorts: ["settings", "mcp"], requested: ["settings", "mcp"] };
      expect(seen).toEqual([approved]);
      expect(ports).toEqual(activated ? approved : { status: "pending", approvedPorts: [], requested: [] });
    }
  });

  it("UPDATE with a GOOD new digest → activated:true, NOT rolledBack", async () => {
    const deps = updateBaseDeps({
      activateUpdateWithRollback: async () => ({ activated: true }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.installed).toBe(true);
    expect(r.activated).toBe(true);
    expect(r.rolledBack).toBeUndefined();
  });

  it("the restoreDurableAnchor closure re-records OLD provenance + re-pins the OLD journal anchor (terminalize NEW + re-promote OLD) + restores the OLD grant", async () => {
    const provenanceCalls: unknown[] = [];
    const begins: unknown[] = [];
    const advances: Array<{ installOpId: string; phase: string }> = [];
    const finalizes: string[] = [];
    const restoredGrants: unknown[] = [];
    // recordProvenance is called once on the FORWARD path (the new source) and once
    // by the rollback (the OLD source). We distinguish by the version/integrity.
    const deps = updateBaseDeps({
      recordProvenance: async (i) => { provenanceCalls.push(i); },
      beginInstallOp: async (i) => { begins.push(i); },
      advanceInstallOpPhase: async (i) => { advances.push(i); },
      // The forward finalize (new-op) + the rollback's ATOMIC re-pin of OLD both
      // route through finalizeInstallOp (the supersession seam).
      finalizeInstallOp: async (id) => { finalizes.push(id); },
      // CAPTURE: the OLD canonical source (read BEFORE the forward provenance write).
      readCurrentSource: async () => ({
        registryUrl: REGISTRY,
        version: "1.0.0",
        integrity: "sha512-old",
        contentHash: "ch-old",
        signature: "old-sig",
      }),
      // CAPTURE: the OLD approved grant.
      readGrantForScope: async () => ({
        orgId: null,
        status: "approved",
        approvedPorts: ["settings"],
        requestedPortsHash: computeRequestedPortsHash(["settings"]),
        approvedBy: "admin-old",
      }),
      restoreGrant: async (i) => { restoredGrants.push(i); },
      // The activator INVOKES the restore closure (simulating a failed new digest)
      // then reports the rollback.
      activateUpdateWithRollback: async (i) => {
        await i.restoreDurableAnchor();
        return { activated: false, rolledBack: true, reason: "failed:register-threw" };
      },
    });

    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.rolledBack).toBe(true);
    expect(r.activated).toBe(false);

    // recordProvenance ran TWICE: forward (new) + rollback (old). The rollback re-recorded
    // the OLD source (version 1.0.0 / sha512-old / old-sig).
    const oldProvenance = provenanceCalls.find((p) => (p as { version?: string }).version === "1.0.0");
    expect(oldProvenance, "rollback re-recorded the OLD provenance/source").toMatchObject({
      version: "1.0.0",
      integrity: "sha512-old",
      contentHash: "ch-old",
      signature: "old-sig",
    });
    // cinatra#158: the OLD journal op was NEVER re-begun (append-only never destroyed
    // it). The rollback TERMINALIZES the NEW op (failed → rolled_back) and re-promotes
    // the OLD op back to `finalized` (a single phase flip of an existing row).
    expect(begins, "OLD journal op is NOT re-begun under append-only").not.toContainEqual(
      expect.objectContaining({ installOpId: "old-op" }),
    );
    // cinatra#158 (codex refute finding): the rollback re-pins OLD via a SINGLE
    // ATOMIC finalizeInstallOp(OLD) — it demotes NEW→superseded and promotes OLD in
    // one transaction, so there is never a zero-finalized-anchor window. We do NOT
    // pre-terminalize NEW with a separate advance (the deleted two-step).
    expect(finalizes, "OLD journal op re-pinned through finalizeInstallOp (atomic)").toContain("old-op");
    expect(advances, "NEW op is NOT pre-terminalized by a separate advance").not.toContainEqual({ installOpId: "new-op", phase: "rolled_back" });
    // The OLD grant was restored to its exact captured state.
    expect(restoredGrants).toEqual([
      {
        packageName: "@cinatra-ai/foo",
        orgId: null,
        status: "approved",
        approvedPorts: ["settings"],
        requestedPortsHash: computeRequestedPortsHash(["settings"]),
        approvedBy: "admin-old",
      },
    ]);
  });

  it("R1 HIGH 1: the restoreDurableAnchor closure ALSO restores the OLD dependency edges (#180) — the failed version's edges never survive a rolled-back update", async () => {
    const OLD_EDGES = [
      { packageName: "@cinatra-ai/old-dep", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
    ];
    const NEW_EDGES = [
      { packageName: "@cinatra-ai/new-dep", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
    ];
    const persisted: unknown[] = [];
    const deps = updateBaseDeps({
      readCurrentSource: async () => ({ registryUrl: REGISTRY, version: "1.0.0", integrity: "sha512-old", contentHash: "ch-old" }),
      // CAPTURE: the OLD persisted edges (read BEFORE the finalize seam overwrites them).
      readCurrentDependencies: async () => OLD_EDGES as never,
      readDependencyEdges: async () => NEW_EDGES as never,
      persistDependencyEdges: async (i) => { persisted.push(i.dependencies); },
      activateUpdateWithRollback: async (i) => {
        await i.restoreDurableAnchor();
        return { activated: false, rolledBack: true, rollbackComplete: true, reason: "failed:register-threw" };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.rolledBack).toBe(true);
    // Forward seam wrote the NEW edges; the rollback re-persisted the OLD ones LAST.
    expect(persisted[0]).toEqual(NEW_EDGES);
    expect(persisted[persisted.length - 1]).toEqual(OLD_EDGES);
  });

  it("R1 HIGH 1: a failing edge restore during post-commit rollback counts as a FAILED step ('dependencies') → rollbackComplete:false", async () => {
    const OLD_EDGES = [
      { packageName: "@cinatra-ai/old-dep", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
    ];
    const deps = updateBaseDeps({
      readCurrentDependencies: async () => OLD_EDGES as never,
      readDependencyEdges: async () => [] as never,
      persistDependencyEdges: async (i) => {
        // Forward write ([]) succeeds; the rollback re-persist (OLD_EDGES) FAILS.
        if (i.dependencies.length > 0) throw new Error("edge-restore-failed");
      },
      activateUpdateWithRollback: async (i) => {
        const outcome = await i.restoreDurableAnchor();
        return { activated: false, rolledBack: true, rollbackComplete: outcome.complete, reason: outcome.complete ? "failed:register-threw" : `failed:register-threw (${outcome.reason})` };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.rolledBack).toBe(true);
    expect(r.rollbackComplete).toBe(false);
    expect(r.reason).toContain("dependencies");
  });

  it("HIGH 3: a durable restore STEP failing during post-commit rollback → NOT a clean rolledBack (rollbackComplete:false), with the failed-step reason surfaced", async () => {
    // The activator forwards the closure's completeness verdict as rollbackComplete
    // (mirroring the real hotUpdateWithDurableRollback). recordProvenance throws ONLY
    // for the OLD source (the rollback re-record), so the durable restore is PARTIAL —
    // the pipeline must report rolledBack:true BUT rollbackComplete:false.
    const deps = updateBaseDeps({
      readCurrentSource: async () => ({ registryUrl: REGISTRY, version: "1.0.0", integrity: "sha512-old", contentHash: "ch-old" }),
      recordProvenance: async (i) => {
        // Forward write (the NEW source) succeeds; the rollback re-record (OLD, v1.0.0) FAILS.
        if ((i as { version?: string }).version === "1.0.0") throw new Error("old-provenance-restore-failed");
      },
      readGrantForScope: async () => ({ orgId: null, status: "approved", approvedPorts: ["settings"], requestedPortsHash: computeRequestedPortsHash(["settings"]), approvedBy: "admin-old" }),
      restoreGrant: async () => {},
      // The activator runs the restore closure + forwards its completeness verdict.
      activateUpdateWithRollback: async (i) => {
        const outcome = await i.restoreDurableAnchor();
        return { activated: false, rolledBack: true, rollbackComplete: outcome.complete, reason: `failed:register-threw${outcome.complete ? "" : ` (${outcome.reason})`}` };
      },
    });

    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.installed).toBe(true);
    expect(r.activated).toBe(false);
    expect(r.rolledBack).toBe(true);
    // NOT a clean rollback — the OLD provenance re-record failed.
    expect(r.rollbackComplete, "a failed restore step → NOT a clean rollback").toBe(false);
    expect(r.reason, "the failed restore step is surfaced").toContain("provenance");
  });

  it("HIGH 3: when the activator forwards rollbackComplete:false (or omits it), the pipeline fail-closes rollbackComplete to false (never a spurious clean rollback)", async () => {
    // An activator that reports a rollback but OMITS rollbackComplete must be treated
    // as INCOMPLETE (fail-closed) — never claim a clean rollback we cannot confirm.
    const deps = updateBaseDeps({
      activateUpdateWithRollback: async () => ({ activated: false, rolledBack: true, reason: "failed:register-threw" }),
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.rolledBack).toBe(true);
    expect(r.rollbackComplete, "an absent rollbackComplete on a rollback is fail-closed to false").toBe(false);
  });

  it("CAPTURE only happens on an UPDATE: a FRESH install (no prior finalized op) never reads the prior source/grant and never routes to the rollback activator", async () => {
    let readSourceCalled = false;
    let updateCalled = false;
    let freshCalled = false;
    const deps = updateBaseDeps({
      readInstallOp: async () => null, // FRESH — no prior op
      readCurrentSource: async () => {
        readSourceCalled = true;
        return null;
      },
      activateUpdateWithRollback: async () => {
        updateCalled = true;
        return { activated: false, rolledBack: true };
      },
      activateInProcess: async () => {
        freshCalled = true;
        return { activated: true };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(readSourceCalled, "no prior-source capture on a fresh install").toBe(false);
    expect(updateCalled, "fresh install does NOT route to the rollback activator").toBe(false);
    expect(freshCalled, "fresh install uses the plain in-process activator").toBe(true);
    expect(r.activated).toBe(true);
    expect(r.rolledBack).toBeUndefined();
  });

  it("a SAME-digest re-install (prior finalized op, SAME digest) is NOT a superseding update → plain activator, no rollback path", async () => {
    let updateCalled = false;
    let freshCalled = false;
    const deps = updateBaseDeps({
      // prior op's digest EQUALS the new materialized digest → not superseding.
      readInstallOp: async () => ({ installOpId: "op", phase: "finalized", digest: "new-digest" }),
      activateUpdateWithRollback: async () => {
        updateCalled = true;
        return { activated: true };
      },
      activateInProcess: async () => {
        freshCalled = true;
        return { activated: true };
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(updateCalled, "same-digest re-install is not a superseding update").toBe(false);
    expect(freshCalled).toBe(true);
    expect(r.activated).toBe(true);
    expect(r.rolledBack).toBeUndefined();
  });

  it("if activateUpdateWithRollback itself THROWS, the pipeline still reports rolledBack:true/activated:false (never update success) + runs the durable restore", async () => {
    let restoreRan = false;
    const deps = updateBaseDeps({
      readCurrentSource: async () => ({ registryUrl: REGISTRY, version: "1.0.0", integrity: "sha512-old", contentHash: "ch-old" }),
      recordProvenance: async (i) => {
        if ((i as { version?: string }).version === "1.0.0") restoreRan = true;
      },
      activateUpdateWithRollback: async (i) => {
        // Simulate the activator throwing AFTER it could not roll back internally.
        void i;
        throw new Error("activator-crashed");
      },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(r.installed).toBe(true);
    expect(r.activated).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.reason).toContain("update-activate-threw:activator-crashed");
    expect(restoreRan, "the pipeline ran the durable restore as a last resort").toBe(true);
  });
});

// ---------------------------------------------------------------------------
// HOST-COMPAT GATE — the extension → host/SDK half of the compatibility
// contract: the materialized manifest's `cinatra.sdkAbiRange` must admit this
// host's frozen SDK ABI BEFORE anything durable mutates, on BOTH the fresh
// install and the update path.
// ---------------------------------------------------------------------------
describe("installExtensionFromRegistry — HOST-COMPAT GATE (cinatra.sdkAbiRange)", () => {
  const HOST_INCOMPATIBLE_RANGE = "^99"; // no host ABI satisfies this
  const HOST_COMPATIBLE_RANGE = "*";

  function compatDeps(
    sdkAbiRange: string | null,
    overrides: Partial<InstallPipelineDeps> = {},
  ) {
    const calls = { begin: 0, requested: 0, approved: 0, provenance: 0, gc: [] as string[] };
    const deps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/new-digest", digest: "new-digest", integrity: "sha512-abc", contentHash: "ch" }),
      readRequestedPorts: async () => [],
      readDeclaredCompat: async () => ({ sdkAbiRange }),
      recordProvenance: async () => { calls.provenance++; },
      recordRequestedGrant: async () => { calls.requested++; },
      approveGrant: async () => { calls.approved++; },
      beginInstallOp: async () => { calls.begin++; },
      advanceInstallOpPhase: async () => {},
      gcStoreDir: async (dir) => { calls.gc.push(dir); },
      ...overrides,
    };
    return { deps, calls };
  }

  it("REFUSES a FRESH install whose declared range excludes the host ABI — pre-mutation, actionable, GC'd", async () => {
    const { deps, calls } = compatDeps(HOST_INCOMPATIBLE_RANGE);
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/install of @cinatra-ai\/foo@1\.0\.0 refused[^]*sdkAbiRange "\^99"[^]*sdk-extensions ABI/);
    // Fully inert: NO journal begin, NO grant request/approve, NO provenance.
    expect(calls).toMatchObject({ begin: 0, requested: 0, approved: 0, provenance: 0 });
    // The failed materialized dir was GC'd (nothing references it).
    expect(calls.gc).toEqual(["/store/foo/new-digest"]);
  });

  it("REFUSES an UPDATE the same way and leaves the previous install durably intact (no journal/grant/provenance writes)", async () => {
    const { deps, calls } = compatDeps(HOST_INCOMPATIBLE_RANGE, {
      // A prior FINALIZED install at a DIFFERENT digest exists → this is an update.
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "old-digest" }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow(/update of @cinatra-ai\/foo@2\.0\.0 refused/);
    expect(calls).toMatchObject({ begin: 0, requested: 0, approved: 0, provenance: 0 });
    // The NEW digest's dir was GC'd; the old digest is untouched by the gate.
    expect(calls.gc).toEqual(["/store/foo/new-digest"]);
  });

  it("SAME-DIGEST guard: a refused re-install of the LIVE digest does NOT GC the live store dir", async () => {
    const { deps, calls } = compatDeps(HOST_INCOMPATIBLE_RANGE, {
      // The prior finalized op IS the just-materialized digest (same-version
      // re-install) — GC'ing would destroy the working install's store dir.
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "new-digest" }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/refused/);
    expect(calls.gc).toEqual([]);
  });

  it.each(["new-digest", "copy-digest"])("beside a finished copy at %s: refused as an install, and only files the copy does not use are removed (cinatra#8353)", async (digest) => {
    const { deps, calls } = compatDeps(HOST_INCOMPATIBLE_RANGE, {
      readInstallOp: async () => ({ installOpId: "copy-op", phase: "finalized", digest, ofCopy: true }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps),
    ).rejects.toThrow(/install of @cinatra-ai\/foo@2\.0\.0 refused/);
    expect(calls.gc).toEqual(digest === "new-digest" ? [] : ["/store/foo/new-digest"]);
  });

  it("binds the RESOLVED version (not a dist-tag) into the refusal message", async () => {
    const { deps } = compatDeps(HOST_INCOMPATIBLE_RANGE, {
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY, resolvedVersion: "3.1.4" }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "latest", orgId: null }, deps),
    ).rejects.toThrow(/@cinatra-ai\/foo@3\.1\.4 refused/);
  });

  it("PASSES a compatible / unpinned range (install proceeds to finalize)", async () => {
    for (const range of [HOST_COMPATIBLE_RANGE, null]) {
      const { deps, calls } = compatDeps(range);
      const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
      expect(r.installed).toBe(true);
      expect(calls.provenance).toBe(1);
      expect(calls.gc).toEqual([]);
    }
  });

  it("FAILS CLOSED on a malformed declared range", async () => {
    const { deps } = compatDeps("not-a-range");
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/refused/);
  });

  it("no readDeclaredCompat wired (legacy/unit deps) → no install-time gate (loaders' activation gate remains)", async () => {
    const { deps, calls } = compatDeps(HOST_INCOMPATIBLE_RANGE);
    delete (deps as { readDeclaredCompat?: unknown }).readDeclaredCompat;
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(r.installed).toBe(true);
    expect(calls.provenance).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// #180 PR-1: dependency-edge read (dual-read, fail-loud) + persistence at the
// finalize seam + the FRESH-install forward closure gate.
// ---------------------------------------------------------------------------

describe("installExtensionFromRegistry — dependency edges become real (#180)", () => {
  type Edge = {
    packageName: string;
    edgeType: "runtime" | "install-time" | "peer";
    versionConstraint: { kind: "semver-range"; range: string };
    requirement: "required" | "optional";
    kind?: "agent" | "connector" | "artifact" | "skill";
  };
  const EDGES: Edge[] = [
    {
      packageName: "@cinatra-ai/dep-a",
      kind: "connector",
      edgeType: "runtime",
      versionConstraint: { kind: "semver-range", range: "*" },
      requirement: "required",
    },
  ];

  function depsWithEdges(over: Partial<InstallPipelineDeps> = {}) {
    const order: string[] = [];
    const persisted: unknown[] = [];
    const gated: unknown[] = [];
    const gcd: string[] = [];
    const deps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY }),
      materialize: async () => ({ storeDir: "/store/foo/digest", digest: "digest", integrity: "sha512-abc", contentHash: "ch" }),
      readRequestedPorts: async () => [],
      recordProvenance: async () => { order.push("provenance"); },
      recordRequestedGrant: async () => { order.push("requested"); },
      approveGrant: async () => { order.push("approved"); },
      beginInstallOp: async () => { order.push("begin"); },
      advanceInstallOpPhase: async (i) => { order.push(`phase:${i.phase}`); },
      // cinatra#158: the happy-path finalize is the SUPERSESSION seam — record it as
      // phase:finalized so the finalize-order assertion still holds.
      finalizeInstallOp: async () => { order.push("phase:finalized"); },
      readDependencyEdges: async (storeDir) => { order.push(`readEdges:${storeDir}`); return EDGES; },
      persistDependencyEdges: async (i) => { order.push("persistEdges"); persisted.push(i); },
      assertForwardInstallClosure: async (i) => { order.push("forwardGate"); gated.push(i); },
      gcStoreDir: async (d) => { gcd.push(d); },
      ...over,
    };
    return { deps, order, persisted, gated, gcd };
  }

  it("FRESH install: edges are read from the materialized store and persisted at the FINALIZE SEAM (order pinned: provenance → persist → forward gate → finalized)", async () => {
    const { deps, order, persisted, gated } = depsWithEdges();
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: "org-1" }, deps);
    expect(r.installed).toBe(true);
    // Read happens EARLY (pre-journal), persist + gate sit between provenance
    // and the finalized phase — a `finalized` op implies persisted edges.
    expect(order.indexOf("readEdges:/store/foo/digest")).toBeLessThan(order.indexOf("begin"));
    const tail = order.slice(order.indexOf("provenance"));
    expect(tail).toEqual(["provenance", "persistEdges", "forwardGate", "phase:finalized"]);
    expect(persisted).toEqual([
      { packageName: "@cinatra-ai/foo", orgId: "org-1", dependencies: EDGES },
    ]);
    expect(gated).toEqual([{ packageName: "@cinatra-ai/foo", orgId: "org-1" }]);
  });

  it("FRESH install: a FORWARD-GATE refusal aborts the finalize (journal never 'finalized'; error propagates into the existing rollback path)", async () => {
    const { deps, order } = depsWithEdges({
      assertForwardInstallClosure: async () => {
        order.push("forwardGate");
        throw new Error("Cannot install @cinatra-ai/foo — it requires @cinatra-ai/dep-a (missing).");
      },
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/requires @cinatra-ai\/dep-a/);
    expect(order).toContain("persistEdges"); // edges landed before the gate ran
    expect(order).not.toContain("phase:finalized"); // the op never finalized
  });

  it("UPDATE: edges are REFRESHED on the row but the forward gate does NOT run (update gating is the version-aware stage)", async () => {
    const { deps, order, persisted, gated } = depsWithEdges({
      // A prior finalized op (different digest) makes this an UPDATE.
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "old-digest" }),
    });
    await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null }, deps);
    expect(persisted).toHaveLength(1);
    expect(gated).toEqual([]);
    expect(order).toContain("phase:finalized");
  });

  it("cinatra#158: an UPDATE whose finalize-seam THROWS terminalizes the NEW op + leaves the OLD finalized op intact + restores OLD provenance/edges", async () => {
    const OLD_EDGES: Edge[] = [
      { packageName: "@cinatra-ai/old-dep", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
    ];
    const provenanceVersions: string[] = [];
    const persisted: unknown[] = [];
    const begins: unknown[] = [];
    const advances: Array<{ installOpId: string; phase: string }> = [];
    const { deps } = depsWithEdges({
      // A prior FINALIZED op = a real UPDATE.
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "old-digest" }),
      readCurrentSource: async () => ({ registryUrl: REGISTRY, version: "1.0.0", integrity: "sha512-old", contentHash: "ch-old" }),
      readCurrentDependencies: async () => OLD_EDGES,
      recordProvenance: async (i) => { provenanceVersions.push(i.version); },
      persistDependencyEdges: async (i) => { persisted.push(i.dependencies); },
      beginInstallOp: async (i) => { begins.push(i); },
      advanceInstallOpPhase: async (i) => { advances.push({ installOpId: i.installOpId, phase: i.phase }); },
      // The NEW attempt's finalize (the supersession seam) FAILS.
      finalizeInstallOp: async () => { throw new Error("finalize-failed"); },
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "2.0.0", orgId: null, installOpId: "new-op" }, deps),
    ).rejects.toThrow("finalize-failed");
    // cinatra#158: the OLD op is NOT re-begun (append-only never destroyed it)…
    expect(begins).not.toContainEqual(expect.objectContaining({ installOpId: "old-op" }));
    // …the NEW op is terminalized (failed → rolled_back)…
    expect(advances).toContainEqual({ installOpId: "new-op", phase: "rolled_back" });
    // …the OLD provenance was re-recorded (forward write was 2.0.0, restore is 1.0.0)…
    expect(provenanceVersions[provenanceVersions.length - 1]).toBe("1.0.0");
    // …and the OLD edges were re-persisted LAST (the failed version's edges never survive).
    expect(persisted[0]).toEqual(EDGES);
    expect(persisted[persisted.length - 1]).toEqual(OLD_EDGES);
  });

  it("DUAL-READ failure (malformed/conflicted manifest) throws BEFORE any durable mutation and GCs the materialized dir (fresh install)", async () => {
    const { deps, order, gcd } = depsWithEdges({
      readDependencyEdges: async () => {
        throw new Error("@cinatra-ai/foo: cinatra.dependencies and legacy cinatra.agentDependencies disagree");
      },
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/disagree/);
    // Fully inert: no journal begin, no grant, no provenance — and the bad dir is GC'd.
    expect(order.filter((o) => ["begin", "requested", "approved", "provenance"].includes(o))).toEqual([]);
    expect(gcd).toEqual(["/store/foo/digest"]);
  });

  it("DUAL-READ failure on a SAME-DIGEST live re-install does NOT GC the live install's dir", async () => {
    const { deps, gcd } = depsWithEdges({
      readInstallOp: async () => ({ installOpId: "old-op", phase: "finalized", digest: "digest" }), // same digest as materialize
      readDependencyEdges: async () => { throw new Error("malformed cinatra.dependencies"); },
    });
    await expect(
      installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/malformed/);
    expect(gcd).toEqual([]); // the dir IS the live install's dir — never GC'd
  });

  it("inert #180 seams (no edges read → nothing persisted) behave exactly as before", async () => {
    // cinatra#158: the #180 seams are now REQUIRED — "omitted" is expressed as inert
    // defaults. `readDependencyEdges` returns [] (no edges), so the persist seam never
    // records and the forward gate is a no-op.
    const { deps, order } = depsWithEdges({
      readDependencyEdges: async () => [],
      persistDependencyEdges: async () => { /* inert: never records */ },
      assertForwardInstallClosure: async () => { /* inert */ },
    });
    const r = await installExtensionFromRegistry({ packageName: "@cinatra-ai/foo", version: "1.0.0", orgId: null }, deps);
    expect(r.installed).toBe(true);
    expect(order).toContain("phase:finalized");
    expect(order.join(",")).not.toContain("persistEdges");
  });
});
