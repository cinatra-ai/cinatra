/**
 * A source tool that fails before the first file is in its place leaves a package that
 * existed before exactly as it was. Of a new package nothing stays after any failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockReadInstanceIdentity, disk } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
  disk: {
    /** The step that fails, as in `steps`. */
    failing: "",
    /** What was done on the disk: "folder", or "write", "flush" or "rename" with the file it is for. */
    steps: [] as string[],
    /** The files that are open. */
    open: new Set<unknown>(),
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  /** The file of the package that a path is for: a temporary file is for the one of its folder. */
  const step = (what: string, at: string) => {
    const done = `${what} ${path.basename(path.dirname(path.dirname(at))) === "skills" ? "SKILL.md" : "package.json"}`;
    disk.steps.push(done);
    if (done === disk.failing) throw new Error("ENOSPC: no space left on device");
  };
  const write = async (at: string, text: unknown, all: () => Promise<void>, part: (text: string) => Promise<void>) => {
    try {
      step("write", at);
    } catch (err) {
      // A full disk takes the first part of the text.
      await part(String(text).slice(0, 5));
      throw err;
    }
    return all();
  };
  return {
    ...original,
    mkdir: async (...args: Parameters<typeof original.mkdir>) => {
      disk.steps.push("folder");
      return original.mkdir(...args);
    },
    writeFile: async (...args: Parameters<typeof original.writeFile>) =>
      write(String(args[0]), args[1], () => original.writeFile(...args), (part) => original.writeFile(args[0], part)),
    rename: async (from: string, to: string) => {
      step("rename", to);
      return original.rename(from, to);
    },
    open: async (...args: Parameters<typeof original.open>) => {
      const at = String(args[0]);
      const file = await original.open(...args);
      disk.open.add(file);
      const own: Record<string, unknown> = {
        writeFile: async (text: string) => write(at, text, () => file.writeFile(text), (part) => file.writeFile(part)),
        sync: async () => {
          step("flush", at);
          return file.sync();
        },
        close: async () => {
          disk.open.delete(file);
          return file.close();
        },
      };
      return new Proxy(file, {
        get: (target, key) => {
          const value = own[String(key)] ?? Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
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
const PACKAGE_FILE = "package.json";
const SKILL_FILE = `skills/${SLUG}/SKILL.md`;
const README = { "README.md": "The text of the owner." };
const OTHER_FILES = { ...README, "references/terms.md": "More text of the owner.", "skills/other/SKILL.md": "Another skill of the owner." };
/** The skill file has a byte that is no UTF-8 text. */
const EARLIER: Record<string, string> = { ...OTHER_FILES, [PACKAGE_FILE]: '{ "version": "0.1.0" }', [SKILL_FILE]: "The earlier skill, caf\xe9." };

type Case = { tool: string; kind?: string; cinatra?: Record<string, unknown>; files: string[] };
/** In the order in which they are written. */
const BOTH = [SKILL_FILE, PACKAGE_FILE];
/** Each tool, and each kind of package that agent_source_write_files writes, with the files it writes. */
const CASES: Record<string, Case> = {
  skill_source_write: { tool: "skill_source_write", files: BOTH },
  artifact_source_write: { tool: "artifact_source_write", cinatra: { artifact: VALID_ARTIFACT_MANIFEST }, files: BOTH },
  "agent_source_write_files (agent)": { tool: "agent_source_write_files", files: [PACKAGE_FILE] },
  "agent_source_write_files (skill)": { tool: "agent_source_write_files", kind: "skill", files: BOTH },
  "agent_source_write_files (artifact)": { tool: "agent_source_write_files", kind: "artifact", cinatra: { artifact: VALID_ARTIFACT_MANIFEST }, files: BOTH },
};
const NAMES = Object.keys(CASES);
const WITH_A_SKILL_FILE = NAMES.filter((name) => CASES[name].files === BOTH);
/** Each tool with each file it writes. */
const EACH_FILE = NAMES.flatMap((name) => CASES[name].files.map((file) => [name, file]));
/** Each tool with each step up to the first rename. */
const BEFORE_THE_FIRST_RENAME = NAMES.flatMap((name) => {
  const files = CASES[name].files.map((file) => path.basename(file));
  return [...files.flatMap((file) => [`write ${file}`, `flush ${file}`]), `rename ${files[0]}`].map((step) => [name, step]);
});

let vendorRoot: string;
let root: string;
let originalCwd: string;

/** Calls the tool. `failing` names the step that fails, `extra` is more text of the package file. */
async function call(name: string, failing = "", extra = "") {
  const { tool, kind, cinatra = {}, files } = CASES[name];
  const packageJson = JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra });
  Object.assign(disk, { failing, steps: [] });
  return createAgentBuilderPrimitiveHandlers()[tool]({
    primitiveName: tool,
    input: {
      packageSlug: SLUG,
      packageJson: packageJson.slice(0, -1) + extra + "}",
      ...(kind ? { kind } : {}),
      ...(files === BOTH ? { skillMd: VALID_SKILL_MD } : {}),
    },
    actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    mode: "deterministic",
  } as never);
}

async function existingPackage(folder: string, files: Record<string, string> = EARLIER) {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), text, "latin1");
  }
}

/** Every entry beside and in the package: a file with its bytes, a folder with "(folder)", a link with its goal. */
async function everything() {
  const found: Record<string, string> = {};
  for (const name of await fs.readdir(vendorRoot, { recursive: true })) {
    const at = path.join(vendorRoot, name);
    const entry = await fs.lstat(at);
    found[name] = entry.isSymbolicLink() ? `-> ${await fs.readlink(at)}` : entry.isDirectory() ? "(folder)" : await fs.readFile(at, "latin1");
  }
  return found;
}

beforeEach(async () => {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-write-")));
  vendorRoot = path.join(tmpRoot, "cinatra-ai");
  root = path.join(vendorRoot, SLUG);
  Object.assign(disk, { failing: "", steps: [], open: new Set() });
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(path.dirname(vendorRoot), { recursive: true, force: true });
  // Catches: a file that stays open, in every test.
  expect(disk.open.size).toBe(0);
});

const FULL = { error: "Failed to write files: ENOSPC: no space left on device" };
const AN_ERROR = { error: expect.stringContaining("Failed to write files: ") };
const isRoot = process.getuid?.() === 0;

describe("a source tool that fails while it writes", () => {
  // Catches: a text that is written into the file itself, and a temporary file that stays.
  it.each(BEFORE_THE_FIRST_RENAME)("%s leaves an existing package as it was when this step fails: %s", async (name, step) => {
    await existingPackage(root);
    const before = await everything();
    expect(await call(name, step)).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: a folder that the failed write added to an existing package, also one in another new one, and a clean-up that takes another skill.
  it.each(
    BEFORE_THE_FIRST_RENAME.flatMap(([name, step]) => [
      { name, step, before: "another skill", files: OTHER_FILES },
      { name, step, before: "no skills folder", files: README },
    ]),
  )("$name adds nothing to a package with $before when this step fails: $step", async ({ name, step, files }) => {
    await existingPackage(root, files);
    const before = await everything();
    expect(await call(name, step)).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: no clean-up at all, one that stops at a file which is in its place, and one that also takes the package beside it.
  // red-first-pin: skill_source_write leaves nothing of a new package when this step fails: write SKILL.md
  // red-first-pin: skill_source_write leaves nothing of a new package when this step fails: write package.json
  // red-first-pin: artifact_source_write leaves nothing of a new package when this step fails: write SKILL.md
  // red-first-pin: artifact_source_write leaves nothing of a new package when this step fails: write package.json
  // red-first-pin: agent_source_write_files (agent) leaves nothing of a new package when this step fails: write package.json
  // red-first-pin: agent_source_write_files (skill) leaves nothing of a new package when this step fails: write SKILL.md
  // red-first-pin: agent_source_write_files (skill) leaves nothing of a new package when this step fails: write package.json
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of a new package when this step fails: write SKILL.md
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of a new package when this step fails: write package.json
  it.each([...BEFORE_THE_FIRST_RENAME, ...WITH_A_SKILL_FILE.map((name) => [name, "rename package.json"])])(
    "%s leaves nothing of a new package when this step fails: %s",
    async (name, step) => {
      await existingPackage(path.join(vendorRoot, "made-up-neighbour"));
      const before = await everything();
      expect(await call(name, step)).toEqual(FULL);
      expect(await everything()).toEqual(before);
    },
  );

  // Catches: a new package that is not seen as new because the folder above it is new too.
  // red-first-pin: skill_source_write leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: skill_source_write leaves nothing of the first package of all when package.json fails
  // red-first-pin: artifact_source_write leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: artifact_source_write leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (agent) leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of the first package of all when package.json fails
  it.each(EACH_FILE)("%s leaves nothing of the first package of all when %s fails", async (name, file) => {
    expect(await call(name, `write ${path.basename(file)}`)).toEqual(FULL);
    expect(await everything()).toEqual({});
  });

  // Catches: a file with a part of a text. The stated limit: the first file is the new one already.
  it.each(WITH_A_SKILL_FILE)("%s leaves each file whole when the second rename fails", async (name) => {
    await existingPackage(root);
    const before = await everything();
    expect(await call(name, "rename package.json")).toEqual(FULL);
    expect(await everything()).toEqual({ ...before, [`${SLUG}/${SKILL_FILE}`]: VALID_SKILL_MD });
  });

  // Catches: a text that is made outside the part that answers a failure. The package file is nested too deeply to be written.
  // red-first-pin: skill_source_write answers a package file that cannot be written as text
  // red-first-pin: artifact_source_write answers a package file that cannot be written as text
  it.each(NAMES)("%s answers a package file that cannot be written as text", async (name) => {
    await existingPackage(root);
    const before = await everything();
    const deep = `,"extra":${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    expect(await call(name, "", deep)).toEqual(AN_ERROR);
    expect(await everything()).toEqual(before);
  });
});

describe("a source tool that refuses before it makes anything", () => {
  // Catches: a write through a link, a rename over a link, and a look at the files that comes after a folder is made.
  it.each(EACH_FILE.flatMap(([name, file]) => ["README.md", "not-there-yet.md"].map((goal) => [name, file, goal])))(
    "%s refuses %s as a link to %s",
    async (name, file, goal) => {
      await existingPackage(root);
      await fs.rm(path.join(root, file));
      await fs.symlink(path.relative(path.dirname(file), goal), path.join(root, file));
      const before = await everything();
      expect(await call(name)).toEqual({ error: `Failed to write files: ${file} is not a regular file` });
      expect(disk.steps).toEqual([]);
      expect(await everything()).toEqual(before);
    },
  );

  // Catches: a look that only refuses links.
  it.each(EACH_FILE)("%s refuses a folder in the place of %s", async (name, file) => {
    await existingPackage(root, { ...OTHER_FILES, [`${file}/notes.md`]: "Notes." });
    const before = await everything();
    expect(await call(name)).toEqual({ error: `Failed to write files: ${file} is not a regular file` });
    expect(disk.steps).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: a rename that replaces a read-only file.
  it.each(EACH_FILE)("%s refuses a read-only file: %s", async (name, file) => {
    await existingPackage(root);
    await fs.chmod(path.join(root, file), 0o444);
    const before = await everything();
    expect(await call(name)).toEqual({ error: `Failed to write files: ${file} is read-only` });
    expect(disk.steps).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: a look at the mode bits only. The group may write this file, its owner may not.
  it.skipIf(isRoot).each(EACH_FILE)("%s refuses a file that this process may not write: %s", async (name, file) => {
    await existingPackage(root);
    await fs.chmod(path.join(root, file), 0o464);
    const before = await everything();
    expect(await call(name)).toEqual({ error: expect.stringMatching(/^Failed to write files: EACCES/) });
    expect(disk.steps).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: a file in the place of a folder that is found only when the package file is written.
  it.each(WITH_A_SKILL_FILE)("%s refuses a file in the place of the skills folder", async (name) => {
    await existingPackage(root, { ...README, [PACKAGE_FILE]: "{}", skills: "A file." });
    const before = await everything();
    expect(await call(name)).toEqual(AN_ERROR);
    expect(disk.steps).toEqual([]);
    expect(await everything()).toEqual(before);
  });
});

describe("a source tool that finds an obstacle only when the folders are made", () => {
  // Catches: a write that goes on beside a file which stands in the place of the cinatra folder.
  // red-first-pin: agent_source_write_files refuses a file in the place of the cinatra folder
  it("agent_source_write_files refuses a file in the place of the cinatra folder", async () => {
    await existingPackage(root, { ...EARLIER, cinatra: "A file." });
    const before = await everything();
    expect(await call("agent_source_write_files (agent)")).toEqual(AN_ERROR);
    expect(await everything()).toEqual(before);
  });

  // Catches: a look at the files only before the folders are made. The skill folder leads to its file only through the new cinatra folder.
  it.each(["agent_source_write_files (skill)", "agent_source_write_files (artifact)"])("%s refuses a link that is found through a folder it makes", async (name) => {
    await existingPackage(root, { ...README, [PACKAGE_FILE]: "{}", "kept/notes.md": "Notes." });
    await fs.symlink("notes.md", path.join(root, "kept/SKILL.md"));
    await fs.mkdir(path.join(root, "skills"));
    await fs.symlink("../cinatra/../kept", path.join(root, "skills", SLUG));
    const before = await everything();
    expect(await call(name)).toEqual({ error: `Failed to write files: ${SKILL_FILE} is not a regular file` });
    expect(await everything()).toEqual(before);
  });
});

describe("a source tool that writes an existing package", () => {
  // Catches: a rename before a text is on the disk or before every text is, and a package file that names a skill file which is not there yet.
  it.each(NAMES)("%s flushes every text before the first rename, and the skill file comes first", async (name) => {
    await existingPackage(root);
    expect(await call(name)).toMatchObject({ written: true });
    const files = CASES[name].files.map((file) => path.basename(file));
    expect(disk.steps.filter((step) => step !== "folder")).toEqual([
      ...files.flatMap((file) => [`write ${file}`, `flush ${file}`]),
      ...files.map((file) => `rename ${file}`),
    ]);
  });

  // Catches: a temporary file that stays, and mode bits that are not those of the earlier file.
  // red-first-pin: skill_source_write changes only the files it writes and keeps their mode bits
  // red-first-pin: artifact_source_write changes only the files it writes and keeps their mode bits
  // red-first-pin: agent_source_write_files (agent) changes only the files it writes and keeps their mode bits
  // red-first-pin: agent_source_write_files (skill) changes only the files it writes and keeps their mode bits
  // red-first-pin: agent_source_write_files (artifact) changes only the files it writes and keeps their mode bits
  it.each(NAMES)("%s changes only the files it writes and keeps their mode bits", async (name) => {
    await existingPackage(root, { ...EARLIER, "cinatra/oas.json": "{}" });
    const modes: Record<string, number> = { [PACKAGE_FILE]: 0o600, [SKILL_FILE]: 0o666 };
    for (const [file, mode] of Object.entries(modes)) await fs.chmod(path.join(root, file), mode);
    const before = await everything();
    expect(await call(name)).toMatchObject({ written: true });
    const after = await everything();
    const text = after[`${SLUG}/${PACKAGE_FILE}`];
    expect(JSON.parse(text)).toMatchObject({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0" });
    const skill = CASES[name].files === BOTH ? { [`${SLUG}/${SKILL_FILE}`]: VALID_SKILL_MD } : {};
    expect(after).toEqual({ ...before, [`${SLUG}/${PACKAGE_FILE}`]: text, ...skill });
    for (const [file, mode] of Object.entries(modes)) expect((await fs.stat(path.join(root, file))).mode & 0o777).toBe(mode);
  });

  // Catches: a folder that is refused or replaced because it is a link.
  // red-first-pin: skill_source_write writes a package whose folder and skill folder are links
  // red-first-pin: artifact_source_write writes a package whose folder and skill folder are links
  // red-first-pin: agent_source_write_files (skill) writes a package whose folder and skill folder are links
  // red-first-pin: agent_source_write_files (artifact) writes a package whose folder and skill folder are links
  it.each(WITH_A_SKILL_FILE)("%s writes a package whose folder and skill folder are links", async (name) => {
    await existingPackage(path.join(vendorRoot, "elsewhere"), { ...OTHER_FILES, [PACKAGE_FILE]: "{}", "kept/SKILL.md": "The earlier skill." });
    await fs.symlink("../kept", path.join(vendorRoot, "elsewhere", "skills", SLUG));
    await fs.symlink("elsewhere", root);
    expect(await call(name)).toMatchObject({ written: true });
    expect(await everything()).toMatchObject({
      [SLUG]: "-> elsewhere",
      [`elsewhere/skills/${SLUG}`]: "-> ../kept",
      "elsewhere/kept/SKILL.md": VALID_SKILL_MD,
      "elsewhere/package.json": expect.stringContaining("0.2.0"),
    });
  });
});
