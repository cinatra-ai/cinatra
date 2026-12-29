// cinatra#7947 — the ticked rows on the server's road to the ONE decision core: the
// decide route, the shared input validator, the decision helper, and the read of the
// reviewed version's rows.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";

const p = vi.hoisted(() => ({ commit: vi.fn(), text: vi.fn(), recorded: "" as string | Buffer, stored: Buffer.alloc(0), targets: [{ artifactId: "list", representationRevisionId: "rev-2" }] }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  enforceReviewRunAccess: async () => ({ ok: true }),
  readReviewGate: async () => ({ status: "pending", pinnedTargets: p.targets }),
  readReviewGateState: async () => ({ status: "pending", targets: p.targets }),
  commitReviewDecision: p.commit,
}));
vi.mock("@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor", () => ({
  resolveReviewActorContext: async () => ({
    actor: { actorType: "human", userId: "u1", source: "route" },
    orgId: "org-1",
    roleHints: { actorOrganizationId: "org-1" },
  }),
}));
vi.mock("@/app/artifacts/[id]/review-target-prepare", () => ({
  beginArtifactReviewTargets: vi.fn(),
  bindArtifactReviewPorts: () => ({ revisionMember: () => ({ mime: "application/json" }), readArtifact: () => ({ kind: "absent" }) }),
}));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({ readArtifactRepresentationText: p.text }));

// What the real reader reads: the record of the version, and the bytes that lie there now.
vi.mock("@/lib/artifacts/artifact-service", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getArtifact: () => ({ latestRepresentationRevisionId: "rev-2" }),
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  resolveArtifactVersionForServe: () => ({
    mime: "application/json",
    storageKey: "list",
    sizeBytes: Buffer.byteLength(p.recorded),
    sha256: createHash("sha256").update(p.recorded).digest("hex"),
  }),
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async ({ start, end }: { start: number; end: number }) => ({
      stream: [p.stored.subarray(start, end + 1)],
      totalSize: p.stored.length,
    }),
  }),
}));

import { encodeLifecycleGateRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { POST } from "../route";

const REF = encodeLifecycleGateRef({ runId: "run-1", reviewTaskId: "task-1" })!;
// A review that can be regenerated, so only the ticks can be what refuses it.
const AUTO_REF = encodeLifecycleGateRef({ runId: "run-1", reviewTaskId: autoReviewTaskId("event-1") })!;
const LIST = JSON.stringify({ rows: ["a", "b", "c"].map((key) => ({ key, name: `value of ${key}` })) });

async function answerTo(body: Record<string, unknown>) {
  const res = await POST(
    new Request("https://app.example/api/lifecycle-views/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: REF, ...body }),
    }),
  );
  const answer = (await res.json()) as { outcome?: { kind: string; message?: string } };
  return { status: res.status, outcome: answer.outcome };
}
async function decide(body: Record<string, unknown>) {
  const { status, outcome } = await answerTo(body);
  return status === 200 ? outcome?.kind : status;
}
// New with cinatra#7947, so loaded here: before the change each case fails for its own reason.
const MARK = "@/lib/lifecycle/review-reader-mark";
const markOf = async (over: Partial<Record<"runId" | "reviewTaskId" | "orgId" | "userId", string>> = {}) => {
  const mod = await import(/* @vite-ignore */ MARK).catch(() => null);
  const mark = mod?.reviewReaderMark({ runId: "run-1", reviewTaskId: "task-1", orgId: "org-1", userId: "u1", ...over });
  return (mark ?? "no mark") as string;
};
let reader = "";
const ticks = (rows: unknown, representationRevisionId = "rev-2") => ({ tickedRows: { representationRevisionId, rows, reader } });

beforeEach(async () => {
  vi.clearAllMocks();
  reader = await markOf();
  p.commit.mockResolvedValue({ status: "committed" });
  p.text.mockResolvedValue({ text: LIST, truncated: false });
});

describe("the ticked rows of a Continue", () => {
  it("reach the store with the item and the version, checked against that version's own content", async () => {
    // red-first-expect: expected 400 to be
    expect(await decide({ disposition: "continue", ...ticks(["c", "a"]) })).toBe("decided");
    expect(p.commit.mock.calls[0][0].auditRows).toMatchObject([
      { artifactId: "list", representationRevisionId: "rev-2", tickedRows: ["a", "c"] },
    ]);
    expect(p.text).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org-1", artifactId: "list", representationRevisionId: "rev-2" }),
    );
  });

  it("are refused, and nothing is stored, for an unknown row, another version and content that was cut", async () => {
    // red-first-expect: expected 400 to be
    expect(await decide({ disposition: "continue", ...ticks(["a", "z"]) })).toBe("blocked");
    expect(await decide({ disposition: "continue", ...ticks(["a"], "rev-1") })).toBe("blocked");
    expect(await decide({ disposition: "continue", ...ticks(["a", "a"]) })).toBe("error");
    p.text.mockResolvedValue({ text: LIST, truncated: true });
    expect(await decide({ disposition: "continue", ...ticks(["a"]) })).toBe("error");
    expect(p.commit).not.toHaveBeenCalled();
  });

  it("are checked against the bytes that were recorded, never against others in their place", async () => {
    const real = await vi.importActual<{ readArtifactRepresentationText: (input: unknown) => Promise<unknown> }>(
      "@/lib/artifacts/artifact-representation-text",
    );
    p.text.mockImplementation(real.readArtifactRepresentationText);
    p.recorded = LIST;
    const otherKeys = LIST.replace('"key":"c"', '"key":"z"');
    expect(otherKeys).toHaveLength(LIST.length);
    const notText = Buffer.from(LIST);
    notText[LIST.indexOf("value of a")] = 0xff;
    for (const stored of [Buffer.from(otherKeys), Buffer.from(JSON.stringify({ rows: [{ key: "z" }] })), notText]) {
      p.stored = stored;
      for (const row of ["a", "z"]) {
        // red-first-expect: expected 400 to be
        expect(await decide({ disposition: "continue", ...ticks([row]) })).toBe("error");
      }
    }
    // Recorded with these very bytes, so only the reading as text can refuse them.
    p.recorded = notText;
    p.stored = notText;
    expect(await decide({ disposition: "continue", ...ticks(["a"]) })).toBe("error");
    expect(p.commit).not.toHaveBeenCalled();
    p.recorded = LIST;
    p.stored = Buffer.from(LIST);
    expect(await decide({ disposition: "continue", ...ticks(["c"]) })).toBe("decided");
    expect(p.commit.mock.calls[0][0].auditRows).toMatchObject([{ tickedRows: ["c"] }]);
  });

  it("are refused, and nothing is stored, from a frame drawn for another person, organization or review", async () => {
    for (const over of [{ userId: "u2" }, { orgId: "org-2" }, { reviewTaskId: "task-2" }, { runId: "run-2" }]) {
      reader = await markOf(over);
      // red-first-expect: to deeply equal
      expect(await answerTo({ disposition: "continue", ...ticks(["a"]) })).toEqual({
        status: 200,
        outcome: { kind: "blocked", reason: "targets-mismatch" },
      });
    }
    expect(p.commit).not.toHaveBeenCalled();
  });

  it("name the person of the frame by a mark that says nobody's name", async () => {
    // red-first-expect: to match
    expect(await markOf()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await markOf({ userId: "" })).toBe("no mark");
    // Only the server can make it: another secret gives another mark.
    const mark = await markOf();
    vi.stubEnv("BETTER_AUTH_SECRET", "another-secret");
    const withAnotherSecret = await markOf();
    vi.unstubAllEnvs();
    expect(withAnotherSecret).not.toBe(mark);
    expect(await markOf()).toBe(mark);
  });

  it("are refused on a Comment and a Regenerate", async () => {
    for (const disposition of ["comment", "regenerate"]) {
      // red-first-expect: to deeply equal
      expect(await answerTo({ ref: AUTO_REF, disposition, comment: "again", ...ticks(["a"]) })).toEqual({
        status: 200,
        outcome: { kind: "error", message: "Ticked rows require a Continue — the decision they ride on." },
      });
    }
    expect(p.commit).not.toHaveBeenCalled();
  });

  it("are taken up to the limits: 2,000 rows, and a key of 200 characters", async () => {
    const keys = ["k".repeat(200), ...Array.from({ length: 1_999 }, (_, i) => `r${i}`)];
    p.text.mockResolvedValue({ text: JSON.stringify({ rows: keys.map((key) => ({ key })) }), truncated: false });
    // red-first-expect: expected 400 to be
    expect(await decide({ disposition: "continue", ...ticks(keys) })).toBe("decided");
    expect(p.commit.mock.calls[0][0].auditRows[0].tickedRows).toHaveLength(2_000);
  });

  // True before the change too: before it the field was unknown to the validator.
  // red-first-pin: carry keys only: a value beside them, an empty choice, an over-long key and too many keys are a 400
  it("carry keys only: a value beside them, an empty choice, an over-long key and too many keys are a 400", async () => {
    const withValues = { tickedRows: { ...ticks(["a"]).tickedRows, values: { a: "x" } } };
    for (const body of [withValues, ticks([{ key: "a", name: "x" }]), ticks([]), ticks(["a".repeat(201)]), ticks(Array.from({ length: 2_001 }, (_, i) => `r${i}`)), { tickedRows: { rows: ["a"], reader } }, { tickedRows: { representationRevisionId: "rev-2", rows: ["a"] } }]) {
      expect(await decide({ disposition: "continue", ...body })).toBe(400);
    }
    expect(p.commit).not.toHaveBeenCalled();
  });
});
