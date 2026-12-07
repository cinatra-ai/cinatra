import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { gzipSync } from "node:zlib";
import * as tar from "tar";

// cinatra#5320: a skill pinned as ONE folder of an outside repository is
// acquired into the regular slot of a skill package, and an agent's required
// skill edge resolves to it unchanged — the same road as any skill package.

vi.mock("server-only", () => ({}));

const { readEffectiveStatusMock } = vi.hoisted(() => ({ readEffectiveStatusMock: vi.fn() }));
vi.mock("./register-extension-skill", () => ({ registerExtensionSkill: vi.fn() }));
vi.mock("@cinatra-ai/extensions", () => ({ readEffectiveStatusByPackageNames: readEffectiveStatusMock }));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => path.join(process.cwd(), "extensions"),
  resolveDevExtensionSourceRoot: () => path.join(process.cwd(), "extensions"),
}));

import { resolveDeclaredSkillEdgeForExtensionDir } from "./extension-skill-resolver";
import {
  LOCK_FILENAME,
  acquireProdRequiredExtensions as acquireUntyped,
  foldTreeHash,
} from "../../cli/src/prod-extension-acquisition.mjs";

const acquireProdRequiredExtensions = acquireUntyped as unknown as (options: {
  repoRoot: string;
  fetchImpl: typeof fetch;
  log: (line: string) => void;
}) => Promise<unknown>;

const SHA = "d".repeat(40);
const ROOT = `example-skills-${SHA}`;
const SKILL_BODY = "---\nname: sample-guide\n---\nGuide body.\n";

/** A codeload-shaped archive of an outside repository with the skill in one folder. */
async function upstreamArchive(): Promise<Buffer> {
  const pack = new tar.Pack({ gzip: false });
  const chunks: Buffer[] = [];
  pack.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve) => pack.on("end", () => resolve()));
  const entries: { path: string; body?: string }[] = [
    { path: `${ROOT}/` },
    { path: `${ROOT}/README.md`, body: "# skills\n" },
    { path: `${ROOT}/skills/` },
    { path: `${ROOT}/skills/sample-guide/` },
    { path: `${ROOT}/skills/sample-guide/SKILL.md`, body: SKILL_BODY },
  ];
  for (const e of entries) {
    const isDir = e.body === undefined;
    const header = new tar.Header({
      path: e.path,
      mode: isDir ? 0o755 : 0o644,
      type: isDir ? "Directory" : "File",
      size: isDir ? 0 : Buffer.byteLength(e.body!),
      mtime: new Date(0),
      uid: 0,
      gid: 0,
    });
    header.encode();
    const entry = new tar.ReadEntry(header);
    pack.add(entry);
    if (!isDir) entry.write(Buffer.from(e.body!));
    entry.end();
  }
  pack.end();
  await done;
  return gzipSync(Buffer.concat(chunks));
}

let tmpDir: string;
let origCwd: string;

beforeEach(async () => {
  readEffectiveStatusMock.mockReset();
  readEffectiveStatusMock.mockResolvedValue(new Map());
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "skill-folder-edge-"));
  origCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(async () => {
  process.chdir(origCwd);
  await rm(tmpDir, { recursive: true, force: true });
});

describe("a pinned skill folder behind an agent's required skill edge", () => {
  it("is acquired as a skill package and the agent's edge resolves to it", async () => {
    // red-first-expect: promise rejected "Error: [prod-extension-acquisition]
    const gz = await upstreamArchive();
    await writeFile(path.join(tmpDir, "pnpm-workspace.yaml"), "packages: []\n");
    const treeSha256 = foldTreeHash([
      { relPath: "SKILL.md", executable: false, sha256: createHash("sha256").update(SKILL_BODY).digest("hex") },
    ]);
    await writeFile(
      path.join(tmpDir, LOCK_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            packageName: "@example-org/sample-guide-skill",
            repo: "example-org/example-skills",
            resolvedSha: SHA,
            packageVersion: "1.0.0",
            skillFolder: "skills/sample-guide",
            treeSha256,
          },
        ],
      }),
    );
    const fetchImpl = (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: (async function* () {
        yield gz;
      })(),
    })) as unknown as typeof fetch;
    await expect(
      acquireProdRequiredExtensions({ repoRoot: tmpDir, fetchImpl, log: () => {} }),
    ).resolves.toMatchObject({ results: [{ action: "downloaded" }] });

    // A made-up agent that declares the skill as a required runtime dependency.
    const agentDir = path.join(tmpDir, "extensions", "example-org", "sample-agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(agentDir, "package.json"),
      JSON.stringify({
        name: "@example-org/sample-agent",
        cinatra: {
          apiVersion: "cinatra.ai/v1",
          kind: "agent",
          dependencies: [
            {
              packageName: "@example-org/sample-guide-skill",
              edgeType: "runtime",
              versionConstraint: { kind: "semver-range", range: "*" },
              requirement: "required",
              kind: "skill",
            },
          ],
        },
      }),
    );

    const edge = await resolveDeclaredSkillEdgeForExtensionDir("sample-agent");
    expect(edge).toEqual({
      packageName: "@example-org/sample-guide-skill",
      slug: "sample-guide",
      skillId: "@example-org/sample-guide-skill:sample-guide",
      sourcePath: path.join(
        process.cwd(),
        "extensions",
        "example-org",
        "sample-guide-skill",
        "skills",
        "sample-guide",
        "SKILL.md",
      ),
    });
  });
});
