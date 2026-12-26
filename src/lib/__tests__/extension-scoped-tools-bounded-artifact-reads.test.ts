/**
 * A FLOW STEP WALKS THE LISTING AND READS A BATCH OF TEXTS (cinatra#5107).
 *
 * A flow has no loop, so two reads a pack once kept as host-run code are two
 * optional inputs of the existing artifact reads:
 *   * `artifacts_list` with `pages: N` follows the cursor up to N pages, each
 *     page the same admitted listing a single call makes;
 *   * `artifact_content_read` with `references: [...]` reads up to a hundred
 *     texts, each by the same single read with the same type binding and cap,
 *     one result per entry, in order.
 *
 * The run goes through the real dispatch and the real reads; only the store
 * below them (the listing page, the row read, the revision resolution and the
 * blob range read), the run context and the admission are fixtures, so nothing
 * names a real extension or type.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-scoped-tools-bounded-artifact-reads.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const TYPE = "@fixture-scope/fixture-note-artifact:note";
const OTHER_ADMITTED = "@fixture-scope/fixture-memo-artifact:memo";
const UNDECLARED = "@fixture-scope/fixture-sketch-artifact:sketch";
const ORG = "org-1";

type Row = { objectType: string; orgId: string; revision: string | null; mime: string; text: string };
const rows = new Map<string, Row>();
const auditEvents: Record<string, unknown>[] = [];
const listCalls: Record<string, unknown>[] = [];
/** The scripted listing: cursor ("" for the first page) -> the page it answers. */
let pagesByCursor: Record<string, { ids: string[]; nextCursor: string | null }> = {};

function summary(id: string) {
  const row = rows.get(id);
  return row
    ? { artifactId: id, objectType: row.objectType, organizationId: row.orgId, latestRepresentationRevisionId: row.revision }
    : { artifactId: id, objectType: TYPE, organizationId: ORG, latestRepresentationRevisionId: null };
}

vi.mock("@/lib/db/pooled", async () => ({
  ...(await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")),
  getPooledDb: () => ({ query: async () => ({ rows: [] }) }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/registries", () => ({ getAgentPackage: async () => null }));
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEvent: async (e: Record<string, unknown>) => {
    if (e.resourceType === "artifact") auditEvents.push(e);
  },
}));
vi.mock("@/lib/extension-run-package", () => ({
  resolveRunExtensionContext: async () => ({
    packageName: "@fixture-scope/fixture-reader",
    packageVersion: "1.0.0",
    cinatra: { dependencies: [] },
  }),
}));
vi.mock("@/lib/artifacts/extension-artifact-admission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/extension-artifact-admission")>()),
  resolveArtifactDependencyAdmission: () => ({
    packageName: "@fixture-scope/fixture-reader",
    packageVersion: "1.0.0",
    admittedPackages: ["@fixture-scope/fixture-memo-artifact", "@fixture-scope/fixture-note-artifact"],
    admittedTypes: [OTHER_ADMITTED, TYPE],
    declarationDigest: "0".repeat(64),
  }),
}));
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-service")>()),
  registeredArtifactTypeIds: () => [TYPE, OTHER_ADMITTED, UNDECLARED],
  listArtifactsPage: (input: Record<string, unknown>) => {
    listCalls.push(input);
    const page = pagesByCursor[(input.cursor as string | undefined) ?? ""];
    if (!page) throw new Error(`no scripted page for ${String(input.cursor)}`);
    return { artifacts: page.ids.map(summary), nextCursor: page.nextCursor };
  },
  getArtifact: (input: { artifactId: string; orgId: string }) => {
    const row = rows.get(input.artifactId);
    if (!row || row.orgId !== input.orgId) return null;
    return summary(input.artifactId);
  },
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  resolveArtifactVersionForServe: (input: { artifactId: string; representationRevisionId: string }) => {
    const row = rows.get(input.artifactId);
    if (!row || row.revision !== input.representationRevisionId) return null;
    return { mime: row.mime, storageKey: input.artifactId, sizeBytes: Buffer.byteLength(row.text, "utf8") };
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async (input: { storageKey: string; start: number; end: number }) => {
      const bytes = Buffer.from(rows.get(input.storageKey)?.text ?? "", "utf8");
      return { stream: [bytes.subarray(input.start, input.end + 1)], totalSize: bytes.length };
    },
  }),
}));

const RUN = { id: "run-1", orgId: ORG, runBy: "user-1", templateId: "tmpl-1", packageVersion: "1.0.0" };

async function dispatch(tool: string, input: Record<string, unknown>) {
  const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
  return dispatchExtensionScopedTool({ tool, input, run: RUN });
}

function seed(id: string, row: Partial<Row> = {}) {
  rows.set(id, {
    objectType: TYPE,
    orgId: ORG,
    revision: `rev-${id}`,
    mime: "text/markdown",
    text: `the text of ${id}`,
    ...row,
  });
}

beforeEach(() => {
  rows.clear();
  auditEvents.length = 0;
  listCalls.length = 0;
  pagesByCursor = {};
});

describe("artifacts_list with `pages`: a bounded walk", () => {
  beforeEach(() => {
    // Page two is SHORT (rows filtered away) but carries a cursor; page three
    // repeats a row of page two; page four is the last.
    pagesByCursor = {
      "": { ids: ["n1", "n2", "n3"], nextCursor: "c1" },
      c1: { ids: ["n4"], nextCursor: "c2" },
      c2: { ids: ["n4", "n5", "n6"], nextCursor: "c3" },
      c3: { ids: ["n7"], nextCursor: null },
    };
  });

  it("answers the rows successive single calls answer, once each, and stops at the last page", async () => {
    const single: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      const out = await dispatch("artifacts_list", { types: [TYPE], ...(cursor ? { cursor } : {}) });
      expect(out.ok).toBe(true);
      const page = (out as { result: { artifacts: { artifactId: string }[]; nextCursor: string | null } }).result;
      single.push(...page.artifacts.map((a) => a.artifactId));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    listCalls.length = 0;
    auditEvents.length = 0;
    const out = await dispatch("artifacts_list", { types: [TYPE], pages: 10 });
    expect(out.ok).toBe(true);
    const walk = (out as { result: { artifacts: { artifactId: string }[]; nextCursor: string | null; pagesRead: number } })
      .result;
    expect(walk.artifacts.map((a) => a.artifactId)).toEqual([...new Set(single)]);
    expect(walk.artifacts.map((a) => a.artifactId)).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "n7"]);
    expect(walk.nextCursor).toBeNull();
    expect(walk.pagesRead).toBe(4);
    // Every page is the admitted, audited listing a single call makes.
    expect(listCalls).toHaveLength(4);
    expect(listCalls.every((c) => JSON.stringify(c.types) === JSON.stringify([TYPE]) && c.orgId === ORG)).toBe(true);
    expect(auditEvents.filter((e) => e.operation === "artifacts_list" && e.decision === "allowed")).toHaveLength(4);
  });

  it("stops at N pages and hands back the cursor that continues the walk", async () => {
    const out = await dispatch("artifacts_list", { types: [TYPE], pages: 2 });
    const walk = (out as { result: { artifacts: { artifactId: string }[]; nextCursor: string | null; pagesRead: number } })
      .result;
    expect(walk.artifacts.map((a) => a.artifactId)).toEqual(["n1", "n2", "n3", "n4"]);
    expect(walk.nextCursor).toBe("c2");
    expect(walk.pagesRead).toBe(2);
    const rest = await dispatch("artifacts_list", { types: [TYPE], pages: 2, cursor: walk.nextCursor });
    const tail = (rest as { result: { artifacts: { artifactId: string }[]; nextCursor: string | null } }).result;
    expect(tail.artifacts.map((a) => a.artifactId)).toEqual(["n4", "n5", "n6", "n7"]);
    expect(tail.nextCursor).toBeNull();
  });

  it("asks each page for no more rows than the row cap still allows", async () => {
    let n = 0;
    const ids = (count: number) => Array.from({ length: count }, () => `bulk-${(n += 1)}`);
    pagesByCursor = {};
    for (let p = 0; p < 10; p += 1) {
      pagesByCursor[p === 0 ? "" : `p${p}`] = { ids: ids(300), nextCursor: `p${p + 1}` };
    }
    const out = await dispatch("artifacts_list", { types: [TYPE], pages: 10, limit: 300 });
    const walk = (out as { result: { artifacts: unknown[]; nextCursor: string | null; pagesRead: number } }).result;
    expect(listCalls.map((c) => c.limit)).toEqual([300, 300, 300, 100]);
    expect(walk.pagesRead).toBe(4);
    expect(walk.nextCursor).toBe("p4");
  });

  for (const bad of [0, 11, 2.5, "3", null]) {
    it(`refuses a page count it cannot read (${JSON.stringify(bad)}), and lists nothing`, async () => {
      const out = await dispatch("artifacts_list", { types: [TYPE], pages: bad });
      expect(out).toMatchObject({ ok: false, status: 403 });
      expect((out as { error: string }).error).toMatch(/`pages` must be a whole number from 1 to 10/);
      expect(listCalls).toHaveLength(0);
    });
  }

  it("a walk of a type the caller does not declare is refused as the single call is", async () => {
    const single = await dispatch("artifacts_list", { types: [UNDECLARED] });
    const walk = await dispatch("artifacts_list", { types: [UNDECLARED], pages: 3 });
    expect(single).toMatchObject({ ok: false, status: 403 });
    expect(walk).toEqual(single);
    expect(listCalls).toHaveLength(0);
  });
});

describe("artifact_content_read with `references`: a bounded batch", () => {
  it("answers one result per entry, in order, each as the single read decides it", async () => {
    seed("ok-1");
    seed("ok-2", { text: "second" });
    seed("memo-1", { objectType: OTHER_ADMITTED });
    seed("picture-1", { mime: "image/png" });
    seed("sketch-1", { objectType: UNDECLARED });
    seed("foreign-1", { orgId: "org-2" });
    const out = await dispatch("artifact_content_read", {
      objectType: TYPE,
      references: [
        { artifactId: "ok-1", representationRevisionId: "rev-ok-1" },
        { artifactId: "missing-1" },
        { artifactId: "memo-1" },
        { artifactId: "picture-1" },
        { artifactId: "sketch-1", representationRevisionId: "rev-sketch-1" },
        { artifactId: "foreign-1" },
        { artifactId: "ok-2", representationRevisionId: null },
      ],
    });
    expect(out.ok).toBe(true);
    const { contents } = (out as { result: { contents: Record<string, unknown>[] } }).result;
    expect(contents).toEqual([
      { artifactId: "ok-1", representationRevisionId: "rev-ok-1", text: "the text of ok-1", truncated: false },
      { artifactId: "missing-1", representationRevisionId: null, text: null, truncated: false, reason: "not-found" },
      { artifactId: "memo-1", representationRevisionId: null, text: null, truncated: false, reason: "type-mismatch" },
      { artifactId: "picture-1", representationRevisionId: null, text: null, truncated: false, reason: "not-text" },
      {
        artifactId: "sketch-1",
        representationRevisionId: "rev-sketch-1",
        text: null,
        truncated: false,
        reason: "not-found",
      },
      { artifactId: "foreign-1", representationRevisionId: null, text: null, truncated: false, reason: "not-found" },
      { artifactId: "ok-2", representationRevisionId: "rev-ok-2", text: "second", truncated: false },
    ]);
    // A missing artifact, one of an undeclared type and one of another
    // organisation answer the same entry, field for field.
    const without = (entry: Record<string, unknown>) => ({
      ...entry,
      artifactId: "",
      representationRevisionId: null,
    });
    expect(without(contents[5]!)).toEqual(without(contents[1]!));
    expect(without(contents[4]!)).toEqual(without(contents[1]!));
    // Every entry is audited as the single read audits it.
    const reads = auditEvents.filter((e) => e.operation === "artifact_content_read");
    expect(reads.map((e) => [e.resourceId, e.decision])).toEqual([
      ["ok-1", "allowed"],
      ["missing-1", "denied"],
      ["memo-1", "denied"],
      ["picture-1", "denied"],
      ["sketch-1", "denied"],
      ["foreign-1", "denied"],
      ["ok-2", "allowed"],
    ]);
  });

  it("caps the total: an entry reads at most what is left, and an entry after that is not read", async () => {
    const big = "x".repeat(256 * 1024);
    for (const id of ["b1", "b2", "b3", "b4", "b5", "b6"]) seed(id, { text: big });
    seed("b0", { text: "y".repeat(1000) });
    const out = await dispatch("artifact_content_read", {
      objectType: TYPE,
      references: ["b0", "b1", "b2", "b3", "b4", "b5", "b6"].map((artifactId) => ({ artifactId })),
    });
    expect(out.ok).toBe(true);
    const { contents } = (out as { result: { contents: { text: string | null; truncated: boolean; reason?: string }[] } })
      .result;
    expect(contents.slice(0, 4).map((c) => [c.text?.length, c.truncated])).toEqual([
      [1000, false],
      [256 * 1024, false],
      [256 * 1024, false],
      [256 * 1024, false],
    ]);
    // 1 MiB in all: the fifth entry gets the rest and says it was cut.
    expect(contents[4]).toMatchObject({ truncated: true });
    expect(contents[4]!.text!.length).toBe(4 * 256 * 1024 - 1000 - 3 * 256 * 1024);
    expect(contents[5]).toMatchObject({ text: null, reason: "total-cap" });
    expect(contents[6]).toMatchObject({ text: null, reason: "total-cap" });
    expect(auditEvents.filter((e) => e.operation === "artifact_content_read")).toHaveLength(5);
  });

  // red-first-expect: the batch counts the replacement character in the returned text
  it("charges a cut character against the space left for later entries", async () => {
    const cap = 256 * 1024;
    seed("cut", { text: "x".repeat(cap - 1) + "€" });
    for (const id of ["full1", "full2", "last"]) seed(id, { text: "x".repeat(cap) });
    const out = await dispatch("artifact_content_read", {
      objectType: TYPE,
      references: ["cut", "full1", "full2", "last"].map((artifactId) => ({ artifactId })),
    });
    expect(out.ok).toBe(true);
    const { contents } = (out as { result: { contents: { text: string; truncated: boolean }[] } }).result;
    expect(contents[0]!.text.endsWith("\uFFFD")).toBe(true);
    expect(contents[0]!.truncated).toBe(true);
    expect(contents[3]!.text.length, "the batch counts the replacement character in the returned text").toBe(cap - 2);
    expect(contents[3]!.truncated).toBe(true);
  });

  it("takes the single read's per-entry cap", async () => {
    seed("c1", { text: "0123456789" });
    const out = await dispatch("artifact_content_read", {
      objectType: TYPE,
      maxBytes: 4,
      references: [{ artifactId: "c1" }],
    });
    expect(out.ok).toBe(true);
    const { contents } = (out as { result: { contents: Record<string, unknown>[] } }).result;
    expect(contents[0]).toMatchObject({ text: "0123", truncated: true });
  });

  it("refuses more than a hundred references, and none, and reads nothing", async () => {
    seed("r1");
    const many = Array.from({ length: 101 }, () => ({ artifactId: "r1" }));
    const tooMany = await dispatch("artifact_content_read", { objectType: TYPE, references: many });
    expect(tooMany).toMatchObject({ ok: false, status: 403 });
    expect((tooMany as { error: string }).error).toMatch(/takes 1 to 100 references, got 101/);
    const none = await dispatch("artifact_content_read", { objectType: TYPE, references: [] });
    expect((none as { error: string }).error).toMatch(/takes 1 to 100 references, got 0/);
    const hundred = await dispatch("artifact_content_read", {
      objectType: TYPE,
      references: many.slice(0, 100),
    });
    expect(hundred.ok).toBe(true);
    expect(auditEvents.filter((e) => e.operation === "artifact_content_read")).toHaveLength(100);
  });

  it("refuses a batch that names no type, or a type the caller does not declare, and reads nothing", async () => {
    seed("t1");
    const unnamed = await dispatch("artifact_content_read", { references: [{ artifactId: "t1" }] });
    expect((unnamed as { error: string }).error).toMatch(/`objectType` must name the object type/);
    const undeclared = await dispatch("artifact_content_read", {
      objectType: UNDECLARED,
      references: [{ artifactId: "t1" }],
    });
    expect(undeclared).toMatchObject({ ok: false, status: 403 });
    expect((undeclared as { error: string }).error).toMatch(/does not declare/);
    expect(auditEvents.filter((e) => e.decision === "allowed")).toHaveLength(0);
  });

  for (const [label, input, said] of [
    ["both artifactId and references", { artifactId: "t1", references: [{ artifactId: "t1" }] }, /not both/],
    ["references that are not a list", { references: { artifactId: "t1" } }, /`references` must be a list/],
    [
      "a reference with no artifactId",
      { references: [{ artifactId: "t1" }, { representationRevisionId: "x" }] },
      /reference 1 names no `artifactId`/,
    ],
    [
      "a revision that is not text",
      { references: [{ artifactId: "t1", representationRevisionId: 7 }] },
      /reference 0 has a `representationRevisionId` that is not text/,
    ],
  ] as const) {
    it(`refuses ${label}, and reads nothing`, async () => {
      seed("t1");
      const out = await dispatch("artifact_content_read", { objectType: TYPE, ...input });
      expect(out).toMatchObject({ ok: false, status: 403 });
      expect((out as { error: string }).error).toMatch(said);
      expect(auditEvents).toHaveLength(0);
    });
  }

  it("the single content read answers as before, and a refused single read still fails the call", async () => {
    seed("s1");
    const out = await dispatch("artifact_content_read", { artifactId: "s1", objectType: TYPE });
    expect(out).toMatchObject({
      ok: true,
      result: { artifactId: "s1", representationRevisionId: "rev-s1", text: "the text of s1", objectType: TYPE },
    });
    const missing = await dispatch("artifact_content_read", { artifactId: "nope", objectType: TYPE });
    expect(missing).toMatchObject({ ok: false, status: 404 });
  });
});

describe("artifact_content_read with `references` as JSON text: what a flow step can fill in", () => {
  it("answers exactly what the list form answers for a mixed batch", async () => {
    seed("ok-1");
    seed("memo-1", { objectType: OTHER_ADMITTED });
    seed("picture-1", { mime: "image/png" });
    seed("sketch-1", { objectType: UNDECLARED });
    const references = [
      { artifactId: "ok-1", representationRevisionId: "rev-ok-1" },
      { artifactId: "missing-1" },
      { artifactId: "memo-1" },
      { artifactId: "picture-1" },
      { artifactId: "sketch-1", representationRevisionId: null },
    ];
    const asList = await dispatch("artifact_content_read", { objectType: TYPE, references });
    const listEvents = auditEvents.splice(0).map((e) => [e.resourceId, e.decision]);
    const asText = await dispatch("artifact_content_read", {
      objectType: TYPE,
      references: JSON.stringify(references),
    });
    expect(asText.ok).toBe(true);
    expect(asText).toEqual(asList);
    expect(auditEvents.map((e) => [e.resourceId, e.decision])).toEqual(listEvents);
    expect((asText as { result: { contents: { reason?: string }[] } }).result.contents.map((c) => c.reason)).toEqual([
      undefined,
      "not-found",
      "type-mismatch",
      "not-text",
      "not-found",
    ]);
  });

  it("a text that is not JSON is refused as a malformed list, and nothing is read", async () => {
    seed("t1");
    const out = await dispatch("artifact_content_read", { objectType: TYPE, references: '[{"artifactId": "t1"' });
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect((out as { error: string }).error).toMatch(/`references` must be a list/);
    expect(auditEvents).toHaveLength(0);
  });

  it("JSON text that is not a list is refused as a malformed list, and nothing is read", async () => {
    seed("t1");
    const out = await dispatch("artifact_content_read", { objectType: TYPE, references: '{"artifactId": "t1"}' });
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect((out as { error: string }).error).toMatch(/`references` must be a list/);
    expect(auditEvents).toHaveLength(0);
  });

  for (const [label, text, said] of [
    ["an empty list", "[]", /takes 1 to 100 references, got 0/],
    [
      "101 references",
      JSON.stringify(Array.from({ length: 101 }, () => ({ artifactId: "t1" }))),
      /takes 1 to 100 references, got 101/,
    ],
    ["a reference with no artifactId", '[{"representationRevisionId": "x"}]', /reference 0 names no `artifactId`/],
    [
      "a revision that is not text",
      '[{"artifactId": "t1", "representationRevisionId": 7}]',
      /reference 0 has a `representationRevisionId` that is not text/,
    ],
    ["a text longer than the bound", `[${" ".repeat(51_200)}]`, /at most 51200 characters, got 51202/],
  ] as const) {
    it(`refuses, as text, ${label}, and reads nothing`, async () => {
      seed("t1");
      const out = await dispatch("artifact_content_read", { objectType: TYPE, references: text });
      expect(out).toMatchObject({ ok: false, status: 403 });
      expect((out as { error: string }).error).toMatch(said);
      expect(auditEvents).toHaveLength(0);
    });
  }

  it("reads a hundred references given as text", async () => {
    seed("h1");
    const text = JSON.stringify(Array.from({ length: 100 }, () => ({ artifactId: "h1", representationRevisionId: "rev-h1" })));
    const out = await dispatch("artifact_content_read", { objectType: TYPE, references: text });
    expect(out.ok).toBe(true);
    expect((out as { result: { contents: unknown[] } }).result.contents).toHaveLength(100);
  });

  it("naming both artifactId and references as text is still refused", async () => {
    seed("t1");
    const out = await dispatch("artifact_content_read", {
      objectType: TYPE,
      artifactId: "t1",
      references: '[{"artifactId": "t1"}]',
    });
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect((out as { error: string }).error).toMatch(/not both/);
    expect(auditEvents).toHaveLength(0);
  });
});
