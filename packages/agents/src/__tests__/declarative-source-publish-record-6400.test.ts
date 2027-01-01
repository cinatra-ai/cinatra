/**
 * cinatra#6400 — an artifact or skill package an administrator publishes with
 * the source tools (`artifact_source_publish`, `skill_source_publish`), and an
 * agent version an administrator publishes from a saved template
 * (`agent_registry_publish`), to the instance's own registry gets its publish
 * record, as `agent_source_publish` records its own. Without the record the listing rule of cinatra#6332 hides
 * the version (it is of the instance's own scope) and the installers refuse it.
 *
 * Real here: the source tools (write, then publish), the record writer and the
 * listing rule (`recordInstanceLocalPublish`, `localRegistryVersionAdmission`
 * over an in-memory metadata table). Stood in: the registry write (the
 * publisher answers with the integrity it computed), the publish destination
 * and the instance identity (a made-up namespace).
 *
 *   pnpm exec vitest run packages/agents/src/__tests__/declarative-source-publish-record-6400.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { x as extractTar } from "tar";

const REGISTRY = "http://registry.lantern.test:4873";
const INTEGRITY = `sha512-${"Q".repeat(86)}==`;

const state = vi.hoisted(() => ({
  metadata: new Map<string, unknown>(),
  publish: { alreadyPublished: false },
  templates: new Map<string, Record<string, unknown>>(),
  // The files the template publisher packs for agent_registry_publish.
  agentPackage: { license: "MIT" as string | null, oas: {} as Record<string, unknown> },
  // The flow the real template publisher packs instead of the one it builds (null: the one it builds).
  packedFlow: null as Record<string, unknown> | null,
  // Files the real template publisher packs beside or instead of the ones it builds.
  packedFiles: {} as Record<string, string>,
  marketplaceUrl: "https://marketplace.lantern.test",
  recordWriteFails: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "lantern-ns" })),
  markFirstPublishedIfCurrentScope: vi.fn(),
}));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
  isAgentCreationPinActive: () => false,
  readMetadataValueFromDatabase: (key: string, fallback: unknown) => (state.metadata.has(key) ? state.metadata.get(key) : fallback),
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (state.recordWriteFails) throw new Error("the metadata table cannot be written");
    if (!state.metadata.has(key)) state.metadata.set(key, value);
  },
}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({ publicRegistryUrl: state.marketplaceUrl, privateDestinationConfigured: false }),
}));
const registryConfig = () => ({ registryUrl: REGISTRY, uiUrl: REGISTRY, token: "fixture-token", packageScope: "@lantern-ns" });
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => registryConfig()),
  loadVerdaccioConfigForReads: vi.fn(async () => registryConfig()),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/destination-resolver")>()),
  resolvePublishDestination: vi.fn(async () => registryConfig()),
}));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));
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
const publisher = vi.hoisted(() => ({
  publishExtensionPackageFromDir: vi.fn(async (input: { packageDir: string }) => {
    const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(`${input.packageDir}/package.json`, "utf8")) as {
      name: string;
      version: string;
    };
    return state.publish.alreadyPublished
      ? { packageName: pkg.name, packageVersion: pkg.version, registryUrl: REGISTRY, published: false, alreadyPublished: true }
      : { packageName: pkg.name, packageVersion: pkg.version, registryUrl: REGISTRY, published: true, alreadyPublished: false, integrity: INTEGRITY };
  }),
}));
const agentPublisher = vi.hoisted(() => ({
  // The publisher of a saved template: it packs its files in a folder, runs the
  // caller's check over that folder, and answers the integrity of the tarball it sent.
  publishAgentPackage: vi.fn(
    async (
      input: { semver: string; template: { packageName: string } },
      _config: unknown,
      options?: { checkPackageDir?: (dir: string) => Promise<{ code: string; error: string } | null> },
    ) => {
      if (state.publish.alreadyPublished) {
        return { packageName: input.template.packageName, packageVersion: input.semver, registryUrl: REGISTRY, published: false, alreadyPublished: true };
      }
      const fsp = await import("node:fs/promises");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dir = await fsp.mkdtemp(join(tmpdir(), "lantern-agent-package-"));
      try {
        await fsp.mkdir(join(dir, "cinatra"));
        const manifest = { name: input.template.packageName, version: input.semver, ...(state.agentPackage.license ? { license: state.agentPackage.license } : {}) };
        await fsp.writeFile(join(dir, "package.json"), JSON.stringify(manifest));
        await fsp.writeFile(join(dir, "cinatra", "oas.json"), JSON.stringify(state.agentPackage.oas));
        const checkRefusal = options?.checkPackageDir ? await options.checkPackageDir(dir) : undefined;
        return {
          packageName: input.template.packageName,
          packageVersion: input.semver,
          registryUrl: REGISTRY,
          published: true,
          alreadyPublished: false,
          integrity: INTEGRITY,
          ...(checkRefusal !== undefined ? { checkRefusal } : {}),
        };
      } finally {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    },
  ),
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: agentPublisher.publishAgentPackage,
  publishAgentPackageFromGitDir: vi.fn(),
  publishExtensionPackageFromDir: publisher.publishExtensionPackageFromDir,
}));
// Where the real publisher asks the registry whether it holds a version (cinatra#8339).
const askRegistry = vi.hoisted(() => vi.fn(async () => Promise.reject(Object.assign(new Error("no such package"), { statusCode: 404 }))));
vi.mock("pacote", async (importOriginal) => ({ ...(await importOriginal<object>()), packument: askRegistry }));
vi.mock("../verdaccio/package-files", async (importOriginal) => {
  const real = await importOriginal<typeof import("../verdaccio/package-files")>();
  return {
    ...real,
    buildAgentPackageFiles: (...args: Parameters<typeof real.buildAgentPackageFiles>) => {
      const built = real.buildAgentPackageFiles(...args);
      const flow = state.packedFlow ? { "cinatra/oas.json": JSON.stringify(state.packedFlow) } : {};
      return { ...built, files: { ...built.files, ...flow, ...state.packedFiles } };
    },
  };
});
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(() => ({ riskLevel: "low", toolAccess: [], hasApprovalGates: false })),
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
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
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
vi.mock("../store", () => ({
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateById: vi.fn(async (id: string) => state.templates.get(id) ?? null),
  readAgentVersionsByTemplate: vi.fn(async (id: string) =>
    state.templates.has(id) ? [{ id: `${id}-v1`, templateId: id, versionNumber: 1, contentHash: "abcdef0123456789", snapshot: {} }] : [],
  ),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  invokePrimitive: vi.fn(),
  createInProcessPrimitiveTransport: vi.fn(),
  PrimitiveInvocationError: class extends Error {},
}));

import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { resolveDevExtensionSourceRoot } from "../agent-runtime-mount";
import { isMarketplaceRegistryHost, localRegistryVersionAdmission } from "@/lib/extension-trust-config";
import { markFirstPublishedIfCurrentScope } from "@/lib/instance-identity-store";
import { updateAgentTemplateOrigin } from "../store";

/** A flow with one API step; a literal credential in its body or a model without its provider in `llm` is a blocker of the deterministic review. */
function courierFlow(body: Record<string, unknown> = { note: "lantern" }, llm?: Record<string, unknown>): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "lantern-courier",
    name: "Lantern courier",
    description: "Carries lantern notes.",
    metadata: { cinatra: { type: "node", packageName: "@lantern-ns/lantern-courier-agent", ...(llm ? { llm } : {}) } },
    nodes: [{ $component_ref: "start" }, { $component_ref: "post" }, { $component_ref: "end" }],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start" },
      end: { component_type: "EndNode", id: "end" },
      post: { component_type: "ApiNode", id: "post", url: "{{CINATRA_BASE_URL}}/api/echo", method: "POST", body },
    },
  };
}

const ARTIFACT_MANIFEST = {
  accepts: { file: { mimeTypes: ["text/markdown", "text/plain"] } },
  matcherConfidenceThreshold: 0.7,
};
const KEY = ["gh", "p_"].join("") + "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
const LOW_KEY = ["s", "k-"].join("") + "1234567890abcdef".repeat(2);
const SIGNED_PART = "QQ77".repeat(3);
const SIGNED_TOKEN = [`eyJ${SIGNED_PART}`, `eyJ${SIGNED_PART}`, SIGNED_PART].join(".");
/** What gives a key of these tests away: each one without the beginning that names its kind. */
const SECRETS = [KEY.slice(4), LOW_KEY.slice(3), SIGNED_PART];

/** The texts in a value: names and values at any depth, also what JSON leaves out, as the message, stack and cause of an error, maps, sets and bytes. */
function textsIn(value: unknown, seen = new Set<unknown>()): string[] {
  if (value instanceof Uint8Array) return [Buffer.from(value).toString("utf8")];
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return [String(value)];
  if (seen.has(value)) return [];
  seen.add(value);
  const held = value instanceof Map || value instanceof Set ? [...value] : [];
  const own = Reflect.ownKeys(value).flatMap((name) => [String(name), (value as Record<PropertyKey, unknown>)[name]]);
  return [...held, ...own].flatMap((one) => textsIn(one, seen));
}
const secretsIn = (value: unknown) => {
  // `inspect` is what a console prints: it shows an address or headers, which hold no text of their own.
  const texts = [...textsIn(value), inspect(value, { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity })];
  return SECRETS.filter((secret) => texts.some((text) => text.includes(secret)));
};
const SKILL_MD = "---\nname: lantern-notes\ndescription: Lantern notes.\n---\nWrite lantern notes.";

let tmpRoot: string;
let originalCwd: string;

beforeEach(async () => {
  state.metadata.clear();
  state.publish.alreadyPublished = false;
  state.templates.clear();
  state.templates.set("tpl-lantern-courier", {
    id: "tpl-lantern-courier",
    name: "Lantern courier",
    description: "Carries lantern notes.",
    packageName: "@lantern-ns/lantern-courier-agent",
    agentDependencies: null,
    orgId: "org-1",
  });
  agentPublisher.publishAgentPackage.mockClear();
  state.agentPackage = { license: "MIT", oas: courierFlow() };
  state.packedFlow = null;
  state.packedFiles = {};
  state.marketplaceUrl = "https://marketplace.lantern.test";
  state.recordWriteFails = false;
  publisher.publishExtensionPackageFromDir.mockClear();
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lantern-declarative-publish-"));
  originalCwd = process.cwd();
  process.chdir(tmpRoot);
});
afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

function req(primitiveName: string, input: Record<string, unknown>, admin = true) {
  return {
    primitiveName,
    input,
    actor: { actorType: "user", source: "ui", userId: "u-warden", ...(admin ? { platformRole: "platform_admin" } : {}) },
    mode: "deterministic",
  };
}

type Handlers = Record<string, (r: ReturnType<typeof req>) => Promise<unknown>>;

async function writeAndPublish(
  kind: "artifact" | "skill",
  slug: string,
  destination?: "private" | "public",
  beforePublish?: (packageDir: string) => Promise<void>,
) {
  const handlers = createAgentBuilderPrimitiveHandlers() as unknown as Handlers;
  const packageJson = JSON.stringify({
    name: `@lantern-ns/${slug}`,
    version: "1.2.0",
    license: "MIT",
    ...(kind === "artifact" ? { cinatra: { artifact: ARTIFACT_MANIFEST } } : {}),
  });
  const written = (await handlers[`${kind}_source_write`](
    req(`${kind}_source_write`, { packageSlug: slug, packageJson, ...(kind === "skill" ? { skillMd: SKILL_MD } : {}) }),
  )) as { written?: boolean; error?: string };
  expect(written.error).toBeUndefined();
  await beforePublish?.(path.join(tmpRoot, "lantern-ns", slug));
  return (await handlers[`${kind}_source_publish`](
    req(`${kind}_source_publish`, { packageSlug: slug, ...(destination ? { destination } : {}) }),
  )) as { published?: boolean; packageName?: string; packageVersion?: string; error?: string; code?: string };
}

async function judge(packageName: string, version = "1.2.0", integrity: string | null = INTEGRITY) {
  const rule = await localRegistryVersionAdmission(REGISTRY);
  return rule === null ? "unfiltered" : (await rule({ packageName, version, integrity })) ? "listed" : "hidden";
}

describe("cinatra#6400: a package published by the source tools to the own registry is recorded", () => {
  it.each(["artifact", "skill"] as const)("%s: a package published to the own registry is listed with its bytes", async (kind) => {
    const slug = `lantern-notes-${kind}`;
    expect(await judge(`@lantern-ns/${slug}`)).toBe("hidden");

    const out = await writeAndPublish(kind, slug);

    expect(out.error).toBeUndefined();
    expect(out.published).toBe(true);
    expect(out.packageName).toBe(`@lantern-ns/${slug}`);
    expect(state.metadata.get(`instance_local_publish:@lantern-ns/${slug}@1.2.0`)).toMatchObject({ integrity: INTEGRITY });
    expect(await judge(`@lantern-ns/${slug}`)).toBe("listed");
    // Other bytes under the same name and version stay hidden.
    expect(await judge(`@lantern-ns/${slug}`, "1.2.0", `sha512-${"R".repeat(86)}==`)).toBe("hidden");
  });

  it("a version the registry already held is not recorded: its bytes may be someone else's", async () => {
    state.publish.alreadyPublished = true;

    const out = await writeAndPublish("artifact", "lantern-held-artifact");

    expect(out.published).toBe(false);
    expect(state.metadata.size).toBe(0);
    expect(await judge("@lantern-ns/lantern-held-artifact")).toBe("hidden");
  });

  it("a publish to the public destination writes no record of the own registry", async () => {
    const out = await writeAndPublish("skill", "lantern-public-skill", "public");

    expect(out.published).toBe(true);
    expect(state.metadata.size).toBe(0);
  });

  it("a record of other bytes for the same name and version is kept and reported, never a silent success", async () => {
    // A version deleted and published again with other bytes, or a replacement registry with the database kept.
    const OTHER = `sha512-${"R".repeat(86)}==`;
    state.metadata.set("instance_local_publish:@lantern-ns/lantern-again-artifact@1.2.0", { integrity: OTHER, recordedAt: "earlier" });

    const out = await writeAndPublish("artifact", "lantern-again-artifact");

    expect(out.code).toBe("publish_record_conflict");
    expect(out.published).toBe(true);
    expect(out.error).toMatch(/other bytes/);
    expect(out.error).toMatch(/new version/);
    expect(state.metadata.get("instance_local_publish:@lantern-ns/lantern-again-artifact@1.2.0")).toMatchObject({ integrity: OTHER });
    expect(await judge("@lantern-ns/lantern-again-artifact")).toBe("hidden");
  });

  it("a record that cannot be written is reported as a failure", async () => {
    state.recordWriteFails = true;

    const out = await writeAndPublish("skill", "lantern-unrecorded-skill");

    expect(out.code).toBe("publish_record_failed");
    expect(out.published).toBe(true);
    expect(out.error).toMatch(/record could not be written/);
  });

  it("a record that cannot be written on the marketplace's host promises no containment", async () => {
    // There the listing does not filter and the direct installer takes no record.
    state.marketplaceUrl = REGISTRY;
    state.recordWriteFails = true;

    const out = await writeAndPublish("artifact", "lantern-shared-artifact");

    expect(out.code).toBe("publish_record_failed");
    expect(out.error).toMatch(/record could not be written/);
    expect(out.error).not.toMatch(/not listed|unlisted|not installable|uninstallable|or installable/);
    expect(await judge("@lantern-ns/lantern-shared-artifact")).toBe("unfiltered");
  });
});

// The real publisher runs here, so the files are searched as they are before a real publish.
// red-first-pin: artifact_source_publish refuses a key beside a placeholder in package.json
// red-first-pin: artifact_source_publish refuses a key beside a placeholder in docs/notes.md
// red-first-pin: skill_source_publish refuses a key beside a placeholder in package.json
// red-first-pin: skill_source_publish refuses a key beside a placeholder in docs/notes.md
// red-first-pin: skill_source_publish refuses a key beside a placeholder in skills/lantern-keys-skill/SKILL.md
// red-first-pin: artifact: a package with placeholders alone is published
// red-first-pin: skill: a package with placeholders alone is published
describe("cinatra#8339: the source tools publish no package with a key in one of its files", () => {
  /** Write a package with the tool, put `text` into one of its files on disk, publish it with the tool. */
  async function publishWith(kind: "artifact" | "skill", file: string, text: string) {
    const { publishExtensionPackageFromDir } = await vi.importActual<typeof import("../verdaccio/client")>("../verdaccio/client");
    publisher.publishExtensionPackageFromDir.mockImplementationOnce(publishExtensionPackageFromDir as never);
    askRegistry.mockClear();
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 201 }));
    try {
      const out = await writeAndPublish(kind, `lantern-keys-${kind}`, "private", async (packageDir) => {
        const at = path.join(packageDir, file);
        const before = await fs.readFile(at, "utf8").catch(() => null);
        await fs.mkdir(path.dirname(at), { recursive: true });
        await fs.writeFile(at, file === "package.json" ? JSON.stringify({ ...JSON.parse(before!), description: text }) : `${before ?? "# Notes"}\n${text}\n`);
      });
      return { out, asked: askRegistry.mock.calls.length, sent: send.mock.calls.length };
    } finally {
      send.mockRestore();
    }
  }

  it.each([
    ["artifact", "package.json", "package.json:1"],
    ["artifact", "docs/notes.md", "docs/notes.md:2"],
    ["skill", "package.json", "package.json:1"],
    ["skill", "docs/notes.md", "docs/notes.md:2"],
    ["skill", "skills/lantern-keys-skill/SKILL.md", "skills/lantern-keys-skill/SKILL.md:6"],
  ] as const)("%s_source_publish refuses a key beside a placeholder in %s and names its place", async (kind, file, place) => {
    const { out, asked, sent } = await publishWith(kind, file, `Send \${TOKEN} ${KEY}`);

    expect(out.error).toContain(`refusing to publish package with 1 credential/forbidden-file blocker (${place})`);
    expect(out.published).toBeUndefined();
    expect(secretsIn(out)).toEqual([]);
    expect([asked, sent]).toEqual([0, 0]);
    expect(state.metadata.size).toBe(0);
  });

  it.each(["artifact", "skill"] as const)("%s: a package with placeholders alone is published", async (kind) => {
    const { out, asked, sent } = await publishWith(kind, "docs/notes.md", "Send ${TOKEN} or <TOKEN>");

    expect(out).toMatchObject({ published: true, packageName: `@lantern-ns/lantern-keys-${kind}` });
    expect([asked, sent]).toEqual([1, 1]);
  });
});

describe("cinatra#6400: an agent version agent_registry_publish sends to the own registry is recorded", () => {
  const COURIER = "@lantern-ns/lantern-courier-agent";
  const publish = async (admin = true) =>
    (await (createAgentBuilderPrimitiveHandlers() as unknown as Handlers).agent_registry_publish(
      req("agent_registry_publish", { templateId: "tpl-lantern-courier", semver: "1.2.0" }, admin),
    )) as { published?: boolean; packageName?: string; templateId?: string; error?: string; code?: string };

  it("agent_registry_publish: an administrator's publish records the bytes it sent: the version is listed, other bytes stay hidden", async () => {
    expect(await judge(COURIER)).toBe("hidden");

    const out = await publish();

    expect(out.error).toBeUndefined();
    expect(out.published).toBe(true);
    expect(out.packageName).toBe(COURIER);
    expect(state.metadata.get(`instance_local_publish:${COURIER}@1.2.0`)).toMatchObject({ integrity: INTEGRITY });
    expect(await judge(COURIER)).toBe("listed");
    expect(await judge(COURIER, "1.2.0", `sha512-${"R".repeat(86)}==`)).toBe("hidden");
  });

  it("agent_registry_publish: an unlicensed package is published but not recorded, and stays hidden", async () => {
    state.agentPackage.license = null;

    const out = (await publish()) as { published?: boolean; notRecorded?: { code: string; error: string } };

    expect(out.published).toBe(true);
    expect(out.notRecorded?.code).toBe("license_refused");
    expect(out.notRecorded?.error).toMatch(/not recorded/);
    expect(out.notRecorded?.error).toContain("package.json names no license.");
    expect(state.metadata.size).toBe(0);
    expect(await judge(COURIER)).toBe("hidden");
  });

  it("agent_registry_publish: every type of license is recorded, except one that needs an acknowledgement and an unclear one (cinatra#6986)", async () => {
    const answers: Record<string, string> = {};
    for (const license of ["MIT OR Apache-2.0", "BUSL-1.1", "UNLICENSED", "Freeware", "GPL-3.0", "MIT OR UNLICENSED"]) {
      state.agentPackage.license = license;
      state.metadata.clear();
      const out = (await publish()) as { notRecorded?: { error: string } };
      answers[license] = state.metadata.size > 0 ? "recorded" : String(out.notRecorded?.error);
    }
    expect(answers).toEqual({
      "MIT OR Apache-2.0": "recorded",
      "BUSL-1.1": "recorded",
      UNLICENSED: expect.stringContaining("holds no license text"),
      "GPL-3.0": expect.stringContaining("needs no copyleft acknowledgement"),
      Freeware: "recorded",
      "MIT OR UNLICENSED": expect.stringContaining("is unclear"),
    });
  });

  it("agent_registry_publish: a member's call publishes nothing and records nothing", async () => {
    const out = await publish(false);

    expect(out.error).toContain("admin");
    expect(agentPublisher.publishAgentPackage).not.toHaveBeenCalled();
    expect(state.metadata.size).toBe(0);
  });

  it("agent_registry_publish: a version the registry already held is not recorded", async () => {
    state.publish.alreadyPublished = true;

    const out = await publish();

    expect(out.published).toBe(false);
    expect(state.metadata.size).toBe(0);
    expect(await judge(COURIER)).toBe("hidden");
  });

  it("agent_registry_publish: a record of other bytes is kept and reported, never a silent success", async () => {
    const OTHER = `sha512-${"R".repeat(86)}==`;
    state.metadata.set(`instance_local_publish:${COURIER}@1.2.0`, { integrity: OTHER, recordedAt: "earlier" });

    const out = await publish();

    expect(out.code).toBe("publish_record_conflict");
    expect(out.published).toBe(true);
    expect(out.templateId).toBe("tpl-lantern-courier");
    expect(out.error).toMatch(/other bytes/);
    expect(state.metadata.get(`instance_local_publish:${COURIER}@1.2.0`)).toMatchObject({ integrity: OTHER });
    expect(await judge(COURIER)).toBe("hidden");
  });

  it("agent_registry_publish: a record that cannot be written is reported as a failure", async () => {
    state.recordWriteFails = true;

    const out = await publish();

    expect(out.code).toBe("publish_record_failed");
    expect(out.published).toBe(true);
    expect(out.error).toMatch(/record could not be written/);
  });
});

describe("cinatra#8339: the look for a key in what is logged", () => {
  const cyclic: Record<string, unknown> = { files: { "README.md": KEY } };
  cyclic.self = cyclic;
  it.each<[string, unknown]>([
    ["a text", `Send ${KEY}`],
    ["an object", { files: { "README.md": KEY } }],
    ["an object that holds itself", cyclic],
    ["a name", { [KEY]: 1 }],
    ["a list in a map", new Map([["files", [KEY]]])],
    ["a set", new Set([KEY])],
    ["bytes", Buffer.from(KEY)],
    ["an address", new URL(`https://registry.lantern.test/?q=${KEY}`)],
    ["headers", new Headers({ note: KEY })],
    ["an error", new Error(KEY)],
    ["the cause of an error", new Error("failed", { cause: { text: KEY } })],
  ])("finds it in %s", (_what, value) => {
    expect(secretsIn([["packed", value]])).toEqual([KEY.slice(4)]);
  });

  it("finds each of the keys, and nothing where none is", () => {
    expect(secretsIn([KEY, { a: LOW_KEY }, [SIGNED_TOKEN]])).toEqual(SECRETS);
    expect(secretsIn([{ a: "Send ${TOKEN}" }, null, undefined, 7, new Error("failed")])).toEqual([]);
  });
});

// The real template publisher runs here, so the files are searched as they are before a real publish.
// red-first-expect: expected true to be undefined
// red-first-pin: agent_registry_publish: a flow the deterministic review blocks is published but not recorded, and stays hidden
// red-first-pin: agent_registry_publish: an agent with placeholders alone is published
// red-first-pin: agent_registry_publish: a failure of the registry is thrown on
describe("cinatra#8339: agent_registry_publish publishes no agent with a key in one of its files", () => {
  const COURIER = "@lantern-ns/lantern-courier-agent";

  /** Save a template with `fields`, publish it with the tool and the real publisher. */
  async function publishReal(fields: Record<string, unknown>, input: Record<string, unknown> = {}, status = 201) {
    const { publishAgentPackage } = await vi.importActual<typeof import("../verdaccio/client")>("../verdaccio/client");
    agentPublisher.publishAgentPackage.mockImplementationOnce(publishAgentPackage as never);
    state.templates.set("tpl-lantern-courier", {
      ...state.templates.get("tpl-lantern-courier"),
      name: "Lantern courier agent",
      sourceNl: "",
      taskSpec: "Carry lantern notes.",
      type: "leaf",
      status: "draft",
      packageVersion: null,
      inputSchema: {},
      outputSchema: null,
      approvalPolicy: { steps: [] },
      hitlScreens: [],
      compiledPlan: [],
      executionProvider: "wayflow",
      ...fields,
    });
    askRegistry.mockClear();
    vi.mocked(updateAgentTemplateOrigin).mockClear();
    vi.mocked(markFirstPublishedIfCurrentScope).mockClear();
    // What the server writes to its log on the way.
    const logged = (["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const).map((level) => vi.spyOn(console, level));
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(status === 201 ? "{}" : "the registry is down", { status }));
    try {
      const out = (await (createAgentBuilderPrimitiveHandlers() as unknown as Handlers).agent_registry_publish(
        req("agent_registry_publish", { templateId: "tpl-lantern-courier", semver: "1.2.0", ...input }),
      )) as { published?: boolean; packageName?: string; error?: string; notRecorded?: { code: string; error: string } };
      expect(secretsIn(logged.map((spy) => spy.mock.calls))).toEqual([]);
      // The body of the request that gave the registry the package, read before the spy is restored.
      const request = send.mock.calls[0]?.[1]?.body;
      return { out, asked: askRegistry.mock.calls.length, sent: send.mock.calls.length, request, packed: secretsIn([fields, input, state.packedFlow, state.packedFiles]) };
    } finally {
      send.mockRestore();
      for (const spy of logged) spy.mockRestore();
    }
  }

  /** The license that the registry is told in the request, and the one in the packed package.json. */
  async function licensesSent(request: unknown) {
    const body = JSON.parse(String(request)) as {
      versions: Record<string, { license?: unknown }>;
      _attachments: Record<string, { data: string }>;
    };
    const dir = await fs.mkdtemp(path.join(tmpRoot, "received-"));
    await fs.writeFile(path.join(dir, "received.tgz"), Buffer.from(Object.values(body._attachments)[0].data, "base64"));
    await extractTar({ file: path.join(dir, "received.tgz"), cwd: dir });
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "package", "package.json"), "utf8")) as { license?: unknown };
    return { listed: body.versions["1.2.0"].license, packed: manifest.license };
  }

  function expectNothingPublished({ out, asked, sent, packed }: Awaited<ReturnType<typeof publishReal>>) {
    // Without a key that `SECRETS` knows, the look through the log would say nothing.
    expect(packed).not.toEqual([]);
    expect(Object.keys(out)).toEqual(["error"]);
    expect([asked, sent]).toEqual([0, 0]);
    expect(state.metadata.size).toBe(0);
    expect(updateAgentTemplateOrigin).not.toHaveBeenCalled();
    expect(markFirstPublishedIfCurrentScope).not.toHaveBeenCalled();
  }

  /** The whole answer for these findings. */
  const refusal = (found: string) => ({
    error: `Publish failed: the package was searched for literal credentials and nothing was sent to the registry: ${found}. Move credentials to /settings/connections (Nango).`,
  });

  const TEXT = `Send \${TOKEN} ${KEY}`;
  it.each([
    ["the instructions", { taskSpec: TEXT }, {}, "cinatra/oas.json has 1 finding (github-pat)"],
    ["the description", { description: TEXT }, {}, "package.json has 1 finding (github-pat); README.md has 1 finding (github-pat)"],
    ["the release note", {}, { changelog: TEXT }, "package.json has 1 finding (github-pat); README.md has 1 finding (github-pat)"],
    ["the description, of no known kind", { description: `Send ${KEY.slice(4)}` }, {}, "package.json has 1 finding (high-entropy-token); README.md has 1 finding (high-entropy-token)"],
    ["the description, as a signed token", { description: SIGNED_TOKEN }, {}, "package.json has 1 finding (jwt); README.md has 1 finding (jwt)"],
    ["all three", { taskSpec: TEXT, description: TEXT }, { changelog: TEXT }, "package.json has 2 findings (github-pat); README.md has 2 findings (github-pat); cinatra/oas.json has 1 finding (github-pat)"],
  ])("agent_registry_publish refuses a key in %s and names only the files and the kind", async (_where, fields, input, found) => {
    const answer = await publishReal(fields, input);

    expect(answer.out.published).toBeUndefined();
    expect(answer.out).toEqual(refusal(found));
    expectNothingPublished(answer);
  });

  // Breaks if the answer holds any text of the package: the name beside a key can be a
  // key as well, also one that no search would find. So names are never looked at.
  it("agent_registry_publish: the answer for a flow is the same whatever its names are", async () => {
    for (const name of ["Authorization", KEY, `prod${KEY}`, `GGGGGGGGGG${KEY.slice(4)}`, "a=b: pattern=c"]) {
      state.packedFlow = courierFlow({ [name]: `Bearer ${LOW_KEY}`, inner: { [name]: [KEY, { [name]: KEY }] } });

      const answer = await publishReal({});

      expect(answer.out.published).toBeUndefined();
      expect(answer.out).toEqual(refusal("cinatra/oas.json has 3 findings (openai-sk, github-pat)"));
      expectNothingPublished(answer);
    }
  });

  it("agent_registry_publish: a key at the end of a very long text is found", async () => {
    const answer = await publishReal({ description: `${"lantern ".repeat(140_000)}${KEY}` });

    expect(answer.out).toEqual(refusal("package.json has 1 finding (github-pat); README.md has 1 finding (github-pat)"));
    expectNothingPublished(answer);
  });

  it.each([
    ["a flow that cannot be read as one", { "cinatra/oas.json": `{ ${KEY}` }, "cinatra/oas.json could not be searched"],
    ["a key in a file that is packed beside the three", { "notes.txt": KEY }, "notes.txt has 1 finding (github-pat)"],
  ])("agent_registry_publish: a package with %s is not published", async (_what, files, found) => {
    state.packedFiles = files;

    const answer = await publishReal({});

    expect(answer.out).toEqual(refusal(found));
    expectNothingPublished(answer);
  });

  it.each([
    ["GPL-3.0-only", {}, "LICENSE_ACKNOWLEDGEMENT_REQUIRED", /requires explicit acknowledgement/],
    ["UNLICENSED", {}, "LICENSE_DETECTION_REJECTED", /holds no license text/],
  ])("agent_registry_publish answers a refusal of the license %s as the other publish tools do", async (license, input, code, reason) => {
    const root = await writeLicenseSource(license);
    vi.mocked(resolveDevExtensionSourceRoot).mockReturnValueOnce(root);

    const { out, sent } = await publishReal({}, input).catch((thrown: Error) => ({ out: { thrown: thrown.message }, sent: 0 }));

    expect(out).toEqual({ error: expect.stringMatching(reason), code });
    expect(sent).toBe(0);
    expect(updateAgentTemplateOrigin).not.toHaveBeenCalled();
  });

  it("agent_registry_publish publishes and records a copyleft package once it is acknowledged", async () => {
    vi.mocked(resolveDevExtensionSourceRoot).mockReturnValueOnce(await writeLicenseSource("GPL-3.0-only"));
    const input = AGENT_BUILDER_TOOL_META.agent_registry_publish.inputSchema.parse({
      templateId: "tpl-lantern-courier", semver: "1.2.0", licenseAcknowledged: true,
    }) as Record<string, unknown>;

    const { out, sent, request } = await publishReal({}, input);

    expect(out.published).toBe(true);
    expect(out.notRecorded).toBeUndefined();
    expect(sent).toBe(1);
    expect(await licensesSent(request)).toEqual({ listed: "GPL-3.0-only", packed: "GPL-3.0-only" });
    const recorded = state.metadata.get(`instance_local_publish:${COURIER}@1.2.0`) as { integrity: string };
    expect(await judge(COURIER, "1.2.0", recorded.integrity)).toBe("listed");
  });

  async function writeLicenseSource(license: string) {
    const root = path.join(tmpRoot, "license-source");
    const dir = path.join(root, "lantern-ns", "lantern-courier-agent");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: COURIER, version: "0.9.0", license }));
    return root;
  }

  it("agent_registry_publish: a flow the deterministic review blocks is published but not recorded, and stays hidden", async () => {
    state.packedFlow = courierFlow({ note: "lantern" }, { preferredModel: "lantern-model" });

    const { out, asked, sent } = await publishReal({}, { license: "MIT" });

    expect(out.published).toBe(true);
    expect(out.notRecorded?.code).toBe("review_blocked");
    expect(out.notRecorded?.error).toContain("preferredProvider");
    expect([asked, sent]).toEqual([1, 1]);
    expect(state.metadata.size).toBe(0);
    expect(await judge(COURIER)).toBe("hidden");
  });

  it("agent_registry_publish: an agent with no license is refused, and nothing is published or recorded", async () => {
    const rows = JSON.stringify([...state.metadata]);

    const { out, sent } = await publishReal({});

    expect(out).toEqual({ code: "LICENSE_DETECTION_REJECTED", error: expect.stringContaining("The license is missing") });
    expect(sent).toBe(0);
    expect(JSON.stringify([...state.metadata])).toBe(rows);
    expect(updateAgentTemplateOrigin).not.toHaveBeenCalled();
    expect(markFirstPublishedIfCurrentScope).not.toHaveBeenCalled();
  });

  it.each(["BUSL-1.1", "Acme Commercial License", "MIT OR Apache-2.0"])("agent_registry_publish publishes and records the stated license %s", async (license) => {
    const input = AGENT_BUILDER_TOOL_META.agent_registry_publish.inputSchema.parse({ templateId: "tpl-lantern-courier", semver: "1.2.0", license }) as Record<string, unknown>;

    const { out, sent, request } = await publishReal({}, input);

    expect(out.published).toBe(true);
    expect(out.notRecorded).toBeUndefined();
    expect(sent).toBe(1);
    expect(await licensesSent(request)).toEqual({ listed: license, packed: license });
    const recorded = state.metadata.get(`instance_local_publish:${COURIER}@1.2.0`) as { integrity: string };
    expect(await judge(COURIER, "1.2.0", recorded.integrity)).toBe("listed");
  });

  it("agent_registry_publish: an agent with placeholders alone is published", async () => {
    const { out, asked, sent } = await publishReal({ taskSpec: "Send ${TOKEN} or <TOKEN>", description: "Send ${TOKEN}" }, { changelog: "Send <TOKEN>", license: "BUSL-1.1" });

    expect(out).toMatchObject({ published: true, packageName: COURIER });
    expect([asked, sent]).toEqual([1, 1]);
    expect(updateAgentTemplateOrigin).toHaveBeenCalledTimes(1);
    expect(markFirstPublishedIfCurrentScope).toHaveBeenCalledWith(COURIER);
    expect(state.metadata.size).toBe(1);
  });

  it("agent_registry_publish: a version that the registry holds already is asked for and not sent again", async () => {
    askRegistry.mockImplementationOnce((async () => ({ versions: { "1.2.0": {} } })) as never);

    const { out, asked, sent } = await publishReal({});

    expect(out).toMatchObject({ published: false, alreadyPublished: true, packageName: COURIER });
    expect([asked, sent]).toEqual([1, 0]);
  });

  it("agent_registry_publish: a failure of the registry is thrown on, not answered as a refusal", async () => {
    await expect(publishReal({}, { license: "MIT" }, 500)).rejects.toThrow("the registry is down");
    expect(updateAgentTemplateOrigin).not.toHaveBeenCalled();
  });
});

describe("cinatra#6400: which registry is on the marketplace's host", () => {
  it("the host decides, with its port; the scheme, the case and the path do not", () => {
    state.marketplaceUrl = "https://marketplace.lantern.test";
    expect(isMarketplaceRegistryHost("https://marketplace.lantern.test")).toBe(true);
    expect(isMarketplaceRegistryHost("http://marketplace.lantern.test")).toBe(true);
    expect(isMarketplaceRegistryHost("https://MARKETPLACE.lantern.test/npm/")).toBe(true);
    expect(isMarketplaceRegistryHost("https://marketplace.lantern.test:4873")).toBe(false);
    expect(isMarketplaceRegistryHost("http://marketplace.lantern.test:4873")).toBe(false);
    expect(isMarketplaceRegistryHost(REGISTRY)).toBe(false);
    expect(isMarketplaceRegistryHost("not a url")).toBe(false);
    expect(isMarketplaceRegistryHost(null)).toBe(false);
    state.marketplaceUrl = "http://registry.lantern.test:4873";
    expect(isMarketplaceRegistryHost(REGISTRY)).toBe(true);
    expect(isMarketplaceRegistryHost("https://registry.lantern.test")).toBe(false);
  });
});
