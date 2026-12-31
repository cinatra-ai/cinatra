import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// cinatra#5320: an agent reaches outside skill text through the skill package it
// declares, references included. Core vendors no copy of its own.
// red-first-pin: registers the router and reference bytes of an agent's required runtime skill

vi.mock("server-only", () => ({}));

const { readEffectiveStatusMock, upsert, query } = vi.hoisted(() => ({
  readEffectiveStatusMock: vi.fn(),
  upsert: vi.fn(),
  query: vi.fn(),
}));
vi.mock("./skills-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./skills-store")>()),
  upsertSkill: upsert,
}));
vi.mock("./skill-packages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./skill-packages")>()),
  readSkillsCatalogSnapshot: async () => ({ skillPackages: [], skills: [] }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: vi.fn() }));
vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "fixture", getPostgresConnectionString: () => "" }));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: query }));
vi.mock("@cinatra-ai/extensions", () => ({ readEffectiveStatusByPackageNames: readEffectiveStatusMock }));

import { bundleDigestForFiles } from "@/lib/skill-bundle-store";
import { resolveDeclaredSkillEdgeForExtensionPackage } from "./extension-skill-resolver";
import { registerExtensionSkill } from "./register-extension-skill";
import { resolveUpsertBundleFiles } from "./skill-source";
import type { upsertSkill } from "./skills-store";

let tmpDir: string;
let origCwd: string;

async function writePackage(pkgDir: string, cinatra: Record<string, unknown>) {
  const dir = path.join(tmpDir, "extensions", "example-org", pkgDir);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `@example-org/${pkgDir}`, cinatra: { apiVersion: "cinatra.ai/v1", ...cinatra } }),
  );
  return dir;
}

beforeEach(async () => {
  query.mockReset();
  upsert.mockReset();
  readEffectiveStatusMock.mockReset();
  readEffectiveStatusMock.mockResolvedValue(new Map());
  tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "declared-edge-references-")));
  vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", path.join(tmpDir, "data"));
  origCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  process.chdir(origCwd);
  await rm(tmpDir, { recursive: true, force: true });
});

describe("the skill an agent declares reaches it whole", () => {
  it("registers the router and reference bytes of an agent's required runtime skill", async () => {
    await writePackage("x-agent", {
      kind: "agent",
      dependencies: [
        {
          packageName: "@example-org/x-skill",
          edgeType: "runtime",
          versionConstraint: { kind: "semver-range", range: "*" },
          requirement: "required",
          kind: "skill",
        },
      ],
    });
    const skillPackage = await writePackage("x-skill", { kind: "skill" });
    const source = path.join(skillPackage, "skills", "x-guide");
    const reference = path.join("references", "notes.md");
    await mkdir(path.join(source, "references"), { recursive: true });
    await writeFile(path.join(source, "SKILL.md"), "---\nname: x-guide\n---\nRead [the notes](references/notes.md).\n");
    await writeFile(path.join(source, reference), "Sample notes — café\r\n");

    const edge = await resolveDeclaredSkillEdgeForExtensionPackage("@example-org/x-agent");
    if (!edge) throw new Error("Missing required skill edge");
    const stored = path.join(tmpDir, "stored");
    // The store writes only the router. Registration must materialize the reference.
    upsert.mockImplementationOnce(async ({ skillId, content, bundleFiles }: Parameters<typeof upsertSkill>[0]) => {
      await mkdir(stored);
      const sourcePath = path.join(stored, "SKILL.md");
      await writeFile(sourcePath, content);
      const files = resolveUpsertBundleFiles(content, bundleFiles);
      const head = { revision_id: "rev-1", active_revision_id: "rev-1", bundle_digest: bundleDigestForFiles(files) };
      const rows = files.map(({ path, bytes, mode, isRouter }) => ({
        path,
        content_b64: bytes.toString("base64"),
        content_digest: createHash("sha256").update(bytes).digest("hex"),
        byte_length: bytes.length,
        mode: mode ?? 0o644,
        is_router: isRouter,
      }));
      // Head reads use one query. Reading a revision fetches its metadata and files.
      query.mockImplementation(({ queries }: { queries: unknown[] }) => {
        if (queries.length === 1) return [{ rows: [head] }];
        return [{ rows: [head] }, { rows }];
      });
      return { id: skillId, sourcePath };
    });
    const registered = await registerExtensionSkill({
      skillId: edge.skillId,
      packageName: edge.packageName,
      skillMdPath: edge.sourcePath,
    });
    expect(registered.sourcePath).toBe(path.join(stored, "SKILL.md"));
    for (const file of ["SKILL.md", reference]) {
      expect(await readFile(path.join(stored, file))).toEqual(await readFile(path.join(source, file)));
    }
  });
});
