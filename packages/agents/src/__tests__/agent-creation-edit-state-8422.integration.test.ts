// cinatra#8422 — an edit is written only to the request it was based on, on Postgres:
// what happens to the request while the edit is in review stays as it is.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const hooks = vi.hoisted(() => ({ ran: 0, wrong: [] as unknown[], review: () => {}, duringReview: null as null | (() => Promise<void>), beforeUpdate: null as null | (() => Promise<void>) }));
vi.mock("../agent-creation-review", () => ({
  handleAgentCreationReview: vi.fn(async () => {
    hooks.review();
    const run = hooks.duringReview;
    hooks.duringReview = null;
    await run?.();
    return { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };
  }),
}));
// The write of an edit begins here, after the edit has read that the request is rejected.
vi.mock("@/lib/extension-submission-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-submission-limits")>();
  const writeSubmission: typeof actual.writeSubmission = async (author, write) => {
    const run = hooks.beforeUpdate;
    hooks.beforeUpdate = null;
    await run?.();
    return actual.writeSubmission(author, write);
  };
  return { ...actual, writeSubmission };
});

import {
  createAgentCreationRequest,
  decideAgentCreationRequestCas,
  editRejectedRequest,
  markAgentCreationRequestNotificationSent,
  readAgentCreationRequestById,
} from "@/lib/agent-creation-requests-store";
import { getPooledDb } from "@/lib/db/pooled";
import type { SubmissionLimitRefusal } from "@/lib/extension-submission-limits";
import { handleAgentCreationRequestEdit } from "../mcp/agent-creation-request-handlers";

const ORG = `org-${randomUUID()}`;
const AUTHOR = `author-${randomUUID()}`;
const CHANGED =
  "The proposal changed since this edit began. Nothing was saved. Read the proposal again, then send the edit again.";
/** The same where the request can no longer be edited. */
const CHANGED_AND_CLOSED = "The proposal changed since this edit began. Nothing was saved. Read the proposal again.";
const oas = { agentspec_version: "26.1.0", component_type: "Flow", name: "tide notes" };

/** What the store wrote; no limit is set here (cinatra#8895). */
function written<T extends object>(answer: T | SubmissionLimitRefusal): T {
  if ("limit" in answer) throw new Error(answer.error);
  return answer as T;
}
async function rejected() {
  const slug = `tide-${randomUUID().slice(0, 8)}`;
  const row = written(await createAgentCreationRequest({
    orgId: ORG, authorId: AUTHOR, packageSlug: slug, packageName: `@quarry/${slug}`, packageVersion: "0.1.0",
    proposalSnapshot: { oas, packageJson: { name: `@quarry/${slug}`, version: "0.1.0", license: "MIT" }, skillMd: null },
    reviewReport: { ok: true, blockers: [], reviewId: "first" },
  }));
  reject(row.id);
  return row.id;
}
const decide = (id: string, decision: "approve" | "reject") =>
  decideAgentCreationRequestCas({
    id, orgId: ORG, decidedBy: "user-admin", decision, reason: "no", expectedSnapshotHash: readAgentCreationRequestById(id, ORG)!.snapshotHash,
  });
const reject = (id: string) => decide(id, "reject");
const oneEdit = new AsyncLocalStorage<{ ran: number }>();
hooks.review = () => {
  hooks.ran++;
  oneEdit.getStore()!.ran++;
};
/** Send an edit; none here is refused before its review, so each runs exactly one, also one inside another. */
const edit = async (id: string, packageVersion: string) => {
  const call = { ran: 0 };
  const answer = await oneEdit.run(call, () =>
    handleAgentCreationRequestEdit({
      primitiveName: "agent_creation_request_edit", input: { id, packageVersion },
      actor: { actorType: "human", source: "ui", userId: AUTHOR, organizationId: ORG, platformRole: "member" }, mode: "deterministic",
    } as never).catch((e: unknown) => ({ thrown: String(e) })),
  );
  if (call.ran !== 1) hooks.wrong.push({ packageVersion, ran: call.ran });
  return answer;
};
/** How many checks the author ran; a late edit whose filing is refused counts too, for every process. */
const checks = async () => {
  const { rows } = await getPooledDb({ name: "edit-state-8422-test" }).query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "${process.env.SUPABASE_SCHEMA?.trim() || "cinatra"}"."extension_submission_check" WHERE org_id = $1`,
    [ORG],
  );
  return rows[0]!.n;
};
const reviewId = (id: string) => (readAgentCreationRequestById(id, ORG)!.reviewReport as { reviewId: string }).reviewId;

describe.skipIf(!process.env.CINATRA_TEST_DB_URL)("an edit and what happens to its request meanwhile", () => {
  let counted = 0;
  beforeEach(async () => {
    Object.assign(hooks, { ran: 0, duringReview: null, beforeUpdate: null });
    counted = await checks();
  });
  // In every test here: a review that ran was counted, and one that was counted ran once.
  afterEach(async () => {
    expect(hooks.wrong.splice(0), "edits that did not run exactly one review").toEqual([]);
    expect(hooks.ran, "reviews that ran, against reviews that were counted").toBe((await checks()) - counted);
  });

  it("control: two edits one after the other are both saved, and each counts as a check", async () => {
    const id = await rejected();
    const before = await checks();
    await edit(id, "0.2.0");
    reject(id);
    // The decision recorded its notice; the edit takes the record away, so the next decision sends one again.
    expect(readAgentCreationRequestById(id, ORG)!.notificationState).toMatchObject({ decision: "rejected" });
    await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "proposed", packageVersion: "0.3.0", notificationState: null });
    expect(await checks()).toBe(before + 2);
  });

  it("an edit that ran and was rejected while another edit was in review keeps its review", async () => {
    const id = await rejected();
    let between = "";
    const before = await checks();
    hooks.duringReview = async () => {
      await edit(id, "0.2.0");
      reject(id);
      between = reviewId(id);
    };
    const answer = await edit(id, "0.3.0");
    expect(reviewId(id)).toBe(between);
    expect(await checks()).toBe(before + 2);
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "rejected", packageVersion: "0.2.0" });
    expect(answer).toEqual({ error: CHANGED });
  });

  it("an edit that was filed and waits for its decision stays, and the late edit is told", async () => {
    const id = await rejected();
    const before = await checks();
    hooks.duringReview = async () => void (await edit(id, "0.2.0"));
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "proposed", packageVersion: "0.2.0" });
    expect(await checks()).toBe(before + 2);
    expect(answer).toEqual({ error: CHANGED_AND_CLOSED });
  });

  it("the same holds when the other edit filed the same content again and its review found the same", async () => {
    const id = await rejected();
    // The report the late edit is based on comes from a review too, at the same moment as the next one.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => void vi.useRealTimers());
    await edit(id, "0.1.0");
    reject(id);
    const { proposalSnapshot, snapshotHash } = readAgentCreationRequestById(id, ORG)!;
    const before = await checks();
    hooks.duringReview = async () => {
      await edit(id, "0.1.0");
      reject(id);
    };
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "rejected", proposalSnapshot, snapshotHash });
    expect(await checks()).toBe(before + 2);
    expect(answer).toEqual({ error: CHANGED });
  });

  it("a request that was edited and approved between the edit's check and its write stays approved", async () => {
    const id = await rejected();
    const before = await checks();
    // The edit has checked that the request is rejected; another edit and an approval land before it writes.
    hooks.beforeUpdate = async () => {
      const cur = readAgentCreationRequestById(id, ORG)!;
      await editRejectedRequest({
        id, orgId: ORG, authorId: AUTHOR, basedOn: cur, newSnapshot: cur.proposalSnapshot, newReviewReport: cur.reviewReport, packageVersion: "0.2.0",
      });
      decide(id, "approve");
      expect(readAgentCreationRequestById(id, ORG)!.status).toBe("approved");
    };
    const answer = await edit(id, "0.3.0");
    expect(readAgentCreationRequestById(id, ORG)).toMatchObject({ status: "approved", packageVersion: "0.2.0", decidedBy: "user-admin" });
    expect(await checks()).toBe(before + 1);
    expect(answer).toEqual({ error: CHANGED_AND_CLOSED });
  });

  it.each([
    { ends: "ROLLBACK", what: "is not saved: the record is written then", kept: true },
    { ends: "COMMIT", what: "is saved: its next decision sends a notice of its own", kept: false },
  ])("the record of a sent notice waits for an edit that is being written, and the process goes on; the edit $what", async ({ ends, kept }) => {
    const id = await rejected();
    const { decision, claimedAt } = readAgentCreationRequestById(id, ORG)!.notificationState as { decision: "rejected"; claimedAt: string };
    const writing = await getPooledDb({ name: "edit-state-8422-test" }).connect();
    let stored: Promise<void> | undefined;
    let recorded = false;
    try {
      await writing.query("BEGIN");
      await writing.query(
        `UPDATE "${process.env.SUPABASE_SCHEMA?.trim() || "cinatra"}"."agent_creation_request" SET status = 'proposed', notification_state = NULL WHERE id = $1`,
        [id],
      );
      const start = performance.now();
      stored = markAgentCreationRequestNotificationSent({ id, orgId: ORG, decision, claimedAt });
      expect(performance.now() - start, "the call gives the process back at once").toBeLessThan(1_000);
      void stored.then(() => (recorded = true));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(recorded, "the record waits for the edit").toBe(false);
    } finally {
      await writing.query(ends);
      writing.release();
    }
    await stored;
    expect(readAgentCreationRequestById(id, ORG)!.notificationState).toEqual(kept ? { decision, claimedAt, sentAt: expect.any(String) } : null);
  });
});
