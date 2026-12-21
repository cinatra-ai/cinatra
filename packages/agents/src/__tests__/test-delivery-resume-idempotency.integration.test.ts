/**
 * Transport-level resume idempotency / replay hazard — REAL store, REAL handler
 * seam (cinatra#1947).
 *
 * The follow-up the issue prescribed: the run-scoped test-delivery send ledger's
 * exactly-once guarantee is only as strong as (a) the atomic claim fence on
 * (run_id, submission_id) and (b) the settle CAS on the `sending → terminal`
 * transition. A mock ledger MASKS exactly these windows — the ON CONFLICT DO
 * NOTHING claim and the `WHERE status = 'sending'` settle are Postgres semantics,
 * not JS. So this drives them against a REAL `agent_run_test_sends` table on a
 * lane-unique database, inside the run-bound mcpRequestContextStorage frame
 * /api/agents/passthrough establishes.
 *
 * The ONLY stub is the transport `TestDeliverySendPort` — the real Gmail/Resend
 * egress + the objects-store reconcile query (the same injectable seam the
 * primitive's own unit test and the authz-relocation integration test use). It is
 * a COUNTING port: every assertion pins how many outbound sends / reconciles
 * actually happened, so "replayed resume never re-sends" is proven by count, not
 * by inspection.
 *
 * Composition with email-connector#35: the lease-expiry reconcile confirms a
 * crashed claim by querying the persisted (submissionId, draftId) correlation on
 * the sent-email objects. #35 makes that correlation durable + type-safe on the
 * connector facade; here we simulate its "sent" verdict and prove the crashed
 * claim settles idempotently to `sent` WITHOUT a second outbound send — the read
 * side of the same guarantee #35 makes durable on the write side.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (mirrors the sibling integration
 * suites). Provisions its OWN schema so the run is fully self-contained on a fresh
 * lane database:
 *   pnpm --filter @cinatra-ai/agents test:integration \
 *     -- src/__tests__/test-delivery-resume-idempotency.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { getOrCreateByUniqueKey } from "./__fixtures__/integration-fixture-helpers";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import {
  setTestDeliverySendPort,
  type TestDeliverySendPort,
} from "../test-delivery-send-port";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  typeof dbUrl === "string" &&
  dbUrl.length > 0 &&
  !isPlaceholderDbUrl(dbUrl);

// The ORM (packages/agents/src/schema.ts) qualifies every table under the schema
// named by SUPABASE_SCHEMA (default "cinatra"). Provision that exact schema.
const SCHEMA = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
// The gate-owning agent package below is a GLOBALLY UNIQUE `agent_templates.
// package_name`, and the sibling suite
// `test-delivery-send-authz-relocation.integration.test.ts` needs a template
// under that SAME name (the send-authz gate keys on the binding-ID owner
// package, so neither suite can substitute its own). One row therefore serves
// both suites — so both anchor it to the SAME fixture org. cinatra#2485 C makes
// a template's install scope its run authority, and a template that two orgs
// took turns claiming would refuse whichever suite ran second. Sharing the org
// is the honest model for a shared row; it is NOT a fixture that reassigns
// ownership (the store deliberately LOCKS owner_level/owner_id once
// `first_run_at` is set — see `updateAgentTemplate`).
const SHARED_TEST_DELIVERY_ORG = "org-test-delivery-fixture";
const ORG = SHARED_TEST_DELIVERY_ORG;
// cinatra#1939 wave 2 / #1940 P3: createAgentRun now runs under guardOrgMutation
// and REQUIRES a host-minted authority; the guard also reads the org's
// lifecycle from `public."organization"` — this DB-gated suite needs an
// ACTIVE org row for ORG for the guarded writes to pass at runtime (seeded in
// beforeAll / cleaned up in afterAll below).
const AUTH = { orgId: ORG, can: () => true };
// The gate-owning agent package (binding-ID owner of the test-delivery renderer);
// the send-authz gate admits ONLY a run whose package hosts the gate (#1958).
const GATE_OWNER_PKG = "@example-org/older-delivery-agent";
const RENDERER_SHIPPER_PKG = "@example-org/older-artifacts-pack";

// The gate-owning agent and the pack that ships its renderer are made-up packs
// installed at RUNTIME: since cinatra#3828 no pinned pack declares a binding of the
// test-delivery-input kind, so the gate this suite proves is declared the way an older
// pack installed at runtime declares it, through a manifest in the agent runtime mount
// that the host's merged binding snapshot reads (the same source the send-authz gate
// reads). The ledger, the authz decision and the handler stay real.
let mountRoot: string | null = null;
let previousDataRoot: string | undefined;

async function installOlderPacksAtRuntime(): Promise<void> {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = await import("node:path");
  mountRoot = mkdtempSync(nodePath.join(tmpdir(), "older-delivery-mount-"));
  const dir = nodePath.join(mountRoot, ".agent-mount", "example-org", "older-artifacts-pack");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    nodePath.join(dir, "package.json"),
    JSON.stringify({
      name: RENDERER_SHIPPER_PKG,
      cinatra: {
        fieldRenderers: [{ id: `${GATE_OWNER_PKG}:input`, kind: "test-delivery-input", priority: 80 }],
      },
    }),
  );
  previousDataRoot = process.env.CINATRA_EXTENSION_DATA_ROOT;
  process.env.CINATRA_EXTENSION_DATA_ROOT = mountRoot;
  const { __clearInstalledFieldRendererBindingsCache } = await import("../field-renderer-bindings.server");
  __clearInstalledFieldRendererBindingsCache();
}

async function removeOlderPacksFromRuntime(): Promise<void> {
  if (previousDataRoot === undefined) delete process.env.CINATRA_EXTENSION_DATA_ROOT;
  else process.env.CINATRA_EXTENSION_DATA_ROOT = previousDataRoot;
  const { __clearInstalledFieldRendererBindingsCache } = await import("../field-renderer-bindings.server");
  __clearInstalledFieldRendererBindingsCache();
  if (mountRoot) {
    const { rmSync } = await import("node:fs");
    rmSync(mountRoot, { recursive: true, force: true });
    mountRoot = null;
  }
}
const PLAN_DRAFT_IDS = ["draft-1", "draft-2"];

type Store = typeof import("../store");
type Ledger = typeof import("../agent-run-test-sends");
type Handlers = Record<string, (req: Record<string, unknown>) => Promise<unknown>>;

let store: Store;
let ledger: Ledger;
let handlers: Handlers;
let pg: Client;

// COUNTING transport port. reconcileOutcome is set per-test to simulate the
// objects-store verdict (email-connector#35's persisted correlation → "sent",
// or an unconfirmable send → "unknown").
const calls = { prepare: 0, perform: 0, reconcile: 0 };
let reconcileOutcome: "sent" | "unknown" = "unknown";

const countingPort: TestDeliverySendPort = {
  prepareSend: async (p) => {
    calls.prepare += 1;
    return { ok: true, recipientEmail: p.recipientEmail, selectedDraftIds: [...PLAN_DRAFT_IDS] };
  },
  performSend: async (p) => {
    calls.perform += 1;
    return {
      ok: true,
      sentTo: p.recipientEmail,
      sentCount: p.selectedDraftIds.length,
      deliveredDraftIds: [...p.selectedDraftIds],
      message: `Test email sent to ${p.recipientEmail}.`,
    };
  },
  reconcile: async () => {
    calls.reconcile += 1;
    return reconcileOutcome;
  },
};

async function provisionSchema(client: Client): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
  // Run the authoritative bootstrap DDL (the same leaf the migrations mirror) so
  // the table shapes never drift from production. Only structural statements;
  // tolerate the handful of seed statements that reference not-yet-seeded rows on
  // a fresh empty schema (the _fixture.ts precedent).
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(SCHEMA));
}

beforeAll(async () => {
  if (!hasDb) return;
  pg = new Client({ connectionString: dbUrl });
  await pg.connect();
  await provisionSchema(pg);
  await pg.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG, ORG, ORG],
  );

  store = await import("../store");
  ledger = await import("../agent-run-test-sends");
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  handlers = createAgentBuilderPrimitiveHandlers() as Handlers;
  setTestDeliverySendPort(countingPort);
  await installOlderPacksAtRuntime();
});

afterAll(async () => {
  if (!hasDb) return;
  setTestDeliverySendPort(null);
  await removeOlderPacksFromRuntime();
  await pg.query(`DELETE FROM public."member" WHERE "userId" = ANY($1)`, [seededUsers]).catch(() => {});
  await pg.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [seededUsers]).catch(() => {});
  // The SHARED fixture org is deliberately NOT deleted: the sibling suite anchors
  // the same shared template to it, and tearing it down would leave that template
  // pointing at a vanished org. Same permanently-seeded convention as the
  // `org-test` fixture in store-org-required.integration.test.ts ("the row is
  // never deleted so no suite can pull it out from under another"). The
  // per-test users above ARE suite-owned, so those are cleaned up.
  await pg.end();
});

beforeEach(() => {
  calls.prepare = 0;
  calls.perform = 0;
  calls.reconcile = 0;
  reconcileOutcome = "unknown";
});

// cinatra#2485 C — the template's INSTALL SCOPE is what authorizes a run, so the
// fixture agent is anchored to the shared fixture org (see
// SHARED_TEST_DELIVERY_ORG). Whichever of the two suites runs first CREATES the
// row already anchored; the second reuses it as-is.
async function getOrCreateTemplate(packageName: string): Promise<string> {
  // Same unique-key race as the sibling suite
  // (test-delivery-send-authz-relocation.integration.test.ts): both resolve THIS
  // row by its globally-unique `package_name`, so the create must tolerate a
  // concurrent winner instead of erroring out of fixture setup.
  const row = await getOrCreateByUniqueKey<{ id: string }>({
    read: () => store.readAgentTemplateByPackageName(packageName),
    create: () =>
      store.createAgentTemplate({
        id: `t_${randomUUID()}`,
        name: `td-idem-${randomUUID().slice(0, 8)}`,
        sourceNl: "test",
        compiledPlan: [],
        inputSchema: {},
        approvalPolicy: { steps: [] },
        packageName,
        orgId: ORG,
      }),
  });
  const templateId = row.id;
  // REPAIR-ONLY, and ONLY for a row that is scope-less on ALL THREE columns —
  // the exact shape `withDeterminateInstallScope` stamps at write time. A
  // per-column COALESCE would be WRONG: it would silently adopt a PARTIAL tuple
  // (`owner_level='team'` with a null org, or `owner_id=''`) into a valid-looking
  // org anchor and could admit an actor the real scope never authorized. It also
  // never moves an already-anchored template — reassigning ownership is exactly
  // what the store forbids after first run, and a fixture must not model
  // something production refuses. The read-back below turns every other shape
  // (partial, or anchored to a foreign org) into a LOUD fixture failure.
  await pg.query(
    `UPDATE "${SCHEMA}".agent_templates
        SET org_id = $2, owner_level = 'organization', owner_id = $2
      WHERE id = $1
        AND org_id IS NULL AND owner_level IS NULL AND owner_id IS NULL`,
    [templateId, ORG],
  );
  const { rows: anchorRows } = await pg.query<{
    org_id: string | null; owner_level: string | null; owner_id: string | null;
  }>(
    `SELECT org_id, owner_level, owner_id FROM "${SCHEMA}".agent_templates WHERE id = $1`,
    [templateId],
  );
  const anchor = anchorRows[0];
  if (
    !anchor || anchor.org_id !== ORG
    || anchor.owner_level !== "organization" || anchor.owner_id !== ORG
  ) {
    throw new Error(
      `fixture: the shared template for ${packageName} carries a foreign or partial `
      + `install scope ${JSON.stringify(anchor)} — expected org-scoped to ${ORG}. `
      + `Refusing to reassign an owned template; clear the row or use a clean schema.`,
    );
  }
  return templateId;
}

// cinatra#2485 C — the run-scope gate re-resolves a run's `run_by` LIVE against
// better-auth (`resolveOrgRoleForUser`), so a synthetic run owner with no
// membership row is refused as cross-org. Every run below carries a fresh random
// human, so each one is seeded as a REAL member of ORG first (the pattern
// `lifecycle-repair-dispatch.integration.test.ts` documents: "the dispatch-time
// principal gate needs a live-resolvable org role"). `public."user"` /
// `public."member"` are better-auth tables and live UNQUALIFIED in `public`.
const seededUsers: string[] = [];

async function seedMember(userId: string): Promise<void> {
  await pg.query(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $1, $2, false, now(), now()) ON CONFLICT (id) DO NOTHING`,
    [userId, `${userId}@1947-idem.test`],
  );
  await pg.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`,
    [`m-1947-${userId}`, ORG, userId],
  );
  seededUsers.push(userId);
}

async function makeRun(userId: string): Promise<{ runId: string; campaignId: string }> {
  const templateId = await getOrCreateTemplate(GATE_OWNER_PKG);
  await seedMember(userId);
  const campaignId = `camp_${randomUUID()}`;
  const run = await store.createAgentRun({
    id: `r_${randomUUID()}`,
    templateId,
    inputParams: { campaignId },
    orgId: ORG,
    runBy: userId,
  }, AUTH);
  return { runId: run.id, campaignId };
}

function callSend(
  runId: string,
  submissionId: string,
  userId: string,
): Promise<Record<string, unknown>> {
  // Exactly the frame /api/agents/passthrough establishes: the VERIFIED run scope
  // + submission id (never the forgeable ambient runId). The actor is the run
  // owner, so enforceRunAccess's owner short-circuit admits read + execute.
  return mcpRequestContextStorage.run(
    {
      runId: "run-HEADER-FORGED",
      verifiedRunScopeId: runId,
      verifiedSubmissionId: submissionId,
      userId,
      orgId: ORG,
    },
    () =>
      handlers["email_test_delivery_run_send"]({
        primitiveName: "email_test_delivery_run_send",
        input: { recipientEmail: "qa@example.test", selectionMode: "random_initial" },
        actor: { userId, actorType: "model", source: "agent" },
        mode: "agentic",
      }),
  ) as Promise<Record<string, unknown>>;
}

/** Simulate a crash BETWEEN claim and settle: the outbound send already ran but
 *  the settle was lost, so the row is stuck `sending` with an EXPIRED lease. */
async function forceSendingExpired(runId: string, submissionId: string): Promise<void> {
  await pg.query(
    `UPDATE "${SCHEMA}".agent_run_test_sends
       SET status = 'sending', result_json = NULL, lease_expires_at = now() - interval '5 minutes'
     WHERE run_id = $1 AND submission_id = $2`,
    [runId, submissionId],
  );
}

const sub = (): string => `sub_${randomUUID()}`;

describe.skipIf(!hasDb)("test-delivery resume idempotency — real ledger, counting transport (#1947)", () => {
  it("a transport retry of the SAME submission never drives a second outbound send", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    const r1 = await callSend(runId, submissionId, userId);
    expect(r1).toMatchObject({ ok: true, sentTo: "qa@example.test" });
    expect(calls.perform).toBe(1);

    // Replay the EXACT same resume (same submission id) — the terminal row is
    // returned verbatim; performSend is NOT called again.
    const r2 = await callSend(runId, submissionId, userId);
    expect(r2).toMatchObject({ ok: true, sentTo: "qa@example.test" });
    expect(calls.perform).toBe(1);

    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sent");
  });

  it("a replay while the claim lease is LIVE returns send_in_progress — no send", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    // Claimed-then-crashed-before-settle, but within the lease window.
    const claim = await ledger.claimTestSend({
      runId,
      submissionId,
      selectedDraftIds: PLAN_DRAFT_IDS,
      recipientEmail: "qa@example.test",
      leaseSeconds: 120,
    });
    expect(claim.kind).toBe("claimed");

    const r = await callSend(runId, submissionId, userId);
    expect(r).toMatchObject({ reason: "send_in_progress" });
    expect(calls.perform).toBe(0);
    expect(calls.reconcile).toBe(0);

    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sending");
  });

  it("crash between claim and settle → replay reconciles to SENT (email-connector#35 correlation) — exactly one outbound send, one terminal row", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    // The original send: one outbound send, row settled `sent`.
    const r1 = await callSend(runId, submissionId, userId);
    expect(r1).toMatchObject({ ok: true });
    expect(calls.perform).toBe(1);

    // The crash: the outbound already happened, but the settle was lost — the row
    // reverts to `sending` past its lease. This is precisely the window #1947
    // targets.
    await forceSendingExpired(runId, submissionId);

    // The replay: the persisted (submissionId, draftId) correlation that #35 keeps
    // durable lets the reconcile confirm delivery.
    reconcileOutcome = "sent";
    const r2 = await callSend(runId, submissionId, userId);

    expect(r2).toMatchObject({ ok: true });
    // Reconciled, NOT re-sent — the total outbound send count stays exactly one.
    expect(calls.perform).toBe(1);
    expect(calls.reconcile).toBe(1);

    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sent");
  });

  it("crash + replay when reconcile CANNOT confirm → previous_send_unknown, never a blind resend", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    // Claimed with an already-expired lease (crash), and the correlation store
    // cannot confirm delivery for this submission.
    const claim = await ledger.claimTestSend({
      runId,
      submissionId,
      selectedDraftIds: PLAN_DRAFT_IDS,
      recipientEmail: "qa@example.test",
      leaseSeconds: -1,
    });
    expect(claim.kind).toBe("claimed");
    reconcileOutcome = "unknown";

    const r = await callSend(runId, submissionId, userId);
    expect(r).toMatchObject({ reason: "previous_send_unknown" });
    // The unknowable outcome must NEVER auto-resend.
    expect(calls.perform).toBe(0);
    expect(calls.reconcile).toBe(1);

    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sending");
  });

  it("settle CAS: a terminal row is authoritative — a late racing settle is rejected, not a clobber (#1947)", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    const claim = await ledger.claimTestSend({
      runId,
      submissionId,
      selectedDraftIds: ["d1"],
      recipientEmail: "qa@example.test",
      leaseSeconds: 120,
    });
    expect(claim.kind).toBe("claimed");

    // A reconcile confirms delivery and settles `sent` first.
    const first = await ledger.settleTestSend({
      id: claim.row.id,
      status: "sent",
      result: { ok: true, deliveredDraftIds: ["d1"], message: "sent" },
    });
    expect(first?.status).toBe("sent");

    // The original claimer's late performSend returns and reports `failed`
    // (delivered-but-reported-failed). WITHOUT the CAS this would overwrite the
    // reconcile-confirmed `sent` and DROP deliveredDraftIds → a later gate re-entry
    // would double-deliver. The CAS rejects it.
    const second = await ledger.settleTestSend({
      id: claim.row.id,
      status: "failed",
      result: { ok: false, deliveredDraftIds: [], message: "failed" },
    });
    expect(second).toBeNull();

    const row = await ledger.readTestSendBySubmission(runId, submissionId);
    expect(row?.status).toBe("sent");
    // The delivered set survived — no clobber.
    expect((row?.resultJson as { deliveredDraftIds?: unknown } | null)?.deliveredDraftIds).toEqual([
      "d1",
    ]);
  });

  it("priority CAS: a reconcile-confirmed `sent` UPGRADES a transport-reported `failed` even when the failure settled FIRST (#1947)", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    const claim = await ledger.claimTestSend({
      runId,
      submissionId,
      selectedDraftIds: ["d1", "d2"],
      recipientEmail: "qa@example.test",
      leaseSeconds: 120,
    });
    expect(claim.kind).toBe("claimed");

    // The original claimer's slow performSend reports `failed` FIRST — a
    // delivered-but-reported-failed send (nothing in deliveredDraftIds). A
    // symmetric first-writer-wins CAS would freeze this `failed` and, on the next
    // fresh gate re-entry, double-deliver the drafts that actually landed.
    const failedFirst = await ledger.settleTestSend({
      id: claim.row.id,
      status: "failed",
      result: { ok: false, deliveredDraftIds: [], message: "failed" },
    });
    expect(failedFirst?.status).toBe("failed");

    // Then the lease-expiry reconcile confirms delivery from the persisted
    // (submissionId, draftId) correlation and settles `sent`. Priority ordering
    // makes it WIN — the delivery-confirmed terminal is authoritative.
    const sentUpgrade = await ledger.settleTestSend({
      id: claim.row.id,
      status: "sent",
      result: { ok: true, deliveredDraftIds: ["d1", "d2"], message: "sent" },
    });
    expect(sentUpgrade?.status).toBe("sent");

    const row = await ledger.readTestSendBySubmission(runId, submissionId);
    expect(row?.status).toBe("sent");
    // The confirmed delivered set is recorded, so a later gate re-entry suppresses
    // those drafts instead of double-delivering.
    expect((row?.resultJson as { deliveredDraftIds?: unknown } | null)?.deliveredDraftIds).toEqual([
      "d1",
      "d2",
    ]);
  });

  it("concurrent claims for the SAME submission → exactly one claimed, one existing, one row (real ON CONFLICT fence)", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    // Two resumes race the atomic claim at the same instant. ON CONFLICT DO
    // NOTHING fences them: exactly one INSERT wins ("claimed"), the other reads the
    // winning row ("existing"). A mock cannot reproduce Postgres unique-index
    // arbitration on a genuinely concurrent INSERT — this is the fence itself.
    const [a, b] = await Promise.all([
      ledger.claimTestSend({
        runId,
        submissionId,
        selectedDraftIds: PLAN_DRAFT_IDS,
        recipientEmail: "qa@example.test",
        leaseSeconds: 120,
      }),
      ledger.claimTestSend({
        runId,
        submissionId,
        selectedDraftIds: PLAN_DRAFT_IDS,
        recipientEmail: "qa@example.test",
        leaseSeconds: 120,
      }),
    ]);
    expect([a.kind, b.kind].sort()).toEqual(["claimed", "existing"]);
    // Both observe the SAME winning row, and there is exactly one row.
    expect(a.row.id).toBe(b.row.id);
    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
  });

  it("two concurrent resumes of the SAME fresh submission drive exactly one outbound send (claim fence, full handler)", async () => {
    const userId = `u_${randomUUID()}`;
    const { runId } = await makeRun(userId);
    const submissionId = sub();

    // Both resumes run the whole prepare → claim → perform path at once.
    // prepareSend has no side effects (it may run for both); the atomic claim
    // admits exactly ONE to performSend — the loser reads the existing row and
    // returns without sending.
    const [r1, r2] = await Promise.all([
      callSend(runId, submissionId, userId),
      callSend(runId, submissionId, userId),
    ]);

    // Exactly one outbound send across both concurrent resumes; one terminal row.
    expect(calls.perform).toBe(1);
    const rows = await ledger.readTestSendsForRun(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("sent");
    // Neither resume faulted — the loser got a coherent non-sending result (the
    // terminal verbatim or an in-progress banner), never an error, never a resend.
    for (const r of [r1, r2]) expect(r).not.toHaveProperty("error");
  });
});
