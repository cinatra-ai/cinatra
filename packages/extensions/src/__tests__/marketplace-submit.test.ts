// cinatra#6601 — the server-side road that sends an extension of this instance
// to the marketplace for review. The marketplace client is mocked; nothing
// here reaches a network.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const readRows = vi.hoisted(() => vi.fn());
vi.mock("../canonical-store", () => ({ readInstalledExtensionsByPackageName: readRows }));
vi.mock("server-only", () => ({}));

const requireAdminSession = vi.fn();
const revalidatePath = vi.fn();
const logAuditEvent = vi.fn();
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: () => requireAdminSession(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => revalidatePath(p),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: (e: unknown) => logAuditEvent(e),
  POLICY_VERSION: "test",
}));

// The stored-login road of an attached instance (the resolver itself is
// covered where it lives; here only its wiring into the submit road).
class VendorCredentialsMissingError extends Error {}
const readInstanceIdentity = vi.fn();
const resolveConsumerOrVendorMarketplaceToken = vi.fn();
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => readInstanceIdentity(),
}));
vi.mock("@/lib/marketplace-credentials", () => ({
  resolveConsumerOrVendorMarketplaceToken: (identity: unknown) =>
    resolveConsumerOrVendorMarketplaceToken(identity),
  VendorCredentialsMissingError,
}));
// The connection of the instance has its own tests; here what the submit road does with its answer.
class MarketplaceConnectionUnusableError extends Error {}
const connection = { key: null as string | null, unusable: false };
vi.mock("@/lib/marketplace-connection", () => ({
  MarketplaceConnectionUnusableError,
  submissionLogin: (without: () => string) => {
    if (connection.unusable) throw new MarketplaceConnectionUnusableError("cannot be used");
    return connection.key ?? without();
  },
}));

function entry(path: string, body: Buffer) {
  const header = Buffer.alloc(512);
  new Header({
    path, type: "File", size: body.length,
    mode: 0o644, uid: 0, gid: 0, mtime: new Date(0),
  }).encode(header);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

function tarball(cinatra: unknown, ...more: Buffer[]) {
  const body = Buffer.from(JSON.stringify({ name: "@acme/foo", version: "1.2.3", cinatra }));
  return gzipSync(Buffer.concat([entry("package/package.json", body), ...more, Buffer.alloc(1024)]));
}

const TARBALL = tarball({});
const input = { packageName: "@acme/foo", packageVersion: "1.2.3" };
const required = {
  packageName: "@acme/bar", requirement: "required", edgeType: "runtime",
  versionConstraint: { kind: "exact", version: "1.2.3+build.4" },
};

function row(version: string, status: string, extension_name = "bar") {
  return { namespace: "@acme", extension_name, version, status };
}

function pendingOutput(overrides: Record<string, unknown> = {}) {
  return {
    submission_id: "sub-1",
    target_final_identity: "@acme/foo@1.2.3",
    status: "pending",
    idempotent_replay: false,
    ...overrides,
  };
}

function makeDeps(
  overrides: Record<string, unknown> = {},
  fetchTarball: (input: { packageName: string; packageVersion: string }) => Promise<Buffer> = async () => TARBALL,
) {
  const extensionSubmitForReview = vi.fn(async (_input: Record<string, unknown>) => pendingOutput());
  const extensionSubmissionListSelf = vi.fn(async () => ({ submissions: [] as ReturnType<typeof row>[] }));
  const extensionGet = vi.fn(async () => ({ latestVersion: null as string | null }));
  const createClient = vi.fn(() => ({ extensionSubmitForReview, extensionSubmissionListSelf, extensionGet }));
  const fetchTarballMock = vi.fn(fetchTarball);
  const deps = {
    resolveToken: vi.fn(async () => ({ ok: true as const, token: "fake-token" })),
    resolveRegistry: vi.fn(async () => ({
      ok: true as const,
      ownScope: "@acme",
      resolveIntegrity: async () => MATCH,
      fetchTarball: fetchTarballMock,
    })),
    createClient,
    ...overrides,
  };
  return { deps, extensionSubmitForReview, extensionSubmissionListSelf, extensionGet, createClient, fetchTarball: fetchTarballMock };
}

const MATCH = "sha512-" + createHash("sha512").update(TARBALL).digest("base64");
const OTHER = "sha512-" + createHash("sha512").update("other").digest("base64");
const CURRENT = createHash("sha512").update(TARBALL).digest("hex");
const OTHER_DIGEST = createHash("sha512").update("other").digest("hex");
const PACKAGE = input.packageName;
const VERSION = input.packageVersion;

describe("submitExtensionForMarketplaceReview", () => {
  const query = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    readRows.mockReset().mockResolvedValue([]);
    query.mockReset().mockImplementation((_sql: string, values: string[]) => {
      const [name, version, org] = values;
      if (name !== PACKAGE || version !== "0.0.0" || !["org", "second"].includes(org)) return { rows: [] };
      return { rows: [{ phase: "finalized", digest: CURRENT }] };
    });
    vi.stubGlobal("__cinatraInstallOpsPool", { query });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function record(kind: string, integrity: string | undefined, activeDigest: string | null = CURRENT) {
    return {
      packageName: PACKAGE, kind, status: "active", organizationId: "org",
      source: { type: "verdaccio", version: VERSION, integrity, ...(activeDigest === null ? {} : { activeDigest }) },
    };
  }

  async function submit(rows: unknown[], request = input) {
    readRows.mockResolvedValue(rows);
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, extensionSubmitForReview } = makeDeps();
    const result = await submitExtensionForMarketplaceReview(request, deps as never);
    expect(extensionSubmitForReview).toHaveBeenCalledTimes(result.ok ? 1 : 0);
    return result;
  }

  it.each([
    ["1 MiB", 1, { ok: true }],
    ["20 MiB", 20, { ok: false, code: "invalid-manifest" }],
  ])("reads an archive with %s of one byte up to 1000 times its own size", async (_label, mib, expected) => {
    const bytes = tarball({}, entry("package/zeros.bin", Buffer.alloc(mib * 1024 * 1024)));
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, extensionSubmitForReview } = makeDeps({}, async () => bytes);
    expect(await submitExtensionForMarketplaceReview(input, deps as never)).toMatchObject(expected);
    expect(extensionSubmitForReview).toHaveBeenCalledTimes(expected.ok ? 1 : 0);
  });

  // red-first-pin: accepts an imported agent without a checksum
  it("accepts an imported agent without a checksum", async () => {
    const imported = { kind: "agent", status: "active", version: VERSION, source: { type: "local" } };
    expect((await submit([imported])).ok).toBe(true);
  });

  it.each(["artifact", "skill"] as const)("%s with matching bytes", async (kind) => {
    const matching = { ...record(kind, MATCH), status: "locked" };
    expect((await submit([matching])).ok).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("version = $2"), [PACKAGE, "0.0.0", "org"]);
  });

  it.each(["artifact", "skill"] as const)("%s with different bytes", async (kind) => {
    const other = record(kind, OTHER);
    expect(await submit([other])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s from an upload with different bytes", async (kind) => {
    // An upload record names no version in its source: the row's own version counts.
    const uploaded = {
      ...record(kind, OTHER), version: VERSION,
      source: { type: "local", path: "upload", resolvedCommitOrTreeHash: "tree", integrity: OTHER, activeDigest: CURRENT },
    };
    expect(await submit([uploaded])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with unfinished first install", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "writing", digest: CURRENT }] });
    const matching = record(kind, MATCH);
    expect(await submit([matching])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s without an active digest while an older install is finalized", async (kind) => {
    // Default installs share 0.0.0: the finalized entry belongs to an older install
    // of the same archive, so the journal alone would accept it.
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: CURRENT }] });
    const pending = record(kind, MATCH, null);
    expect(await submit([pending])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with missing checksum", async (kind) => {
    expect(await submit([record(kind, undefined)])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with conflicting records", async (kind) => {
    const matching = record(kind, MATCH);
    const other = record(kind, OTHER);
    expect(await submit([matching, { ...other, organizationId: "second" }])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with archived record", async (kind) => {
    const matching = record(kind, MATCH);
    expect(await submit([{ ...matching, status: "archived" }])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with crashed update", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: "older" }] });
    expect(await submit([record(kind, MATCH, CURRENT)])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with an active digest of other bytes", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: OTHER_DIGEST }] });
    expect(await submit([record(kind, MATCH, OTHER_DIGEST)])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it.each(["artifact", "skill"] as const)("%s with a finalized journal entry of the same digest", async (kind) => {
    expect((await submit([record(kind, MATCH, CURRENT)])).ok).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("version = $2"), [PACKAGE, "0.0.0", "org"]);
  });

  it.each(["artifact", "skill"] as const)("%s with unreadable journal", async (kind) => {
    query.mockRejectedValue(new Error("offline"));
    const matching = record(kind, MATCH);
    expect(await submit([matching])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  // red-first-pin: artifact with wrong scope
  // red-first-pin: skill with wrong scope
  it.each(["artifact", "skill"] as const)("%s with wrong scope", async (kind) => {
    const matching = record(kind, MATCH);
    expect(await submit([matching], { ...input, packageName: "@other/foo" })).toEqual({ ok: false, code: "not-own-package" });
  });

  // red-first-pin: artifact with invalid version
  // red-first-pin: skill with invalid version
  it.each(["artifact", "skill"] as const)("%s with invalid version", async (kind) => {
    const matching = record(kind, MATCH);
    expect(await submit([matching], { ...input, packageVersion: "=1.2.3" })).toEqual({ ok: false, code: "invalid-version" });
  });

  // red-first-pin: accepts a version without a matching install record
  it("accepts a version without a matching install record", async () => {
    const older = { ...record("artifact", OTHER), source: { type: "bundled", version: "1.0.0", activeDigest: CURRENT } };
    expect((await submit([older, record("connector", undefined)])).ok).toBe(true);
  });

  it("refuses a failed install store read", async () => {
    readRows.mockRejectedValueOnce(new Error("offline"));
    expect(await submit([])).toEqual({ ok: false, code: "installed-contents-unknown" });
  });

  it("checks a non-default sibling in its own version namespace", async () => {
    query.mockImplementation((_sql: string, values: string[]) => ({
      rows: [{ phase: "finalized", digest: values[1] === VERSION ? "old" : CURRENT }],
    }));
    const sibling = { ...record("skill", MATCH, CURRENT), version: VERSION, isDefault: false };
    expect(await submit([sibling])).toEqual({ ok: false, code: "installed-contents-unknown" });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("version = $2"), [PACKAGE, VERSION, "org"]);
  });

  it("creates a pending submission with the namespace, name, version and the exact tarball bytes", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const {
      deps, extensionSubmitForReview, createClient, fetchTarball, extensionSubmissionListSelf, extensionGet,
    } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3", description: " A foo " },
      deps as never,
    );

    expect(result).toEqual({
      ok: true,
      submissionId: "sub-1",
      status: "pending",
      targetFinalIdentity: "@acme/foo@1.2.3",
      idempotentReplay: false,
    });
    expect(createClient).toHaveBeenCalledWith("fake-token");
    expect(extensionSubmissionListSelf).not.toHaveBeenCalled();
    expect(extensionGet).not.toHaveBeenCalled();
    expect(fetchTarball).toHaveBeenCalledWith({ packageName: "@acme/foo", packageVersion: "1.2.3" });
    expect(extensionSubmitForReview).toHaveBeenCalledWith({
      namespace: "@acme",
      extension_name: "foo",
      version: "1.2.3",
      artifact_digest_sha256: createHash("sha256").update(TARBALL).digest("hex"),
      artifact_size_bytes: TARBALL.byteLength,
      tarball_base64: TARBALL.toString("base64"),
      description: "A foo",
    });
  });

  it("reports the same pending submission on an idempotent replay", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const extensionSubmitForReview = vi.fn(async (_input: Record<string, unknown>) =>
      pendingOutput({ submission_id: "sub-earlier", idempotent_replay: true }),
    );
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toMatchObject({
      ok: true,
      submissionId: "sub-earlier",
      status: "pending",
      idempotentReplay: true,
    });
    expect(extensionSubmitForReview.mock.calls[0][0]).not.toHaveProperty("description");
  });

  it("sends required runtime and install-time identities unchanged without lookups", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const dependencies = [
      required,
      { ...required, packageName: "@other/tool", edgeType: "install-time",
        versionConstraint: { kind: "semver-range", range: "2.0.0" } },
      { ...required, packageName: "@other/optional", requirement: "optional" },
      { ...required, packageName: "@other/peer", edgeType: "peer" },
    ];
    const h = makeDeps({}, async () => tarball({ dependencies }));
    await submitExtensionForMarketplaceReview(input, h.deps as never);
    expect(h.extensionSubmitForReview.mock.calls[0]?.[0].deps, "exact marketplace dependencies")
      .toEqual(["@acme/bar@1.2.3+build.4", "@other/tool@2.0.0"]);
    expect(h.extensionSubmissionListSelf).not.toHaveBeenCalled();
    expect(h.extensionGet).not.toHaveBeenCalled();
  });

  it("reads every page once and prefers published versions over newer waiting versions", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const agentDependencies = { "@acme/bar": "^1", "@acme/tool": "^2", "@acme/new": "^3" };
    const h = makeDeps({}, async () => tarball({ agentDependencies }));
    h.extensionSubmissionListSelf
      .mockResolvedValueOnce({ submissions: Array(100).fill(row("1.0.0", "promoted")) })
      .mockResolvedValueOnce({ submissions: [
        row("1.5.0", "promoted"), row("1.9.0", "approved"), row("1.8.0", "pending"),
        row("1.7.0", "promoted", "other"), row("2.0.0", "promoted", "tool"),
        row("3.1.0", "pending", "new"), row("3.4.0", "approved", "new"),
      ] });
    h.extensionGet.mockResolvedValueOnce({ latestVersion: "1.9.0" })
      .mockResolvedValueOnce({ latestVersion: "2.2.0" });
    await submitExtensionForMarketplaceReview(input, h.deps as never);
    expect(h.extensionSubmissionListSelf.mock.calls).toEqual([
      [{ limit: 100, offset: 0 }], [{ limit: 100, offset: 100 }],
    ]);
    expect(h.extensionGet).toHaveBeenCalledWith({ packageName: "@acme/new" });
    expect(h.extensionSubmitForReview.mock.calls[0]?.[0].deps)
      .toEqual(["@acme/bar@1.5.0", "@acme/tool@2.2.0", "@acme/new@3.4.0"]);
  });

  it("uses a pending submission when detail returns 404", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => tarball({ agentDependencies: { "@acme/bar": "^1" } }));
    h.extensionSubmissionListSelf.mockResolvedValue({ submissions: [row("1.3.0", "pending")] });
    h.extensionGet.mockRejectedValue({ httpStatus: 404 });
    await submitExtensionForMarketplaceReview(input, h.deps as never);
    expect(h.extensionSubmitForReview.mock.calls[0]?.[0].deps).toEqual(["@acme/bar@1.3.0"]);
  });

  it("names the extension to submit first when no version fits", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => tarball({ agentDependencies: { "@acme/bar": "^2" } }));
    h.extensionGet.mockResolvedValue({ latestVersion: "1.0.0" });
    const result = await submitExtensionForMarketplaceReview(input, h.deps as never);
    expect(result).toEqual({
      ok: false, code: "dependency-missing", packageName: "@acme/bar",
      message: "Submit a matching version of @acme/bar first.",
    });
    expect(h.extensionSubmitForReview).not.toHaveBeenCalled();
  });

  it("returns a local lookup failure and logs only the status", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => tarball({ agentDependencies: { "@acme/bar": "^2" } }));
    h.extensionGet.mockRejectedValue(Object.assign(new Error("marketplace text"), {
      httpStatus: 503, refusal: { code: "cinatra.invalid text" },
    }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await submitExtensionForMarketplaceReview(input, h.deps as never);
      expect(result).toEqual({
        ok: false, code: "dependency-lookup-failed", packageName: "@acme/bar",
        message: "Could not look up @acme/bar in the marketplace.",
      });
      expect(log.mock.calls).toEqual([["[marketplace-submit] needed extension lookup failed:", 503]]);
      expect(h.extensionSubmitForReview).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { dependencies: null },
    { dependencies: [{ ...required, packageName: "unscoped" }] },
    { dependencies: [{ ...required, versionConstraint: { kind: "exact", version: "^1" } }] },
    { dependencies: [{ ...required, versionConstraint: { kind: "git-ref", ref: "1.0.0" } }] },
    { agentDependencies: { "@acme/bar": "latest" } },
    { agentDependencies: { "@acme/bar": "^1 " + " ".repeat(1024) } },
    { padding: "x".repeat(1024 * 1024) },
  ])("rejects invalid manifest #%#", async (cinatra) => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => tarball(cinatra));
    expect(await submitExtensionForMarketplaceReview(input, h.deps as never))
      .toEqual({ ok: false, code: "invalid-manifest" });
    expect(h.createClient).not.toHaveBeenCalled();
  });

  const manifest = Buffer.from(JSON.stringify({ name: "@acme/foo", version: "1.2.3", cinatra: {} }));
  const broken = entry("package/a", Buffer.from("x"));
  broken[0] = 0x71;
  const withLinkName = Buffer.alloc(512);
  new Header({ path: "package/a", type: "File", linkpath: "package/b", size: 0 }).encode(withLinkName);
  // red-first-pin: refuses an archive with a manifest that stands twice
  // red-first-pin: refuses an archive with a header whose checksum is wrong
  // red-first-pin: refuses an archive with a file with a link name
  // red-first-pin: refuses an archive with a second manifest behind one block of zeros
  it.each([
    ["a manifest that stands twice", [entry("package/package.json", manifest)]],
    ["a header whose checksum is wrong", [broken]],
    ["a file with a link name", [withLinkName]],
    ["a second manifest behind one block of zeros", [Buffer.alloc(512), entry("package/package.json", manifest)]],
  ])("refuses an archive with %s", async (_label, blocks) => {
    const bytes = tarball({}, ...blocks);
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => bytes);
    expect(await submitExtensionForMarketplaceReview(input, h.deps as never))
      .toEqual({ ok: false, code: "invalid-manifest" });
    expect(h.createClient).not.toHaveBeenCalled();
  });

  // red-first-pin: refuses packed data that ends too early behind the last file
  it("refuses packed data that ends too early behind the last file", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const h = makeDeps({}, async () => tarball({}).subarray(0, -5));
    expect(await submitExtensionForMarketplaceReview(input, h.deps as never))
      .toEqual({ ok: false, code: "invalid-manifest" });
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it("passes the notices of the answer on to the caller: code and message only, bounded", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const notices = [
      { code: "lower_than_published", message: "Version 1.2.3 is lower than the published 2.0.0.", extra: "x" },
      { code: 7, message: "no string code" },
      null,
      { code: "c".repeat(80), message: "line\u0007" + "m".repeat(2000) },
      { code: "\u0007".repeat(64), message: "\u0007".repeat(1000) },
      ...Array.from({ length: 20 }, (_, i) => ({ code: `n${i}`, message: "more" })),
    ];
    const extensionSubmitForReview = vi.fn(async () => pendingOutput({ notices }));
    const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    const passed = result.ok ? result.notices : undefined;
    expect(passed?.[0]).toEqual({
      code: "lower_than_published",
      message: "Version 1.2.3 is lower than the published 2.0.0.",
    });
    expect(passed?.[1]).toEqual({ code: "c".repeat(64), message: "line\\u0007" + "m".repeat(990) });
    // The limits hold for the text as written out; an escape is not cut in two.
    expect(passed?.[2]).toEqual({ code: "\\u0007".repeat(10), message: "\\u0007".repeat(166) });
    expect(passed).toHaveLength(16);
  });

  it("an answer without usable notices reads as before", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    for (const notices of [undefined, [], "text", [{ code: "only" }]]) {
      const extensionSubmitForReview = vi.fn(async () => pendingOutput({ notices }));
      const { deps } = makeDeps({ createClient: vi.fn(() => ({ extensionSubmitForReview })) });

      const result = await submitExtensionForMarketplaceReview(
        { packageName: "@acme/foo", packageVersion: "1.2.3" },
        deps as never,
      );

      expect(result).toMatchObject({ ok: true, submissionId: "sub-1" });
      expect(result).not.toHaveProperty("notices");
    }
  });

  it("refuses a package name without a scope before any marketplace call", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "invalid-package-name" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each(["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "=1.2.3"])(
    "refuses the version %s, which is not a strict semver version, before any registry read",
    async (version) => {
      const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
      const { deps, createClient, fetchTarball } = makeDeps();

      const result = await submitExtensionForMarketplaceReview(
        { packageName: "@acme/foo", packageVersion: version },
        deps as never,
      );

      expect(result).toEqual({ ok: false, code: "invalid-version" });
      expect(deps.resolveToken).not.toHaveBeenCalled();
      expect(fetchTarball).not.toHaveBeenCalled();
      expect(createClient).not.toHaveBeenCalled();
    },
  );

  it("refuses a package outside the instance's own scope before anything is read or sent", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient, fetchTarball } = makeDeps();

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@other/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "not-own-package" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(fetchTarball).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when no private registry is configured", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({
      resolveRegistry: vi.fn(async () => ({ ok: false as const, code: "registry-not-configured" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "registry-not-configured" });
    expect(deps.resolveToken).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when no marketplace login is available", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient, fetchTarball } = makeDeps({
      resolveToken: vi.fn(async () => ({ ok: false as const, code: "credentials-missing" as const })),
    });

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "credentials-missing" });
    expect(fetchTarball).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("stops when the tarball cannot be read from the private registry", async () => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, createClient } = makeDeps({}, async () => {
      throw new Error("404 not found");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result).toEqual({ ok: false, code: "tarball-unavailable" });
    expect(errSpy.mock.calls).toEqual([["[marketplace-submit] tarball fetch failed:", "unknown"]]);
    expect(createClient).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it.each([
    ["cinatra.deps_invalid", 502, "A needed extension is neither published nor submitted. Submit the needed extensions first."],
    ["cinatra.unknown", 403, "The marketplace refused the submission (HTTP 403)."],
    [undefined, undefined, "The marketplace submit failed."],
  ])("returns a safe sentence for refusal %s", async (code, httpStatus, message) => {
    const { submitExtensionForMarketplaceReview } = await import("../marketplace-submit");
    const { deps, extensionSubmitForReview } = makeDeps();
    extensionSubmitForReview.mockRejectedValueOnce({
      refusal: { code, message: "remote message" }, httpStatus, body: "remote body",
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitExtensionForMarketplaceReview(
      { packageName: "@acme/foo", packageVersion: "1.2.3" },
      deps as never,
    );

    expect(result, "safe marketplace refusal sentence").toEqual({ ok: false, code: "submit-failed", message });
    expect(errSpy.mock.calls).toEqual([["[marketplace-submit] extension_submit_for_review failed:", code ?? "unknown"]]);
    errSpy.mockRestore();
  });
});

describe("the default marketplace login of the submit road", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the shared resolver with the instance identity (stored login of an attached instance)", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    const identity = { instanceNamespace: "acme" };
    readInstanceIdentity.mockReturnValue(identity);
    resolveConsumerOrVendorMarketplaceToken.mockReturnValue("stored-login-token");

    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: true,
      token: "stored-login-token",
    });
    expect(resolveConsumerOrVendorMarketplaceToken).toHaveBeenCalledWith(identity);
  });

  it("maps a missing login to credentials-missing and a missing identity to identity-not-configured", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    readInstanceIdentity.mockReturnValue({ instanceNamespace: "acme" });
    resolveConsumerOrVendorMarketplaceToken.mockImplementation(() => {
      throw new VendorCredentialsMissingError("none");
    });
    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: false,
      code: "credentials-missing",
    });

    readInstanceIdentity.mockReturnValue(null);
    await expect(marketplaceSubmitDefaultDeps.resolveToken()).resolves.toEqual({
      ok: false,
      code: "identity-not-configured",
    });
  });
});

describe("the login of the submit road on a connected instance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connection.key = null;
    connection.unusable = false;
    readInstanceIdentity.mockReturnValue({ instanceNamespace: "acme" });
    resolveConsumerOrVendorMarketplaceToken.mockReturnValue("stored-login-token");
  });
  afterEach(() => {
    connection.key = null;
    connection.unusable = false;
  });

  it("takes the key of the connection and reads no stored login", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    connection.key = "key-of-the-connection";

    expect(await marketplaceSubmitDefaultDeps.resolveToken()).toEqual({
      ok: true,
      token: "key-of-the-connection",
    });
    expect(resolveConsumerOrVendorMarketplaceToken).not.toHaveBeenCalled();
  });

  it("fails like a failed call for a connection that cannot be used, and takes no other login", async () => {
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");
    connection.unusable = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await marketplaceSubmitDefaultDeps.resolveToken()).toEqual({
      ok: false,
      code: "submit-failed",
      message: "The marketplace submit failed.",
    });
    expect(resolveConsumerOrVendorMarketplaceToken).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("the default private registry of the submit road", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("answers registry-not-configured when a production instance has no deployment registry config", async () => {
    class DeploymentRegistryConfigNotConfiguredError extends Error {}
    class PublishDestinationNotConfiguredError extends Error {}
    vi.doMock("@/lib/deployment-registry-config", () => ({ DeploymentRegistryConfigNotConfiguredError }));
    vi.doMock("../destination-resolver", () => ({
      PublishDestinationNotConfiguredError,
      resolvePublishDestination: vi.fn(async () => {
        throw new DeploymentRegistryConfigNotConfiguredError("not configured");
      }),
    }));
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");

    await expect(marketplaceSubmitDefaultDeps.resolveRegistry()).resolves.toEqual({
      ok: false,
      code: "registry-not-configured",
    });
  });

  it("names the instance's own publish scope from the private destination", async () => {
    class DeploymentRegistryConfigNotConfiguredError extends Error {}
    class PublishDestinationNotConfiguredError extends Error {}
    vi.doMock("@/lib/deployment-registry-config", () => ({ DeploymentRegistryConfigNotConfiguredError }));
    vi.doMock("../destination-resolver", () => ({
      PublishDestinationNotConfiguredError,
      resolvePublishDestination: vi.fn(async () => ({
        registryUrl: "https://registry.example.test",
        packageScope: "@acme",
        token: "fake-registry-token",
        uiUrl: "https://registry.example.test",
      })),
    }));
    const { marketplaceSubmitDefaultDeps } = await import("../marketplace-submit");

    await expect(marketplaceSubmitDefaultDeps.resolveRegistry()).resolves.toMatchObject({
      ok: true,
      ownScope: "@acme",
    });
  });
});

describe("submitExtensionForReviewAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("requires an administrator before anything else", async () => {
    requireAdminSession.mockRejectedValue(new Error("not an admin"));
    const submit = vi.fn();
    vi.doMock("../marketplace-submit", () => ({ submitExtensionForMarketplaceReview: submit }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    await expect(
      submitExtensionForReviewAction({ packageName: "@acme/foo", packageVersion: "1.2.3" }),
    ).rejects.toThrow("not an admin");
    expect(submit).not.toHaveBeenCalled();
  });

  it("returns the pending submission, refreshes the submissions page and writes an audit row", async () => {
    requireAdminSession.mockResolvedValue({ user: { id: "admin-1" } });
    const pending = {
      ok: true,
      submissionId: "sub-1",
      status: "pending",
      targetFinalIdentity: "@acme/foo@1.2.3",
      idempotentReplay: false,
    };
    vi.doMock("../marketplace-submit", () => ({
      submitExtensionForMarketplaceReview: vi.fn(async () => pending),
    }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    const result = await submitExtensionForReviewAction({ packageName: " @acme/foo ", packageVersion: "1.2.3 " });

    expect(result).toEqual(pending);
    expect(revalidatePath).toHaveBeenCalledWith("/configuration/marketplace/submissions");
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: "@acme/foo",
        operation: "submit_for_review",
        metadata: expect.objectContaining({
          package_name: "@acme/foo",
          package_version: "1.2.3",
          submission_id: "sub-1",
          status: "pending",
        }),
      }),
    );
  });

  it("returns the refusal code and refreshes nothing when the submission fails", async () => {
    requireAdminSession.mockResolvedValue({ user: { id: "admin-1" } });
    vi.doMock("../marketplace-submit", () => ({
      submitExtensionForMarketplaceReview: vi.fn(async () => ({ ok: false, code: "credentials-missing" })),
    }));
    const { submitExtensionForReviewAction } = await import("../marketplace-submit-action");

    const result = await submitExtensionForReviewAction({ packageName: "@acme/foo", packageVersion: "1.2.3" });

    expect(result).toEqual({ ok: false, code: "credentials-missing" });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
