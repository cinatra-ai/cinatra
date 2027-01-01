// cinatra#6311: no MCP tool writes an `agent_templates` row without a package.
// The tools `agent_compile` and `agent_save` (a text turned into a template row
// with no package) and `agent_template_duplicate` (a copy of a row with no
// package) are removed.
//
// The list below is what the agents MCP registry registers, the merge of its
// tool maps. A new tool of these maps has to be added here, where the question
// is whether it writes an agent row.
//
// `agent_import` writes a row from the archive its caller hands in, and
// `agent_source_publish` from the package it has just published out of a source
// directory. Both are run with a write that has no package. The approval of a
// proposed agent publishes through the same publisher and is not run here. The
// package names are made up and occur nowhere in core.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installAgentFromPackage } from "../install-from-package";
import { createZipBuffer } from "../zip-helpers";

const PKG = "@quillbrook-labs/tally-sketch-agent";
const OTHER_PKG = "@quillbrook-labs/ledger-sketch-agent";

// A test can have a name standing in the staging directory before the import writes it.
const { staging } = vi.hoisted(() => ({ staging: { already: undefined as string | undefined } }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = (async (...args: Parameters<typeof actual.mkdir>) => {
    const made = await actual.mkdir(...args);
    const directory = String(args[0]);
    if (staging.already && directory.endsWith("cinatra")) {
      await actual.writeFile(`${directory}/../${staging.already}`, "");
    }
    return made;
  }) as typeof actual.mkdir;
  return { ...actual, default: { ...actual, mkdir }, mkdir };
});

vi.mock("server-only", () => ({}));
// The registry's other registrations (a run tool per published agent, the
// discovery surfaces) read the database; the tool maps are what is checked.
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: vi.fn(async () => {}) }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect() must not be reached with { redirect: false }");
  },
}));

const { createTemplate, updateTemplate, createVersion, readTemplateByName, compileStates, sources } = vi.hoisted(() => ({
  createTemplate: vi.fn(async (..._a: unknown[]) => {}),
  updateTemplate: vi.fn(async (..._a: unknown[]) => {}),
  createVersion: vi.fn(async (..._a: unknown[]) => {}),
  readTemplateByName: vi.fn(async (..._a: unknown[]) => null as { id: string } | null),
  compileStates: { packageName: undefined as string | undefined },
  sources: { root: "" },
}));

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplates: vi.fn(),
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplateByName(...a),
  updateAgentTemplate: async (...a: unknown[]) =>
    (await updateTemplate(...a)) ?? { id: (a as [string])[0] },
  createAgentTemplate: (...a: unknown[]) => createTemplate(...a),
  createAgentVersion: (...a: unknown[]) => createVersion(...a),
  updateAgentTemplateOrigin: vi.fn(async () => {}),
  setAgentTemplatePackageName: vi.fn(),
  readAgentRunMessages: vi.fn(),
  readRunCoOwners: vi.fn().mockResolvedValue([]),
  updateAgentRun: vi.fn(),
  createAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
  readAgentTemplatesByOrg: vi.fn(),
}));

vi.mock("../agent-template-identity", async () => {
  const { identityClaimMockFrom } = await import("./helpers/identity-claim-mock");
  return identityClaimMockFrom((n: string) => readTemplateByName(n) as never);
});

vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(),
  actorContextFromMcpRequest: vi.fn(),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...original,
    can: vi.fn(),
    logAuditEvent: vi.fn(),
  };
});

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
  isPlatformAdmin: vi.fn().mockReturnValue(false),
  requireAdminSession: vi.fn().mockResolvedValue({
    user: { id: "u-admin" },
    session: { activeOrganizationId: "org-1" },
  }),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

// The import road's collaborators outside the row write. No package here has an
// install record.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: async () => ({ registryUrl: "https://registry.test" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }),
  LicenseDetectionRejectedError: class extends Error {},
  LicenseAcknowledgementRequiredError: class extends Error {},
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  setExtensionInstaller: vi.fn(async () => ({ ok: true })),
  saveExtensionAccessPolicy: vi.fn(async () => ({ ok: true })),
  addExtensionCoOwner: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: (fn: () => unknown) => fn(),
}));
vi.mock("../publish-template", () => ({ publishAgentTemplateAndBindVersion: vi.fn() }));

// The real compiler returns a package name only from a readable sibling
// manifest; the stand-in reads the staged package.json the same way, unless a
// test has it state a name of its own.
async function stagedManifestName(oasSourcePath?: string): Promise<string | null> {
  if (!oasSourcePath) return null;
  const { readFile } = await import("node:fs/promises");
  const { dirname, join } = await import("node:path");
  try {
    const parsed = JSON.parse(await readFile(join(dirname(oasSourcePath), "..", "package.json"), "utf8")) as {
      name?: unknown;
    };
    return typeof parsed.name === "string" ? parsed.name : null;
  } catch {
    return null;
  }
}
vi.mock("../oas-compiler", () => ({
  isCompiledPublishRows: () => false,
  compileOasAgentJson: async (opts: { oasSourcePath?: string }) => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: compileStates.packageName ?? (await stagedManifestName(opts.oasSourcePath)),
      packageVersion: "0.2.0",
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
    },
  }),
}));

// Stub the other heavy deps that get pulled in via the handler module.
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn((items: unknown) => items) }));
vi.mock("../trigger-service", () => ({ resolveTriggerConfig: vi.fn(), updateTriggerConfig: vi.fn(), deleteTriggerConfig: vi.fn(), triggerAgentManually: vi.fn() }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
// The publisher of a source directory runs as it is.
vi.mock("../verdaccio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/client")>()),
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn(() => ({ frontmatter: {}, body: "" })) }));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(),
  resolveDevExtensionSourceRoot: () => sources.root,
}));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: () => null }));

const REMOVED = ["agent_compile", "agent_save", "agent_template_duplicate"] as const;

const TOOL_NAMES: readonly string[] = [
  "agent_creation_request_decide",
  "agent_creation_request_edit",
  "agent_creation_request_get",
  "agent_creation_request_list",
  "agent_creation_request_propose",
  "agent_creation_request_retry_publish",
  "agent_creation_review",
  "agent_delete",
  "agent_export",
  "agent_get",
  "agent_import",
  "agent_list",
  "agent_registry_list",
  "agent_registry_publish",
  "agent_run",
  "agent_run_get",
  "agent_run_hitl_prompts_exclude",
  "agent_run_hitl_prompts_list",
  "agent_run_list",
  "agent_run_messages_list",
  "agent_run_move_with_outputs",
  "agent_run_resume",
  "agent_run_stop",
  "agent_run_trigger_delete",
  "agent_run_trigger_get",
  "agent_run_trigger_list",
  "agent_run_trigger_set",
  "agent_run_update",
  "agent_runs_stop",
  "agent_source_compile",
  "agent_source_list",
  "agent_source_publish",
  "agent_source_read",
  "agent_source_review",
  "agent_source_validate",
  "agent_source_write",
  "agent_source_write_files",
  "agent_update",
  "agent_version_diff",
  "agent_version_get",
  "agent_version_list",
  "agent_version_rollback",
  "agents_list",
  "artifact_creation_request_edit",
  "artifact_creation_request_get",
  "artifact_creation_request_list",
  "artifact_creation_request_propose",
  "artifact_source_compile",
  "artifact_source_publish",
  "artifact_source_validate",
  "artifact_source_write",
  "skill_creation_request_edit",
  "skill_creation_request_get",
  "skill_creation_request_list",
  "skill_creation_request_propose",
  "skill_source_compile",
  "skill_source_publish",
  "skill_source_validate",
  "skill_source_write",
];

type ToolHandler = (req: unknown) => Promise<unknown>;

async function registeredNames(): Promise<string[]> {
  const { registerAgentBuilderPrimitives } = await import("../mcp/registry");
  const names: string[] = [];
  await registerAgentBuilderPrimitives({
    registerTool: (name: string) => {
      names.push(name);
    },
  } as never);
  return names.sort();
}

/** The handler maps the registry merges (mcp/registry.ts). */
async function handlerMaps(): Promise<Array<Record<string, ToolHandler>>> {
  const handlers = await import("../mcp/handlers");
  const proposals = await import("../mcp/extension-creation-request-handlers");
  return [
    handlers.createAgentsPrimitiveHandlers() as unknown as Record<string, ToolHandler>,
    handlers.createAgentBuilderPrimitiveHandlers(),
    proposals.createExtensionCreationRequestHandlers() as unknown as Record<string, ToolHandler>,
  ];
}

/** The tool metadata maps the registry merges (mcp/registry.ts). */
async function metadataMaps(): Promise<object[]> {
  const schemas = await import("../mcp/schemas");
  const proposals = await import("../mcp/extension-creation-request-handlers");
  return [schemas.AGENTS_TOOL_META, schemas.AGENT_BUILDER_TOOL_META, proposals.EXTENSION_CREATION_REQUEST_TOOL_META];
}

const OAS = JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Tally Sketch Agent" });
const manifest = (name: unknown) =>
  JSON.stringify({ name, version: "0.2.0", license: "Apache-2.0", cinatra: { type: "flow" } });
type Entry = [name: string, content: string];
const DEFINITION: Entry[] = [
  ["cinatra/oas.json", OAS],
  ["manifest.json", JSON.stringify({ version: 1 })],
];
const zip = (entries: Entry[]) =>
  createZipBuffer(entries.map(([name, content]) => ({ name, content }))).toString("base64");
/** A whole archive whose package.json carries `name` as it is (`undefined`
 *  leaves the field out), with `more` entries after it. */
const archive = (name: unknown, ...more: Entry[]) =>
  zip([...DEFINITION, ["package.json", manifest(name)], ...more]);

/** The archive with the external attributes of entry number `at` of its directory set. */
function withAttributes(zipBase64: string, at: number, attributes: number): string {
  const bytes = Buffer.from(zipBase64, "base64");
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = bytes.indexOf(signature);
  for (let i = 0; i < at; i++) offset = bytes.indexOf(signature, offset + 1);
  bytes.writeUInt32LE(attributes >>> 0, offset + 38);
  return bytes.toString("base64");
}
// The file type of an entry stands in the upper half of its attributes.
const withMode = (zipBase64: string, at: number, mode: number) => withAttributes(zipBase64, at, mode << 16);
const asLink = (zipBase64: string, at: number) => withMode(zipBase64, at, 0o120777);
// DEFINITION and package.json are entries 0 to 2, so the first further entry is 3.
const TWICE_UNDER_ONE_NAME = archive(PKG, ["skills/a.md", "one"], ["skills/a.md", "two"]);

const actor = {
  actorType: "user" as const,
  source: "mcp" as const,
  userId: "u-admin",
  orgId: "org-1",
  platformRole: "platform_admin",
};

async function run(tool: string, input: Record<string, unknown>): Promise<{ error?: string }> {
  const handler = Object.assign({}, ...(await handlerMaps()))[tool] as ToolHandler;
  return (await handler({ primitiveName: tool, input, actor, mode: "deterministic" })) as { error?: string };
}

const runImport = (zipBase64: string) => run("agent_import", { zipBase64 });

function expectNoRow() {
  expect(createTemplate).not.toHaveBeenCalled();
  expect(updateTemplate).not.toHaveBeenCalled();
  expect(createVersion).not.toHaveBeenCalled();
}

async function expectRefusal(zipBase64: string, message: RegExp) {
  expect((await runImport(zipBase64)).error ?? "").toMatch(message);
  expectNoRow();
}

async function expectRowUnder(zipBase64: string, packageName: string) {
  expect((await runImport(zipBase64)).error).toBeUndefined();
  expect(createTemplate).toHaveBeenCalledTimes(1);
  expect((createTemplate.mock.calls[0]![0] as { packageName?: unknown }).packageName).toBe(packageName);
}

beforeEach(() => {
  createTemplate.mockClear();
  updateTemplate.mockClear();
  createVersion.mockClear();
  readTemplateByName.mockReset();
  readTemplateByName.mockResolvedValue(null);
  compileStates.packageName = undefined;
});

describe("the tool list of the agents MCP registry (cinatra#6311)", () => {
  it("the agents MCP registry registers exactly the tools listed here", async () => {
    expect(await registeredNames()).toEqual(TOOL_NAMES);
  });

  it("no handler map and no tool metadata map carries a removed tool", async () => {
    const maps = await handlerMaps();
    expect(maps.flatMap((map) => Object.keys(map)).sort()).toEqual(await registeredNames());
    for (const map of [...maps, ...(await metadataMaps())]) {
      for (const name of REMOVED) expect(Object.keys(map), name).not.toContain(name);
    }
  });

  it("the chat prompt names none of the removed tools and still names the package-authoring tools", async () => {
    const { buildExtensionImplementationConfirmationPolicy } = await import("@/app/api/chat/extension-confirmation");
    const policy = buildExtensionImplementationConfirmationPolicy();
    for (const name of REMOVED) expect(policy).not.toContain(name);
    expect(policy).toContain("agent_source_write_files");
    expect(policy).toContain("agent_registry_publish");
  });
});

describe("agent_import writes no agent row without a package (cinatra#6311)", () => {
  it.each<[string, unknown]>([
    ["no name field", undefined],
    ["a number", 7],
    ["an empty name", ""],
    ["a blank name", "   "],
    ["an unscoped name", "tally-sketch-agent"],
    ["a scope with no slug", "@quillbrook-labs"],
    ["an empty slug", "@quillbrook-labs/"],
    ["an empty scope", "@/tally-sketch-agent"],
    ["a second slash", "@quillbrook-labs/tally/sketch"],
    ["upper case letters", "@Quillbrook-Labs/Tally-Sketch-Agent"],
    ["no at sign", "quillbrook-labs/tally-sketch-agent"],
    ["a blank after the slug", "@quillbrook-labs/tally-sketch-agent "],
  ])("refuses a package.json with %s and writes nothing", async (_form, name) => {
    await expectRefusal(archive(name), /no package name/);
  });

  it("refuses an archive with no package.json and writes nothing", async () => {
    await expectRefusal(zip(DEFINITION), /no package name/);
  });

  it("refuses a manifest without a name although the compile states one", async () => {
    compileStates.packageName = PKG;
    await expectRefusal(archive(undefined), /no package name/);
  });

  it("writes the row under the name of the archive's own package.json", async () => {
    compileStates.packageName = OTHER_PKG;
    await expectRowUnder(archive(PKG), PKG);
  });
});

describe("agent_source_publish writes no agent row without a package (cinatra#6311)", () => {
  it("refuses a source directory whose package.json has no name and writes nothing", async () => {
    sources.root = await mkdtemp(join(tmpdir(), "agent-sources-6311-"));
    const directory = join(sources.root, "cinatra-ai", "tally-sketch-agent");
    await mkdir(join(directory, "cinatra"), { recursive: true });
    await writeFile(join(directory, "cinatra", "oas.json"), OAS);
    await writeFile(join(directory, "package.json"), manifest(undefined));
    try {
      const result = await run("agent_source_publish", { packageSlug: "tally-sketch-agent" });
      expect(result.error ?? "").toMatch(/must have name and version/);
      expectNoRow();
      expect(installAgentFromPackage).not.toHaveBeenCalled();
    } finally {
      await rm(sources.root, { recursive: true, force: true });
    }
  });
});

describe("every file of an archive has one entry (cinatra#6311)", () => {
  it.each<[string, string]>([
    ["two entries named package.json", archive(undefined, ["package.json", manifest(PKG)])],
    ["a file and a link of one name", asLink(TWICE_UNDER_ONE_NAME, 4)],
    ["a link and a file of one name", asLink(TWICE_UNDER_ONE_NAME, 3)],
    ["package.json beside a folder of that name", archive(PKG, ["package.json/", ""])],
    ["the definition beside a folder of its name", archive(PKG, ["cinatra/oas.json/", ""])],
  ])("refuses %s and writes nothing", async (_form, zipBase64) => {
    await expectRefusal(zipBase64, /names a file the archive already carries/);
  });

  it.each<[string, string]>([
    ["a file under the name of the folder of the definition", archive(PKG, ["cinatra", "x"])],
    ["a file and a folder of one name", archive(PKG, ["skills", "x"], ["skills/a.md", "y"])],
    ["package.json with a folder entry below it", archive(PKG, ["package.json/child/", ""])],
    ["the definition with a folder entry below it", archive(PKG, ["cinatra/oas.json/child/", ""])],
    ["a root agent.json with a file below it", archive(PKG, ["agent.json", OAS], ["agent.json/extra.txt", "x"])],
  ])("refuses %s and writes nothing", async (_form, zipBase64) => {
    await expectRefusal(zipBase64, /stands below .* which is a file/);
  });

  it.each<[string, string]>([
    ["a nameless package.json beside ./package.json with a name", archive(undefined, ["./package.json", manifest(PKG)])],
    ["package.json beside ./package.json with another name", archive(PKG, ["./package.json", manifest(OTHER_PKG)])],
    ["package.json written as ./package.json", zip([["cinatra/oas.json", OAS], ["./package.json", manifest(PKG)]])],
    ["the definition written as ./cinatra/oas.json", zip([["./cinatra/oas.json", OAS], ["package.json", manifest(PKG)]])],
    ["the definition beside cinatra//oas.json", archive(PKG, ["cinatra//oas.json", OAS])],
    ["manifest.json written as .//manifest.json", zip([["cinatra/oas.json", OAS], [".//manifest.json", "{}"], ["package.json", manifest(PKG)]])],
    ["agent.json written as ./agent.json", zip([["cinatra/oas.json", OAS], ["./agent.json", OAS], ["package.json", manifest(PKG)]])],
  ])("refuses %s and writes nothing", async (_form, zipBase64) => {
    await expectRefusal(zipBase64, /must be written as/);
  });

  it("refuses another file beside a second way of writing it and writes nothing", async () => {
    await expectRefusal(archive(PKG, ["skills/a.md", "one"], ["./skills/a.md", "two"]), /names a file the archive already carries/);
  });

  it.each<[string, string, RegExp]>([
    ["the parent directory", "../package.json", /traverses out of the archive root/],
    ["a way up out of a directory", "a/../../package.json", /traverses out of the archive root/],
    ["a way back into the package", "a/../package.json", /traverses out of the archive root/],
    ["an absolute path", "/package.json", /is an absolute path/],
    ["a drive letter behind ./", "./C:/outside.txt", /is an absolute path/],
    ["no file", ".", /names no file/],
    ["a backslash", "skills\\a.md", /contains a backslash/],
    ["the parent directory as a folder", "../outside/", /traverses out of the archive root/],
    ["an absolute path as a folder", "/absolute/", /is an absolute path/],
  ])("refuses an entry that names %s and writes nothing", async (_form, entry, message) => {
    await expectRefusal(archive(PKG, [entry, ""]), message);
  });

  it.each<[string, string, RegExp]>([
    ["the parent directory", "../outside", /traverses out of the archive root/],
    ["an absolute path", "/absolute", /is an absolute path/],
  ])("refuses a link entry that names %s and writes nothing", async (_form, entry, message) => {
    await expectRefusal(asLink(archive(PKG, [entry, "x"]), 3), message);
  });

  it.each<[string, string]>([
    ["of a good name", asLink(archive(PKG, ["skills/link.md", "a.md"]), 3)],
    ["of the name of a folder", asLink(archive(PKG, ["skills/", ""], ["skills", "x"]), 4)],
    ["under the name of the folder of the definition", asLink(archive(PKG, ["cinatra", "x"]), 3)],
    ["that claims the root of the archive", asLink(archive(PKG, ["./", ""]), 3)],
  ])("refuses a link entry %s and writes nothing", async (_form, zipBase64) => {
    await expectRefusal(zipBase64, /is a symlink, which is not allowed/);
  });

  it.each<[string, string]>([
    ["a folder's mode on a name without a slash", withMode(archive(PKG), 2, 0o040755)],
    ["a folder's DOS attribute on a name without a slash", withAttributes(archive(PKG), 2, 0x10)],
    ["a file's mode on a folder name", withMode(archive(PKG, ["skills/", ""]), 3, 0o100644)],
    ["a folder entry that holds content", archive(PKG, ["skills/", "x"])],
    ["a device", withMode(archive(PKG, ["skills/a.md", "x"]), 3, 0o020644)],
  ])("refuses %s and writes nothing", async (_form, zipBase64) => {
    await expectRefusal(zipBase64, /is neither a file nor a folder/);
  });

  it.each<[string, string, Entry]>([
    ["a staged file", "README.md", ["README.md", "notes"]],
    ["a folder", "skills", ["skills/", ""]],
  ])("writes nothing over what stands there already: %s", async (_what, taken, entry) => {
    // The name is there already when the entry is staged, as where the file
    // system reads two names as one.
    staging.already = taken;
    try {
      await expectRefusal(archive(PKG, entry), /names a file the archive already carries/);
    } finally {
      staging.already = undefined;
    }
  });

  it("imports an archive that lists its folders, with the modes a Unix archive gives them", async () => {
    const listed = archive(PKG, ["cinatra/", ""], ["skills/", ""], ["skills/a.md", "notes"], ["./", ""], ["./README.md", "x"]);
    await expectRowUnder(withAttributes(withMode(listed, 3, 0o040755), 5, (0o100644 << 16) | 0x20), PKG);
  });
});
