import { describe, it, expect } from "vitest";
import {
  PROJECT_TEMPLATE_FORMAT_VERSION,
  type ProjectTemplate,
  type ReadyItemView,
} from "@cinatra-ai/sdk-extensions/project-template-contract";
import {
  composeWorkItemNaturalKey,
  computeAbsoluteDate,
  materializeProjectTemplate,
  itemNotReadyReason,
  isItemReady,
  indexItemStatusByKey,
  readyItems,
} from "@/lib/project-dispatch";

// The host-side work-item derivations of a project template (cinatra#5373):
// deterministic materialization and the ready-item predicate.

// Two worker tasks (B depends on A) + a human approval gate C depending on B.
function template(): ProjectTemplate {
  return {
    formatVersion: PROJECT_TEMPLATE_FORMAT_VERSION,
    id: "release-announcement",
    name: "Release Announcement",
    anchor: { id: "launch", label: "Launch date" },
    tasks: [
      {
        id: "draft",
        title: "Draft the post",
        schedule: { startOffsetDays: -3, dueOffsetDays: -2 },
        worker: {
          role: "writer",
          packageName: "@example/writer-agent",
          versionConstraint: { kind: "semver-range", range: "^0.1.0" },
        },
      },
      {
        id: "image",
        title: "Generate the image",
        dependsOn: ["draft"],
        schedule: { dueOffsetDays: -1 },
        worker: {
          role: "imager",
          packageName: "@example/image-agent",
          versionConstraint: { kind: "exact", version: "0.2.3" },
        },
      },
      {
        id: "approve",
        title: "Human sign-off",
        dependsOn: ["image"],
        schedule: { dueOffsetDays: 0 },
        approval: { id: "final-approval", assigneeRole: "editor" },
      },
    ],
  };
}

describe("date helpers", () => {
  it("composes the natural key", () => {
    // red-first-expect: is not a function
    expect(composeWorkItemNaturalKey("proj-42", "draft")).toBe("proj-42/draft");
  });
  it("adds days in UTC across month/negative boundaries", () => {
    // red-first-expect: is not a function
    expect(computeAbsoluteDate("2026-03-01", -1)).toBe("2026-02-28");
    expect(computeAbsoluteDate("2026-01-31", 1)).toBe("2026-02-01");
    expect(computeAbsoluteDate("2026-07-08", 0)).toBe("2026-07-08");
  });
  it("throws on a malformed anchor date", () => {
    // red-first-expect: is not a function
    expect(() => computeAbsoluteDate("07/08/2026", 0)).toThrow(/anchorDate/);
    expect(() => computeAbsoluteDate("2026-13-40", 0)).toThrow(/anchorDate/);
  });
});

describe("materializeProjectTemplate", () => {
  const opts = { projectRef: "proj-42", anchorDate: "2026-07-10" };

  it("is deterministic (identical output on repeat)", () => {
    // red-first-expect: is not a function
    expect(materializeProjectTemplate(template(), opts)).toEqual(materializeProjectTemplate(template(), opts));
  });

  it("computes keys, dates, dependsOn, status, and provenance", () => {
    // red-first-expect: is not a function
    const items = materializeProjectTemplate(template(), opts);
    const draft = items[0];
    expect(draft.taskId).toBe("draft");
    expect(draft.draft.naturalKey).toBe("proj-42/draft");
    expect(draft.draft.status).toBe("backlog");
    expect(draft.draft.startDate).toBe("2026-07-07"); // -3
    expect(draft.draft.dueDate).toBe("2026-07-08"); // -2
    expect(draft.worker?.role).toBe("writer");
    expect(draft.requiresApproval).toBe(false);

    const image = items[1];
    expect(image.draft.dependsOn).toEqual(["proj-42/draft"]);
    expect(image.draft.startDate).toBeNull(); // no start offset

    const approve = items[2];
    expect(approve.worker).toBeNull();
    expect(approve.requiresApproval).toBe(true);
    expect(approve.draft.dependsOn).toEqual(["proj-42/image"]);
  });

  it("repair rule: an anchor-date change recomputes dates but preserves identity", () => {
    // red-first-expect: is not a function
    const before = materializeProjectTemplate(template(), opts);
    const after = materializeProjectTemplate(template(), { ...opts, anchorDate: "2026-08-10" });
    expect(after.map((i) => i.draft.naturalKey)).toEqual(before.map((i) => i.draft.naturalKey));
    expect(before[0].draft.dueDate).toBe("2026-07-08");
    expect(after[0].draft.dueDate).toBe("2026-08-08");
  });
});

describe("ready-item predicate", () => {
  // A small board: A (no deps, started) -> B depends on A -> C depends on B.
  function board(overrides: Partial<Record<"a" | "b" | "c", Partial<ReadyItemView>>> = {}): ReadyItemView[] {
    return [
      { naturalKey: "p/a", status: "backlog", startDate: "2026-07-01", ...overrides.a },
      { naturalKey: "p/b", status: "backlog", dependsOn: ["p/a"], ...overrides.b },
      { naturalKey: "p/c", status: "backlog", dependsOn: ["p/b"], ...overrides.c },
    ];
  }
  const asOf = "2026-07-10";
  const ctxOf = (items: ReadyItemView[]) => ({ asOf, statusByKey: indexItemStatusByKey(items) });

  it("only the started, dep-free, unclaimed item is ready initially", () => {
    // red-first-expect: is not a function
    const items = board();
    expect(readyItems(items, asOf).map((i) => i.naturalKey)).toEqual(["p/a"]);
    const ctx = ctxOf(items);
    expect(itemNotReadyReason(items[0], ctx)).toBeNull();
    expect(itemNotReadyReason(items[1], ctx)).toBe("deps_unmet");
    expect(itemNotReadyReason(items[2], ctx)).toBe("deps_unmet");
  });

  it("a completed dependency unblocks the next item", () => {
    // red-first-expect: is not a function
    const items = board({ a: { status: "done" } });
    expect(readyItems(items, asOf).map((i) => i.naturalKey)).toEqual(["p/b"]);
  });

  it("a cancelled or missing blocker does NOT satisfy the edge", () => {
    // red-first-expect: is not a function
    const cancelled = board({ a: { status: "cancelled" } });
    expect(itemNotReadyReason(cancelled[1], ctxOf(cancelled))).toBe("deps_unmet");
    const orphan: ReadyItemView[] = [{ naturalKey: "p/b", status: "backlog", dependsOn: ["p/a"] }];
    expect(itemNotReadyReason(orphan[0], ctxOf(orphan))).toBe("deps_unmet");
  });

  it("a claim (assignee) makes an otherwise-ready item not ready", () => {
    // red-first-expect: is not a function
    const items = board({ a: { assigneeIds: ["u1"] } });
    expect(itemNotReadyReason(items[0], ctxOf(items))).toBe("claimed");
  });

  it("non-pickable statuses are never ready", () => {
    // red-first-expect: is not a function
    for (const status of ["in_progress", "blocked", "done", "cancelled"] as const) {
      const items = board({ a: { status } });
      expect(itemNotReadyReason(items[0], ctxOf(items))).toBe("not_pickable_status");
    }
  });

  it("START-gates readiness; a future start date is not-yet-started, null start is eligible", () => {
    // red-first-expect: is not a function
    const future = board({ a: { startDate: "2026-07-11" } });
    expect(itemNotReadyReason(future[0], ctxOf(future))).toBe("not_yet_started");
    const onDay = board({ a: { startDate: asOf } });
    expect(isItemReady(onDay[0], ctxOf(onDay))).toBe(true);
    const noStart = board({ a: { startDate: null } });
    expect(isItemReady(noStart[0], ctxOf(noStart))).toBe(true);
  });

  it("dueDate does NOT gate readiness", () => {
    // red-first-expect: is not a function
    const live = { naturalKey: "p/x", status: "todo" as const, startDate: "2026-01-01", dueDate: "2999-12-31" };
    const item: ReadyItemView = live;
    expect(isItemReady(item, { asOf, statusByKey: indexItemStatusByKey([item]) })).toBe(true);
  });

  it("checks gates in a fixed priority: status > claimed > deps > start", () => {
    // red-first-expect: is not a function
    const items = board({
      a: { status: "done", assigneeIds: ["u1"], dependsOn: ["p/z"], startDate: "2999-01-01" },
    });
    expect(itemNotReadyReason(items[0], ctxOf(items))).toBe("not_pickable_status");
    const claimed = board({ a: { assigneeIds: ["u1"], dependsOn: ["p/z"] } });
    expect(itemNotReadyReason(claimed[0], ctxOf(claimed))).toBe("claimed");
  });

  it("readyItems preserves input order and is a pure filter", () => {
    // red-first-expect: is not a function
    const items = board({ a: { status: "done" }, b: { status: "todo" }, c: { status: "todo", dependsOn: ["p/b"] } });
    expect(readyItems(items, asOf).map((i) => i.naturalKey)).toEqual(["p/b"]);
    expect(readyItems(items, asOf)).not.toBe(items);
  });

  it("throws on a malformed asOf", () => {
    // red-first-expect: is not a function
    const items = board();
    expect(() => itemNotReadyReason(items[0], { asOf: "07/10/2026", statusByKey: indexItemStatusByKey(items) })).toThrow(/asOf/);
  });
});
