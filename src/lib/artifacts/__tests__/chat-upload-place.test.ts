import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSemanticArtifact } from "../artifact-creation";

// The order of the steps and the place that is written. What the locks do is
// proven on a real database in chat-upload-place.integration.test.ts.
type Query = { text: string; values: unknown[] };
const steps: string[] = [];
const grants = vi.fn();
const frame = vi.fn();
const enqueue = vi.fn();
const batch = vi.fn();
vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: () => null,
  ensurePostgresSchema: () => {}, postgresSchema: "app", getPostgresConnectionString: () => "unused",
}));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: (...args: unknown[]) => grants(...args),
  isPlatformAdmin: ({ user }: { user?: { role?: string } }) => user?.role === "admin",
}));
vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "app", getPostgresConnectionString: () => "unused" }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: (input: { queries: Query[] }) => batch(input) }));
vi.mock("@/lib/db/pooled", () => ({ getPostgresAsyncPool: () => ({ connect: async () => client }) }));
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

let chat: { project_id: string | null; team_id: string | null } | undefined;
let project: { id: string; archivedAt: Date | null } | undefined;
let inTeam: boolean;
let role: string;
let failure: Error | undefined;
let root: string;
let object: unknown[];
let last: Query;

const LOCKED: [RegExp, string, () => unknown[]][] = [
  [/FROM public\."member"/, "member", () => [{}]],
  [/FROM public\."teamMember"/, "team", () => (inTeam ? [{ id: "t" }] : [])],
  [/FROM "app"\."projects"/, "project", () => (project ? [project] : [])],
  [/FROM "app"\."project_access"/, "access", () => [{}]],
  [/FROM "app"\."project_co_owners"/, "co-owner", () => []],
  [/FROM public\."user"/, "user", () => [{ role }]],
];
const client = {
  release: (discard: boolean) => steps.push(discard ? "discard" : "release"),
  async query(text: string, values?: unknown[]) {
    if (!values) {
      steps.push(text);
      return {};
    }
    if (text.includes('"assistant_threads"')) {
      // A lock here would stop every synchronous writer of the chat, and with it this process.
      expect(text).not.toMatch(/FOR (NO KEY |KEY )?(SHARE|UPDATE)/);
      expect(values).toEqual(["thread", "u", "org"]);
      steps.push("chat");
      return { rows: chat ? [chat] : [] };
    }
    const [, name, rows] = LOCKED.find(([table]) => table.test(text))!;
    expect(text).toMatch(/FOR SHARE$/);
    steps.push(name);
    return { rows: rows() };
  },
};

function files() {
  return readdirSync(root, { recursive: true }).filter((path) => String(path).endsWith(".bin")).length;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chat-upload-"));
  vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
  steps.length = 0;
  chat = { project_id: null, team_id: null };
  project = { id: "p", archivedAt: null };
  inTeam = true;
  role = "user";
  failure = undefined;
  object = [];
  frame.mockReset();
  grants.mockReset().mockImplementation(async () => {
    steps.push("grants");
    return { teamIds: ["t"], projectGrants: [{ projectId: "p", effectiveRole: "write" }] };
  });
  enqueue.mockReset().mockImplementation(() => steps.push("enqueue"));
  batch.mockReset().mockImplementation(({ queries, transaction }: { queries: Query[]; transaction?: boolean }) => {
    const [first] = queries;
    if (first.text.includes("WITH resource_op")) {
      steps.push(`resource, ${files()} file`);
      return [{ rows: [{ resource_id: "r", storage_key: first.values[7], blob_id: first.values[6],
        size_bytes: first.values[4], mime: first.values[3], is_new: true }] }];
    }
    if (first.text.includes('"projects"')) {
      steps.push("archived?");
      return [{ rows: project ? [{ id: project.id, archived_at: project.archivedAt }] : [] }];
    }
    expect(transaction).toBe(true);
    steps.push("rows");
    object = queries.find(({ text }) => text.includes('INTO "app"."objects"'))!.values.slice(7, 11);
    last = queries.at(-1)!;
    if (failure) throw failure;
    return queries.map(() => ({ rows: [], rowCount: 1 }));
  });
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
const IN_PROJECT = ["organization", "org", "private", "p"];
const PRIVATE = ["user", "u", "private", null];
const asked = ["BEGIN ISOLATION LEVEL REPEATABLE READ", "member", "chat"];
const decided = ["received", ...asked];
const rights = ["project", "team", "access", "co-owner", "user", "grants"];
const written = ["resource, 1 file", "rows"];

it("holds the rows of the decision until the file of a project chat is written", async () => {
  await upload(() => { chat = { project_id: "p", team_id: null }; });
  expect(steps).toEqual([...decided, ...rights, ...written, "ROLLBACK", "release", "enqueue"]);
  expect(grants).toHaveBeenCalledWith("u", "org", expect.objectContaining({ $client: client }));
  expect(object).toEqual(IN_PROJECT);
});

it("gives the file of a team chat to the team", async () => {
  chat = { project_id: null, team_id: "t" };
  await upload();
  expect(steps).toEqual([...decided, "team", ...written, "ROLLBACK", "release", "enqueue"]);
  expect(object).toEqual(["team", "t", "team", null]);
});

it("keeps the file of a personal chat private and holds nothing", async () => {
  await upload();
  expect(steps).toEqual([...decided, "ROLLBACK", "release", ...written, "enqueue"]);
  expect(object).toEqual(PRIVATE);
});

it.each([["p", null], [null, "t"], [null, null]])(
  "locks the chat last and compares project %s and team %s", async (project_id, team_id) => {
    chat = { project_id, team_id };
    await upload();
    expect(last.text).toMatch(/"assistant_threads" c WHERE c\.id = \$1 FOR SHARE\)/);
    expect(last.values).toEqual(["thread", project_id, team_id]);
  },
);

it("keeps a file of a chat that the person cannot see, or that is not stored, private", async () => {
  chat = undefined;
  await upload();
  expect(object).toEqual(PRIVATE);
  expect(last.text).not.toContain("assistant_threads");
});

async function refused(result: ReturnType<typeof upload>) {
  await expect(result).rejects.toMatchObject({ name: "AuthzError" });
  expect(steps.slice(-2)).toEqual(["ROLLBACK", "release"]);
  expect(batch).not.toHaveBeenCalled();
  expect(readdirSync(root, { recursive: true })).toEqual([".staging"]);
}

it("refuses a project that the person may only read", async () => {
  chat = { project_id: "p", team_id: null };
  grants.mockResolvedValue({ projectGrants: [{ projectId: "p", effectiveRole: "read" }] });
  await refused(upload());
});

it("decides again when a row changed after the snapshot, and gives up after five times", async () => {
  chat = { project_id: "p", team_id: null };
  const changed = Object.assign(new Error("could not serialize access"), { code: "40001" });
  grants.mockRejectedValueOnce(changed);
  await upload();
  expect(steps.slice(0, 11)).toEqual([...decided, "project", "team", "access", "co-owner", "user", "ROLLBACK", "release"]);
  expect(steps.slice(11, 14)).toEqual(asked);
  expect(object).toEqual(IN_PROJECT);
  steps.length = 0;
  batch.mockClear();
  grants.mockRejectedValue(changed);
  await expect(upload()).rejects.toBe(changed);
  expect(steps.filter((step) => step === "chat")).toHaveLength(5);
  expect(steps.filter((step) => step === "release")).toHaveLength(5);
  expect(batch).not.toHaveBeenCalled();
});

it("refuses an archived and a missing project", async () => {
  chat = { project_id: "p", team_id: null };
  await refused(upload(() => { project = { id: "p", archivedAt: new Date() }; }));
  await refused(upload(() => { project = undefined; }));
});

it("refuses a team that the person does not belong to", async () => {
  chat = { project_id: null, team_id: "t" };
  await refused(upload(() => { inTeam = false; }));
});

it("lets a platform administrator write in a project without a grant", async () => {
  chat = { project_id: "p", team_id: null };
  role = "admin";
  grants.mockResolvedValue({ projectGrants: [] });
  await upload();
  expect(object).toEqual(IN_PROJECT);
});

it("answers a chat that moved during the write like a refusal", async () => {
  chat = { project_id: "p", team_id: null };
  failure = new Error("division by zero");
  await expect(upload()).rejects.toMatchObject({ name: "AuthzError", statusCode: 403 });
  expect(steps.slice(-3)).toEqual(["rows", "ROLLBACK", "release"]);
  expect(enqueue).not.toHaveBeenCalled();
});

it("passes any other failure on and gives the locks back", async () => {
  chat = { project_id: "p", team_id: null };
  failure = new Error("audit failed");
  await expect(upload()).rejects.toThrow("audit failed");
  expect(steps.slice(-3)).toEqual(["rows", "ROLLBACK", "release"]);
});

const timeout = new Error("Query read timeout");
it.each([timeout, new Error("Failed query", { cause: timeout })])("discards a connection after a read timeout: %s", async (error) => {
  chat = { project_id: "p", team_id: null };
  grants.mockRejectedValue(error);
  await expect(upload()).rejects.toBe(error);
  expect(steps.at(-1)).toBe("discard");
  expect(steps).not.toContain("ROLLBACK");
});

it("leaves a file outside a chat to its caller, in the project of the request", async () => {
  frame.mockReturnValue({ projectContext: { projectId: "p" } });
  await upload(undefined, false);
  expect(steps).toEqual(["received", "resource, 1 file", "archived?", "rows", "enqueue"]);
  expect(object).toEqual(["user", "u", "private", "p"]);
  project = { id: "p", archivedAt: new Date() };
  await expect(upload(undefined, false)).rejects.toMatchObject({ name: "AuthzError" });
});
