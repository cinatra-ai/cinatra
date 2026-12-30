import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSemanticArtifact } from "../artifact-creation";

const classify = vi.fn();
vi.mock("@/lib/database", () => ({ readChatThreadForClassifier: () => classify() }));
const grants = vi.fn();
const enqueue = vi.fn();
const frame = vi.fn();
vi.mock("@/lib/auth-session", () => ({ resolveActorGrantsForUserInOrg: (...args: unknown[]) => grants(...args) }));
vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "app", getPostgresConnectionString: () => "unused" }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: () => { throw Error("outside transaction"); } }));
vi.mock("@/lib/db/pooled", () => ({
  getPostgresAsyncPool: () => ({ connect: async () => client }),
  runPostgresQueriesAsync: async ({ queries }: { queries: { text: string; values: unknown[] }[] }) =>
    Promise.all(queries.map((q) => client.query(q))),
}));
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => frame() } }));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { resolve: () => ({ isArtifact: {}, schema: { safeParse: () => ({ success: true }) } }) },
}));
vi.mock("@cinatra-ai/objects/namespace", () => ({ classifyArtifactTypeOwnership: () => ({ owned: true }) }));
vi.mock("../artifact-extension-access", () => ({ isArtifactExtensionWriteAllowed: () => true }));
vi.mock("../producer-assertions", () => ({ resolveProducerAssertionPlan: () => ({ produces: [], validatedRunId: null }) }));
vi.mock("../semantic-assertion-store", () => ({}));
vi.mock("../matcher-enqueue", () => ({ enqueueArtifactMatchRun: () => enqueue() }));
vi.mock("@/lib/objects/binding-write-path", () => ({ buildBindingReconcileQueries: () => [] }));
vi.mock("@/lib/lifecycle/lifecycle-emit", () => ({
  maybeBuildProducedEventInsertOp: () => null, producerAttemptForRun: () => null, producerRunLockOps: () => [],
  publishCallInFlightOr: (error: Error) => error,
}));

type Chat = { owner_user_id?: string; project_id?: string; team_id?: string; org_id?: string };
let teamVisible: boolean;
let stale: boolean;
let guard: string;
let chat: Chat | undefined;
let project: { id: string; archivedAt: Date | null } | undefined;
let root: string;
const steps: string[] = [];
let owner: unknown[];
let failWrite = false;
let dedupe = false;
const client = {
  release: (discard: boolean) => steps.push(discard ? "discard" : "release"),
  async query(query: string | { text: string; values: unknown[] }, params?: string[]) {
    const text = typeof query === "string" ? query : query.text;
    if (typeof query === "string" && text.includes('"assistant_threads"')) {
      expect(text).not.toMatch(/FOR (SHARE|UPDATE)/);
      expect(text).toContain('public."member"');
      expect(text).toContain('m."userId" = $2');
      expect(text).toContain('t.id = c.team_id');
      expect(text).toContain('c.owner_user_id = $2');
      expect(text).toContain('c.org_id = $3');
      expect(text).toContain('t."organizationId" = $3');
      expect(params).toEqual(["thread", "u", "org"]);
      steps.push("chat");
      const visible = chat && (!chat.org_id || chat.org_id === "org")
        && (!chat.owner_user_id || chat.owner_user_id === "u")
        && (chat.team_id ? teamVisible : chat.owner_user_id === "u" && chat.org_id === "org");
      return { rows: visible ? [chat] : [] };
    }
    if (typeof query === "string" && text.includes('"projects"')) {
      expect(text).toContain("organization_id = $2");
      expect(text).not.toMatch(/FOR (SHARE|UPDATE)/);
      expect(params).toEqual(text.includes('"project_access"') ? ["p", "org", "u"] : ["p", "org"]);
      steps.push("project");
      return { rows: project ? [project] : [] };
    }
    if (typeof query === "string") steps.push(query);
    else if (text.includes("WITH resource_op")) {
      steps.push("resource");
      return { rows: [{ resource_id: "r", storage_key: query.values[7], blob_id: query.values[6],
        size_bytes: query.values[4], mime: query.values[3], is_new: !dedupe }] };
    } else if (text.includes('"artifact_blobs"')) {
      steps.push("existing blob");
      return { rows: [{}] };
    } else if (text.includes('"objects"')) {
      steps.push("object");
      owner = query.values.slice(7, 11);
      guard = text;
      return { rows: [], rowCount: stale ? 0 : 1 };
    } else if (text.includes('"representation"')) steps.push("representation");
    else if (text.includes('"artifact_audit"')) {
      steps.push("audit");
      if (failWrite) throw Error("audit failed");
    }
    return { rows: [] };
  },
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chat-upload-"));
  vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
  steps.length = 0;
  teamVisible = true;
  stale = false;
  guard = "";
  classify.mockReset();
  owner = [];
  failWrite = false;
  dedupe = false;
  chat = { owner_user_id: "u", org_id: "org" };
  project = { id: "p", archivedAt: null };
  frame.mockReset();
  grants.mockReset().mockResolvedValue({ teamIds: ["t"], projectGrants: [{ projectId: "p", effectiveRole: "write" }] });
  enqueue.mockImplementation(() => steps.push("enqueue"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function upload(change?: () => void, inChat = true) {
  return createSemanticArtifact({
    orgId: "org", createdBy: "u", ownerLevel: "user", ownerId: "u", objectType: "doc",
    chatContextSource: inChat ? { threadId: "thread" } : undefined,
    stream: (async function* () {
      yield new TextEncoder().encode("content");
      change?.();
      steps.push("received");
    })(),
  });
}

const written = ["resource", "object", "representation", "audit", "COMMIT", "release", "enqueue"];
it("uses the project joined during upload", async () => {
  await upload(() => { chat = { owner_user_id: "u", org_id: "org", project_id: "p" }; });
  expect(steps).toEqual(["received", "BEGIN", "chat", "project", ...written]);
  expect(grants).toHaveBeenCalledWith("u", "org", expect.objectContaining({ $client: client }));
  expect(owner).toEqual(["organization", "org", "private", "p"]);
  expect(guard).toContain('"project_access"');
  expect(guard).toContain('"project_co_owners"');
  expect(guard).not.toContain("organization_id IS NULL");
});

it("checks project write access after a personal chat moves", async () => {
  grants.mockResolvedValue({ projectGrants: [{ projectId: "p", effectiveRole: "read" }] });
  await refused(upload(() => { chat = { owner_user_id: "u", org_id: "org", project_id: "p" }; }));
  expect(steps).toEqual(["received", "BEGIN", "chat", "project", "ROLLBACK", "release"]);
});

it("uses only the project of a team chat", async () => {
  chat = { team_id: "t", project_id: "p" };
  await upload();
  expect(owner).toEqual(["organization", "org", "private", "p"]);
});

it("uses team ownership for a member", async () => {
  chat = { team_id: "t" };
  await upload();
  expect(owner).toEqual(["team", "t", "team", null]);
  expect(readdirSync(root, { recursive: true }).filter((path) => path.toString().endsWith(".bin"))).toHaveLength(1);
});

it.each([undefined, { owner_user_id: "u" }, { owner_user_id: "other", project_id: "p" }])(
  "keeps the upload private for %j", async (row) => {
    chat = row;
    await upload();
    expect(steps).toEqual(["received", "BEGIN", "chat", ...written]);
    expect(owner).toEqual(["user", "u", "private", null]);
  },
);

async function refused(result: ReturnType<typeof upload>) {
  await expect(result).rejects.toMatchObject({ name: "AuthzError" });
  expect(steps.slice(-2)).toEqual(["ROLLBACK", "release"]);
  expect(steps).not.toContain("resource");
  expect(readdirSync(root, { recursive: true })).toEqual([".staging"]);
}

it("keeps personal ownership when both owner fields are set", async () => {
  chat = { owner_user_id: "u", team_id: "t", org_id: "org" };
  await upload();
  expect(owner).toEqual(["user", "u", "private", null]);
});

it("discards a connection after a read timeout", async () => {
  chat = { team_id: "t" };
  grants.mockRejectedValueOnce(new Error("Query read timeout"));
  await expect(upload()).rejects.toThrow("Query read timeout");
  expect(steps.slice(-1)).toEqual(["discard"]);
  expect(steps).not.toContain("ROLLBACK");
});

it("checks team membership at write time", async () => {
  chat = { team_id: "t" };
  await refused(upload(() => grants.mockResolvedValue({ teamIds: [] })));
});

it.each([
  { team_id: "t", org_id: "other" },
  { team_id: "t" },
  { team_id: "t", project_id: "p" },
  { owner_user_id: "u", org_id: "other", project_id: "p" },
  { owner_user_id: "u", project_id: "p" },
  { owner_user_id: "other", team_id: "t" },
  undefined,
])("keeps an unavailable chat private for %j", async (row) => {
  chat = row;
  teamVisible = false;
  await upload();
  expect(owner).toEqual(["user", "u", "private", null]);
  expect(steps).toEqual(["received", "BEGIN", "chat", ...written]);
  expect(grants).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
});

it.each([undefined, { owner_user_id: "u", org_id: "org" }, { team_id: "t" },
  { team_id: "t", project_id: "p" }])("rolls back a changed place for %j", async (row) => {
  chat = row;
  stale = true;
  await expect(upload()).rejects.toMatchObject({ name: "AuthzError" });
  expect(guard).toContain('"assistant_threads"');
  expect(guard).toContain("IS NOT DISTINCT FROM");
  expect(guard).toContain("SELECT $1::text");
  expect(guard).not.toMatch(/FOR (SHARE|UPDATE)/);
  expect(guard).toContain("project_id");
  if (row?.project_id) expect(guard).toContain("archived_at IS NULL");
  if (row?.team_id && !row.project_id) expect(guard).toContain('public."teamMember"');
  expect(steps.slice(-3)).toEqual(["object", "ROLLBACK", "release"]);
  expect(readdirSync(root, { recursive: true })).toEqual([".staging"]);
});

it("checks an inherited project at insertion", async () => {
  frame.mockReturnValue({ projectContext: { projectId: "p" } });
  stale = true;
  await expect(upload(undefined, false)).rejects.toMatchObject({ name: "AuthzError" });
  expect(guard).toContain("archived_at IS NULL");
  expect(steps.slice(-3)).toEqual(["object", "ROLLBACK", "release"]);
});

it("waits asynchronously for a shared resource outside chat", async () => {
  await upload(undefined, false);
  expect(steps).toEqual(["received", "resource", "object", "representation", "audit", "enqueue"]);
});

it.each([true, false])("rejects archived and missing projects with chat set to %s", async (inChat) => {
  if (!inChat) frame.mockReturnValue({ projectContext: { projectId: "p" } });
  chat = { owner_user_id: "u", org_id: "org", project_id: "p" };
  await refused(upload(() => { project = { id: "p", archivedAt: new Date() }; }, inChat));
  await refused(upload(() => { project = undefined; }, inChat));
});

it("rolls back both batches on write failure", async () => {
  failWrite = true;
  await expect(upload()).rejects.toThrow("audit failed");
  expect(steps).toEqual(["received", "BEGIN", "chat", "resource", "object", "representation", "audit", "ROLLBACK", "release"]);
  expect(readdirSync(root, { recursive: true })).toEqual([".staging"]);
});

it("uses the current personal scope after a chat leaves a project", async () => {
  chat = { owner_user_id: "u", org_id: "org", project_id: "p" };
  await upload(() => { chat = { owner_user_id: "u", org_id: "org" }; });
  expect(owner).toEqual(["user", "u", "private", null]);
  expect(grants).not.toHaveBeenCalled();
});

it("checks existing bytes in the same transaction", async () => {
  dedupe = true;
  chat = { team_id: "t" };
  await upload();
  expect(steps).toEqual(["received", "BEGIN", "chat", "resource", "existing blob", ...written.slice(1)]);
  expect(owner).toEqual(["team", "t", "team", null]);
});

it("checks an inherited project without a chat", async () => {
  frame.mockReturnValue({ projectContext: { projectId: "p" } });
  await upload(undefined, false);
  expect(steps).toEqual(["received", "BEGIN", "project", ...written]);
  expect(owner).toEqual(["user", "u", "private", "p"]);
});
