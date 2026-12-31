/**
 * cinatra#7947 — the ticked rows of a reviewed list, inside the ONE decision core:
 * only keys that are rows of exactly the reviewed version are kept, and they are
 * part of what was decided. The rows are read from the item's stored content.
 */
import { describe, expect, it, vi } from "vitest";

import {
  ARTIFACT_REVIEW_DECISION_API_VERSION,
  submitReviewDecisionCore,
  type ArtifactReviewDecision,
  type SubmitDecisionPorts,
} from "../artifact-review-decision";
import { mapSubmitResultToOutcome } from "../review-surface-model";

// New with cinatra#7947 and loaded in each test, so before the change each test
// fails for its own reason and the file still loads.
const ROWS = "../artifact-item-rows";
const readKeys = async (text: string) =>
  ((await import(/* @vite-ignore */ ROWS)) as typeof import("../artifact-item-rows")).readArtifactItemRowKeys(text);

const LIST = { artifactId: "list", representationRevisionId: "rev-2" };
const KEYS = Array.from({ length: 200 }, (_, i) => `row-${i + 1}`);

const decision = (over: Partial<ArtifactReviewDecision> = {}): ArtifactReviewDecision => ({
  decisionApiVersion: ARTIFACT_REVIEW_DECISION_API_VERSION,
  runId: "run",
  reviewTaskId: "wayflow-t",
  disposition: "approve",
  comment: null,
  reviewedTargets: [LIST],
  ...over,
});
const ticks = (rows: string[], representationRevisionId = "rev-2") => ({ representationRevisionId, rows });

function ports(over: Partial<SubmitDecisionPorts> = {}) {
  const commit = vi.fn<SubmitDecisionPorts["commit"]>(async () => ({ status: "committed" }));
  const readItemRowKeys = vi.fn(async (): Promise<string[] | null> => KEYS);
  const bound: SubmitDecisionPorts = {
    verifyRunAccess: async () => ({ ok: true }),
    readGateState: async () => ({ status: "pending", targets: [LIST] }),
    revisionMember: () => ({ mime: "application/json" }),
    deriveProvenance: async () => ({ kind: "floor", packageName: null, digest: null }),
    actingActorId: () => "user-1",
    readSurfacedSuggestions: async () => null,
    readItemRowKeys,
    commit,
    ...over,
  };
  return { bound, commit, readItemRowKeys };
}

describe("the rows of an item", () => {
  it("are the keys of its `rows`, in its order; what else a row holds is not read", async () => {
    // red-first-expect: Cannot find module
    const text = JSON.stringify({ title: "t", rows: [{ key: "b", any: { value: 1 } }, { key: "a" }] });
    expect(await readKeys(text)).toEqual(["b", "a"]);
  });

  it("are none for content that is no list", async () => {
    // red-first-expect: Cannot find module
    for (const text of ["# a text", "[]", "null", "3", '{"rows":"x"}', "{}"]) expect(await readKeys(text)).toBeNull();
    expect(await readKeys('{"rows":[]}')).toEqual([]);
  });

  it("are an error, not `no list`, when a key is missing or stands twice", async () => {
    // red-first-expect: Cannot find module
    await expect(readKeys('{"rows":[{"key":"a"},{}]}')).rejects.toThrow("row 1 has no key");
    await expect(readKeys('{"rows":[{"key":""}]}')).rejects.toThrow("row 0 has no key");
    await expect(readKeys('{"rows":[null]}')).rejects.toThrow("row 0 has no key");
    await expect(readKeys('{"rows":[{"key":"a"},{"key":"a"}]}')).rejects.toThrow("row 1 repeats a key");
  });
});

describe("Continue keeps the ticked rows", () => {
  const without = ["row-3", "row-14", "row-15"];
  const kept = KEYS.filter((key) => !without.includes(key));

  it("on the audit entry of the reviewed version, in the order of the item", async () => {
    const p = ports();
    const result = await submitReviewDecisionCore(decision({ tickedRows: ticks([...kept].reverse()) }), p.bound);
    expect(result.ok).toBe(true);
    // red-first-expect: to match object
    expect(p.commit.mock.calls[0][0].auditRows).toMatchObject([{ ...LIST, tickedRows: kept }]);
    expect(kept).toHaveLength(197);
    expect(p.readItemRowKeys).toHaveBeenCalledWith(LIST);
  });

  it("as part of the decision: the same ticks in any order are the same decision, other ticks are another", async () => {
    const sent = async (rows: string[], state?: string) => {
      const p = ports(state ? { readGateState: async () => ({ status: "resolved", fingerprint: state }) } : {});
      return submitReviewDecisionCore(decision({ tickedRows: ticks(rows) }), p.bound);
    };
    const first = await sent(["row-1", "row-2"]);
    if (!first.ok) throw new Error("the first decision was refused");
    expect(await sent(["row-2", "row-1"], first.fingerprint)).toMatchObject({ ok: true, idempotent: true });
    // red-first-expect: to deeply equal
    for (const other of [["row-1"], ["row-1", "row-3"]]) {
      expect(await sent(other, first.fingerprint)).toEqual({ ok: false, error: { kind: "gate-conflict" } });
    }
  });

  // True before the change too: an item without ticks is decided as ever.
  // red-first-pin: leaves a decision without ticks as it was: its identity, its audit entry, and no read of the item
  it("leaves a decision without ticks as it was: its identity, its audit entry, and no read of the item", async () => {
    const p = ports();
    // Computed with the code before the change, so this change cannot move it.
    const before = "c2edc26447fdcf937db6d28d72eeccb9b0e0552c6c8bdb0777907f4a11771c9d";
    for (const tickedRows of [undefined, null]) {
      const result = await submitReviewDecisionCore(decision({ tickedRows }), p.bound);
      expect(result).toMatchObject({ ok: true, fingerprint: before });
    }
    expect(p.commit.mock.calls[0][0].auditRows.map((row) => Object.keys(row).sort())).toEqual([
      ["artifactId", "disposition", "rendererProvenance", "representationRevisionId"],
    ]);
    expect(p.readItemRowKeys).not.toHaveBeenCalled();
  });
});

describe("ticks that do not fit the reviewed version are refused and nothing is stored", () => {
  const refused = async (over: Partial<ArtifactReviewDecision>, bound: Partial<SubmitDecisionPorts> = {}) => {
    const p = ports(bound);
    const result = await submitReviewDecisionCore(decision(over), p.bound);
    expect(p.commit).not.toHaveBeenCalled();
    if (result.ok) throw new Error("the decision was taken");
    return { error: result.error, outcome: mapSubmitResultToOutcome(result, "approve") };
  };

  it("a key containing NUL", async () => {
    const { error } = await refused({ tickedRows: ticks(["row\0-1"]) });
    expect(error).toEqual({ kind: "invalid-decision", message: "`tickedRows` holds something that is no row key." });
  });

  it("a key that is no row of this version", async () => {
    // red-first-expect: to not be called at all
    const { error, outcome } = await refused({ tickedRows: ticks(["row-1", "row-201"]) });
    expect(error).toEqual({ kind: "row-not-in-item", representationRevisionId: "rev-2", rows: ["row-201"] });
    expect(outcome).toEqual({ kind: "blocked", reason: "targets-mismatch" });
  });

  it("another version of the item, a review of several items, and an item that is no list", async () => {
    const mismatch = { kind: "row-not-in-item", rows: ["row-1"] };
    // red-first-expect: to not be called at all
    expect((await refused({ tickedRows: ticks(["row-1"], "rev-1") })).error).toMatchObject(mismatch);
    const both = [LIST, { artifactId: "other", representationRevisionId: "rev-3" }];
    expect(
      (
        await refused(
          { reviewedTargets: both, tickedRows: ticks(["row-1"]) },
          { readGateState: async () => ({ status: "pending", targets: both }) },
        )
      ).error,
    ).toMatchObject(mismatch);
    expect((await refused({ tickedRows: ticks(["row-1"]) }, { readItemRowKeys: async () => null })).error).toMatchObject(mismatch);
    expect((await refused({ tickedRows: ticks(["row-1"]) }, { readItemRowKeys: undefined })).error).toMatchObject(mismatch);
  });

  it("a row that is named twice, before the review is even read", async () => {
    const readGateState = vi.fn(async () => ({ status: "pending" as const, targets: [LIST] }));
    // red-first-expect: to not be called at all
    const { error } = await refused({ tickedRows: ticks(["row-1", "row-2", "row-1"]) }, { readGateState });
    expect(error).toEqual({ kind: "invalid-decision", message: "`tickedRows` names the same row twice." });
    expect(readGateState).not.toHaveBeenCalled();
  });

  it("rows that cannot be read", async () => {
    const unreadable = async () => Promise.reject(new Error("row 4 repeats a key"));
    // red-first-expect: to not be called at all
    const { error } = await refused({ tickedRows: ticks(["row-1"]) }, { readItemRowKeys: unreadable });
    expect(error).toEqual({ kind: "commit-failed", message: "row 4 repeats a key" });
  });

  it("no row at all, no version, something that is no key, more than the limits, and ticks on a Comment", async () => {
    const long = "k".repeat(201);
    const many = Array.from({ length: 2_001 }, (_, i) => `row-${i + 1}`);
    // The item has these rows, so only the limits can refuse them.
    const inItem = { readItemRowKeys: async () => [...many, long] };
    // red-first-expect: to not be called at all
    expect((await refused({ tickedRows: ticks([]) })).error).toEqual({
      kind: "invalid-decision",
      message: "Tick at least one row to continue.",
    });
    expect((await refused({ tickedRows: ticks(["row-1"], "") })).error).toMatchObject({ kind: "invalid-decision" });
    expect((await refused({ tickedRows: ticks([1 as unknown as string]) })).error).toMatchObject({ kind: "invalid-decision" });
    expect((await refused({ tickedRows: ticks([long]) }, inItem)).error).toMatchObject({ kind: "invalid-decision" });
    expect((await refused({ tickedRows: ticks(many) }, inItem)).error).toEqual({
      kind: "invalid-decision",
      message: "`tickedRows` names more rows than one decision keeps.",
    });
    expect((await refused({ disposition: "comment", comment: "again", tickedRows: ticks(["row-1"]) })).error).toEqual({
      kind: "invalid-decision",
      message: "Ticked rows are kept with Continue only.",
    });
  });
});
