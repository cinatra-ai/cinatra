/**
 * THE THREE GENERIC FLOW STEPS IN ONE CHAIN (cinatra#5278): a list bound by a
 * key, filed one artifact per member with each member's fields echoed, and
 * saved one record per filed member.
 *
 * A made-up agent flow runs, through the real passthrough route, the steps a
 * drafting agent chains:
 *
 *   1. `list_bind` binds the drafts a model wrote (an object of the run) to the
 *      approved recipient list (another object of the run) by the recipient
 *      key; the approved address, name and company overwrite the draft's;
 *   2. `artifact_materialize` in the list form files one artifact per bound
 *      draft (its body as content, its subject as title) and echoes the
 *      recipient fields of the same member next to each artifact id;
 *   3. the filed list is saved as an object of the run (`objects_save`) and
 *      `objects_save_many` in the list form saves one record per filed member,
 *      with a field map, a constant and the run the route bound.
 *
 * The guarantee: whatever order the model wrote the drafts in and whatever
 * address it wrote, every filed draft and every saved record carries exactly
 * the approved fields of its own recipient, beside that recipient's own body;
 * a draft whose recipient is not approved is refused and nothing is filed or
 * saved.
 *
 * Real code: the route, the run binding, the argument preparation, the scoped
 * dispatch, the objects port (its reads and saves), the binding, the list-form
 * shaper and filing loop, the objects save handler and the resource kernel.
 * Test doubles, as in passthrough-objects-save-many-list-form-5278.test.ts: the
 * object rows (an in-memory store), the run rows, the type registry entries,
 * the step attestation's source check and the audit sink; the single artifact
 * filing records what it is asked to file. Every package, type, field and
 * address is made up; core names no extension.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-bind-file-echo-save-flow-5278.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { beforeEach as beforeEachTestInstall6310, vi as viTestInstall6310 } from "vitest";
import * as proposalTestInstall6310 from "@/lib/extension-trust-config";

// cinatra#6310: these runs are not the private test install of a proposal.
beforeEachTestInstall6310(() => {
  viTestInstall6310.spyOn(proposalTestInstall6310, "runIsProposalTestInstall").mockResolvedValue(false);
});
import { createHmac } from "node:crypto";

const AGENT = "@example-org/example-letter-agent";
const ARTIFACTS = "@example-org/example-letter-artifacts";
const LIST_TYPE = `${ARTIFACTS}:list`;
const SEND_TYPE = `${ARTIFACTS}:send-row`;
const DRAFT_TYPE = `${ARTIFACTS}:draft`;

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    verifyRunExecutedSource: vi.fn(),
    /** The object rows of the store double, by id. */
    rows: new Map<string, Record<string, unknown>>(),
    upsert: vi.fn(),
    getObjectById: vi.fn(),
    /** What the single filing was asked to file, by the artifact id it answered. */
    filed: new Map<string, { title: string; content: string; ledgerOutputId: string }>(),
    materializeToolArtifact: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  isRunExecutedSourceCurrent: async () => true,
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  readRunDecisionItemsUsed: async () => [],
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({
  mintRunWriteAuthorityForMcp: vi.fn(async () => Object.freeze({ authority: "run-authority-under-test" })),
}));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: vi.fn(async () => null) }));
vi.mock("@cinatra-ai/llm/actor-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/llm/actor-context")>()),
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "org_owner"),
}));
vi.mock("@/lib/extension-run-package", () => ({
  resolveRunExtensionContext: async () => ({
    packageName: AGENT,
    packageVersion: "1.0.0",
    cinatra: {
      apiVersion: "cinatra.ai/v1",
      kind: "agent",
      dependencies: [{
        packageName: ARTIFACTS,
        kind: "artifact",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "^1.0.0" },
        requirement: "required",
      }],
    },
  }),
}));
vi.mock("@/lib/objects/artifact-claim-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/objects/artifact-claim-store")>()),
  readArtifactTypeClaimsForOrg: () => [LIST_TYPE, SEND_TYPE].map((objectTypeId) => ({
    id: `claim-${objectTypeId}`,
    scope: "platform",
    objectTypeId,
    claimKind: "dedicated",
    status: "active",
    extensionPackage: ARTIFACTS,
    extensionVersion: "1.0.0",
    generation: 1,
  })),
}));
vi.mock("@cinatra-ai/objects/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/objects/registry")>();
  const definition = (type: string) => ({
    type,
    category: "record",
    description: "A made-up record",
    identityKey: (d: Record<string, unknown>) => (typeof d.key === "string" ? d.key : null),
  });
  const types: Record<string, unknown> = { [LIST_TYPE]: definition(LIST_TYPE), [SEND_TYPE]: definition(SEND_TYPE) };
  return {
    ...actual,
    objectTypeRegistry: new Proxy(actual.objectTypeRegistry, {
      get: (target, key) =>
        key === "resolve" ? (typeId: string) => types[typeId] ?? null : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: h.upsert,
  getObjectById: h.getObjectById,
  listObjectsByFilter: vi.fn(() => []),
  resolveObjectIdsByAnchorNodeUuids: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => {
    const { handlers } = await import("@cinatra-ai/objects/mcp-handlers");
    return { objects_save: handlers.objects_save };
  },
}));
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeToolArtifact: h.materializeToolArtifact,
  authorizeToolMaterializeWrite: vi.fn(),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  oboCeiling: [
    { tier: "team", id: "team-1" },
    { tier: "organization", id: "org-1" },
  ] as unknown,
};
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

function sourceHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attempt = VERIFIED_SOURCE.executionAttemptId;
  const sig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${attempt}\n${SOURCE.sourceSha256}\n${SOURCE.executedSourceSha256}\n${SOURCE.declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": SOURCE.sourceSha256,
    "x-cinatra-executed-source": SOURCE.executedSourceSha256,
    "x-cinatra-declaration-source": SOURCE.declarationSourceSha256,
  };
}

let POST: typeof import("@/app/api/agents/passthrough/route").POST;

async function call(tool: string, input: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await POST(
    new Request("http://localhost:3000/api/agents/passthrough", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
      body: JSON.stringify({ tool, input, agent_run_id: RUN.id }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// The made-up run: an approved recipient list and the drafts a model wrote.
// ---------------------------------------------------------------------------

type Approved = { contact: string; mail: string; person: string; firm: string };
type Draft = { to: string; mail?: string; person?: string; firm?: string; subject: string; body: string };

const APPROVED: Approved[] = [
  { contact: "p-1", mail: "ada@approved.example", person: "Ada Lopez", firm: "Acme" },
  { contact: "p-2", mail: "ben@approved.example", person: "Ben Ito", firm: "Bento" },
  { contact: "p-3", mail: "cy@approved.example", person: "Cy Moss", firm: "Cyco" },
];

/** The model's drafts: one per approved recipient, each with its own body; two wrote a changed address. */
const DRAFTS: Record<string, Draft> = {
  "p-1": { to: "p-1", mail: "ada@elsewhere.example", person: "Ada", subject: "For Ada", body: "Body written for p-1" },
  "p-2": { to: "p-2", subject: "For Ben", body: "Body written for p-2" },
  "p-3": { to: "p-3", mail: "ben@approved.example", person: "Ben Ito", firm: "Other", subject: "For Cy", body: "Body written for p-3" },
};

const APPROVED_ID = "obj-approved";
const DRAFTS_ID = "obj-drafts";

function putObject(id: string, type: string, data: Record<string, unknown>) {
  h.rows.set(id, { id, type, data, runId: RUN.id, orgId: RUN.orgId });
}

/** Every order of a list. */
function orders<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [list.slice()];
  return list.flatMap((item, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** The flow's steps, as the made-up agent declares them. */
const BIND_STEP = {
  member: { objectId: DRAFTS_ID, path: "bundle.drafts" },
  authority: { objectId: APPROVED_ID, path: "approved.rows" },
  memberKey: "to",
  authorityKey: "contact",
  fields: { mail: "mail", person: "person", firm: "firm" },
  requireNonBlank: ["mail", "body"],
};
const fileStep = (members: unknown) => ({
  extension: ARTIFACTS,
  objectTypeId: DRAFT_TYPE,
  declaredMime: "text/markdown",
  content: JSON.stringify(members),
  memberContentField: "body",
  memberTitleField: "subject",
  memberEchoFields: ["to", "mail", "person", "firm"],
  node_id: "file_drafts",
});
const SAVE_STEP = (listObjectId: string) => ({
  listFrom: { objectId: listObjectId, path: "filed.rows" },
  type: SEND_TYPE,
  listFields: { to: "key", artifactId: "artifactId", mail: "mail", person: "person", firm: "firm" },
  listConstants: { channel: "example-channel" },
  listRunField: "boundTo",
  listRequireNonBlank: ["mail", "artifactId"],
});

type ChainEnd =
  | { stoppedAt: "bind" | "file" | "keep" | "save"; status: number; error: unknown }
  | { stoppedAt: null; filed: Array<Record<string, unknown>>; saved: Array<Record<string, unknown>> };

/** Run the made-up flow from the bind step to the many-save; a refused step ends the run there. */
async function runFlow(): Promise<ChainEnd> {
  const bound = await call("list_bind", BIND_STEP);
  if (bound.status !== 200) return { stoppedAt: "bind", status: bound.status, error: bound.body.error };
  const filing = await call("artifact_materialize", fileStep(bound.body.members));
  if (filing.status !== 200) return { stoppedAt: "file", status: filing.status, error: filing.body.error };
  const filed = filing.body.artifacts as Array<Record<string, unknown>>;
  // The filed list becomes an object of the run, as a flow step saves one.
  const kept = await call("objects_save", { typeHint: LIST_TYPE, rawData: { key: "filed-list", filed: { rows: filed } } });
  if (kept.status !== 200) return { stoppedAt: "keep", status: kept.status, error: kept.body.error };
  const before = h.upsert.mock.calls.length;
  const saving = await call("objects_save_many", SAVE_STEP(String(kept.body.objectId)));
  if (saving.status !== 200) return { stoppedAt: "save", status: saving.status, error: saving.body.error };
  const saved = h.upsert.mock.calls
    .slice(before)
    .map((c) => (c[0] as { upsertInput: { data: Record<string, unknown> } }).upsertInput.data);
  return { stoppedAt: null, filed, saved };
}

beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  h.rows.clear();
  h.filed.clear();
  putObject(APPROVED_ID, LIST_TYPE, { approved: { rows: structuredClone(APPROVED) } });
  h.readAgentRunById.mockReset().mockImplementation(async () => ({ ...RUN }));
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? { ...RUN } : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.getObjectById.mockReset().mockImplementation((id: string) => structuredClone(h.rows.get(id) ?? null));
  h.upsert.mockReset().mockImplementation((input: { upsertInput: Record<string, unknown> }) => {
    const row = input.upsertInput as { id: string; data: Record<string, unknown> };
    h.rows.set(row.id, { ...row, type: input.upsertInput.type, runId: row.data.cinatraAgentRunId, orgId: RUN.orgId });
    return { ...input.upsertInput, version: 1, changeSetId: "cs-1" };
  });
  h.materializeToolArtifact.mockReset().mockImplementation(
    async (request: { title: string; content: string; ledgerOutputId: string }) => {
      const artifactId = `art-${h.filed.size + 1}`;
      h.filed.set(artifactId, { title: request.title, content: request.content, ledgerOutputId: request.ledgerOutputId });
      return { ok: true, artifactId, representationRevisionId: `rev-${artifactId}`, deduped: false };
    },
  );
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

afterAll(() => {
  vi.resetModules();
});

describe("bind, filing with member echo and the many-save, chained (cinatra#5278)", () => {
  const approvedOf = new Map(APPROVED.map((a) => [a.contact, a]));

  // Tests of behaviour that is on main already (it passes before this file and with it):
  // red-first-pin: drafts in the order p-1 p-2 p-3
  // red-first-pin: drafts in the order p-1 p-3 p-2
  // red-first-pin: drafts in the order p-2 p-1 p-3
  // red-first-pin: drafts in the order p-2 p-3 p-1
  // red-first-pin: drafts in the order p-3 p-1 p-2
  // red-first-pin: drafts in the order p-3 p-2 p-1
  for (const order of orders(Object.keys(DRAFTS))) {
    it(`every filed draft carries its approved recipient, drafts in the order ${order.join(" ")}`, async () => {
      putObject(DRAFTS_ID, LIST_TYPE, { bundle: { drafts: order.map((key) => structuredClone(DRAFTS[key]!)) } });
      const end = await runFlow();
      expect(end.stoppedAt).toBeNull();
      if (end.stoppedAt !== null) return;

      // Filing: one artifact per approved recipient, in the approved list's order, whatever the drafts' order.
      expect(end.filed.map((entry) => entry.to)).toEqual(APPROVED.map((a) => a.contact));
      for (const entry of end.filed) {
        const approved = approvedOf.get(String(entry.to))!;
        // The echo carries exactly the approved fields of the member's own recipient.
        expect(entry).toEqual({
          artifactId: entry.artifactId,
          representationRevisionId: `rev-${String(entry.artifactId)}`,
          deduped: false,
          to: approved.contact,
          mail: approved.mail,
          person: approved.person,
          firm: approved.firm,
        });
        // The artifact filed beside that echo carries the body and subject written for the same recipient.
        const artifact = h.filed.get(String(entry.artifactId))!;
        expect(artifact.content).toBe(DRAFTS[approved.contact]!.body);
        expect(artifact.title).toBe(DRAFTS[approved.contact]!.subject);
      }

      // Many-save: one record per filed member, each with its approved recipient and that recipient's artifact.
      expect(end.saved).toEqual(
        end.filed.map((entry) => {
          const approved = approvedOf.get(String(entry.to))!;
          return {
            key: approved.contact,
            artifactId: entry.artifactId,
            mail: approved.mail,
            person: approved.person,
            firm: approved.firm,
            channel: "example-channel",
            boundTo: RUN.id,
            cinatraAgentRunId: RUN.id,
          };
        }),
      );
      for (const record of end.saved) {
        expect(h.filed.get(String(record.artifactId))!.content).toBe(DRAFTS[String(record.key)]!.body);
      }
      // No address the model wrote reached a filed or saved entry.
      const reached = JSON.stringify([end.filed, end.saved]);
      expect(reached).not.toContain("ada@elsewhere.example");
      expect(end.saved.filter((r) => r.mail === "ben@approved.example").map((r) => r.key)).toEqual(["p-2"]);
    });
  }

  // red-first-pin: a draft whose recipient is not approved is refused
  it("a draft whose recipient is not approved is refused, and nothing is filed or saved", async () => {
    const stranger: Draft = { to: "p-9", mail: "eve@elsewhere.example", subject: "For Eve", body: "Body written for p-9" };
    putObject(DRAFTS_ID, LIST_TYPE, {
      bundle: { drafts: [DRAFTS["p-3"], stranger, DRAFTS["p-1"], DRAFTS["p-2"]].map((d) => structuredClone(d)) },
    });
    const end = await runFlow();
    expect(end).toEqual({
      stoppedAt: "bind",
      status: 403,
      error: 'list_bind: member 2 has the key "p-9", which is not in the authority list',
    });
    expect(h.materializeToolArtifact).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  // red-first-pin: an approved recipient the drafts leave out is refused
  it("an approved recipient the drafts leave out is refused, and nothing is filed or saved", async () => {
    putObject(DRAFTS_ID, LIST_TYPE, { bundle: { drafts: [DRAFTS["p-3"], DRAFTS["p-1"]].map((d) => structuredClone(d)) } });
    const end = await runFlow();
    expect(end).toEqual({
      stoppedAt: "bind",
      status: 403,
      error: 'list_bind: the authority entry with the key "p-2" has no member',
    });
    expect(h.materializeToolArtifact).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });
});
