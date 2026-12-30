import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#6332 — a proposal is built in a private temporary folder and
// published to the instance's local registry under the dist-tag `proposed`
// when it is filed or edited; nothing is installed, no template row is written
// and nothing lands in the source tree. The admin's approval installs exactly
// that version (same integrity) through the install pipeline and moves `latest`.
//
// Real here: the handlers under test, the publisher (`publishAgentPackageFromGitDir`:
// compile, secret scan, tarball, integrity, the registry write), the review
// rules, the license check, the update read of the registry
// (`getPublishedExtensionSummary`) and the trust check (`admitLocalRegistryPackage`,
// over an in-memory metadata table). The registry is served in this process and
// keeps packages the way the shipped registry does: a publish adds a version and
// merges the dist-tags it names, a version is never replaced, a package with no
// `latest` tag answers its highest version as `latest`.
// Stood in: the request store (an in-memory row), the creation review's answer,
// the install pipeline's entry (a spy) and the source tools the approval calls.

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  metadata: new Map<string, unknown>(),
  config: {} as Record<string, unknown>,
  seq: 0,
  registryUrl: "",
  token: "fixture-token" as string | null,
  sourceRoot: "",
  // cinatra#6400 — the address stored with the private destination's credential.
  storedDestinationUrl: null as string | null,
}));

const storeMock = vi.hoisted(() => {
  const hash = (v: unknown) => JSON.stringify(v);
  class InvalidStateTransitionError extends Error {}
  class StaleProposalError extends Error {}
  class AgentCreationRequestNotFoundError extends Error {}
  const read = (id: string) => {
    const r = state.rows.get(id);
    return r ? { ...r } : null;
  };
  return {
    computeSnapshotHash: hash,
    InvalidStateTransitionError,
    StaleProposalError,
    AgentCreationRequestNotFoundError,
    createAgentCreationRequest: vi.fn((input: Record<string, unknown>) => {
      const id = `req-${++state.seq}`;
      state.rows.set(id, {
        ...input, id, status: "proposed", snapshotHash: hash(input.proposalSnapshot),
        publishResult: null, notificationState: null,
      });
      return read(id);
    }),
    readAgentCreationRequestById: vi.fn((id: string) => read(id)),
    listAgentCreationRequests: vi.fn(() => []),
    editRejectedRequest: vi.fn((input: { id: string; newSnapshot: unknown; newReviewReport?: unknown; packageVersion?: string }) => {
      const r = state.rows.get(input.id)!;
      if (r.status !== "rejected") throw new InvalidStateTransitionError("not rejected");
      Object.assign(r, {
        status: "proposed", proposalSnapshot: input.newSnapshot, snapshotHash: hash(input.newSnapshot),
        reviewReport: input.newReviewReport, publishResult: null,
        ...(input.packageVersion ? { packageVersion: input.packageVersion } : {}),
      });
      return read(input.id);
    }),
    decideAgentCreationRequestCas: vi.fn((input: { id: string; decision: string; expectedSnapshotHash: string }) => {
      const r = state.rows.get(input.id)!;
      if (r.status !== "proposed") throw new InvalidStateTransitionError(`from ${String(r.status)}`);
      if (r.snapshotHash !== input.expectedSnapshotHash) throw new StaleProposalError("stale");
      r.status = input.decision === "approve" ? "approved" : "rejected";
      return read(input.id);
    }),
    markAgentCreationRequestPublished: vi.fn((input: { id: string; publishResult: unknown }) => {
      const r = state.rows.get(input.id)!;
      Object.assign(r, { status: "published", publishResult: input.publishResult });
      return read(input.id);
    }),
    markAgentCreationRequestNotificationSent: vi.fn(),
    recordAgentCreationRequestProposalPackage: vi.fn(
      (input: { id: string; snapshotHash: string; proposalPackage: unknown }) => {
        const r = state.rows.get(input.id);
        if (!r || r.snapshotHash !== input.snapshotHash || !["proposed", "approved"].includes(String(r.status))) return false;
        r.publishResult = input.proposalPackage;
        return true;
      },
    ),
  };
});
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);

vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit" })) }));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
  readConnectorConfigFromDatabase: vi.fn(() => state.config),
  readMetadataValueFromDatabase: vi.fn((k: string, d: unknown) => (state.metadata.has(k) ? state.metadata.get(k) : d)),
  // cinatra#6315 — the access an approval states is kept with the request.
  writeMetadataValueToDatabase: vi.fn((k: string, v: unknown) => {
    state.metadata.set(k, v);
  }),
  writeMetadataValueIfAbsentToDatabase: vi.fn((k: string, v: unknown) => {
    if (!state.metadata.has(k)) state.metadata.set(k, v);
  }),
  readRawMetadataStringFromDatabase: vi.fn((k: string) => (state.metadata.has(k) ? JSON.stringify(state.metadata.get(k)) : null)),
  compareAndSwapMetadataValueFromDatabase: vi.fn((k: string, v: unknown, expectedRaw: string) => {
    if (!state.metadata.has(k) || JSON.stringify(state.metadata.get(k)) !== expectedRaw) return false;
    state.metadata.set(k, v);
    return true;
  }),
  isAgentCreationPinActive: vi.fn(() => false),
}));
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@cinatra-ai/notifications/server", () => ({ createNotificationForRecipient: vi.fn(async () => []) }));

// The instance: its own local registry (served below) and its namespace.
const registryConfig = () => ({
  registryUrl: state.registryUrl,
  uiUrl: state.registryUrl,
  token: state.token,
  packageScope: "@fixture-ns",
});
vi.mock("@cinatra-ai/extensions/destination-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/destination-resolver")>()),
  resolvePublishDestination: vi.fn(async () => registryConfig()),
}));
// The REAL module (this package's tests alias the specifier to a stub): it
// registers the listings' version admission when it is imported (cinatra#6332).
// Its loaders answer the instance's config.
vi.mock("@/lib/verdaccio-config", async () => ({
  ...(await vi.importActual<typeof import("@/lib/verdaccio-config")>("../../../../src/lib/verdaccio-config")),
  loadVerdaccioConfigForServer: vi.fn(async () => registryConfig()),
  loadVerdaccioConfigForReads: vi.fn(async () => registryConfig()),
}));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));
const identityMock = vi.hoisted(() => ({
  readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "fixture-ns" })),
  markFirstPublishedIfCurrentScope: vi.fn(),
}));
vi.mock("@/lib/instance-identity-store", () => identityMock);
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: vi.fn(() => ({
    publicRegistryUrl: "https://marketplace.fixture.test",
    privateDestinationConfigured: false,
  })),
}));
vi.mock("@/lib/extension-destinations-store", () => ({
  readDestinationCredential: vi.fn(async (id: string) =>
    id === "dest-lantern" && state.storedDestinationUrl ? { id, registryUrl: state.storedDestinationUrl } : null,
  ),
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => state.sourceRoot,
}));

const reviewMock = vi.hoisted(() => ({
  handleAgentCreationReview: vi.fn(async () => ({ blockers: [] as unknown[], warnings: [], suggestions: [], findings: [] })),
}));
vi.mock("../agent-creation-review", () => reviewMock);

const templateStore = vi.hoisted(() => ({
  readAgentTemplates: vi.fn(async () => ({ items: [], total: 0 })),
  readAgentTemplateByPackageName: vi.fn(async () => null),
  updateAgentTemplate: vi.fn(async () => undefined),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
  createAgentTemplate: vi.fn(async () => undefined),
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  ...templateStore,
}));
const templateSync = vi.hoisted(() => ({ syncCompiledTemplateToDb: vi.fn(async () => undefined), installAgentFromPackage: vi.fn() }));
vi.mock("../install-from-package", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../install-from-package")>()),
  ...templateSync,
}));
vi.mock("../agent-template-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-template-identity")>()),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));

const pipelineMock = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn(async () => ({})) }));
vi.mock("@/lib/extension-install-batch", () => pipelineMock);
const installedRows = vi.hoisted(() => ({ readInstalledExtensionsByPackageName: vi.fn(async () => [] as Array<{ status: string }>) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => installedRows);
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));

// The source tools the APPROVAL calls to write the approved source.
const sourceTools = vi.hoisted(() => ({
  agent_source_write: vi.fn(async () => ({ written: true })),
  agent_source_write_files: vi.fn(async () => ({ written: true })),
}));
vi.mock("../mcp/handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => sourceTools,
  createAgentsPrimitiveHandlers: () => ({}),
}));
// For the one case that takes the real registration: without the tools of the published agents and the resources.
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => undefined }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => undefined }));

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestDecide,
  handleAgentCreationRequestEdit,
  proposalBuildLimits,
} from "../mcp/agent-creation-request-handlers";
import { admitLocalRegistryPackage, instanceLocalRegistry } from "@/lib/extension-trust-config";
import { loadDeploymentRegistryConfig } from "@/lib/deployment-registry-config";
import { loadVerdaccioConfigForServer } from "@/lib/verdaccio-config";
import {
  getPublishedExtensionSummary,
  listAgentPackages,
  listExtensionPackages,
  resolveMaxSatisfyingVersion,
} from "@cinatra-ai/registries";
import { InMemoryExtensionUpdateReadModelStore } from "@cinatra-ai/registries/src/update-read-model";
import { createNotificationForRecipient } from "@cinatra-ai/notifications/server";

// ---------------------------------------------------------------------------
// The local registry, served in this process.
// ---------------------------------------------------------------------------
type Packument = { name: string; versions: Record<string, Record<string, unknown>>; "dist-tags": Record<string, string> };
const registry = {
  server: null as Server | null,
  packages: new Map<string, Packument>(),
  tarballs: new Map<string, string>(),
  hangPublishOf: new Set<string>(),
  failPublishOf: new Set<string>(),
  puts: [] as string[],
};

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function answer(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function highest(versions: string[]): string | undefined {
  const parts = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10));
  return [...versions].sort((a, b) => {
    const [x, y] = [parts(a), parts(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  }).at(-1);
}

async function serve(req: IncomingMessage, res: ServerResponse) {
  const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://registry").pathname.slice(1));
  const tag = /^-\/package\/(.+)\/dist-tags\/([^/]+)$/.exec(pathname);
  if (tag && req.method === "PUT") {
    const pkg = registry.packages.get(tag[1]);
    if (!pkg) return answer(res, 404, { error: "no such package" });
    pkg["dist-tags"][tag[2]] = JSON.parse(await bodyOf(req)) as string;
    return answer(res, 201, { ok: true });
  }
  if (req.method === "PUT") {
    const body = JSON.parse(await bodyOf(req)) as Packument & { _attachments?: Record<string, { data: string }> };
    registry.puts.push(pathname);
    if (registry.hangPublishOf.has(pathname)) return; // never answers
    if (registry.failPublishOf.has(pathname)) return answer(res, 503, { error: "registry is busy" });
    const pkg = registry.packages.get(pathname) ?? { name: pathname, versions: {}, "dist-tags": {} };
    for (const [version, manifest] of Object.entries(body.versions)) {
      if (pkg.versions[version]) return answer(res, 409, { error: "this version is already present" });
      pkg.versions[version] = manifest;
    }
    Object.assign(pkg["dist-tags"], body["dist-tags"]);
    for (const [file, attachment] of Object.entries(body._attachments ?? {})) registry.tarballs.set(file, attachment.data);
    registry.packages.set(pathname, pkg);
    return answer(res, 201, { ok: true });
  }
  if (pathname === "-/all") {
    return answer(res, 200, Object.fromEntries([...registry.packages.keys()].map((name) => [name, { name }])));
  }
  if (pathname.endsWith(".tgz")) {
    const data = registry.tarballs.get(pathname.split("/-/").at(-1)!);
    if (!data) return answer(res, 404, { error: "no such tarball" });
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return res.end(Buffer.from(data, "base64"));
  }
  const pkg = registry.packages.get(pathname);
  if (!pkg) return answer(res, 404, { error: "no such package available" });
  const distTags = { ...pkg["dist-tags"] };
  if (!distTags.latest) distTags.latest = highest(Object.keys(pkg.versions))!;
  return answer(res, 200, { ...pkg, "dist-tags": distTags });
}

beforeAll(async () => {
  // Keep other test files' proposal folders out of our before and after listings.
  const previousTmpdir = process.env.TMPDIR;
  const privateTmpdir = await mkdtemp(path.join(tmpdir(), "cinatra-6332-"));
  process.env.TMPDIR = privateTmpdir;
  return async () => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    await rm(privateTmpdir, { recursive: true, force: true });
  };
});

beforeAll(async () => {
  registry.server = createServer((req, res) => void serve(req, res));
  await new Promise<void>((resolve) => registry.server!.listen(0, "127.0.0.1", resolve));
  state.registryUrl = `http://127.0.0.1:${(registry.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  registry.server?.closeAllConnections();
  registry.server?.close();
});

// ---------------------------------------------------------------------------

type Answer = {
  structuredContent?: { request?: Record<string, unknown>; buildError?: { code: string; error: string } };
  error?: string;
  code?: string;
  isError?: boolean;
};

function call(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

/** An agent that only starts and ends: enough for the real compiler. */
function lanternFlow(name: string): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: name,
    name,
    description: name,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e0", from_node: { $component_ref: "start" }, to_node: { $component_ref: "end" } },
    ],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [], metadata: { cinatra: { required: [] } } },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    },
  };
}

async function filesUnder(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String);
}
async function proposalFolders(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((n) => n.startsWith("cinatra-proposal-"));
}

describe("agent creation: built in a private folder, published under `proposed`, the approval installs that version (cinatra#6332)", () => {
  let author: Record<string, unknown>;
  let admin: Record<string, unknown>;
  let proposal: (slug: string, version: string) => Record<string, unknown>;
  let packument: (name: string) => Packument | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.rows.clear();
    state.metadata.clear();
    state.config = { allowSelfApproval: false };
    // The limits' holds live in this process; a refused filing's run is kept in the metadata store.
    globalThis.__cinatraAgentCreationInFlight?.clear();
    state.token = "fixture-token";
    registry.packages.clear();
    registry.tarballs.clear();
    registry.hangPublishOf.clear();
    registry.failPublishOf.clear();
    registry.puts = [];
    if (state.sourceRoot) await rm(state.sourceRoot, { recursive: true, force: true });
    state.sourceRoot = await mkdtemp(path.join(tmpdir(), "lantern-source-tree-"));
    reviewMock.handleAgentCreationReview.mockResolvedValue({ blockers: [], warnings: [], suggestions: [], findings: [] });
    author = { actorType: "human", source: "ui", userId: "user-quill", organizationId: "org-lantern" };
    admin = { actorType: "human", source: "ui", userId: "user-warden", organizationId: "org-lantern", platformRole: "platform_admin" };
    proposal = (slug, version) => ({
      packageSlug: slug,
      packageName: `@quill/${slug}`,
      packageVersion: version,
      oas: lanternFlow(slug),
      packageJson: { name: `@quill/${slug}`, version, license: "MIT", description: slug },
    });
    packument = (name) => registry.packages.get(name);
  });

  const propose = (input: Record<string, unknown>, actor: Record<string, unknown>) =>
    handleAgentCreationRequestPropose(call("agent_creation_request_propose", input, actor)) as Promise<Answer>;
  const decide = (row: Record<string, unknown>, decision: "approve" | "reject", actor: Record<string, unknown>) =>
    handleAgentCreationRequestDecide(call("agent_creation_request_decide", {
      id: row.id, decision, expectedSnapshotHash: row.snapshotHash,
      ...(decision === "approve" ? { accessTarget: { level: "organization", id: "org-lantern" } } : { reason: "needs work" }),
    }, actor)) as Promise<Answer>;
  const rowOf = (out: Answer) => state.rows.get(out.structuredContent!.request!.id as string)!;

  it("a filed proposal is published under `proposed`; nothing is installed, no template row is written, nothing lands in the source tree", async () => {
    const foldersBefore = await proposalFolders();

    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(out.structuredContent?.buildError).toBeUndefined();
    const published = packument("@fixture-ns/lantern-notes-agent");
    expect(Object.keys(published?.versions ?? {})).toEqual(["0.1.0"]);
    expect(published?.["dist-tags"]).toEqual({ proposed: "0.1.0" });
    const row = rowOf(out);
    expect(row.status).toBe("proposed");
    expect(row.publishResult).toMatchObject({
      packageName: "@fixture-ns/lantern-notes-agent",
      packageVersion: "0.1.0",
      integrity: (published!.versions["0.1.0"].dist as { integrity: string }).integrity,
      snapshotHash: row.snapshotHash,
    });
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(templateSync.syncCompiledTemplateToDb).not.toHaveBeenCalled();
    expect(templateSync.installAgentFromPackage).not.toHaveBeenCalled();
    expect(templateStore.updateAgentTemplate).not.toHaveBeenCalled();
    expect(templateStore.createAgentTemplate).not.toHaveBeenCalled();
    expect(sourceTools.agent_source_write).not.toHaveBeenCalled();
    expect(sourceTools.agent_source_write_files).not.toHaveBeenCalled();
    expect(await filesUnder(state.sourceRoot)).toEqual([]);
    expect(await proposalFolders()).toEqual(foldersBefore);
    expect(identityMock.markFirstPublishedIfCurrentScope).not.toHaveBeenCalled();
  });

  it("the trust check refuses the unapproved version; the approval installs exactly that version and the check admits its bytes", async () => {
    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    const integrity = (packument("@fixture-ns/lantern-notes-agent")!.versions["0.1.0"].dist as { integrity: string }).integrity;
    const admit = () =>
      admitLocalRegistryPackage({
        registryUrl: state.registryUrl,
        packageName: "@fixture-ns/lantern-notes-agent",
        version: "0.1.0",
        resolveIntegrity: async () => integrity,
      });

    expect(await admit()).toHaveProperty("refusal");

    const decided = await decide(rowOf(out), "approve", admin);

    expect(decided.error).toBeUndefined();
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "@fixture-ns/lantern-notes-agent", version: "0.1.0", allowedRootKinds: ["agent"] }),
    );
    expect(await admit()).toEqual({ checkedIntegrity: integrity });
    expect(registry.puts).toEqual(["@fixture-ns/lantern-notes-agent"]);
    // The approval writes the source under the approving administrator, as before.
    expect(sourceTools.agent_source_write).toHaveBeenCalledWith(expect.objectContaining({ actor: admin }));
  });

  it("`latest` does not move for a proposal; the approval moves it, and the update read follows", async () => {
    const approved = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    await decide(rowOf(approved), "approve", admin);
    const updateRead = async () =>
      (await getPublishedExtensionSummary({ packageName: "@fixture-ns/lantern-notes-agent" }, registryConfig())).resolvedVersion;

    const out = await propose(proposal("lantern-notes-agent", "0.2.0"), author);

    expect(packument("@fixture-ns/lantern-notes-agent")?.["dist-tags"]).toEqual({ latest: "0.1.0", proposed: "0.2.0" });
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(await updateRead()).toBe("0.1.0");

    await decide(rowOf(out), "approve", admin);

    expect(packument("@fixture-ns/lantern-notes-agent")?.["dist-tags"].latest).toBe("0.2.0");
    expect(await updateRead()).toBe("0.2.0");
  });

  it("a rejected proposal's version stays refused by the trust check", async () => {
    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    await decide(rowOf(out), "reject", admin);
    const integrity = (packument("@fixture-ns/lantern-notes-agent")!.versions["0.1.0"].dist as { integrity: string }).integrity;

    const admitted = await admitLocalRegistryPackage({
      registryUrl: state.registryUrl,
      packageName: "@fixture-ns/lantern-notes-agent",
      version: "0.1.0",
      resolveIntegrity: async () => integrity,
    });

    expect(admitted).toHaveProperty("refusal");
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  // cinatra#6341 — a blocker of the fixed rule check stops the filing itself.
  const ruleBlocker = {
    source: "rule-check", severity: "blocker", code: "OAS-RUNTIME-003", message: "a step reads an input nobody gives",
  };
  const reviewWith = (report: { blockers?: unknown[]; warnings?: unknown[] }) =>
    reviewMock.handleAgentCreationReview.mockResolvedValue({ blockers: [], warnings: [], suggestions: [], findings: [], ...report } as never);
  // The refused filings' review runs of one author, as the metadata store keeps them.
  const blockedRunsOf = (actor: Record<string, unknown>) =>
    (state.metadata.get(
      `agent_creation_blocked_review_runs:${JSON.stringify([actor.organizationId, actor.userId])}`,
    ) ?? []) as string[];
  const heldCalls = () => globalThis.__cinatraAgentCreationInFlight?.size ?? 0;

  it("a proposal whose creation review found a blocker of its fixed rule check is not filed: no row, no notification, nothing published", async () => {
    reviewWith({ blockers: [ruleBlocker] });

    for (const actor of [author, admin]) {
      const out = (await propose(proposal("lantern-notes-agent", "0.1.0"), actor)) as Answer & { blockers?: unknown[] };

      expect(out.code).toBe("review_blocked");
      expect(out.error).toContain("a step reads an input nobody gives");
      expect(out.blockers).toEqual([ruleBlocker]);
      expect(out.structuredContent).toBeUndefined();
    }
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(state.rows.size).toBe(0);
    expect(createNotificationForRecipient).not.toHaveBeenCalled();
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(registry.puts).toEqual([]);
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    // Each refused review run is kept in the shared metadata store, none only in this process.
    expect(blockedRunsOf(author)).toHaveLength(1);
    expect(blockedRunsOf(admin)).toHaveLength(1);
    expect(heldCalls()).toBe(0);
  });

  it("a refused filing's review run still counts after a restart: the review limit then refuses the next proposal", async () => {
    state.config = { allowSelfApproval: false, maxReviewsPerAuthorPerWindow: 1 };
    reviewWith({ blockers: [ruleBlocker] });

    const blocked = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    expect(blocked.code).toBe("review_blocked");

    // A fresh process: no hold of this process is left.
    globalThis.__cinatraAgentCreationInFlight = undefined;
    reviewWith({});
    const next = (await propose(proposal("lantern-notes-agent", "0.1.0"), author)) as Answer & { limit?: string };

    expect(next.code).toBe("agent_creation_limit_reached");
    expect(next.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(registry.puts).toEqual([]);
  });

  it("a proposal with warnings and review-agent advice only is filed and published", async () => {
    reviewWith({
      warnings: [{ source: "rule-check", severity: "warning", code: "step_description_missing", message: "a step has no description" }],
      blockers: [{ source: "agent-security-reviewer", severity: "blocker", code: "SEC-ADVICE", message: "consider a narrower tool list" }],
    });

    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(out.code).toBeUndefined();
    expect(out.structuredContent?.buildError).toBeUndefined();
    expect(rowOf(out).status).toBe("proposed");
    expect(registry.puts).toEqual(["@fixture-ns/lantern-notes-agent"]);
  });

  it("an edit whose review finds a blocker is not filed; the edit that removes it is filed and published", async () => {
    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    const id = out.structuredContent!.request!.id as string;
    await decide(state.rows.get(id)!, "reject", admin);
    const edit = (version: string) =>
      handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
        id, packageVersion: version, oas: lanternFlow("lantern-notes-agent-v2"),
      }, author)) as Promise<Answer>;
    vi.mocked(createNotificationForRecipient).mockClear();
    reviewWith({ blockers: [ruleBlocker] });

    const blocked = await edit("0.2.0");

    expect(blocked.code).toBe("review_blocked");
    expect(blocked.error).toContain("a step reads an input nobody gives");
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
    expect(state.rows.get(id)!.status).toBe("rejected");
    expect(Object.keys(packument("@fixture-ns/lantern-notes-agent")!.versions)).toEqual(["0.1.0"]);
    expect(createNotificationForRecipient).not.toHaveBeenCalled();
    expect(blockedRunsOf(author)).toHaveLength(1);
    expect(heldCalls()).toBe(0);

    reviewWith({});
    const edited = await edit("0.2.0");

    expect(edited.code).toBeUndefined();
    expect(edited.structuredContent?.buildError).toBeUndefined();
    expect(state.rows.get(id)!.status).toBe("proposed");
    expect(Object.keys(packument("@fixture-ns/lantern-notes-agent")!.versions)).toEqual(["0.1.0", "0.2.0"]);
  });

  it("an edit publishes a new version and runs the review again; the old version is not reused", async () => {
    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    const id = out.structuredContent!.request!.id as string;
    await decide(state.rows.get(id)!, "reject", admin);
    reviewMock.handleAgentCreationReview.mockClear();

    const sameVersion = (await handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
      id, oas: lanternFlow("lantern-notes-agent-v2"),
    }, author))) as Answer;
    expect(sameVersion.structuredContent?.buildError?.code).toBe("proposal_version_taken");
    expect(state.rows.get(id)!.publishResult).toBeNull();

    await decide(state.rows.get(id)!, "reject", admin);
    const edited = (await handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
      id, packageVersion: "0.2.0", oas: lanternFlow("lantern-notes-agent-v2"),
    }, author))) as Answer;

    expect(edited.structuredContent?.buildError).toBeUndefined();
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(2);
    const row = state.rows.get(id)!;
    expect(row.packageVersion).toBe("0.2.0");
    expect(row.publishResult).toMatchObject({
      packageVersion: "0.2.0",
      integrity: (packument("@fixture-ns/lantern-notes-agent")!.versions["0.2.0"].dist as { integrity: string }).integrity,
    });
  });

  it("a build error is reported when the proposal is filed, and its approval is refused before anything is decided", async () => {
    const broken = proposal("lantern-notes-agent", "0.1.0");
    broken.oas = { agentspec_version: "26.1.0", component_type: "Flow", name: "lantern-notes-agent" };

    const out = await propose(broken, author);

    expect(out.structuredContent?.buildError?.code).toBe("proposal_build_failed");
    const row = rowOf(out);
    expect(row.publishResult).toBeNull();
    expect(registry.puts).toEqual([]);
    const decided = await decide(row, "approve", admin);
    expect(decided.code).toBe("proposal_build_failed");
    expect(state.rows.get(row.id as string)!.status).toBe("proposed");
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("a model step whose need cannot be read is a build error that names its place (cinatra#7022)", async () => {
    const input = proposal("lantern-notes-agent", "0.1.0");
    const flow = input.oas as { nodes: unknown[]; control_flow_connections: unknown[]; $referenced_components: Record<string, unknown> };
    flow.nodes.push({ $component_ref: "ask" });
    flow.control_flow_connections = [["start", "ask"], ["ask", "end"]].map(([from, to]) => (
      { component_type: "ControlFlowEdge", name: `${from}-${to}`, from_node: { $component_ref: from }, to_node: { $component_ref: to } }
    ));
    flow.$referenced_components.ask = {
      component_type: "ApiNode", id: "ask", name: "ask", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", inputs: [], outputs: [],
      data: { agent_id: "lantern", cinatra_llm: { capabilityRequired: "media-input" } },
    };

    const out = await propose(input, author);

    expect(out.structuredContent?.buildError).toMatchObject({
      code: "proposal_build_failed",
      error: expect.stringContaining("$.$referenced_components.ask.data.cinatra_llm.capabilityRequired"),
    });
    expect(registry.puts).toEqual([]);
  });

  it("a proposal may name every type of license, except one that needs an acknowledgement and an unclear one (cinatra#6986)", async () => {
    const answers: Record<string, unknown> = {};
    for (const [index, license] of ["MIT OR Apache-2.0", "BUSL-1.1", "UNLICENSED", "SEE LICENSE IN EULA.txt", "Freeware", "GPL-3.0", "MIT AND GPL-3", "MIT OR UNLICENSED", undefined].entries()) {
      const input = proposal(`lantern-terms-${index}-agent`, "0.1.0") as { packageJson: Record<string, unknown> };
      if (license === undefined) delete input.packageJson.license;
      else input.packageJson.license = license;
      const out = await propose(input, author);
      answers[license ?? "none"] = (out.structuredContent?.buildError as { error?: string } | undefined)?.error ?? "published";
    }
    expect(answers).toEqual({
      "MIT OR Apache-2.0": "published",
      "BUSL-1.1": "published",
      // A proposal holds no other file, so the refusal says what to write instead.
      UNLICENSED: expect.stringMatching(/cannot carry a license file.*"Acme Commercial License"/),
      "SEE LICENSE IN EULA.txt": expect.stringMatching(/cannot carry a license file.*"Acme Commercial License"/),
      "GPL-3.0": expect.stringContaining("needs no copyleft acknowledgement"),
      "MIT AND GPL-3": expect.stringContaining("needs no copyleft acknowledgement"),
      none: expect.stringMatching(/^package\.json names no license\. .*"Acme Commercial License"/),
      Freeware: "published",
      "MIT OR UNLICENSED": expect.stringContaining("is unclear"),
    });
  });

  it("a registry that refuses the write leaves no record on the row; the member is not shown the registry's answer", async () => {
    registry.failPublishOf.add("@fixture-ns/lantern-notes-agent");

    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(out.structuredContent?.buildError).toEqual({ code: "proposal_publish_failed", error: "The registry did not take the package." });
    expect(rowOf(out).publishResult).toBeNull();
  });

  it("a proposal and an edit whose package the registry did not take are answered as failed, a published one is not (cinatra#6324)", async () => {
    const editTo = async (id: string, packageVersion: string) =>
      (await handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
        id, packageVersion, oas: lanternFlow("lantern-notes-agent-v2"),
      }, author))) as Answer;
    registry.failPublishOf.add("@fixture-ns/lantern-notes-agent");

    const proposed = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(proposed.structuredContent?.buildError?.code).toBe("proposal_publish_failed");
    expect(proposed.isError).toBe(true);
    const id = rowOf(proposed).id as string;
    await decide(state.rows.get(id)!, "reject", admin);
    const refused = await editTo(id, "0.2.0");
    expect(refused.structuredContent?.buildError?.code).toBe("proposal_publish_failed");
    expect(refused.isError).toBe(true);

    registry.failPublishOf.clear();
    await decide(state.rows.get(id)!, "reject", admin);
    const published = await editTo(id, "0.3.0");
    expect(published.structuredContent?.buildError).toBeUndefined();
    expect(published.isError).toBeUndefined();
  });

  it("the stored summary of a filed proposal is made from the structured answer (cinatra#6324)", async () => {
    const { buildResultSummary } = await import("@/lib/connector-instance-pending-call-executor");
    const input = proposal("lantern-notes-agent", "0.1.0") as { packageJson: Record<string, unknown> };
    input.packageJson.apiKey = "made-up-key-value";

    const { resultPreview } = buildResultSummary(await propose(input, author));

    expect(resultPreview).toContain('"apiKey": "[redacted]"');
    expect(resultPreview).not.toContain("made-up-key-value");
  });

  // The road of a confirmed chat call, with the real registration, handler, primitive call and executor. Stood in: the
  // boundary (it releases the confirmed call), the person's role and the pending row.
  it("a confirmed proposal that could not be published is saved and recorded as a failure the tool reported (cinatra#6324)", async () => {
    registry.failPublishOf.add("@fixture-ns/lantern-notes-agent");
    let propose: ((...args: unknown[]) => unknown) | undefined;
    const owner = { kind: "host" as const, packageName: "@cinatra-ai/host", version: "1.0.0", name: "agent_creation_request_propose" };
    const planned = {
      name: owner.name, registeredName: owner.name, order: 0, declaredClass: undefined, declarationMalformed: false,
      declaredOutward: { subject: null }, outwardStatement: "acts-outward", ownerPackage: owner.packageName,
      resolvedVersion: owner.version, capabilityKey: null, dispatchTarget: owner, identityFailure: null, reserved: false,
    };
    Object.assign(sourceTools, { agent_creation_request_propose: handleAgentCreationRequestPropose });
    vi.doMock("@/lib/mcp-server", () => ({
      buildHostSelfPrimitiveHandlers: async () => new Map([[owner.name, { handler: propose, planned, inputSchema: {} }]]),
    }));
    vi.doMock("@/lib/authz/mcp-boundary", () => ({
      enforceMcpBoundary: async () => ({ allowed: true, releasedPendingCallId: "cipc_lantern" }),
      refuseOvertakenRelease: async () => ({ allowed: false, reason: "tool_changed" }),
    }));
    vi.doMock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));
    const { registerAgentBuilderPrimitives } = await import("../mcp/registry");
    await registerAgentBuilderPrimitives({
      registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => unknown) => {
        if (name === owner.name) propose = callback;
      },
    } as never);
    const { callHostPrimitive, readCallerBoundToolPlan } = await import("@/lib/extension-self-mcp");
    const { computeOutwardTargetFingerprint, computeOutwardToolFingerprint, registrationMarkOf } =
      await import("@/lib/connector-instance-pending-call-store");
    const { decidePendingCall } = await import("@/lib/connector-instance-pending-call-executor");
    const pending = {
      id: "cipc_lantern", callKind: "tool", connectorKey: owner.packageName, instanceId: `tool:${owner.version}`,
      serverId: "tool:host", toolName: owner.name, args: proposal("lantern-notes-agent", "0.1.0"), argsPreview: "{…}",
      toolFingerprint: computeOutwardToolFingerprint({ name: owner.name, declaredOutward: planned.declaredOutward }),
      targetFingerprint: computeOutwardTargetFingerprint(owner), registrationMark: registrationMarkOf(owner),
      surface: "session", userId: "user-quill", orgId: "org-lantern", context: null, status: "pending",
    } as never;
    const outcomes: unknown[] = [];

    const decided = await decidePendingCall(
      {
        pendingCallId: "cipc_lantern", action: "confirm", token: "t",
        session: { userId: "user-quill", orgId: "org-lantern", sessionId: "s1" },
        actor: { principalType: "HumanUser", principalId: "user-quill", platformRole: "member" } as never,
      },
      {
        verifyToken: (() => ({ pendingCallId: "cipc_lantern", userId: "user-quill", orgId: "org-lantern",
          sessionId: "s1", act: "confirm", jti: "j" })) as never,
        readPendingCall: async () => pending,
        consumePendingCall: async () => pending,
        recordOutcome: async (_id, end) => {
          outcomes.push(end);
          return { record: { ...(pending as object), ...end } as never, lateUpgrade: false };
        },
        audit: async () => {},
        hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan },
      },
    );

    expect([...state.rows.values()].map((row) => row.status)).toEqual(["proposed"]);
    expect(decided).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_reported_failure" });
    expect(outcomes).toEqual([{ status: "failed", failureCode: "tool_reported_failure" }]);
  });

  it("a member's build refusal names no operator setting", async () => {
    state.token = null;

    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(out.structuredContent?.buildError?.code).toBe("publish_credential_missing");
    expect(out.structuredContent?.buildError?.error).not.toMatch(/CINATRA_|TOKEN|token/);
  });

  it("refuses a name of another kind and a version that differs from package.json", async () => {
    const connectorShaped = await propose(proposal("lantern-connector", "0.1.0"), author);
    expect(connectorShaped.structuredContent?.buildError?.code).toBe("proposal_slug_refused");

    const workflowShaped = await propose(proposal("lantern-workflow", "0.1.0"), author);
    expect(workflowShaped.structuredContent?.buildError?.code).toBe("proposal_slug_refused");

    const mismatch = await propose({ ...proposal("lantern-notes-agent", "0.1.0"), packageVersion: "0.3.0" }, author);
    expect(mismatch.code).toBe("proposal_version_invalid");
    expect(registry.puts).toEqual([]);
  });

  it("an unapproved and a rejected proposal are not listed, swept or resolved; an approved one is", async () => {
    await propose(proposal("pending-notes-agent", "0.1.0"), author);
    const rejected = await propose(proposal("rejected-notes-agent", "0.1.0"), author);
    await decide(rowOf(rejected), "reject", admin);
    const approved = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    await decide(rowOf(approved), "approve", admin);
    expect([...registry.packages.keys()].sort()).toEqual([
      "@fixture-ns/lantern-notes-agent", "@fixture-ns/pending-notes-agent", "@fixture-ns/rejected-notes-agent",
    ]);

    // The registry list tool and the administration page (listAgentPackages).
    const agents = await listAgentPackages({ limit: 100, viewerScope: "@fixture-ns" }, registryConfig());
    expect(agents.map((a) => a.packageName)).toEqual(["@fixture-ns/lantern-notes-agent"]);
    // The administration page's catalog and the Extensions page (listExtensionPackages).
    const extensions = await listExtensionPackages({ limit: 500 }, registryConfig());
    expect(extensions.map((e) => [e.packageName, e.packageVersion])).toEqual([["@fixture-ns/lantern-notes-agent", "0.1.0"]]);
    // The hourly run that stores the newest version of each package.
    const { buildMarketplaceSyncDeps } = await import("@/lib/marketplace-sync-deps");
    const newest = await buildMarketplaceSyncDeps({ updateReadModelStore: new InMemoryExtensionUpdateReadModelStore() });
    expect((await newest!.newestVersions()).map((e) => [e.packageName, e.latestVersion])).toEqual([["@fixture-ns/lantern-notes-agent", "0.1.0"]]);
    // An install by name or by range.
    expect(await resolveMaxSatisfyingVersion({ packageName: "@fixture-ns/pending-notes-agent", range: "*" }, registryConfig())).toBeNull();
    expect(await resolveMaxSatisfyingVersion({ packageName: "@fixture-ns/rejected-notes-agent", range: "*" }, registryConfig())).toBeNull();
    expect(await resolveMaxSatisfyingVersion({ packageName: "@fixture-ns/lantern-notes-agent", range: "*" }, registryConfig())).toBe("0.1.0");
  });

  it("a package with a newer proposed version lists, resolves and stores its approved version only", async () => {
    const first = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
    await decide(rowOf(first), "approve", admin);
    await propose(proposal("lantern-notes-agent", "0.2.0"), { ...author, userId: "user-ember" });
    expect(Object.keys(packument("@fixture-ns/lantern-notes-agent")?.versions ?? {})).toEqual(["0.1.0", "0.2.0"]);

    const listed = await listExtensionPackages({ limit: 500 }, registryConfig());
    expect(listed.map((e) => e.packageVersion)).toEqual(["0.1.0"]);
    const agents = await listAgentPackages({ limit: 100, viewerScope: "@fixture-ns" }, registryConfig());
    expect(agents.map((a) => a.packageVersion)).toEqual(["0.1.0"]);
    expect(await resolveMaxSatisfyingVersion({ packageName: "@fixture-ns/lantern-notes-agent", range: "^0.1.0 || ^0.2.0" }, registryConfig())).toBe("0.1.0");
    // The hourly run that stores the newest version of each package.
    const { buildMarketplaceSyncDeps } = await import("@/lib/marketplace-sync-deps");
    const { runMarketplaceSync } = await import("../../../marketplace-sync/src");
    const store = new InMemoryExtensionUpdateReadModelStore();
    const run = await runMarketplaceSync((await buildMarketplaceSyncDeps({ updateReadModelStore: store }))!);
    expect(run).toEqual({ total: 1, stored: 1, failures: [] });
    expect((await store.read(["@fixture-ns/lantern-notes-agent"])).get("@fixture-ns/lantern-notes-agent")?.latestVersion).toBe("0.1.0");
  });

  it("the hourly run stores the private package of this instance's approved vendor, and no other private one", async () => {
    // The own package takes the real road to its approval and is then marked private.
    const own = "@fixture-ns/lantern-notes-agent";
    await decide(rowOf(await propose(proposal("lantern-notes-agent", "0.1.0"), author)), "approve", admin);
    const approved = packument(own)!.versions["0.1.0"] as { cinatra?: Record<string, unknown> };
    approved.cinatra = { ...approved.cinatra, origin: { visibility: "private", scope: "@fixture-ns" } };
    const seed = (slug: string, visibility: string, version = "1.4.0", scope = "@other-ns", name = `@other-ns/${slug}`) => {
      registry.packages.set(name, {
        name,
        versions: { [version]: { name, version, cinatra: { kind: "agent", sdkAbiRange: "^2.4.0", origin: { visibility, scope } } } },
        "dist-tags": { latest: version },
      });
      return name;
    };
    const foreign = seed("foreign-private-agent", "private");
    // Another vendor's package that says it belongs to this one.
    const posing = seed("posing-private-agent", "private", "1.4.0", "@fixture-ns");
    // A private package whose name shows no vendor, and that names none.
    const unowned = seed("", "private", "1.4.0", "", "unowned-private-agent");
    const open = seed("public-agent", "public");
    const { buildMarketplaceSyncDeps } = await import("@/lib/marketplace-sync-deps");
    const { runMarketplaceSync } = await import("../../../marketplace-sync/src");
    const storedFor = async (identity: Record<string, unknown>, afterTheListing = () => {}) => {
      identityMock.readInstanceIdentity.mockReturnValue(identity as never);
      const store = new InMemoryExtensionUpdateReadModelStore();
      const deps = (await buildMarketplaceSyncDeps({ updateReadModelStore: store }))!;
      const newestVersions = async () => {
        const listed = await deps.newestVersions();
        afterTheListing();
        return listed;
      };
      await runMarketplaceSync({ ...deps, newestVersions });
      return Object.fromEntries([...(await store.read([own, foreign, posing, unowned, open])).values()].map((entry) => [entry.packageName, [entry.latestVersion, entry.latestSdkAbiRange]]));
    };
    try {
      expect(await storedFor({ instanceNamespace: "fixture-ns", vendorState: "approved", vendorScope: "@fixture-ns" })).toEqual({ [own]: ["0.1.0", expect.stringMatching(/^\^\d+$/)], [open]: ["1.4.0", "^2.4.0"] });
      // A name that this instance only chose, without an approved vendor, opens no private package.
      expect(await storedFor({ instanceNamespace: "fixture-ns", vendorState: "applied" })).toEqual({ [open]: ["1.4.0", "^2.4.0"] });
      // A package that turns private during the run: what is stored is the version whose visibility was checked.
      expect(await storedFor({ instanceNamespace: "fixture-ns" }, () => seed("public-agent", "private", "2.0.0"))).toEqual({ [open]: ["1.4.0", "^2.4.0"] });
    } finally {
      identityMock.readInstanceIdentity.mockReturnValue({ instanceNamespace: "fixture-ns" });
    }
  });

  it("a name check that cannot read gives the member a neutral refusal", async () => {
    templateStore.readAgentTemplateByPackageName.mockRejectedValueOnce(new Error("relation agent_templates: connection reset by 10.9.8.7"));

    const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

    expect(out.structuredContent?.buildError?.code).toBe("proposal_name_taken");
    expect(out.structuredContent?.buildError?.error).not.toMatch(/relation|10\.9\.8\.7/);
  });

  it("a build past its time limit is stopped and releases the queue for the next member", async () => {
    const foldersBefore = await proposalFolders();
    const limit = proposalBuildLimits.buildMs;
    proposalBuildLimits.buildMs = 1_500;
    registry.hangPublishOf.add("@fixture-ns/stuck-notes-agent");

    const [stuck, next] = await Promise.all([
      propose(proposal("stuck-notes-agent", "0.1.0"), author),
      propose(proposal("lantern-notes-agent", "0.1.0"), { ...author, userId: "user-ember" }),
    ]).finally(() => {
      proposalBuildLimits.buildMs = limit;
    });

    expect(stuck.structuredContent?.buildError?.code).toBe("proposal_build_timeout");
    expect(next.structuredContent?.buildError).toBeUndefined();
    expect(Object.keys(packument("@fixture-ns/lantern-notes-agent")?.versions ?? {})).toEqual(["0.1.0"]);
    await vi.waitFor(() => expect(rowOf(stuck).publishResult).toBeNull());
    await vi.waitFor(async () => expect(await proposalFolders()).toEqual(foldersBefore));
  }, 30_000);

  // cinatra#6400 — an instance whose own registry is on the marketplace's host.
  describe("the own registry on the marketplace's host (cinatra#6400)", () => {
    const deployment = vi.mocked(loadDeploymentRegistryConfig);
    const marketplaceAt = (url: () => string) =>
      deployment.mockImplementation(() => ({ publicRegistryUrl: url(), privateDestinationConfigured: false }) as never);
    const unreadable = () =>
      deployment.mockImplementation(() => {
        throw new Error("the deployment registry setting cannot be read");
      });
    afterEach(() => {
      marketplaceAt(() => "https://marketplace.fixture.test");
    });

    const admit = (version: string) =>
      admitLocalRegistryPackage({
        registryUrl: state.registryUrl,
        packageName: "@fixture-ns/pending-notes-agent",
        version,
        resolveIntegrity: async () =>
          (packument("@fixture-ns/pending-notes-agent")!.versions[version].dist as { integrity: string }).integrity,
      });
    const listed = async () =>
      (await listExtensionPackages({ limit: 500 }, registryConfig())).map((e) => [e.packageName, e.packageVersion]);

    it("a proposal build refuses there with the reason and publishes nothing", async () => {
      marketplaceAt(() => state.registryUrl);

      const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

      expect(out.structuredContent?.buildError?.code).toBe("proposal_registry_shared_with_marketplace");
      expect(out.structuredContent?.buildError?.error).toMatch(/marketplace/);
      expect(out.structuredContent?.buildError?.error).not.toContain(state.registryUrl);
      expect(rowOf(out).publishResult).toBeNull();
      expect(registry.puts).toEqual([]);
    });

    it("the listing and the installers agree there: neither takes the record, so an unrecorded own-scope version is listed and not refused", async () => {
      // An own-scope version without a record (an unapproved proposal published before the host was shared).
      await propose(proposal("pending-notes-agent", "0.1.0"), author);
      expect(await listed()).toEqual([]);
      expect(await admit("0.1.0")).toHaveProperty("refusal");

      marketplaceAt(() => state.registryUrl);

      expect(await listed()).toEqual([["@fixture-ns/pending-notes-agent", "0.1.0"]]);
      expect(await admit("0.1.0")).toEqual({ checkedIntegrity: null });
    });

    it("the marketplace setting cannot be read: the build refuses neutrally, the listing hides the own scope and the installer refuses", async () => {
      await propose(proposal("pending-notes-agent", "0.1.0"), author);
      registry.puts = [];
      unreadable();

      const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);

      expect(out.structuredContent?.buildError).toEqual({
        code: "publish_settings_unusable",
        error: "The package registry of this instance is not available.",
      });
      expect(registry.puts).toEqual([]);
      expect(await listed()).toEqual([]);
      expect(await admit("0.1.0")).toHaveProperty("refusal");
    });
  });
  // cinatra#6400 — a configured private destination: where the publish tools and
  // a proposal build publish when one is configured. The approved-versions rule
  // covers it as it covers the own registry, so the listing, the direct
  // installer and the pipeline's trust check agree there.
  describe("a configured private destination (cinatra#6400)", () => {
    const deployment = vi.mocked(loadDeploymentRegistryConfig);
    const ownRegistry = vi.mocked(loadVerdaccioConfigForServer);
    // The same in-process registry, named by another host: the own registry is
    // there, the private destination is at state.registryUrl.
    const otherHostOfTheRegistry = () => state.registryUrl.replace("127.0.0.1", "localhost");
    // The deployment names the destination; publish and install use the address
    // stored with its credential (the same unless an administrator stored another).
    const privateDestinationAt = (url: () => string, stored: () => string = url) => {
      state.storedDestinationUrl = stored();
      deployment.mockImplementation(
        () =>
          ({
            publicRegistryUrl: "https://marketplace.fixture.test",
            privateDestinationConfigured: true,
            privateRegistryUrl: url(),
            privateDestinationId: "dest-lantern",
          }) as never,
      );
    };
    afterEach(() => {
      state.storedDestinationUrl = null;
      deployment.mockImplementation(
        () => ({ publicRegistryUrl: "https://marketplace.fixture.test", privateDestinationConfigured: false }) as never,
      );
      ownRegistry.mockImplementation(async () => registryConfig() as never);
    });

    const integrityOf = (name: string, version: string) =>
      (packument(name)!.versions[version].dist as { integrity: string }).integrity;
    const admit = (name: string, version: string) =>
      admitLocalRegistryPackage({
        registryUrl: state.registryUrl,
        packageName: name,
        version,
        resolveIntegrity: async () => integrityOf(name, version),
      });
    const listed = async () =>
      (await listExtensionPackages({ limit: 500 }, registryConfig())).map((e) => [e.packageName, e.packageVersion]);

    it("on another host: a proposal built there is not listed and not installable until its approval; then all three take its bytes", async () => {
      privateDestinationAt(() => state.registryUrl);
      ownRegistry.mockImplementation(async () => ({ ...registryConfig(), registryUrl: otherHostOfTheRegistry() }) as never);

      const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
      expect(out.structuredContent?.buildError).toBeUndefined();
      expect(registry.puts).toEqual(["@fixture-ns/lantern-notes-agent"]);
      const integrity = integrityOf("@fixture-ns/lantern-notes-agent", "0.1.0");
      const trust = () =>
        instanceLocalRegistry({
          packageName: "@fixture-ns/lantern-notes-agent",
          version: "0.1.0",
          integrity,
          registryUrl: state.registryUrl,
        });

      expect(await listed()).toEqual([]);
      expect(await admit("@fixture-ns/lantern-notes-agent", "0.1.0")).toHaveProperty("refusal");
      expect(await trust()).toMatchObject({ host: new URL(state.registryUrl).host, publishedByThisInstance: false });

      expect((await decide(rowOf(out), "approve", admin)).error).toBeUndefined();

      expect(await listed()).toEqual([["@fixture-ns/lantern-notes-agent", "0.1.0"]]);
      expect(await admit("@fixture-ns/lantern-notes-agent", "0.1.0")).toEqual({ checkedIntegrity: integrity });
      expect(await trust()).toEqual({ host: new URL(state.registryUrl).host, scope: "@fixture-ns", publishedByThisInstance: true });
    });

    it("the stored destination address decides, not the deployment's, when an administrator stored another", async () => {
      privateDestinationAt(() => "https://private.deployment.test", () => state.registryUrl);
      ownRegistry.mockImplementation(async () => ({ ...registryConfig(), registryUrl: otherHostOfTheRegistry() }) as never);

      const out = await propose(proposal("lantern-notes-agent", "0.1.0"), author);
      expect(out.structuredContent?.buildError).toBeUndefined();
      const integrity = integrityOf("@fixture-ns/lantern-notes-agent", "0.1.0");

      expect(await listed()).toEqual([]);
      expect(await admit("@fixture-ns/lantern-notes-agent", "0.1.0")).toHaveProperty("refusal");

      expect((await decide(rowOf(out), "approve", admin)).error).toBeUndefined();

      expect(await listed()).toEqual([["@fixture-ns/lantern-notes-agent", "0.1.0"]]);
      expect(await admit("@fixture-ns/lantern-notes-agent", "0.1.0")).toEqual({ checkedIntegrity: integrity });
      expect(
        await instanceLocalRegistry({
          packageName: "@fixture-ns/lantern-notes-agent", version: "0.1.0", integrity, registryUrl: state.registryUrl,
        }),
      ).toEqual({ host: new URL(state.registryUrl).host, scope: "@fixture-ns", publishedByThisInstance: true });
    });

    it("on the own registry's host: the direct installer no longer skips the record, as the listing does not", async () => {
      await propose(proposal("pending-notes-agent", "0.1.0"), author);
      privateDestinationAt(() => state.registryUrl);

      expect(await listed()).toEqual([]);
      expect(await admit("@fixture-ns/pending-notes-agent", "0.1.0")).toHaveProperty("refusal");
    });

    it("a registry that is neither the own one nor the private destination is not filtered and not checked", async () => {
      await propose(proposal("pending-notes-agent", "0.1.0"), author);
      privateDestinationAt(() => "https://private.elsewhere.test");
      ownRegistry.mockImplementation(async () => ({ ...registryConfig(), registryUrl: otherHostOfTheRegistry() }) as never);

      expect(await listed()).toEqual([["@fixture-ns/pending-notes-agent", "0.1.0"]]);
      expect(await admit("@fixture-ns/pending-notes-agent", "0.1.0")).toEqual({ checkedIntegrity: null });
    });
  });

  // cinatra#6400 — publishAgentPackage (agent_registry_publish's publisher)
  // answers the integrity of exactly the tarball the registry received.
  it("the template publisher answers the sha512 of the tarball the registry received", async () => {
    const { publishAgentPackage } = await import("../verdaccio/client");
    const template = {
      id: "tpl-lantern", orgId: "org-lantern", name: "Lantern courier", description: "Carries lantern notes.",
      sourceNl: "n/a", taskSpec: "n/a", type: "leaf", status: "draft",
      packageName: "@fixture-ns/lantern-courier-agent", packageVersion: null, inputSchema: {}, outputSchema: null,
      approvalPolicy: { steps: [] }, hitlScreens: [], compiledPlan: [], executionProvider: "wayflow", triggerMode: "manual",
      gatedSteps: [], ownerLevel: "organization", ownerId: "org-lantern", agentDependencies: null, origin: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const result = await publishAgentPackage(
      {
        template: template as never,
        version: { id: "v1", templateId: "tpl-lantern", versionNumber: 1, contentHash: "abcdef0123456789", snapshot: {}, createdAt: new Date() } as never,
        semver: "1.2.0",
        packageName: "@fixture-ns/lantern-courier-agent",
        title: "Lantern courier",
        changelog: null,
        riskLevel: "low",
        toolAccess: [],
        hasApprovalGates: false,
      },
      registryConfig() as never,
      { checkPackageDir: (await import("../mcp/agent-source-review-checks")).ownRegistryRecordRefusal },
    );

    expect(result.published).toBe(true);
    // The package a template publish builds names no license, so it is never recorded.
    expect(result.checkRefusal).toMatchObject({ code: "license_refused" });
    const { createHash } = await import("node:crypto");
    const received = Buffer.from(registry.tarballs.get("@fixture-ns/lantern-courier-agent-1.2.0.tgz")!, "base64");
    expect(result.integrity).toBe(`sha512-${createHash("sha512").update(received).digest("base64")}`);
  });
});
