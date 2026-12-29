/**
 * A source tool that fails while it writes never removes a package that existed before.
 * The folder of a new package is removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockReadInstanceIdentity, disk } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
  /** The text, counted from 1, that no longer fits on the disk. */
  disk: { fullAt: 0, writes: 0 },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    writeFile: async (...args: Parameters<typeof original.writeFile>) => {
      disk.writes += 1;
      if (disk.writes === disk.fullAt) throw new Error("ENOSPC: no space left on device");
      return original.writeFile(...args);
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
const OWNERS_FILES = { "README.md": "The text of the owner.", "references/terms.md": "More text of the owner." };

let tmpRoot: string;
let root: string;
let originalCwd: string;

/** The tool writes its `failsAt`-th text to a full disk. */
async function callOnFullDisk(tool: string, cinatra: Record<string, unknown>, failsAt: number) {
  Object.assign(disk, { fullAt: failsAt, writes: 0 });
  return createAgentBuilderPrimitiveHandlers()[tool]({
    primitiveName: tool,
    input: {
      packageSlug: SLUG,
      packageJson: JSON.stringify({ name: `@cinatra-ai/${SLUG}`, version: "0.2.0", license: "Apache-2.0", cinatra }),
      ...(tool === "agent_source_write_files" ? {} : { skillMd: VALID_SKILL_MD }),
    },
    actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    mode: "deterministic",
  } as never);
}

async function existingPackage(folder: string) {
  await fs.mkdir(path.join(folder, "references"), { recursive: true });
  await fs.writeFile(path.join(folder, "package.json"), "{}");
  for (const [name, text] of Object.entries(OWNERS_FILES)) await fs.writeFile(path.join(folder, name), text);
}

/** The owner's files that still have their text. */
async function ownersFiles(folder: string) {
  const found: Record<string, string> = {};
  for (const name of Object.keys(OWNERS_FILES)) {
    found[name] = await fs.readFile(path.join(folder, name), "utf-8").catch(() => "(no file)");
  }
  return found;
}

beforeEach(async () => {
  Object.assign(disk, { fullAt: 0, writes: 0 });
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

/** Each tool, with each of its texts as the one that fails. */
const FAILURES: Array<[string, number, Record<string, unknown>]> = [
  ["skill_source_write", 1, {}],
  ["skill_source_write", 2, {}],
  ["artifact_source_write", 1, { artifact: VALID_ARTIFACT_MANIFEST }],
  ["artifact_source_write", 2, { artifact: VALID_ARTIFACT_MANIFEST }],
  ["agent_source_write_files", 1, { kind: "agent" }],
];

describe("a source tool that fails while it writes", () => {
  // Catches: a clean-up that removes the whole package.
  it.each(FAILURES)("%s keeps a package that existed when text %i fails", async (tool, failsAt, cinatra) => {
    await existingPackage(root);
    expect(await callOnFullDisk(tool, cinatra, failsAt)).toEqual(FULL);
    expect(await ownersFiles(root)).toEqual(OWNERS_FILES);
  });

  // Catches: no clean-up at all, and a clean-up that also takes the package beside it.
  // red-first-pin: skill_source_write removes a new package when text 1 fails
  // red-first-pin: skill_source_write removes a new package when text 2 fails
  // red-first-pin: artifact_source_write removes a new package when text 1 fails
  // red-first-pin: artifact_source_write removes a new package when text 2 fails
  // red-first-pin: agent_source_write_files removes a new package when text 1 fails
  it.each(FAILURES)("%s removes a new package when text %i fails", async (tool, failsAt, cinatra) => {
    const beside = path.join(tmpRoot, "cinatra-ai", "made-up-neighbour");
    await existingPackage(beside);
    expect(await callOnFullDisk(tool, cinatra, failsAt)).toEqual(FULL);
    expect(await fs.readdir(path.dirname(root))).toEqual(["made-up-neighbour"]);
    expect(await ownersFiles(beside)).toEqual(OWNERS_FILES);
  });

  // Catches: a new package that is not seen as new because the folder above it is new too.
  // red-first-pin: skill_source_write removes the first package of all when text 1 fails
  // red-first-pin: skill_source_write removes the first package of all when text 2 fails
  // red-first-pin: artifact_source_write removes the first package of all when text 1 fails
  // red-first-pin: artifact_source_write removes the first package of all when text 2 fails
  // red-first-pin: agent_source_write_files removes the first package of all when text 1 fails
  it.each(FAILURES)("%s removes the first package of all when text %i fails", async (tool, failsAt, cinatra) => {
    expect(await callOnFullDisk(tool, cinatra, failsAt)).toEqual(FULL);
    expect(await fs.readdir(path.dirname(root))).toEqual([]);
  });
});
