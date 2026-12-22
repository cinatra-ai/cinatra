/**
 * agent_creation_request store — withdrawal by the author (cinatra#6427).
 *
 *   - `withdrawAgentCreationRequestCas` moves proposed → withdrawn in ONE
 *     UPDATE guarded by the organization, the author and `status = 'proposed'`;
 *     another member's call, or a row a decision already left, does not land.
 *   - A withdrawn row cannot be approved: the decide CAS refuses it.
 *   - The table's status check takes `withdrawn`, also on a table made before.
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
  listAgentCreationReviewAuthorIds,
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

describe("withdrawAgentCreationRequestCas", () => {
  it("moves the author's open proposal to withdrawn in one guarded UPDATE", () => {
    cannedResults = [
      { rows: [], rowCount: 1 },
      { rows: [dbRow({ status: "withdrawn", decided_at: "2026-12-22T12:00:00.000Z" })], rowCount: 1 },
    ];
    expect(withdrawAgentCreationRequestCas, "the store exports it").toBeTypeOf("function");
    const row = withdrawAgentCreationRequestCas({ id: "req-1", orgId: "org-1", authorId: "user-author" });

    expect(row?.status).toBe("withdrawn");
    expect(row?.decidedBy).toBeNull();
    const update = capturedQueries[0]!;
    expect(update.text).toMatch(/SET status = 'withdrawn'/);
    expect(update.text).toMatch(/WHERE id = \$1 AND org_id = \$2 AND author_id = \$3 AND status = 'proposed'/);
    expect(update.values).toEqual(["req-1", "org-1", "user-author"]);
  });

  it("another member's call, or a row that already left proposed, does not land", () => {
    cannedResults = [{ rows: [], rowCount: 0 }];
    expect(withdrawAgentCreationRequestCas, "the store exports it").toBeTypeOf("function");
    expect(withdrawAgentCreationRequestCas({ id: "req-1", orgId: "org-1", authorId: "user-other" })).toBeNull();
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]!.values).toEqual(["req-1", "org-1", "user-other"]);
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
});

describe("listAgentCreationReviewAuthorIds — every author the review limit counts", () => {
  it("names the authors of request rows and the authors with refused runs only", () => {
    const prefix = `agent_creation_blocked_review_runs:${JSON.stringify(["org-1"]).slice(0, -1)},`;
    cannedResults = [
      { rows: [{ author_id: "user-author" }], rowCount: 1 },
      {
        rows: [
          { key: `agent_creation_blocked_review_runs:${JSON.stringify(["org-1", "user-refused"])}` },
          { key: `agent_creation_blocked_review_runs:${JSON.stringify(["org-1", "user-author"])}` },
          { key: `${prefix}not json]` },
        ],
        rowCount: 3,
      },
    ];
    expect(listAgentCreationReviewAuthorIds, "the store exports it").toBeTypeOf("function");

    expect(listAgentCreationReviewAuthorIds("org-1", prefix)).toEqual(["user-author", "user-refused"]);
    expect(capturedQueries[0]!.text).toMatch(/SELECT DISTINCT author_id FROM "cinatra_test"\."agent_creation_request" WHERE org_id = \$1/);
    expect(capturedQueries[0]!.values).toEqual(["org-1"]);
    expect(capturedQueries[1]!.text).toMatch(/FROM "cinatra_test"\."metadata" WHERE left\(key, length\(\$1\)\) = \$1/);
    expect(capturedQueries[1]!.values).toEqual([prefix]);
  });
});
