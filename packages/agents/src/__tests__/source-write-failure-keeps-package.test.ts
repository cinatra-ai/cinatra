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

type Case = { tool: string; kind?: string; cinatra?: Record<string, unknown>; skillFile: boolean };
/** Each tool, and each kind of package that agent_source_write_files writes. */
const CASES: Record<string, Case> = {
  skill_source_write: { tool: "skill_source_write", skillFile: true },
  artifact_source_write: { tool: "artifact_source_write", cinatra: { artifact: VALID_ARTIFACT_MANIFEST }, skillFile: true },
  agent_source_write_files: { tool: "agent_source_write_files", skillFile: false },
  "agent_source_write_files (skill)": { tool: "agent_source_write_files", kind: "skill", skillFile: true },
  "agent_source_write_files (artifact)": { tool: "agent_source_write_files", kind: "artifact", cinatra: { artifact: VALID_ARTIFACT_MANIFEST }, skillFile: true },
};
const NAMES = Object.keys(CASES);
const WITH_A_SKILL_FILE = NAMES.filter((name) => CASES[name].skillFile);

async function call(name: string, failure: Failure = {}, extra = "") {
  const { tool, kind, cinatra = {}, skillFile } = CASES[name];
  const packageJson = JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra });
  Object.assign(disk, { failingTexts: failure.texts ?? [], failingRenames: failure.renames ?? [], texts: 0, renames: 0 });
  return createAgentBuilderPrimitiveHandlers()[tool]({
    primitiveName: tool,
    input: {
      packageSlug: SLUG,
      packageJson: packageJson.slice(0, -1) + extra + "}",
      ...(kind ? { kind } : {}),
      ...(skillFile ? { skillMd: VALID_SKILL_MD } : {}),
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

/** Every entry below the folder: a file with its text, a folder with "(folder)", a link with its goal. */
async function everything(folder: string) {
  const found: Record<string, string> = {};
  for (const name of await fs.readdir(folder, { recursive: true })) {
    const at = path.join(folder, name);
    const entry = await fs.lstat(at);
    found[name] = entry.isSymbolicLink() ? `-> ${await fs.readlink(at)}` : entry.isDirectory() ? "(folder)" : await fs.readFile(at, "utf-8");
  }
  return found;
}

/** Puts a link in the place of the skill file, or of another file of the package. */
async function linkedSkillFile(goal: string, file = SKILL_FILE) {
  await fs.rm(path.join(root, file));
  await fs.symlink(goal, path.join(root, file));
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

/**
 * Each text as the one that fails, and each rename: for every file the first one sets the
 * earlier file aside and the second one puts the new text in its place.
 */
const FAILURES: Array<[string, string, Failure, { error: string }]> = NAMES.flatMap((name) => {
  const files = CASES[name].skillFile ? [1, 2] : [1];
  return [
    ...files.map((n): [string, string, Failure, { error: string }] => [name, `text ${n}`, { texts: [n] }, FULL]),
    ...files
      .flatMap((n) => [2 * n - 1, 2 * n])
      .map((n): [string, string, Failure, { error: string }] => [name, `rename ${n}`, { renames: [n] }, BROKEN]),
  ];
});
const AN_ERROR = { error: expect.stringContaining("Failed to write files: ") };
const isRoot = process.getuid?.() === 0;

describe("a source tool that fails while it writes", () => {
  // Catches: a package file or a skill file that has the new text or a part of it.
  it.each(FAILURES)("%s leaves every file of an existing package as it was when %s fails", async (name, _what, failure, answer) => {
    await existingPackage(root);
    const before = await everything(root);
    expect(await call(name, failure)).toEqual(answer);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a folder or a file that the failed write added to an existing package.
  it.each(FAILURES)("%s adds nothing to an existing package when %s fails", async (name, _what, failure, answer) => {
    await existingPackage(root, OTHER_FILES);
    const before = await everything(root);
    expect(await call(name, failure)).toEqual(answer);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: no clean-up at all, and a clean-up that also takes the package beside it.
  // red-first-pin: skill_source_write leaves no folder of a new package when text 1 fails
  // red-first-pin: skill_source_write leaves no folder of a new package when text 2 fails
  // red-first-pin: artifact_source_write leaves no folder of a new package when text 1 fails
  // red-first-pin: artifact_source_write leaves no folder of a new package when text 2 fails
  // red-first-pin: agent_source_write_files leaves no folder of a new package when text 1 fails
  // red-first-pin: agent_source_write_files (skill) leaves no folder of a new package when text 1 fails
  // red-first-pin: agent_source_write_files (skill) leaves no folder of a new package when text 2 fails
  // red-first-pin: agent_source_write_files (artifact) leaves no folder of a new package when text 1 fails
  // red-first-pin: agent_source_write_files (artifact) leaves no folder of a new package when text 2 fails
  it.each(FAILURES)("%s leaves no folder of a new package when %s fails", async (name, _what, failure, answer) => {
    const beside = path.join(tmpRoot, "cinatra-ai", "made-up-neighbour");
    await existingPackage(beside);
    const before = await everything(beside);
    expect(await call(name, failure)).toEqual(answer);
    expect(await fs.readdir(path.dirname(root))).toEqual(["made-up-neighbour"]);
    expect(await everything(beside)).toEqual(before);
  });

  // Catches: a new package that is not seen as new because the folder above it is new too.
  // red-first-pin: skill_source_write leaves no folder of the first package of all when text 1 fails
  // red-first-pin: skill_source_write leaves no folder of the first package of all when text 2 fails
  // red-first-pin: artifact_source_write leaves no folder of the first package of all when text 1 fails
  // red-first-pin: artifact_source_write leaves no folder of the first package of all when text 2 fails
  // red-first-pin: agent_source_write_files leaves no folder of the first package of all when text 1 fails
  // red-first-pin: agent_source_write_files (skill) leaves no folder of the first package of all when text 1 fails
  // red-first-pin: agent_source_write_files (skill) leaves no folder of the first package of all when text 2 fails
  // red-first-pin: agent_source_write_files (artifact) leaves no folder of the first package of all when text 1 fails
  // red-first-pin: agent_source_write_files (artifact) leaves no folder of the first package of all when text 2 fails
  it.each(FAILURES)("%s leaves no folder of the first package of all when %s fails", async (name, _what, failure, answer) => {
    expect(await call(name, failure)).toEqual(answer);
    expect(await fs.readdir(path.dirname(root))).toEqual([]);
  });

  // Catches: a way back that puts a copy in the place of the earlier file (its owner and its other name are lost).
  it.each(WITH_A_SKILL_FILE)("%s puts the earlier files themselves back", async (name) => {
    await existingPackage(root);
    await fs.link(path.join(root, "package.json"), path.join(root, "other-name.json"));
    const before = await everything(root);
    const packageFile = await fs.stat(path.join(root, "package.json"));
    const skillFile = await fs.stat(path.join(root, SKILL_FILE));
    expect(await call(name, { renames: [4] })).toEqual(BROKEN);
    expect(await everything(root)).toEqual(before);
    expect(await fs.stat(path.join(root, "package.json"))).toMatchObject({ ino: packageFile.ino, nlink: 2, mode: packageFile.mode });
    expect((await fs.stat(path.join(root, SKILL_FILE))).ino).toBe(skillFile.ino);
  });

  // Catches: a text that is made outside the part that answers a failure. The package file is nested too deeply to be written.
  // red-first-pin: skill_source_write answers a package file that cannot be written as text
  // red-first-pin: artifact_source_write answers a package file that cannot be written as text
  it.each(NAMES)("%s answers a package file that cannot be written as text", async (name) => {
    await existingPackage(root);
    const before = await everything(root);
    const deep = `,"extra":${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    expect(await call(name, {}, deep)).toEqual(AN_ERROR);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a package file that is replaced before the place of the skill file is looked at.
  it.each(WITH_A_SKILL_FILE)("%s changes nothing when a folder stands where the skill file belongs", async (name) => {
    await existingPackage(root, { ...OTHER_FILES, "package.json": "{}", [`${SKILL_FILE}/notes.md`]: "Notes." });
    const before = await everything(root);
    expect(await call(name)).toEqual(AN_ERROR);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: the same with a file where the folder of the skill file belongs.
  // red-first-pin: skill_source_write changes nothing when a file stands where the skill folder belongs
  it.each(WITH_A_SKILL_FILE)("%s changes nothing when a file stands where the skill folder belongs", async (name) => {
    await existingPackage(root, { ...OTHER_FILES, "package.json": "{}", skills: "A file." });
    const before = await everything(root);
    expect(await call(name)).toEqual(AN_ERROR);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a write that goes on beside a file which stands where a folder of the package belongs.
  // red-first-pin: agent_source_write_files refuses a file in the place of the cinatra folder
  it("agent_source_write_files refuses a file in the place of the cinatra folder", async () => {
    await existingPackage(root, { ...EARLIER, cinatra: "A file." });
    const before = await everything(root);
    expect(await call("agent_source_write_files")).toEqual(AN_ERROR);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a package file that is replaced before the link of the skill file is followed.
  it.each(WITH_A_SKILL_FILE.flatMap((name) => ["SKILL.md", "../../no-folder/SKILL.md", "no-folder/../../../README.md", "../../README.md/", ".."].map((goal) => [name, goal])))(
    "%s changes nothing when the skill file is a link to %s",
    async (name, goal) => {
      await existingPackage(root);
      await linkedSkillFile(goal);
      const before = await everything(root);
      expect(await call(name)).toEqual(AN_ERROR);
      expect(await everything(root)).toEqual(before);
    },
  );

  // Catches: a file that the way back leaves behind a link, and a link that it replaces.
  it.each(WITH_A_SKILL_FILE)("%s takes the new file behind a link away again", async (name) => {
    await existingPackage(root);
    // The package file is in its place when the skill file fails.
    await linkedSkillFile("not-there-yet.json", "package.json");
    const before = await everything(root);
    expect(await call(name, { renames: [4] })).toEqual(BROKEN);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a way back in the order of the write, when both paths lead to one file.
  it.each(WITH_A_SKILL_FILE)("%s puts one file back that both paths lead to", async (name) => {
    await existingPackage(root);
    await linkedSkillFile("../../package.json");
    const before = await everything(root);
    expect(await call(name, { renames: [4] })).toEqual(BROKEN);
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a rename that replaces a file which must not be written.
  it.skipIf(isRoot).each(WITH_A_SKILL_FILE)("%s changes nothing when the skill file is read-only", async (name) => {
    await existingPackage(root);
    await fs.chmod(path.join(root, SKILL_FILE), 0o444);
    const before = await everything(root);
    expect(await call(name)).toEqual({ error: expect.stringContaining("Failed to write files: EACCES") });
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a package file that is replaced before the folder of the skill file refuses a new file.
  it.skipIf(isRoot).each(WITH_A_SKILL_FILE)("%s changes nothing when the skill folder is read-only", async (name) => {
    await existingPackage(root, { ...EARLIER, [SKILL_FILE]: "" });
    await fs.rm(path.join(root, SKILL_FILE));
    const before = await everything(root);
    await fs.chmod(path.dirname(path.join(root, SKILL_FILE)), 0o555);
    const answer = await call(name);
    await fs.chmod(path.dirname(path.join(root, SKILL_FILE)), 0o755);
    expect(answer).toEqual({ error: expect.stringContaining("Failed to write files: EACCES") });
    expect(await everything(root)).toEqual(before);
  });

  // Catches: a package that is not as it was, with an answer that does not say it.
  it.each(WITH_A_SKILL_FILE)("%s says which file it could not put back and where its earlier text is", async (name) => {
    await existingPackage(root);
    // Rename 4 places the skill file, rename 5 puts it back, rename 6 puts the package file back.
    const { error } = (await call(name, { renames: [4, 6] })) as { error: string };
    expect(error).toContain("Failed to write files: EIO: i/o error. The package could not be put back completely: package.json (EIO: i/o error)");
    const aside = /its earlier text is in (\S+)$/.exec(error)?.[1] ?? "(no file named)";
    const { [aside]: earlierText, "package.json": newText, ...others } = await everything(root);
    expect(earlierText).toBe(EARLIER["package.json"]);
    expect(newText).toContain("0.2.0");
    expect(others).toMatchObject({ ...OTHER_FILES, [SKILL_FILE]: EARLIER[SKILL_FILE] });
    expect(Object.keys(others).filter((file) => path.basename(file).startsWith("."))).toEqual([]);
  });
});

describe("a source tool that writes an existing package", () => {
  // Catches: an earlier file or a half-named text that stays in the package after a write that worked.
  // red-first-pin: skill_source_write leaves only the files of the package
  // red-first-pin: artifact_source_write leaves only the files of the package
  // red-first-pin: agent_source_write_files leaves only the files of the package
  // red-first-pin: agent_source_write_files (skill) leaves only the files of the package
  // red-first-pin: agent_source_write_files (artifact) leaves only the files of the package
  it.each(NAMES)("%s leaves only the files of the package", async (name) => {
    await existingPackage(root, { ...EARLIER, "cinatra/oas.json": "{}" });
    await fs.chmod(path.join(root, "package.json"), 0o600);
    const before = await everything(root);
    expect(await call(name)).toMatchObject({ written: true });
    const after = await everything(root);
    expect(JSON.parse(after["package.json"]).version).toBe("0.2.0");
    const skill = CASES[name].skillFile ? { [SKILL_FILE]: VALID_SKILL_MD } : {};
    expect(after).toEqual({ ...before, "package.json": after["package.json"], ...skill });
    expect((await fs.stat(path.join(root, "package.json"))).mode & 0o777).toBe(0o600);
  });

  // Catches: a rename that puts a file in the place of a link, and a link that is refused because its file is not there yet.
  // red-first-pin: skill_source_write writes through a link to README.md and keeps it
  // red-first-pin: skill_source_write writes through a link to not-there-yet.md and keeps it
  // red-first-pin: artifact_source_write writes through a link to README.md and keeps it
  // red-first-pin: artifact_source_write writes through a link to not-there-yet.md and keeps it
  // red-first-pin: agent_source_write_files (skill) writes through a link to README.md and keeps it
  // red-first-pin: agent_source_write_files (skill) writes through a link to not-there-yet.md and keeps it
  // red-first-pin: agent_source_write_files (artifact) writes through a link to README.md and keeps it
  // red-first-pin: agent_source_write_files (artifact) writes through a link to not-there-yet.md and keeps it
  it.each(WITH_A_SKILL_FILE.flatMap((name) => ["README.md", "not-there-yet.md"].map((file) => [name, file])))(
    "%s writes through a link to %s and keeps it",
    async (name, file) => {
      await existingPackage(root);
      await linkedSkillFile(`../../${file}`);
      expect(await call(name)).toMatchObject({ written: true });
      expect(await fs.readlink(path.join(root, SKILL_FILE))).toBe(`../../${file}`);
      expect(await fs.readFile(path.join(root, file), "utf-8")).toBe(VALID_SKILL_MD);
    },
  );

  // Catches: a `..` that is taken away before the link to a folder is followed, so that another file is written.
  // red-first-pin: skill_source_write finds the file of a link as the file system does
  // red-first-pin: artifact_source_write finds the file of a link as the file system does
  // red-first-pin: agent_source_write_files (skill) finds the file of a link as the file system does
  // red-first-pin: agent_source_write_files (artifact) finds the file of a link as the file system does
  it.each(WITH_A_SKILL_FILE)("%s finds the file of a link as the file system does", async (name) => {
    const near = `skills/${SLUG}/notes.md`;
    await existingPackage(root, { ...EARLIER, [near]: "Not this one.", "shared/notes.md": "This one.", "shared/deep/a.md": "" });
    await fs.symlink("../../shared/deep", path.join(root, "skills", SLUG, "linked"));
    await linkedSkillFile("linked/../notes.md");
    expect(await call(name)).toMatchObject({ written: true });
    expect(await everything(root)).toMatchObject({ [near]: "Not this one.", "shared/notes.md": VALID_SKILL_MD });
  });

  // Catches: a name beside the file that is longer than the system allows.
  // red-first-pin: skill_source_write writes a file with a very long name
  // red-first-pin: artifact_source_write writes a file with a very long name
  // red-first-pin: agent_source_write_files (skill) writes a file with a very long name
  // red-first-pin: agent_source_write_files (artifact) writes a file with a very long name
  it.each(WITH_A_SKILL_FILE)("%s writes a file with a very long name", async (name) => {
    const long = `${"n".repeat(250)}.md`;
    await existingPackage(root, { ...EARLIER, [long]: "Notes." });
    await linkedSkillFile(`../../${long}`);
    expect(await call(name)).toMatchObject({ written: true });
    expect((await everything(root))[long]).toBe(VALID_SKILL_MD);
  });

  // Catches: a folder that is made in the place of a link to a folder.
  // red-first-pin: skill_source_write writes into a skill folder that is a link
  // red-first-pin: artifact_source_write writes into a skill folder that is a link
  // red-first-pin: agent_source_write_files (skill) writes into a skill folder that is a link
  // red-first-pin: agent_source_write_files (artifact) writes into a skill folder that is a link
  it.each(WITH_A_SKILL_FILE)("%s writes into a skill folder that is a link", async (name) => {
    await existingPackage(root, { ...OTHER_FILES, "package.json": "{}", "kept/SKILL.md": "The earlier skill." });
    await fs.mkdir(path.join(root, "skills"));
    await fs.symlink("../kept", path.join(root, "skills", SLUG));
    expect(await call(name)).toMatchObject({ written: true });
    expect(await everything(root)).toMatchObject({ [`skills/${SLUG}`]: "-> ../kept", "kept/SKILL.md": VALID_SKILL_MD });
  });
});
