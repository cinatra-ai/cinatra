/**
 * agent_creation_request store — withdrawal by the author (cinatra#6427).
 *
 *   - `withdrawAgentCreationRequestCas` moves proposed → withdrawn and writes
 *     the audit record in ONE statement, guarded by the organization, the author
 *     and `status = 'proposed'`; another member's call, or a row a decision
 *     already left, does not land and leaves no record.
 *   - A withdrawn row cannot be approved: the decide CAS refuses it.
 *   - An edit that read the row while it was rejected does not reopen it once it
 *     is withdrawn: the edit's own UPDATE needs `rejected`.
 *
 * Pattern: mock `postgres-sync` to capture the SQL and return canned results
 * per call, as the store's other tests do.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const capturedQueries: Array<{ text: string; values: unknown[] }> = [];
type CannedResult = { rows: Array<Record<string, unknown>>; rowCount: number };
let cannedResults: CannedResult[] = [];

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: vi.fn((opts: { queries: Array<{ text: string; values?: unknown[] }> }) =>
    opts.queries.map((q) => {
      capturedQueries.push({ text: q.text, values: q.values ?? [] });
      return cannedResults.shift() ?? { rows: [], rowCount: 0 };
    }),
  ),
}));
vi.mock("@/lib/database", () => ({
  ensurePostgresSchema: vi.fn(),
  postgresSchema: "cinatra_test",
  getPostgresConnectionString: vi.fn(() => "postgres://stub"),
}));

import {
  decideAgentCreationRequestCas,
  editRejectedRequest,
  withdrawAgentCreationRequestCas,
  InvalidStateTransitionError,
} from "@/lib/agent-creation-requests-store";

function dbRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "req-1",
    org_id: "org-1",
    author_id: "user-author",
    package_slug: "test-agent",
    package_name: "@test/test-agent",
    package_version: "0.1.0",
    status: "proposed",
    proposal_snapshot: { oas: {}, packageJson: {}, skillMd: null },
    review_report: null,
    snapshot_hash: "hash-1",
    resolved_approver_ids: null,
    decided_by: null,
    decided_at: null,
    rejection_reason: null,
    publish_result: null,
    notification_state: null,
    created_at: "2026-12-22T11:00:00.000Z",
    updated_at: "2026-12-22T11:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedQueries.length = 0;
  cannedResults = [];
});

const AUDIT = {
  organizationId: "org-1",
  actorPrincipalId: "user-author",
  actorPrincipalType: "human",
  authSource: "ui",
  resourceType: "agent_creation_request",
  resourceId: "req-1",
  operation: "withdraw",
  decision: "allowed",
  metadata: { packageName: "@test/test-agent", token: "never stored" },
} as const;

describe("withdrawAgentCreationRequestCas", () => {
  it("moves the author's open proposal and writes its audit record in one guarded statement", () => {
    cannedResults = [
      { rows: [], rowCount: 1 },
      { rows: [dbRow({ status: "withdrawn", decided_at: "2026-12-22T12:00:00.000Z" })], rowCount: 1 },
    ];
    expect(withdrawAgentCreationRequestCas, "the store exports it").toBeTypeOf("function");
    const row = withdrawAgentCreationRequestCas({ id: "req-1", orgId: "org-1", authorId: "user-author", expectedUpdatedAt: "2026-12-22T11:00:00.000Z", audit: AUDIT });

    expect(row?.status).toBe("withdrawn");
    expect(row?.decidedBy).toBeNull();
    // The write, then the read of the row: no other statement writes anything.
    expect(capturedQueries).toHaveLength(2);
    expect(capturedQueries[1]!.text).toMatch(/^SELECT /);
    const { text, values } = capturedQueries[0]!;
    // Each placeholder by its value, so none can take another's place.
    const filled = text.replace(/\$(\d+)/g, (_, n: string) => `<${String(values[Number(n) - 1])}>`).replace(/\s+/g, " ");
    expect(filled).toMatch(
      /^WITH withdrawn AS \( UPDATE "cinatra_test"\."agent_creation_request" SET status = 'withdrawn', decided_by = NULL, /,
    );
    expect(filled).toContain(
      "WHERE id = <req-1> AND org_id = <org-1> AND author_id = <user-author> AND status = 'proposed' AND date_trunc('milliseconds', updated_at) = <2026-12-22T11:00:00.000Z>::timestamptz RETURNING id )",
    );
    const insert = /INSERT INTO "cinatra_test"\."audit_events" \(([^)]*)\) SELECT (.*) WHERE EXISTS \(SELECT 1 FROM withdrawn\)$/.exec(
      text.replace(/\s+/g, " "),
    );
    expect(insert, "the record is written only when the row moved").not.toBeNull();
    // A column's value is the one its own place in the SELECT names.
    const selected = insert![2]!.split(", ").map((term) => values[Number(/^\$(\d+)::/.exec(term)![1]) - 1]);
    const columns = insert![1]!.split(", ");
    expect(selected).toHaveLength(columns.length);
    const record = Object.fromEntries(columns.map((column, i) => [column, selected[i]]));
    expect(record).toMatchObject({
      organization_id: "org-1",
      actor_principal_id: "user-author",
      actor_principal_type: "human",
      auth_source: "ui",
      resource_type: "agent_creation_request",
      resource_id: "req-1",
      operation: "withdraw",
      decision: "allowed",
      run_id: null,
      // The same keys are left out as in every other audit record.
      metadata: JSON.stringify({ packageName: "@test/test-agent" }),
    });
  });

  it("another member's call, a row that already left proposed, or one that was filed again does not land", () => {
    cannedResults = [{ rows: [], rowCount: 0 }];
    expect(withdrawAgentCreationRequestCas, "the store exports it").toBeTypeOf("function");
    expect(
      withdrawAgentCreationRequestCas({ id: "req-1", orgId: "org-1", authorId: "user-other", expectedUpdatedAt: "2026-12-22T11:00:00.000Z", audit: AUDIT }),
    ).toBeNull();
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]!.values.slice(-4)).toEqual(["req-1", "org-1", "user-other", "2026-12-22T11:00:00.000Z"]);
  });
});

describe("a withdrawn proposal cannot be approved", () => {
  it("the decide CAS refuses it before any write", () => {
    cannedResults = [{ rows: [dbRow({ status: "withdrawn" })], rowCount: 1 }];
    expect(() =>
      decideAgentCreationRequestCas({
        id: "req-1",
        orgId: "org-1",
        decidedBy: "user-admin",
        decision: "approve",
        expectedSnapshotHash: "hash-1",
      }),
    ).toThrow(InvalidStateTransitionError);
    expect(capturedQueries.filter((q) => /^UPDATE/.test(q.text))).toHaveLength(0);
  });

  it("an edit that read the row while it was rejected does not reopen it", () => {
    // Between the read and the write another edit reopened it and its author withdrew it.
    cannedResults = [
      { rows: [dbRow({ status: "rejected" })], rowCount: 1 },
      { rows: [], rowCount: 0 },
      { rows: [dbRow({ status: "withdrawn" })], rowCount: 1 },
    ];
    expect(() =>
      editRejectedRequest({ id: "req-1", orgId: "org-1", authorId: "user-author", newSnapshot: { oas: {}, packageJson: {} } as never }),
    ).toThrow(InvalidStateTransitionError);
    const update = capturedQueries.find((q) => /^UPDATE/.test(q.text));
    expect(update?.text).toMatch(/AND status = 'rejected'$/);
  });
});
