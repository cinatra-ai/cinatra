// cinatra#7014: the host's install function answers with what the extension check found, for a
// package from the registry, from an uploaded archive and from a repository, and the server log
// has the line that the answer's note speaks of.
//
// Real host function, real pipeline and real check over real files; the records, the download of
// the package and the journal are stand-ins.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({ rows: [] as Row[], end: null as null | { state: string } }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => state.rows,
  readInstalledExtensionById: async (id: string) => state.rows.find((row) => row.id === id) ?? null,
}));
vi.mock("@/lib/extension-package-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-package-store")>()),
  readSuppliedSnapshot: async () => new Uint8Array([1, 2, 3]),
}));
// Where a test gives an end: the thread has said that nothing refuses the package, and its look for warnings ends so.
vi.mock("../../../packages/extensions/check/src/supervise.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/supervise.mjs")>();
  const superviseThread = (async (prepare, options) => {
    if (!state.end) return real.superviseThread(prepare, options);
    options.onPart?.({ refusals: [], files: [] });
    return { ...state.end, reason: "The check failed." };
  }) as typeof real.superviseThread;
  return { ...real, superviseThread };
});

const DIGEST = "a".repeat(64);
const root = mkdtempSync(join(tmpdir(), "check-answer-"));
const storeDir = join(root, "package");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const materialized = { storeDir, digest: "new-files", integrity: "sha512-new", contentHash: "new-tree" };

vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  const test = actual.makeTestInstallPipelineDeps();
  return {
    ...actual,
    makeDefaultInstallPipelineDeps: async () => ({
      ...test,
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: "https://registry.cinatra.ai" }),
      materialize: async () => materialized,
    }),
    makeDefaultSuppliedInstallPipelineDeps: async () => ({
      ...test,
      ...actual.makeTestSuppliedInstallPipelineDeps({ treeDigest: DIGEST }),
      materializeSupplied: async () => materialized,
    }),
  };
});

import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const good = join(__dirname, "../../../packages/extensions/check/test-packages/skill-good");
const { name, version } = JSON.parse(readFileSync(join(good, "package.json"), "utf8")) as { name: string; version: string };
const sources = {
  registry: { type: "verdaccio", packageName: name, version: "0.0.9", integrity: "sha512-old" },
  "uploaded archive": { type: "local", path: "x.tgz", resolvedCommitOrTreeHash: DIGEST, contentDigest: DIGEST },
  repository: { type: "git", host: "github", repo: "example-org/made-up", ref: "main", resolvedSha: "a".repeat(40), path: "x.tgz", contentDigest: DIGEST },
};
/** The installed files: a package without a finding, or one that declares no license. */
function files(licensed: boolean) {
  rmSync(storeDir, { recursive: true, force: true });
  mkdirSync(storeDir);
  cpSync(good, storeDir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(good, "package.json"), "utf8")) as Record<string, unknown>;
  // With a `files` list the package says what it publishes, so no rule asks for one.
  manifest.files = ["skills"];
  if (!licensed) delete manifest.license;
  writeFileSync(join(storeDir, "package.json"), JSON.stringify(manifest));
}
const install = async () => (await runHostExtensionInstallAndActivate(name, null, version, { ownerLevel: "workspace" })) as Record<string, unknown>;

describe.each(Object.keys(sources) as Array<keyof typeof sources>)("a package from the %s", (source) => {
  const logged: string[] = [];
  beforeEach(() => {
    logged.length = 0;
    vi.spyOn(console, "warn").mockImplementation((...line) => void logged.push(line.join(" ")));
    state.end = null;
    state.rows = [{
      id: "iext_row", packageName: name, kind: "skill", status: "active", organizationId: null, isDefault: true,
      ownerLevel: "workspace", ownerId: "__platform__", version: "0.0.9", source: sources[source], dependencies: [],
    }];
  });
  afterEach(() => void vi.restoreAllMocks());

  it("answers with its warning, which the log has too", async () => {
    files(false);
    expect(await install()).toMatchObject({
      finalized: true,
      checkWarnings: { state: "checked", total: 1, warnings: [{ rule: "manifest.license-missing", file: "package.json", sentence: expect.stringMatching(/^Set license in package\.json/) }] },
    });
    expect(logged.filter((line) => line.includes("[extension-check]"))).toEqual([expect.stringContaining("warning [manifest.license-missing] package.json")]);
  });

  it("answers that it has none", async () => {
    files(true);
    expect(await install()).toMatchObject({ finalized: true, checkWarnings: { state: "checked", total: 0, warnings: [] } });
  });

  it.each(["could-not-run", "stopped-after-20-seconds"])("is installed and answers that there is no result: %s", async (end) => {
    files(true);
    state.end = { state: end };
    expect(await install()).toMatchObject({ finalized: true, checkWarnings: { state: end, sentence: expect.stringContaining(name) } });
  });
});
