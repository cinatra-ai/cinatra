/**
 * A source tool that fails while it writes leaves a package that existed before exactly
 * as it was, and leaves nothing of a new package.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockReadInstanceIdentity, disk } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
  /** The texts and the renames, counted from 1, that fail. */
  disk: { failingTexts: [] as number[], failingRenames: [] as number[], texts: 0, renames: 0 },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    writeFile: async (...args: Parameters<typeof original.writeFile>) => {
      disk.texts += 1;
      if (!disk.failingTexts.includes(disk.texts)) return original.writeFile(...args);
      // A full disk takes the first part of the text.
      await original.writeFile(args[0], String(args[1]).slice(0, 5));
      throw new Error("ENOSPC: no space left on device");
    },
    rename: async (...args: Parameters<typeof original.rename>) => {
      disk.renames += 1;
      if (disk.failingRenames.includes(disk.renames)) throw new Error("EIO: i/o error");
      return original.rename(...args);
    },
  };
});

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: mockReadInstanceIdentity,
  markFirstPublishedIfCurrentScope: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("@cinatra-ai/llm", () => ({
  getActorContext: () => null,
  getActorContextOrThrow: () => {
    throw new Error("not used");
  },
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
  resolveProviderAdapter: () => null,
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
  publishExtensionPackageFromDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(() => process.cwd()),
  resolveDevExtensionSourceRoot: vi.fn(() => process.cwd()),
}));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn((p: unknown) => p) }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: vi.fn(() => ({})),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => true),
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode = 403;
    reason = "denied";
  },
}));
vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined) }));
vi.mock("../store", () => ({ resolveDefaultOrgId: vi.fn(async () => "org-1") }));
vi.mock("@cinatra-ai/mcp-client", () => ({
  invokePrimitive: vi.fn(),
  createInProcessPrimitiveTransport: vi.fn(),
  PrimitiveInvocationError: class extends Error {},
}));

import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";

// Minimal VALID semantic artifact manifest (accepts ≥1 representation form).
const VALID_ARTIFACT_MANIFEST = {
  accepts: { file: { mimeTypes: ["text/markdown", "text/plain"] } },
  matcherConfidenceThreshold: 0.7,
};
const VALID_SKILL_MD = "---\nname: demo-skill\ndescription: A demo skill.\n---\nDo the demo thing.";

const SLUG = "made-up-package";
const SKILL_FILE = `skills/${SLUG}/SKILL.md`;
const OTHER_FILES = { "README.md": "The text of the owner.", "references/terms.md": "More text of the owner." };
const EARLIER = { ...OTHER_FILES, "package.json": '{ "version": "0.1.0" }', [SKILL_FILE]: "The earlier skill." };

type Failure = { texts?: number[]; renames?: number[] };

let tmpRoot: string;
let root: string;
let originalCwd: string;

const CINATRA: Record<string, Record<string, unknown>> = {
  skill_source_write: {},
  artifact_source_write: { artifact: VALID_ARTIFACT_MANIFEST },
  agent_source_write_files: { kind: "agent" },
};

async function call(tool: string, failure: Failure = {}) {
  Object.assign(disk, { failingTexts: failure.texts ?? [], failingRenames: failure.renames ?? [], texts: 0, renames: 0 });
  return createAgentBuilderPrimitiveHandlers()[tool]({
    primitiveName: tool,
    input: {
      packageSlug: SLUG,
      packageJson: JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra: CINATRA[tool] }),
      ...(tool === "agent_source_write_files" ? {} : { skillMd: VALID_SKILL_MD }),
    },
    actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    mode: "deterministic",
  } as never);
}

async function existingPackage(folder: string, files: Record<string, string> = EARLIER) {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), text);
  }
}

/** Every entry below the folder: a file with its text, a folder with "(folder)". */
async function everything(folder: string) {
  const found: Record<string, string> = {};
  for (const name of await fs.readdir(folder, { recursive: true })) {
    const at = path.join(folder, name);
    found[name] = (await fs.stat(at)).isDirectory() ? "(folder)" : await fs.readFile(at, "utf-8");
  }
  return found;
}

beforeEach(async () => {
  Object.assign(disk, { failingTexts: [], failingRenames: [], texts: 0, renames: 0 });
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "source-write-"));
  root = path.join(tmpRoot, "cinatra-ai", SLUG);
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const FULL = { error: "Failed to write files: ENOSPC: no space left on device" };
const BROKEN = { error: "Failed to write files: EIO: i/o error" };

/** Each tool, with each of its files as the one that fails, while it is written and while it takes its place. */
const FAILURES: Array<[string, string, Failure, { error: string }]> = [
  ["skill_source_write", "text 1", { texts: [1] }, FULL],
  ["skill_source_write", "text 2", { texts: [2] }, FULL],
  ["skill_source_write", "rename 1", { renames: [1] }, BROKEN],
  ["skill_source_write", "rename 2", { renames: [2] }, BROKEN],
  ["artifact_source_write", "text 1", { texts: [1] }, FULL],
  ["artifact_source_write", "text 2", { texts: [2] }, FULL],
  ["artifact_source_write", "rename 1", { renames: [1] }, BROKEN],
  ["artifact_source_write", "rename 2", { renames: [2] }, BROKEN],
  ["agent_source_write_files", "text 1", { texts: [1] }, FULL],
  ["agent_source_write_files", "rename 1", { renames: [1] }, BROKEN],
];
const TOOLS = Object.keys(CINATRA);
const TOOLS_WITH_A_SKILL_FILE = ["skill_source_write", "artifact_source_write"];

describe("a source tool that fails while it writes", () => {
  // Catches: a package file or a skill file that has the new text or a part of it.
  it.each(FAILURES)("%s leaves every file of an existing package as it was when %s fails", async (tool, _what, failure, answer) => {
    await existingPackage(root);
    const before = await everything(root);
    expect(await call(tool, failure)).toEqual(answer);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a folder or a file that the failed write added to an existing package.
  it.each(FAILURES)("%s adds nothing to an existing package when %s fails", async (tool, _what, failure, answer) => {
    await existingPackage(root, OTHER_FILES);
    const before = await everything(root);
    expect(await call(tool, failure)).toEqual(answer);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: no clean-up at all, and a clean-up that also takes the package beside it.
  // red-first-pin: skill_source_write leaves no folder of a new package when text 1 fails
  // red-first-pin: skill_source_write leaves no folder of a new package when text 2 fails
  // red-first-pin: artifact_source_write leaves no folder of a new package when text 1 fails
  // red-first-pin: artifact_source_write leaves no folder of a new package when text 2 fails
  // red-first-pin: agent_source_write_files leaves no folder of a new package when text 1 fails
  it.each(FAILURES)("%s leaves no folder of a new package when %s fails", async (tool, _what, failure, answer) => {
    const beside = path.join(tmpRoot, "cinatra-ai", "made-up-neighbour");
    await existingPackage(beside);
    const before = await everything(beside);
    expect(await call(tool, failure)).toEqual(answer);
    expect(await fs.readdir(path.dirname(root))).toEqual(["made-up-neighbour"]);
    expect(await everything(beside)).toEqual(before);
  });

  // Catches: a new package that is not seen as new because the folder above it is new too.
  // red-first-pin: skill_source_write leaves no folder of the first package of all when text 1 fails
  // red-first-pin: skill_source_write leaves no folder of the first package of all when text 2 fails
  // red-first-pin: artifact_source_write leaves no folder of the first package of all when text 1 fails
  // red-first-pin: artifact_source_write leaves no folder of the first package of all when text 2 fails
  // red-first-pin: agent_source_write_files leaves no folder of the first package of all when text 1 fails
  it.each(FAILURES)("%s leaves no folder of the first package of all when %s fails", async (tool, _what, failure, answer) => {
    expect(await call(tool, failure)).toEqual(answer);
    expect(await fs.readdir(path.dirname(root))).toEqual([]);
  });

  // Catches: a package file that is replaced before the place of the skill file is looked at.
  it.each(TOOLS_WITH_A_SKILL_FILE)("%s changes nothing when a folder stands where the skill file belongs", async (tool) => {
    await existingPackage(root, { ...OTHER_FILES, "package.json": "{}", [`${SKILL_FILE}/notes.md`]: "Notes." });
    const before = await everything(root);
    expect(await call(tool)).toEqual({ error: expect.stringContaining("Failed to write files: ") });
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a rename that replaces a file which must not be written.
  it.skipIf(process.getuid?.() === 0).each(TOOLS_WITH_A_SKILL_FILE)("%s changes nothing when the skill file is read-only", async (tool) => {
    await existingPackage(root);
    await fs.chmod(path.join(root, SKILL_FILE), 0o444);
    const before = await everything(root);
    expect(await call(tool)).toEqual({ error: expect.stringContaining("Failed to write files: EACCES") });
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a package that is not as it was, with an answer that does not say it.
  it.each(TOOLS_WITH_A_SKILL_FILE)("%s says which file it could not put back and where its earlier text is", async (tool) => {
    await existingPackage(root);
    // Rename 2 is the skill file, rename 3 puts the package file back.
    const { error } = (await call(tool, { renames: [2, 3] })) as { error: string };
    expect(error).toContain("Failed to write files: EIO: i/o error. The package could not be put back completely: package.json (EIO: i/o error)");
    const copy = /its earlier text is in (\S+)$/.exec(error)?.[1] ?? "(no copy named)";
    const { [copy]: earlierText, "package.json": newText, ...others } = await everything(root);
    expect(earlierText).toBe(EARLIER["package.json"]);
    expect(newText).toContain("0.2.0");
    expect(others).toEqual({ ...OTHER_FILES, references: "(folder)", skills: "(folder)", [`skills/${SLUG}`]: "(folder)", [SKILL_FILE]: EARLIER[SKILL_FILE] });
  });
});

describe("a source tool that writes an existing package", () => {
  // Catches: a copy or a half-named text that stays in the package after a write that worked.
  // red-first-pin: skill_source_write leaves only the files of the package
  // red-first-pin: artifact_source_write leaves only the files of the package
  // red-first-pin: agent_source_write_files leaves only the files of the package
  it.each(TOOLS)("%s leaves only the files of the package", async (tool) => {
    await existingPackage(root, { ...EARLIER, "cinatra/oas.json": "{}" });
    await fs.chmod(path.join(root, "package.json"), 0o600);
    const before = await everything(root);
    expect(await call(tool)).toMatchObject({ written: true });
    const after = await everything(root);
    expect(JSON.parse(after["package.json"]).version).toBe("0.2.0");
    const skill = tool === "agent_source_write_files" ? {} : { [SKILL_FILE]: VALID_SKILL_MD };
    expect(after).toEqual({ ...before, "package.json": after["package.json"], ...skill });
    expect((await fs.stat(path.join(root, "package.json"))).mode & 0o777).toBe(0o600);
  });

  // Catches: a rename that puts a file in the place of a link.
  // red-first-pin: skill_source_write writes through a link and keeps it
  // red-first-pin: artifact_source_write writes through a link and keeps it
  it.each(TOOLS_WITH_A_SKILL_FILE)("%s writes through a link and keeps it", async (tool) => {
    await existingPackage(root);
    await fs.rm(path.join(root, SKILL_FILE));
    await fs.symlink("../../README.md", path.join(root, SKILL_FILE));
    expect(await call(tool)).toMatchObject({ written: true });
    expect(await fs.readlink(path.join(root, SKILL_FILE))).toBe("../../README.md");
    expect(await fs.readFile(path.join(root, "README.md"), "utf-8")).toBe(VALID_SKILL_MD);
  });
});
