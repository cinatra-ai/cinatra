/**
 * A source tool that fails while it writes leaves a package that existed before as it was.
 * A package that did not exist leaves nothing behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockReadInstanceIdentity, disk } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
  /**
   * The texts, counted from 1, of which only a part fits; the text whose file fails when it is
   * closed; the folder that no longer fits; and the file or folder that cannot be removed.
   */
  disk: { fullAt: [] as number[], writes: 0, closeFailsAt: 0, fullFolder: "", stuck: "" },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const full = () => new Error("ENOSPC: no space left on device");
  const refuseStuck = (place: unknown) => {
    if (disk.stuck && String(place).endsWith(disk.stuck)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      const file = await original.open(...args);
      const write = file.writeFile.bind(file);
      file.writeFile = async (text) => {
        disk.writes += 1;
        if (!disk.fullAt.includes(disk.writes)) return write(text);
        await write("a part");
        throw full();
      };
      const close = file.close.bind(file);
      file.close = async () => {
        await close();
        if (disk.writes === disk.closeFailsAt) throw new Error("EIO: i/o error");
      };
      return file;
    },
    rm: async (...args: Parameters<typeof original.rm>) => {
      refuseStuck(args[0]);
      return original.rm(...args);
    },
    rmdir: async (...args: Parameters<typeof original.rmdir>) => {
      refuseStuck(args[0]);
      return original.rmdir(...args);
    },
    // Like the real one, it makes the folders above before it fails.
    mkdir: async (...args: Parameters<typeof original.mkdir>) => {
      const folder = String(args[0]);
      if (!disk.fullFolder || !folder.endsWith(disk.fullFolder)) return original.mkdir(...args);
      await original.mkdir(folder.slice(0, folder.lastIndexOf("/")), { recursive: true });
      throw full();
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

let tmpRoot: string;
let originalCwd: string;

beforeEach(async () => {
  Object.assign(disk, { fullAt: [], writes: 0, closeFailsAt: 0, fullFolder: "", stuck: "" });
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "art-skill-source-"));
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

function adminActor() {
  return { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" };
}

function req(primitiveName: string, input: Record<string, unknown>) {
  return { primitiveName, input, actor: adminActor(), mode: "deterministic" };
}


const SLUG = "made-up-existing";
const OLD_PACKAGE = `${JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.1.0", license: "Apache-2.0" }, null, 2)}\n`;

/** Every file below `dir` with its text. */
async function filesOf(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    found[path.relative(dir, file)] = await fs.readFile(file, "utf-8");
  }
  return found;
}

const newPackage = (cinatra: Record<string, unknown>) =>
  JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra });

/** Every folder below `dir`. */
const foldersOf = async (dir: string) =>
  (await fs.readdir(dir, { withFileTypes: true, recursive: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

async function existingPackage(root: string) {
  await fs.mkdir(path.join(root, "references"), { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), OLD_PACKAGE);
  await fs.writeFile(path.join(root, "README.md"), "The text of the owner.");
  await fs.writeFile(path.join(root, "references", "terms.md"), "More text of the owner.");
}

const call = async (tool: string, input: Record<string, unknown>) =>
  (await createAgentBuilderPrimitiveHandlers()[tool](req(tool, { packageSlug: SLUG, ...input }))) as {
    error?: string;
    written?: boolean;
  };

const SKILL = { packageJson: newPackage({}), skillMd: VALID_SKILL_MD };
const ARTIFACT = { packageJson: newPackage({ artifact: VALID_ARTIFACT_MANIFEST }), skillMd: VALID_SKILL_MD };
const AGENT = { packageJson: newPackage({ kind: "agent" }) };

describe("a source tool that fails while it writes", () => {
  let root: string;
  beforeEach(() => {
    root = path.join(tmpRoot, "cinatra-ai", SLUG);
  });

  // Catches: removing the package folder, and leaving the new package.json beside the old skill.
  it.each([
    ["skill_source_write", SKILL],
    ["artifact_source_write", ARTIFACT],
  ])("%s keeps every file when a folder stands in the place of the skill file", async (tool, input) => {
    await existingPackage(root);
    await fs.mkdir(path.join(root, "skills", SLUG, "SKILL.md"), { recursive: true });
    const before = await filesOf(root);
    expect((await call(tool, input)).error ?? "no error").toMatch(/^Failed to write files: EISDIR/);
    expect(await filesOf(root)).toEqual(before);
  });

  it("agent_source_write_files keeps every file when a folder cannot be made", async () => {
    await existingPackage(root);
    await fs.writeFile(path.join(root, "cinatra"), "A file of the owner.");
    const before = await filesOf(root);
    expect((await call("agent_source_write_files", AGENT)).error ?? "no error").toMatch(/^Failed to write files: EEXIST/);
    expect(await filesOf(root)).toEqual(before);
  });

  // The last file of each tool is the one that fails, so the files before it have their new text.
  const LAST: Array<[string, Record<string, unknown>, number]> = [
    ["skill_source_write", SKILL, 2],
    ["artifact_source_write", ARTIFACT, 2],
    ["agent_source_write_files", AGENT, 1],
  ];

  // Catches: writing one file after the other without putting the first one back, and a half text that stays.
  it.each(LAST)("%s puts the earlier text back when its last file fails", async (tool, input, failsAt) => {
    await existingPackage(root);
    await fs.mkdir(path.join(root, "skills", SLUG), { recursive: true });
    await fs.writeFile(path.join(root, "skills", SLUG, "SKILL.md"), "The earlier skill.");
    const [files, folders] = [await filesOf(root), await foldersOf(root)];
    disk.fullAt = [failsAt];
    expect((await call(tool, input)).error).toBe("Failed to write files: ENOSPC: no space left on device");
    expect(await filesOf(root)).toEqual(files);
    expect(await foldersOf(root)).toEqual(folders);
  });

  // Catches: leaving the folders or the first file of a package that did not exist.
  it.each(LAST)("%s leaves nothing of a new package when its last file fails", async (tool, input, failsAt) => {
    disk.fullAt = [failsAt];
    expect((await call(tool, input)).error).toBe("Failed to write files: ENOSPC: no space left on device");
    expect(await fs.readdir(tmpRoot)).toEqual([]);
  });

  // Catches: folders that were made before the one that fails, and stay.
  it("a folder that cannot be made leaves no folder of the call", async () => {
    disk.fullFolder = `/skills/${SLUG}`;
    expect((await call("skill_source_write", SKILL)).error).toBe("Failed to write files: ENOSPC: no space left on device");
    expect(await fs.readdir(tmpRoot)).toEqual([]);
    await existingPackage(root);
    const [files, folders] = [await filesOf(root), await foldersOf(root)];
    expect((await call("skill_source_write", SKILL)).error).toBe("Failed to write files: ENOSPC: no space left on device");
    expect(await filesOf(root)).toEqual(files);
    expect(await foldersOf(root)).toEqual(folders);
  });

  // Catches: an answer that does not say which earlier text is gone, and a stop at the first such file.
  it.each([
    // The second file was never opened: it is not written to, and not named.
    ["the first file alone", [1, 2, 3], ["package.json"]],
    ["one file", [2, 4], ["package.json"]],
    ["both files", [2, 3, 4], [`skills/${SLUG}/SKILL.md`, "package.json"]],
  ])("the answer names %s that did not get the earlier text back", async (_what, fullAt, named) => {
    await existingPackage(root);
    await fs.mkdir(path.join(root, "skills", SLUG), { recursive: true });
    await fs.writeFile(path.join(root, "skills", SLUG, "SKILL.md"), "The earlier skill.");
    const before = await filesOf(root);
    disk.fullAt = fullAt;
    const list = named.map((name) => path.join(root, name)).join(", ");
    expect((await call("skill_source_write", SKILL)).error).toBe(
      `Failed to write files: ENOSPC: no space left on device; the earlier text could not be put back in: ${list}`,
    );
    const after = await filesOf(root);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(Object.keys(before).filter((name) => after[name] !== before[name]).sort()).toEqual([...named].sort());
  });

  // Catches: earlier texts that are kept as characters, and a close that fails unseen.
  it("the earlier bytes are back after a file that cannot be closed", async () => {
    await existingPackage(root);
    const skill = path.join(root, "skills", SLUG, "SKILL.md");
    const bytes = Buffer.from([0xff, 0x00, 0x80, 0x0a]);
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.writeFile(skill, bytes);
    disk.closeFailsAt = 2;
    expect((await call("skill_source_write", SKILL)).error).toBe("Failed to write files: EIO: i/o error");
    expect([...(await fs.readFile(skill))]).toEqual([...bytes]);
    expect(await fs.readFile(path.join(root, "package.json"), "utf-8")).toBe(OLD_PACKAGE);
  });

  // Catches: a file or a folder of the call that stays without a word.
  it.each(["package.json", `skills/${SLUG}`])("the answer names %s of a new package that could not be removed", async (name) => {
    disk.fullAt = [2];
    disk.stuck = `/${name}`;
    expect((await call("skill_source_write", SKILL)).error).toBe(
      `Failed to write files: ENOSPC: no space left on device; could not be removed: ${path.join(root, name)}`,
    );
    expect(await filesOf(root)).toEqual(name === "package.json" ? { [name]: expect.any(String) } : {});
  });

  // Catches: replacing the link instead of the file behind it, or losing a link that points to nothing.
  it("a link stays a link, whether its file exists or not", async () => {
    await existingPackage(root);
    const link = path.join(root, "package.json");
    const shared = path.join(tmpRoot, "shared.json");
    await fs.rm(link);
    await fs.symlink(shared, link);
    expect((await call("skill_source_write", SKILL)).error ?? "no error").toMatch(/^Failed to write files: EEXIST/);
    expect(await fs.readlink(link)).toBe(shared);
    expect(await fs.readdir(tmpRoot)).not.toContain("shared.json");
    await fs.writeFile(shared, OLD_PACKAGE);
    expect((await call("skill_source_write", SKILL)).written).toBe(true);
    expect(await fs.readlink(link)).toBe(shared);
    expect(JSON.parse(await fs.readFile(shared, "utf-8")).version).toBe("0.2.0");
  });

  // Catches: removing a folder that was there before, or that holds another package.
  it("a failed new package leaves the packages beside it", async () => {
    const beside = path.join(tmpRoot, "cinatra-ai", "made-up-neighbour");
    await existingPackage(beside);
    const before = await filesOf(tmpRoot);
    disk.fullAt = [2];
    expect((await call("skill_source_write", SKILL)).error ?? "no error").toMatch(/^Failed to write files: /);
    expect(await filesOf(tmpRoot)).toEqual(before);
    expect(await fs.readdir(path.dirname(root))).toEqual(["made-up-neighbour"]);
  });
});

describe("a source tool that writes over an existing package", () => {
  // Catches: another file in the place of the earlier one, and files that the tool leaves beside its own.
  // red-first-pin: it writes into its own files, keeps the others and leaves nothing beside them
  it("it writes into its own files, keeps the others and leaves nothing beside them", async () => {
    const root = path.join(tmpRoot, "cinatra-ai", SLUG);
    await existingPackage(root);
    const { ino } = await fs.stat(path.join(root, "package.json"));
    expect((await call("skill_source_write", SKILL)).written).toBe(true);
    const after = await filesOf(root);
    expect(Object.keys(after).sort()).toEqual(["README.md", "package.json", "references/terms.md", `skills/${SLUG}/SKILL.md`]);
    expect(after[`skills/${SLUG}/SKILL.md`]).toBe(VALID_SKILL_MD);
    expect(JSON.parse(after["package.json"]).version).toBe("0.2.0");
    expect(after["README.md"]).toBe("The text of the owner.");
    expect((await fs.stat(path.join(root, "package.json"))).ino).toBe(ino);
  });
});
