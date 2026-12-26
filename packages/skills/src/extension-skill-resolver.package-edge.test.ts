import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// cinatra#5563: the declared skill edge of an agent is found by the agent's
// full package name. Two vendors ship an agent with the same slug, each with
// its own skill package; each agent reaches its own skill, never the other's.
// red-first-expect: is not a function

vi.mock("server-only", () => ({}));

const { readEffectiveStatusMock } = vi.hoisted(() => ({ readEffectiveStatusMock: vi.fn() }));
vi.mock("./register-extension-skill", () => ({ registerExtensionSkill: vi.fn() }));
vi.mock("@cinatra-ai/extensions", () => ({ readEffectiveStatusByPackageNames: readEffectiveStatusMock }));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => path.join(process.cwd(), "extensions"),
  resolveDevExtensionSourceRoot: () => path.join(process.cwd(), "extensions"),
}));

import {
  resolveDeclaredSkillEdgeForExtensionDir,
  resolveDeclaredSkillEdgeForExtensionPackage,
} from "./extension-skill-resolver";

let tmpDir: string;
let origCwd: string;

const skillEdge = (packageName: string) => ({
  packageName,
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "*" },
  requirement: "required",
  kind: "skill",
});

async function writeExtension(input: {
  vendor: string;
  pkgDir: string;
  name: string;
  kind: string;
  dependencies?: unknown[];
  slugs: string[];
}) {
  const dir = path.join(tmpDir, "extensions", input.vendor, input.pkgDir);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: input.name,
      cinatra: { apiVersion: "cinatra.ai/v1", kind: input.kind, dependencies: input.dependencies },
    }),
  );
  for (const slug of input.slugs) {
    const skillDir = path.join(dir, "skills", slug);
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), `---\nname: ${slug}\n---\nbody`);
  }
}

async function writeTwoVendors() {
  for (const vendor of ["example-org", "example-two"]) {
    await writeExtension({
      vendor,
      pkgDir: "x-agent",
      name: `@${vendor}/x-agent`,
      kind: "agent",
      dependencies: [skillEdge(`@${vendor}/x-skill`)],
      slugs: [],
    });
    await writeExtension({
      vendor,
      pkgDir: "x-skill",
      name: `@${vendor}/x-skill`,
      kind: "skill",
      slugs: ["x-guide"],
    });
  }
}

beforeEach(async () => {
  readEffectiveStatusMock.mockReset();
  readEffectiveStatusMock.mockResolvedValue(new Map());
  tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ext-skill-package-edge-")));
  origCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(async () => {
  process.chdir(origCwd);
  await rm(tmpDir, { recursive: true, force: true });
});

describe("resolveDeclaredSkillEdgeForExtensionPackage (cinatra#5563)", () => {
  it("gives each of two same-slug agents of different vendors its own skill", async () => {
    await writeTwoVendors();

    const one = await resolveDeclaredSkillEdgeForExtensionPackage("@example-org/x-agent");
    const two = await resolveDeclaredSkillEdgeForExtensionPackage("@example-two/x-agent");

    expect(one?.packageName).toBe("@example-org/x-skill");
    expect(one?.skillId).toBe("@example-org/x-skill:x-guide");
    expect(one?.sourcePath).toBe(
      path.join(tmpDir, "extensions", "example-org", "x-skill", "skills", "x-guide", "SKILL.md"),
    );
    expect(two?.packageName).toBe("@example-two/x-skill");
    expect(two?.skillId).toBe("@example-two/x-skill:x-guide");
    expect(two?.sourcePath).toBe(
      path.join(tmpDir, "extensions", "example-two", "x-skill", "skills", "x-guide", "SKILL.md"),
    );
    // The bare directory slug names both agents and stays unresolved.
    expect(await resolveDeclaredSkillEdgeForExtensionDir("x-agent")).toBeNull();
  });

  it("finds nothing for a package name that is not installed (no other vendor's skill)", async () => {
    await writeTwoVendors();
    expect(await resolveDeclaredSkillEdgeForExtensionPackage("@example-three/x-agent")).toBeNull();
    expect(await resolveDeclaredSkillEdgeForExtensionPackage("")).toBeNull();
  });
});
