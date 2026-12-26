/**
 * A FLOW STEP READS THE TEMPLATES AN ADMITTED ARTIFACT PACKAGE SHIPS (cinatra#6285).
 *
 * `artifacts_list` with `templates: true` answers the `form: "file"` templates
 * each artifact package the caller declares as a dependency names in its
 * manifest (`cinatra.artifact.templates`), with each file's text. It is
 * read-only and lists no stored artifact.
 *
 * The run goes through the real dispatch, the real template read and the real
 * installed-manifest read over a fixture package tree on disk; only the run
 * context, the admission, the store discovery and the development root are
 * fixtures, so nothing names a real extension or type.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-scoped-tools-artifact-templates-6285.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
const NOTE_PKG = "@fixture-scope/fixture-note-artifact";
const MEMO_PKG = "@fixture-scope/fixture-memo-artifact";
// Another scope's package of the same slug: the development tree holds no
// folder of its own, only the flat `<slug>` folder of NOTE_PKG.
const OTHER_SCOPE_PKG = "@fixture-other/fixture-note-artifact";
const NOTE_MIME = "application/vnd.fixture.note+json";

const { devRoot, auditEvents, listCalls } = vi.hoisted(() => ({
  devRoot: { dir: "" },
  auditEvents: [] as Record<string, unknown>[],
  listCalls: [] as Record<string, unknown>[],
}));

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
    // The memo package has no manifest on disk: it ships nothing to read.
    admittedPackages: [MEMO_PKG, NOTE_PKG, OTHER_SCOPE_PKG],
    admittedTypes: [`${MEMO_PKG}:memo`, `${NOTE_PKG}:note`, `${OTHER_SCOPE_PKG}:note`],
    declarationDigest: "0".repeat(64),
  }),
}));
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-service")>()),
  registeredArtifactTypeIds: () => [`${MEMO_PKG}:memo`, `${NOTE_PKG}:note`, `${OTHER_SCOPE_PKG}:note`],
  listArtifactsPage: (input: Record<string, unknown>) => {
    listCalls.push(input);
    return { artifacts: [], nextCursor: null };
  },
}));
// No store records: the manifest is read from the development tree.
vi.mock("@/lib/extension-store-io", () => ({ discoverStoreRecordsV2: async () => [] }));
vi.mock("@/lib/extension-data-root", () => ({ resolveExtensionDataRoot: () => "/nonexistent-data-root" }));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/agents/agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => devRoot.dir,
}));

const RUN = { id: "run-1", orgId: ORG, runBy: "user-1", templateId: "tmpl-1", packageVersion: "1.0.0" };
const STARTER = JSON.stringify({ schema: "fixture", tasks: [{ id: "t1" }] });

async function dispatch(tool: string, input: Record<string, unknown>) {
  const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
  return dispatchExtensionScopedTool({ tool, input, run: RUN });
}

beforeAll(async () => {
  // Load the dispatch and the manifest read once, before the timed tests: a
  // cold load of either takes seconds on a busy machine.
  await import("@/lib/extension-scoped-tools");
  await import("@/lib/artifacts/resolve-bound-artifact-type");
  devRoot.dir = mkdtempSync(path.join(tmpdir(), "artifact-templates-6285-"));
  const pkgDir = path.join(devRoot.dir, "fixture-scope", "fixture-note-artifact");
  mkdirSync(path.join(pkgDir, "templates"), { recursive: true });
  writeFileSync(path.join(pkgDir, "templates", "starter.json"), STARTER);
  writeFileSync(path.join(pkgDir, "templates", "notes.md"), "# notes");
  writeFileSync(path.join(devRoot.dir, "fixture-scope", "outside.json"), "{}");
  // A link inside the package to a file outside it.
  symlinkSync(path.join(devRoot.dir, "fixture-scope", "outside.json"), path.join(pkgDir, "templates", "linked.json"));
  // The flat `<slug>` folder holds NOTE_PKG's manifest: it is not OTHER_SCOPE_PKG's.
  const flatDir = path.join(devRoot.dir, "fixture-note-artifact");
  mkdirSync(path.join(flatDir, "templates"), { recursive: true });
  writeFileSync(path.join(flatDir, "templates", "flat.json"), "{}");
  writeFileSync(
    path.join(flatDir, "package.json"),
    JSON.stringify({
      name: NOTE_PKG,
      version: "1.0.0",
      cinatra: {
        kind: "artifact",
        artifact: {
          accepts: { file: { mimeTypes: [NOTE_MIME] } },
          templates: [{ id: "flat", form: "file", mimeType: NOTE_MIME, path: "./templates/flat.json" }],
        },
      },
    }),
  );
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: NOTE_PKG,
      version: "1.0.0",
      cinatra: {
        kind: "artifact",
        artifact: {
          accepts: { file: { mimeTypes: [NOTE_MIME] } },
          templates: [
            { id: "starter", form: "file", mimeType: NOTE_MIME, path: "./templates/starter.json", default: true },
            { id: "bare", form: "file", mimeType: NOTE_MIME, path: "templates/starter.json" },
            { id: "escape", form: "file", mimeType: NOTE_MIME, path: "../outside.json" },
            // A ".." segment is refused even when the file it names is inside the package.
            { id: "dotdot-inside", form: "file", mimeType: NOTE_MIME, path: "./templates/../templates/starter.json" },
            // An absolute path is refused even when it names a file inside the package.
            { id: "absolute", form: "file", mimeType: NOTE_MIME, path: path.join(pkgDir, "templates", "starter.json") },
            { id: "missing", form: "file", mimeType: NOTE_MIME, path: "templates/missing.json" },
            // A symbolic link inside the package to a file outside it.
            { id: "linked", form: "file", mimeType: NOTE_MIME, path: "./templates/linked.json" },
            // A mime the package does not accept: answered with its reason.
            { id: "notes", form: "file", mimeType: "text/markdown", path: "templates/notes.md" },
            // Not a file template: not answered by this read.
            { id: "board", form: "dashboard", mimeType: NOTE_MIME, path: "templates/starter.json" },
          ],
        },
      },
    }),
  );
}, 180_000);

afterAll(() => {
  rmSync(devRoot.dir, { recursive: true, force: true });
});

beforeEach(() => {
  auditEvents.length = 0;
  listCalls.length = 0;
});

describe("artifacts_list with `templates: true`", () => {
  it("answers the file templates the admitted packages declare, with their text, and lists no artifact", async () => {
    const out = await dispatch("artifacts_list", { templates: true });
    expect(out.ok).toBe(true);
    const { templates } = (out as { result: { templates: Record<string, unknown>[] } }).result;
    expect(templates).toEqual([
      { package: NOTE_PKG, id: "starter", mimeType: NOTE_MIME, default: true, text: STARTER },
      { package: NOTE_PKG, id: "bare", mimeType: NOTE_MIME, default: false, text: STARTER },
      { package: NOTE_PKG, id: "escape", mimeType: NOTE_MIME, default: false, text: null, reason: "outside-package" },
      { package: NOTE_PKG, id: "dotdot-inside", mimeType: NOTE_MIME, default: false, text: null, reason: "outside-package" },
      { package: NOTE_PKG, id: "absolute", mimeType: NOTE_MIME, default: false, text: null, reason: "outside-package" },
      { package: NOTE_PKG, id: "missing", mimeType: NOTE_MIME, default: false, text: null, reason: "unreadable" },
      { package: NOTE_PKG, id: "linked", mimeType: NOTE_MIME, default: false, text: null, reason: "outside-package" },
      { package: NOTE_PKG, id: "notes", mimeType: "text/markdown", default: false, text: null, reason: "not-accepted" },
    ]);
    // Nothing of OTHER_SCOPE_PKG: the flat folder's manifest names another package.
    expect(templates.some((t) => t.package === OTHER_SCOPE_PKG)).toBe(false);
    expect(JSON.parse(templates[0]!.text as string)).toEqual(JSON.parse(STARTER));
    expect(listCalls).toHaveLength(0);
    expect(auditEvents.filter((e) => e.operation === "artifacts_list" && e.decision === "allowed")).toHaveLength(1);
  });

  for (const bad of [false, "true", 1, null]) {
    it(`refuses a templates value it cannot read (${JSON.stringify(bad)}), and reads nothing`, async () => {
      const out = await dispatch("artifacts_list", { templates: bad });
      expect(out).toMatchObject({ ok: false, status: 403 });
      expect((out as { error: string }).error).toMatch(/`templates` must be true/);
      expect(listCalls).toHaveLength(0);
      expect(auditEvents).toHaveLength(0);
    });
  }
});

describe("the template read is bounded before it reads (cinatra#6285)", () => {
  const CAP = 256 * 1024;
  const ADMISSION = {
    packageName: "@fixture-scope/fixture-reader",
    packageVersion: "1.0.0",
    admittedPackages: [NOTE_PKG],
    admittedTypes: [`${NOTE_PKG}:note`],
    declarationDigest: "0".repeat(64),
  };
  const entry = (id: string) => ({ id, mimeType: NOTE_MIME, path: `./templates/${id}.json`, default: false, accepted: true });

  it("reads no file over the cap, stops at the batch cap, and never asks for more than the cap", async () => {
    const { extensionArtifactTemplatesList } = await import("@/lib/artifacts/extension-artifact-reads");
    const sizes: Record<string, number> = { big: CAP + 1, a: CAP, b: CAP, c: CAP, d: CAP, e: 10 };
    const asked: { file: string; max: number }[] = [];
    const out = await extensionArtifactTemplatesList(
      { admission: ADMISSION, orgId: ORG, runId: "run-1", audit: async () => {} },
      {
        readEntries: async () => ({ packDir: "/pkg", templates: ["big", "a", "b", "c", "d", "e"].map(entry) }),
        realpath: async (p) => p,
        stat: async (p) => ({ size: sizes[path.basename(p, ".json")]!, isFile: true }),
        readBounded: async (p, max) => {
          asked.push({ file: path.basename(p, ".json"), max });
          return Buffer.alloc(Math.min(sizes[path.basename(p, ".json")]!, max), 0x20);
        },
      },
    );
    expect(out.templates.map((t) => [t.id, t.reason ?? "read"])).toEqual([
      ["big", "too-large"],
      ["a", "read"],
      ["b", "read"],
      ["c", "read"],
      ["d", "read"],
      ["e", "total-cap"],
    ]);
    expect(asked.map((a) => a.file)).toEqual(["a", "b", "c", "d"]);
    expect(asked.every((a) => a.max === CAP + 1)).toBe(true);
  });

  it("refuses a file that grew past the cap after its size was read", async () => {
    const { extensionArtifactTemplatesList } = await import("@/lib/artifacts/extension-artifact-reads");
    const out = await extensionArtifactTemplatesList(
      { admission: ADMISSION, orgId: ORG, runId: "run-1", audit: async () => {} },
      {
        readEntries: async () => ({ packDir: "/pkg", templates: [entry("grew")] }),
        realpath: async (p) => p,
        stat: async () => ({ size: 10, isFile: true }),
        readBounded: async (_p, max) => Buffer.alloc(max, 0x20),
      },
    );
    expect(out.templates).toEqual([
      { package: NOTE_PKG, id: "grew", mimeType: NOTE_MIME, default: false, text: null, reason: "too-large" },
    ]);
  });

  it("refuses a file whose canonical path leaves the package, and admits a name that only starts with two dots", async () => {
    const { extensionArtifactTemplatesList } = await import("@/lib/artifacts/extension-artifact-reads");
    const out = await extensionArtifactTemplatesList(
      { admission: ADMISSION, orgId: ORG, runId: "run-1", audit: async () => {} },
      {
        readEntries: async () => ({
          packDir: "/pkg",
          templates: [
            { ...entry("via-link"), path: "./templates/via-link.json" },
            { ...entry("dots"), path: "./..dots.json" },
          ],
        }),
        realpath: async (p) => (p.endsWith("via-link.json") ? "/elsewhere/via-link.json" : p),
        stat: async () => ({ size: 2, isFile: true }),
        readBounded: async () => Buffer.from("{}"),
      },
    );
    expect(out.templates.map((t) => [t.id, t.reason ?? "read"])).toEqual([
      ["via-link", "outside-package"],
      ["dots", "read"],
    ]);
  });
});
