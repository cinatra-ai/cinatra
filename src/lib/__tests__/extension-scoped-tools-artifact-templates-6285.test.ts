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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
const NOTE_PKG = "@fixture-scope/fixture-note-artifact";
const MEMO_PKG = "@fixture-scope/fixture-memo-artifact";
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
    admittedPackages: [MEMO_PKG, NOTE_PKG],
    admittedTypes: [`${MEMO_PKG}:memo`, `${NOTE_PKG}:note`],
    declarationDigest: "0".repeat(64),
  }),
}));
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-service")>()),
  registeredArtifactTypeIds: () => [`${MEMO_PKG}:memo`, `${NOTE_PKG}:note`],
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
            // Not answered: a form other than file, and a mime the package does not accept.
            { id: "board", form: "dashboard", mimeType: NOTE_MIME, path: "templates/starter.json" },
            { id: "notes", form: "file", mimeType: "text/markdown", path: "templates/notes.md" },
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
    ]);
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
