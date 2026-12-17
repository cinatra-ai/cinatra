/**
 * cinatra#6254 (owner ruling "3410 B": the artifact extension owns the table of
 * its items) — the artifact authoring tools' on-disk validation admits
 * `cinatra.declaredTables` on an artifact package, and refuses a broken
 * declaration with the SAME message the shared parser gives an agent's.
 *
 * The mock harness is the one of artifact-skill-source-write.test.ts: the
 * canonical validators run for real, no database. The names are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockReadInstanceIdentity } = vi.hoisted(() => ({
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
}));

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
  ANTHROPIC_API_LOG_DIRECTORY: "/tmp",
  setAnthropicLoggingEnabled: () => {},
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
vi.mock("@/lib/mcp-pagination", () => ({
  decodeCursor: vi.fn(() => 0),
  buildListPage: vi.fn(() => ({ items: [], nextCursor: null })),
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
import { parseDeclaredTables } from "@cinatra-ai/sdk-extensions/manifest";

const VALID_ARTIFACT_MANIFEST = {
  accepts: { file: { mimeTypes: ["text/markdown", "text/plain"] } },
};

const VALID_TABLES = [
  {
    name: "items",
    organizationColumn: "org_id",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "org_id", type: "text", notNull: true },
      { name: "title", type: "text" },
    ],
  },
];

// A column type outside the closed vocabulary: refused for every kind.
const INVALID_TABLES = [
  {
    name: "items",
    organizationColumn: "org_id",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "org_id", type: "text", notNull: true },
      { name: "payload", type: "money" },
    ],
  },
];

let tmpRoot: string;
let originalCwd: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "art-tables-6254-"));
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

function req(primitiveName: string, input: Record<string, unknown>) {
  return {
    primitiveName,
    input,
    actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    mode: "deterministic",
  };
}

async function writeAndCompile(slug: string, cinatraExtra: Record<string, unknown>) {
  const handlers = createAgentBuilderPrimitiveHandlers();
  const written = (await handlers["artifact_source_write"](
    req("artifact_source_write", {
      packageSlug: slug,
      packageJson: JSON.stringify({
        name: `@cinatra/${slug}`,
        version: "0.1.0",
        license: "Apache-2.0",
        cinatra: { artifact: VALID_ARTIFACT_MANIFEST, ...cinatraExtra },
      }),
    }),
  )) as { written?: boolean };
  expect(written.written).toBe(true);
  const pkg = JSON.parse(
    await fs.readFile(path.join(tmpRoot, "cinatra-ai", slug, "package.json"), "utf-8"),
  ) as { name: string };
  const compiled = (await handlers["artifact_source_compile"](
    req("artifact_source_compile", { packageSlug: slug }),
  )) as { compiled?: boolean; valid?: boolean; error?: string; errors?: string[] };
  return { compiled, packageName: pkg.name };
}

describe("artifact_source_compile — cinatra.declaredTables (cinatra#6254)", () => {
  it("compiles an artifact package that declares its own table", async () => {
    const { compiled } = await writeAndCompile("x6254-ledger", { declaredTables: VALID_TABLES });
    expect(compiled.error).toBeUndefined();
    expect(compiled.compiled).toBe(true);
  });

  it("refuses an invalid table declaration with the message the shared parser gives an agent", async () => {
    const { compiled, packageName } = await writeAndCompile("x6254-ledger", { declaredTables: INVALID_TABLES });
    let expected = "";
    try {
      parseDeclaredTables(INVALID_TABLES, packageName);
    } catch (err) {
      expected = (err as Error).message;
    }
    expect(expected).not.toBe("");
    expect(compiled.valid).toBe(false);
    expect(compiled.errors).toEqual([expected]);
  });

  // red-first-pin: an artifact package without declaredTables still compiles
  it("an artifact package without declaredTables still compiles", async () => {
    const { compiled } = await writeAndCompile("x6254-plain", {});
    expect(compiled.compiled).toBe(true);
  });
});
