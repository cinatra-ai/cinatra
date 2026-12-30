// cinatra#8422 — an edit is written only to the request it was based on, on Postgres:
// what happens to the request while the edit is in review stays as it is.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ duringReview: null as null | (() => Promise<void>), beforeUpdate: null as null | (() => void) }));
vi.mock("../agent-creation-review", () => ({
  handleAgentCreationReview: vi.fn(async () => {
    const run = hooks.duringReview;
    hooks.duringReview = null;
    await run?.();
    return { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };
  }),
}));
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) => {
      if (hooks.beforeUpdate && input.queries.some((q) => /UPDATE[\s\S]*SET proposal_snapshot/.test(q.text))) {
        const run = hooks.beforeUpdate;
        hooks.beforeUpdate = null;
        run();
      }
      return actual.runPostgresQueriesSync(input);
    },
  };
});

import {
  createAgentCreationRequest,
  decideAgentCreationRequestCas,
  editRejectedRequest,
  readAgentCreationRequestById,
} from "@/lib/agent-creation-requests-store";
import { readMetadataValueFromDatabase } from "@/lib/database";
import { handleAgentCreationRequestEdit } from "../mcp/agent-creation-request-handlers";

const ORG = `org-${randomUUID()}`;
const AUTHOR = `author-${randomUUID()}`;
const CHANGED =
  "The proposal changed since this edit began. Nothing was saved. Read the proposal again, then send the edit again.";
/** The same where the request can no longer be edited. */
const CHANGED_AND_CLOSED = "The proposal changed since this edit began. Nothing was saved. Read the proposal again.";
const FIRST = "2026-01-01T00:00:00.000Z";
const oas = { agentspec_version: "26.1.0", component_type: "Flow", name: "tide notes" };

function rejected() {
  const slug = `tide-${randomUUID().slice(0, 8)}`;
  const row = createAgentCreationRequest({
    orgId: ORG, authorId: AUTHOR, packageSlug: slug, packageName: `@quarry/${slug}`, packageVersion: "0.1.0",
    proposalSnapshot: { oas, packageJson: { name: `@quarry/${slug}`, version: "0.1.0", license: "MIT" }, skillMd: null },
    reviewReport: { ok: true, blockers: [], reviewRuns: [FIRST] },
  });
  reject(row.id);
  return row.id;
}
const decide = (id: string, decision: "approve" | "reject") =>
  decideAgentCreationRequestCas({
    id, orgId: ORG, decidedBy: "user-admin", decision, reason: "no", expectedSnapshotHash: readAgentCreationRequestById(id, ORG)!.snapshotHash,
  });
const reject = (id: string) => decide(id, "reject");
const edit = (id: string, packageVersion: string) =>
  handleAgentCreationRequestEdit({
    primitiveName: "agent_creation_request_edit", input: { id, packageVersion },
    actor: { actorType: "human", source: "ui", userId: AUTHOR, organizationId: ORG, platformRole: "member" }, mode: "deterministic",
  } as never).catch((e: unknown) => ({ thrown: String(e) }));
/** The author's review runs whose filing was refused: the review limit counts them beside the requests'. */
const refusedRuns = () => readMetadataValueFromDatabase<string[]>(`agent_creation_blocked_review_runs:${JSON.stringify([ORG, AUTHOR])}`, []);
const runsOf = (id: string) => (readAgentCreationRequestById(id, ORG)!.reviewReport as { reviewRuns: string[] }).reviewRuns;

describe.skipIf(!process.env.CINATRA_TEST_DB_URL)("an edit and what happens to its request meanwhile", () => {
  beforeEach(() => Object.assign(hooks, { duringReview: null, beforeUpdate: null }));

  it("control: two edits one after the other keep all three review runs", async () => {
    const id = rejected();
    await edit(id, "0.2.0");
    reject(id);
    await edit(id, "0.3.0");
    expect(runsOf(id)).toHaveLength(3);
  });

  it("an edit that ran and was rejected while another edit was in review keeps its review run", async () => {
    const id = rejected();
    let between: string[] = [];
    const refusedBefore = refusedRuns().length;
    hooks.duringReview = async () => {
      await edit(id, "0.2.0");
      reject(id);
      between = runsOf(id);
    };
    const answer = await edit(id, "0.3.0");
    expect(between).toHaveLength(2);
    expect(runsOf(id)).toEqual(between);
    // The run of the late edit counts too, for every process.
    expect(refusedRuns()).toHaveLength(refusedBefore + 1);
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "rejected", packageVersion: "0.2.0" });
    expect(answer).toEqual({ error: CHANGED });
  });

  it("an edit that was filed and waits for its decision stays, and the late edit is told", async () => {
    const id = rejected();
    const refusedBefore = refusedRuns().length;
    hooks.duringReview = async () => void (await edit(id, "0.2.0"));
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "proposed", packageVersion: "0.2.0" });
    expect(runsOf(id)).toHaveLength(2);
    expect(refusedRuns()).toHaveLength(refusedBefore + 1);
    expect(answer).toEqual({ error: CHANGED_AND_CLOSED });
  });

  it("the same holds when the other edit filed the same content again", async () => {
    const id = rejected();
    const { proposalSnapshot, snapshotHash } = readAgentCreationRequestById(id, ORG)!;
    const refusedBefore = refusedRuns().length;
    hooks.duringReview = async () => {
      await edit(id, "0.1.0");
      reject(id);
    };
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "rejected", proposalSnapshot, snapshotHash });
    expect(runsOf(id)).toHaveLength(2);
    expect(refusedRuns()).toHaveLength(refusedBefore + 1);
    expect(answer).toEqual({ error: CHANGED });
  });

  it("a request that was edited and approved between the edit's check and its write stays approved", async () => {
    const id = rejected();
    const refusedBefore = refusedRuns().length;
    // The edit has checked that the request is rejected; another edit and an approval land before it writes.
    hooks.beforeUpdate = () => {
      const cur = readAgentCreationRequestById(id, ORG)!;
      editRejectedRequest({
        id, orgId: ORG, authorId: AUTHOR, basedOn: cur, newSnapshot: cur.proposalSnapshot, newReviewReport: cur.reviewReport, packageVersion: "0.2.0",
      });
      decide(id, "approve");
      expect(readAgentCreationRequestById(id, ORG)!.status).toBe("approved");
    };
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "approved", packageVersion: "0.2.0", decidedBy: "user-admin" });
    expect(refusedRuns()).toHaveLength(refusedBefore + 1);
    expect(answer).toEqual({ error: CHANGED_AND_CLOSED });
  });
});
