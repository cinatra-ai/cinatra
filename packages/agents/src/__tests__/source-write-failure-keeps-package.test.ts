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
  disk: {
    /** The folder that the names below start at. */
    base: "",
    /** The folder for temporary files. The name of a write in one of its folders starts with "(copies)". */
    tmp: "",
    /** The writes that fail, each as "<name of the file>#<which write to it, from 1>". Or "<name>#sync": the disk refuses the text only at the end. */
    failing: [] as string[],
    /** Every write that was tried, in the same form. */
    tried: [] as string[],
    /** What another program does just before a write, by the name of that write, or before and after the file is opened: "<name>#open", "<name>#opened". */
    meanwhile: {} as Record<string, () => Promise<void>>,
    /** The files that are open. */
    open: new Set<unknown>(),
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const nameOf = (at: string) =>
    at.startsWith(`${disk.tmp}/`) ? path.relative(disk.tmp, at).replace(/^[^/]+/, "(copies)") : path.relative(disk.base, at);
  const full = () => new Error("ENOSPC: no space left on device");
  /** Notes a write and answers whether it fails. */
  const fails = async (name: string) => {
    const write = `${name}#${disk.tried.filter((other) => other.startsWith(`${name}#`)).length + 1}`;
    disk.tried.push(write);
    await disk.meanwhile[write]?.();
    return disk.failing.includes(write);
  };
  return {
    ...original,
    writeFile: async (...args: Parameters<typeof original.writeFile>) => {
      if (!(await fails(nameOf(String(args[0]))))) return original.writeFile(...args);
      // A full disk takes the first part of the text.
      await original.writeFile(args[0], String(args[1]).slice(0, 5));
      throw full();
    },
    // The same for a write through an open file. The system takes at most 20 bytes at once.
    open: async (...args: Parameters<typeof original.open>) => {
      const name = nameOf(String(args[0]));
      await disk.meanwhile[`${name}#open`]?.();
      const file = await original.open(...args);
      await disk.meanwhile[`${name}#opened`]?.();
      disk.open.add(file);
      const own: Record<string, unknown> = {
        write: async (bytes: Buffer, from: number, length: number, position: number) => {
          if (position !== 0 || !(await fails(name))) return file.write(bytes, from, Math.min(length, 20), position);
          await file.write(bytes, from, 5, position);
          throw full();
        },
        sync: async () => {
          if (disk.failing.includes(`${name}#sync`)) {
            disk.failing = [];
            throw full();
          }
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
const BOTH = [PACKAGE_FILE, SKILL_FILE];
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

let vendorRoot: string;
let root: string;
let tmpFolder: string;
let originalCwd: string;

/** Calls the tool. `failing` names the writes that fail, `extra` is more text of the package file. */
async function call(name: string, failing: string[] = [], extra = "") {
  const { tool, kind, cinatra = {}, files } = CASES[name];
  const packageJson = JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra });
  Object.assign(disk, { failing, tried: [] });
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

/** Every entry beside and in the package: a file with its bytes, a folder with "(folder)", a link with its goal. And each temporary folder. */
async function everything() {
  const found: Record<string, string> = {};
  for (const name of await fs.readdir(tmpFolder)) found[`(tmp)/${name}`] = "(folder)";
  for (const name of await fs.readdir(vendorRoot, { recursive: true })) {
    const at = path.join(vendorRoot, name);
    const entry = await fs.lstat(at);
    found[name] = entry.isSymbolicLink() ? `-> ${await fs.readlink(at)}` : entry.isDirectory() ? "(folder)" : await fs.readFile(at, "latin1");
  }
  return found;
}

/** What another program does: a file of its own in the place of the skill file. */
async function replaceSkillFile() {
  const own = path.join(vendorRoot, "own.md");
  await fs.appendFile(own, "The skill of someone else.");
  await fs.rename(own, path.join(root, SKILL_FILE));
}

/** The writes that went into the package itself. */
const writesInPackage = () => disk.tried.filter((write) => write.startsWith(`${SLUG}/`));

beforeEach(async () => {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-write-")));
  vendorRoot = path.join(tmpRoot, "cinatra-ai");
  root = path.join(vendorRoot, SLUG);
  tmpFolder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "source-write-tmp-")));
  vi.stubEnv("TMPDIR", tmpFolder);
  Object.assign(disk, { base: vendorRoot, tmp: tmpFolder, failing: [], tried: [], meanwhile: {}, open: new Set() });
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  // Catches: a file that stays open, in every test.
  expect(disk.open.size).toBe(0);
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  await fs.rm(path.dirname(vendorRoot), { recursive: true, force: true });
  await fs.rm(tmpFolder, { recursive: true, force: true });
});

const FULL = { error: "Failed to write files: ENOSPC: no space left on device" };
const AN_ERROR = { error: expect.stringContaining("Failed to write files: ") };
const isRoot = process.getuid?.() === 0;

describe("a source tool that fails while it writes", () => {
  // Catches: a package file or a skill file with the new text or a part of it, bytes that
  // are read as text on the way back, and copies that stay.
  it.each(EACH_FILE)("%s leaves an existing package as it was when %s fails", async (name, file) => {
    await existingPackage(root);
    const before = await everything();
    expect(await call(name, [`${SLUG}/${file}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: a folder or a file that the failed write added to an existing package.
  it.each(EACH_FILE)("%s adds nothing to a package without these files when %s fails", async (name, file) => {
    await existingPackage(root, OTHER_FILES);
    const before = await everything();
    expect(await call(name, [`${SLUG}/${file}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: a skill folder that stays when only the package file was there before, and a
  // package file that is put back while the part of the new skill file still fills the disk:
  // it does as long as it has a name or is open.
  it.each(WITH_A_SKILL_FILE)("%s puts the package file back when there was no skill file", async (name) => {
    await existingPackage(root, { ...README, [PACKAGE_FILE]: EARLIER[PACKAGE_FILE] });
    const before = await everything();
    let whenPutBack: string[] = [];
    let openThen = 0;
    disk.meanwhile[`${SLUG}/${PACKAGE_FILE}#2`] = async () => {
      whenPutBack = Object.keys(await everything());
      openThen = disk.open.size;
    };
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
    expect(whenPutBack).toContain(`${SLUG}/${PACKAGE_FILE}`);
    expect(whenPutBack).not.toContain(`${SLUG}/${SKILL_FILE}`);
    expect(openThen).toBe(1);
  });

  // Catches: no clean-up at all, and a clean-up that also takes the package beside it.
  // red-first-pin: skill_source_write leaves nothing of a new package when package.json fails
  // red-first-pin: skill_source_write leaves nothing of a new package when skills/made-up-package/SKILL.md fails
  // red-first-pin: artifact_source_write leaves nothing of a new package when package.json fails
  // red-first-pin: artifact_source_write leaves nothing of a new package when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (agent) leaves nothing of a new package when package.json fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of a new package when package.json fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of a new package when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of a new package when package.json fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of a new package when skills/made-up-package/SKILL.md fails
  it.each(EACH_FILE)("%s leaves nothing of a new package when %s fails", async (name, file) => {
    await existingPackage(path.join(vendorRoot, "made-up-neighbour"));
    const before = await everything();
    expect(await call(name, [`${SLUG}/${file}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: a new package that is not seen as new because the folder above it is new too.
  // red-first-pin: skill_source_write leaves nothing of the first package of all when package.json fails
  // red-first-pin: skill_source_write leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: artifact_source_write leaves nothing of the first package of all when package.json fails
  // red-first-pin: artifact_source_write leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (agent) leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (skill) leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of the first package of all when package.json fails
  // red-first-pin: agent_source_write_files (artifact) leaves nothing of the first package of all when skills/made-up-package/SKILL.md fails
  it.each(EACH_FILE)("%s leaves nothing of the first package of all when %s fails", async (name, file) => {
    expect(await call(name, [`${SLUG}/${file}#1`])).toEqual(FULL);
    expect(await everything()).toEqual({});
  });

  // Catches: a package that is written before every copy is complete, and a part of a copy that stays.
  it.each(EACH_FILE)("%s writes nothing into the package when the copy of %s fails", async (name, file) => {
    await existingPackage(root);
    const before = await everything();
    expect(await call(name, [`(copies)/${file}#1`])).toEqual(FULL);
    expect(writesInPackage()).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: a way back that puts another file in the place of an earlier one.
  it.each(WITH_A_SKILL_FILE)("%s puts the earlier texts back into the same files", async (name) => {
    await existingPackage(root, { ...EARLIER, "cinatra/oas.json": "{}" });
    for (const [i, file] of BOTH.entries()) {
      await fs.chmod(path.join(root, file), 0o600);
      await fs.link(path.join(root, file), path.join(root, `other-name-${i}`));
    }
    const before = await everything();
    const files = await Promise.all(BOTH.map((file) => fs.stat(path.join(root, file))));
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
    for (const [i, file] of BOTH.entries()) {
      const { ino, mode } = files[i];
      expect(await fs.stat(path.join(root, file))).toMatchObject({ ino, mode, nlink: 2 });
    }
  });

  // Catches: a copy that is removed although its text is not back, a way back that stops at
  // the first file it cannot write, an answer that does not say it, and copies that stay
  // where the packages are, so that they are found as a package.
  it.each(WITH_A_SKILL_FILE)("%s says which file it could not put back and where its earlier text is", async (name) => {
    await existingPackage(root);
    const before = await everything();
    // The skill file is the first one that is put back.
    const { error } = (await call(name, [`${SLUG}/${SKILL_FILE}#1`, `${SLUG}/${SKILL_FILE}#2`])) as { error: string };
    const copies = /The earlier files are in (\S+)$/.exec(error)?.[1] ?? "(no folder named)";
    expect(error).toBe(
      `${FULL.error}. The package could not be put back completely: ${SKILL_FILE} (ENOSPC: no space left on device). The earlier files are in ${copies}`,
    );
    expect(path.dirname(copies)).toBe(tmpFolder);
    for (const file of BOTH) expect(await fs.readFile(path.join(copies, file), "latin1")).toBe(EARLIER[file]);
    // All the rest is as it was.
    expect({ ...(await everything()), [`${SLUG}/${SKILL_FILE}`]: EARLIER[SKILL_FILE] }).toEqual({
      ...before,
      [`(tmp)/${path.basename(copies)}`]: "(folder)",
    });
  });

  // Catches: a package file that is put back while the part of the skill file still fills the disk.
  it.each(WITH_A_SKILL_FILE)("%s puts the last file back first", async (name) => {
    await existingPackage(root);
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual(FULL);
    expect(writesInPackage().slice(2)).toEqual([`${SLUG}/${SKILL_FILE}#2`, `${SLUG}/${PACKAGE_FILE}#2`]);
  });

  // Catches: a way back that removes a file which was there, but was found only after the cinatra folder was made.
  it.each(["agent_source_write_files (skill)", "agent_source_write_files (artifact)"])(
    "%s keeps a skill file that is found only through a folder it makes",
    async (name) => {
      await existingPackage(root, { ...README, [PACKAGE_FILE]: EARLIER[PACKAGE_FILE], "kept/SKILL.md": EARLIER[SKILL_FILE] });
      await fs.mkdir(path.join(root, "skills"));
      await fs.symlink("../cinatra/../kept", path.join(root, "skills", SLUG));
      const before = await everything();
      expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual(FULL);
      expect(await everything()).toEqual(before);
    },
  );

  // Catches: a file of someone else that is written over or removed because it was not there at the first look.
  it.each(WITH_A_SKILL_FILE)("%s keeps a skill file that someone else makes meanwhile", async (name) => {
    await existingPackage(root, { ...README, [PACKAGE_FILE]: EARLIER[PACKAGE_FILE], [`skills/${SLUG}/notes.md`]: "Notes." });
    const before = await everything();
    disk.meanwhile[`${SLUG}/${PACKAGE_FILE}#1`] = () => fs.appendFile(path.join(root, SKILL_FILE), "The skill of someone else.");
    expect(await call(name)).toEqual({ error: expect.stringMatching(/^Failed to write files: EEXIST[^.]*'[^']*SKILL\.md'$/) });
    expect(await everything()).toEqual({ ...before, [`${SLUG}/${SKILL_FILE}`]: "The skill of someone else." });
  });

  // Catches: a file that is made again, or written over by the way back, after someone else removed it.
  it.each(WITH_A_SKILL_FILE)("%s does not bring back a skill file that someone else removes meanwhile", async (name) => {
    await existingPackage(root);
    const before = await everything();
    delete before[`${SLUG}/${SKILL_FILE}`];
    disk.meanwhile[`${SLUG}/${PACKAGE_FILE}#1`] = () => fs.rm(path.join(root, SKILL_FILE));
    expect(await call(name)).toEqual({ error: `Failed to write files: ${SKILL_FILE} is no longer the file that was opened` });
    expect(await everything()).toEqual(before);
  });

  // Catches: a write, a way back or an answer that goes by the name of the file and not by the file that was opened.
  it.each(WITH_A_SKILL_FILE.flatMap((name) => [`${SLUG}/${SKILL_FILE}#1`, "no write"].map((failing) => [name, failing])))(
    "%s keeps a skill file that someone else puts in the place of the opened one when %s fails",
    async (name, failing) => {
      await existingPackage(root);
      const before = await everything();
      disk.meanwhile[`${SLUG}/${SKILL_FILE}#1`] = () => replaceSkillFile();
      expect(await call(name, [failing])).toEqual(failing === "no write" ? { error: `Failed to write files: ${SKILL_FILE} is no longer the file that was opened` } : FULL);
      expect(await everything()).toEqual({ ...before, [`${SLUG}/${SKILL_FILE}`]: "The skill of someone else." });
    },
  );

  // Catches: a removal of whatever stands at the name of the file that this call made.
  it.each(WITH_A_SKILL_FILE)("%s keeps a skill file that someone else puts in the place of the new one, and names it", async (name) => {
    await existingPackage(root, { ...README, [`skills/${SLUG}/notes.md`]: "Notes." });
    const before = await everything();
    disk.meanwhile[`${SLUG}/${SKILL_FILE}#1`] = () => replaceSkillFile();
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual({
      error: `${FULL.error}. The package could not be put back completely: ${SKILL_FILE} (another file is there now)`,
    });
    expect(await everything()).toEqual({ ...before, [`${SLUG}/${SKILL_FILE}`]: "The skill of someone else." });
  });

  // Catches: an earlier text that is read before the file is opened, and a file that is opened again to write it.
  const MOMENTS = [`${SLUG}/${SKILL_FILE}#open`, `(copies)/${SKILL_FILE}#1`];
  it.each(WITH_A_SKILL_FILE.flatMap((name) => MOMENTS.map((moment) => [name, moment])))("%s leaves a file as it was that someone else puts there before %s", async (name, moment) => {
    await existingPackage(root);
    const before = await everything();
    disk.meanwhile[moment] = () => replaceSkillFile();
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual(FULL);
    expect(await everything()).toEqual({ ...before, [`${SLUG}/${SKILL_FILE}`]: "The skill of someone else." });
  });

  // Catches: an earlier text that is read by the name of the file after it was opened.
  it.each(WITH_A_SKILL_FILE)("%s copies the text of the file that it opened", async (name) => {
    await existingPackage(root);
    disk.meanwhile[`${SLUG}/${SKILL_FILE}#opened`] = () => replaceSkillFile();
    const { error } = (await call(name, [`${SLUG}/${SKILL_FILE}#1`, `${SLUG}/${SKILL_FILE}#2`])) as { error: string };
    const copies = /The earlier files are in (\S+)$/.exec(error)?.[1] ?? "(no folder named)";
    expect(await fs.readFile(path.join(copies, SKILL_FILE), "latin1")).toBe(EARLIER[SKILL_FILE]);
  });

  // Catches: a text that counts as written before the disk has taken it.
  it.each(EACH_FILE)("%s leaves an existing package as it was when the disk refuses %s only at the end", async (name, file) => {
    await existingPackage(root);
    const before = await everything();
    expect(await call(name, [`${SLUG}/${file}#sync`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });

  // Catches: a folder that is removed with a file of someone else in it, and a way back that stops at that folder.
  it.each(WITH_A_SKILL_FILE)("%s keeps a file that someone else makes in a new folder", async (name) => {
    disk.meanwhile[`${SLUG}/${SKILL_FILE}#1`] = () => fs.appendFile(path.join(root, "skills", SLUG, "notes.md"), "Notes.");
    expect(await call(name, [`${SLUG}/${SKILL_FILE}#1`])).toEqual({ error: expect.stringContaining(`could not be put back completely: skills/${SLUG} (ENOTEMPTY`) });
    expect(await everything()).toEqual({
      [SLUG]: "(folder)",
      [`${SLUG}/skills`]: "(folder)",
      [`${SLUG}/skills/${SLUG}`]: "(folder)",
      [`${SLUG}/skills/${SLUG}/notes.md`]: "Notes.",
    });
  });

  // Catches: a text that is made outside the part that answers a failure. The package file is nested too deeply to be written.
  // red-first-pin: skill_source_write answers a package file that cannot be written as text
  // red-first-pin: artifact_source_write answers a package file that cannot be written as text
  it.each(NAMES)("%s answers a package file that cannot be written as text", async (name) => {
    await existingPackage(root);
    const before = await everything();
    const deep = `,"extra":${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    expect(await call(name, [], deep)).toEqual(AN_ERROR);
    expect(await everything()).toEqual(before);
  });

  // Catches: a read-only file that is replaced, and a way back that also writes a file which could not be opened.
  it.skipIf(isRoot).each(WITH_A_SKILL_FILE)("%s leaves the package as it was when the skill file is read-only", async (name) => {
    await existingPackage(root);
    await fs.chmod(path.join(root, SKILL_FILE), 0o444);
    const before = await everything();
    const { error } = (await call(name)) as { error: string };
    expect(error).toMatch(/^Failed to write files: EACCES/);
    expect(error).not.toContain("could not be put back");
    expect(await everything()).toEqual(before);
  });

  // Catches: a package that is not put back because its folder is a link.
  it.each(EACH_FILE)("%s leaves a package whose folder is a link as it was when %s fails", async (name, file) => {
    await existingPackage(path.join(vendorRoot, "elsewhere"));
    await fs.symlink("elsewhere", root);
    const before = await everything();
    expect(await call(name, [`${SLUG}/${file}#1`])).toEqual(FULL);
    expect(await everything()).toEqual(before);
  });
});

describe("a source tool that refuses before it writes", () => {
  // Catches: a write through a link, also one whose file is not there yet, and a look at the
  // skill file that comes after the package file is written.
  it.each(EACH_FILE.flatMap(([name, file]) => ["README.md", "not-there-yet.md"].map((goal) => [name, file, goal])))(
    "%s refuses %s as a link to %s",
    async (name, file, goal) => {
      await existingPackage(root);
      await fs.rm(path.join(root, file));
      await fs.symlink(path.relative(path.dirname(file), goal), path.join(root, file));
      const before = await everything();
      expect(await call(name)).toEqual({ error: `Failed to write files: ${file} is not a regular file` });
      expect(disk.tried).toEqual([]);
      expect(await everything()).toEqual(before);
    },
  );

  // Catches: a package file that is written before the place of the skill file is looked at.
  it.each(WITH_A_SKILL_FILE)("%s refuses a folder in the place of the skill file", async (name) => {
    await existingPackage(root, { ...OTHER_FILES, [PACKAGE_FILE]: "{}", [`${SKILL_FILE}/notes.md`]: "Notes." });
    const before = await everything();
    expect(await call(name)).toEqual({ error: `Failed to write files: ${SKILL_FILE} is not a regular file` });
    expect(disk.tried).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: the same with a file in the place of a folder.
  // red-first-pin: skill_source_write refuses a file in the place of the skills folder
  it.each(WITH_A_SKILL_FILE)("%s refuses a file in the place of the skills folder", async (name) => {
    await existingPackage(root, { ...README, [PACKAGE_FILE]: "{}", skills: "A file." });
    const before = await everything();
    expect(await call(name)).toEqual(AN_ERROR);
    expect(writesInPackage()).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  // Catches: a write that goes on beside a file which stands in the place of the cinatra folder.
  // red-first-pin: agent_source_write_files refuses a file in the place of the cinatra folder
  it("agent_source_write_files refuses a file in the place of the cinatra folder", async () => {
    await existingPackage(root, { ...EARLIER, cinatra: "A file." });
    const before = await everything();
    expect(await call("agent_source_write_files (agent)")).toEqual(AN_ERROR);
    expect(writesInPackage()).toEqual([]);
    expect(await everything()).toEqual(before);
  });
});

describe("a source tool that writes an existing package", () => {
  // Catches: a new file in the place of the earlier one (its mode and its other name are
  // lost), the end of a longer earlier text, and copies that stay after a write that worked.
  // red-first-pin: skill_source_write writes into the same files and leaves no copy
  // red-first-pin: artifact_source_write writes into the same files and leaves no copy
  // red-first-pin: agent_source_write_files (agent) writes into the same files and leaves no copy
  // red-first-pin: agent_source_write_files (skill) writes into the same files and leaves no copy
  // red-first-pin: agent_source_write_files (artifact) writes into the same files and leaves no copy
  it.each(NAMES)("%s writes into the same files and leaves no copy", async (name) => {
    const long = { [PACKAGE_FILE]: `{ "version": "${"1".repeat(2000)}" }`, [SKILL_FILE]: "The earlier skill. ".repeat(100) };
    await existingPackage(root, { ...OTHER_FILES, ...long, "cinatra/oas.json": "{}" });
    await fs.chmod(path.join(root, PACKAGE_FILE), 0o600);
    await fs.link(path.join(root, PACKAGE_FILE), path.join(vendorRoot, "other-name.json"));
    const before = await everything();
    const files = await Promise.all(CASES[name].files.map((file) => fs.stat(path.join(root, file))));
    expect(await call(name)).toMatchObject({ written: true });
    const after = await everything();
    const text = after[`${SLUG}/${PACKAGE_FILE}`];
    expect(JSON.parse(text)).toMatchObject({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0" });
    const skill = CASES[name].files === BOTH ? { [`${SLUG}/${SKILL_FILE}`]: VALID_SKILL_MD } : {};
    expect(after).toEqual({ ...before, [`${SLUG}/${PACKAGE_FILE}`]: text, "other-name.json": text, ...skill });
    for (const [i, file] of CASES[name].files.entries()) {
      const { ino, mode, nlink } = files[i];
      expect(await fs.stat(path.join(root, file))).toMatchObject({ ino, mode, nlink });
    }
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
