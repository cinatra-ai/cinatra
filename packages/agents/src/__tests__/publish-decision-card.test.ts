// cinatra#4150 part 7a-1a: the publish card's state shape and its transport parse.
// A parse that returns null is a FAILURE, never a state: the card keeps its last authorized answer rather than settling
// on a shape it did not understand. Every state the card draws round-trips.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  PUBLISH_DECISION_CARD_NONE,
  PUBLISH_LIST_ROW_ITEMS_MAX,
  PUBLISH_ROW_COLUMNS_MAX,
  PUBLISH_ROWS_MAX,
  declaredPublishRowsFor,
  publishDecisionCardRows,
  publishRowKind,
  type PublishRowDeclaration,
  type PublishDecisionCardState,
} from "../publish-decision-card";
// red-first-expect: publish-decision-card-transport
import { parsePublishDecisionCardState } from "../publish-decision-card-transport";

const COMMON = { runId: "run-1", agentName: "Launch writer", rows: [{ label: "Title", value: "Autumn launch" }] };

describe("parsePublishDecisionCardState", () => {
  it.each<PublishDecisionCardState>([
    { state: "none" },
    { state: "pending", ...COMMON, decisionId: "d1", mayDecide: true },
    { state: "pending", ...COMMON, rows: [], decisionId: "d1", mayDecide: false },
    { state: "pending", ...COMMON, decisionId: "d1", mayDecide: true, resumeOnly: true },
    { state: "approved", ...COMMON, deciderName: "Dana Okafor" },
    { state: "approved", ...COMMON, deciderName: null },
    { state: "declined", ...COMMON, deciderName: "Dana Okafor", reason: "Not ready yet." },
    { state: "declined", ...COMMON, deciderName: null, reason: null },
    { state: "expired", ...COMMON },
  ])("round-trips %o", (state) => {
    expect(parsePublishDecisionCardState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("none is the frozen silence", () => {
    expect(parsePublishDecisionCardState({ state: "none" })).toBe(PUBLISH_DECISION_CARD_NONE);
    expect(Object.isFrozen(PUBLISH_DECISION_CARD_NONE)).toBe(true);
  });

  it.each([
    ["null", null],
    ["a string", "pending"],
    ["an unknown state", { ...COMMON, state: "loading" }],
    ["no run id", { ...COMMON, state: "expired", runId: "" }],
    ["no agent name", { ...COMMON, state: "expired", agentName: 7 }],
    ["rows not a list", { ...COMMON, state: "expired", rows: {} }],
    ["a row without a value", { ...COMMON, state: "expired", rows: [{ label: "Title" }] }],
    ["a pending card without mayDecide", { ...COMMON, state: "pending", decisionId: "d1" }],
    // cinatra#4758: an answer names the decision the card shows, so a pending card without one cannot be drawn.
    ["a pending card without its decision", { ...COMMON, state: "pending", mayDecide: true }],
    ["a pending card with an empty decision", { ...COMMON, state: "pending", decisionId: "", mayDecide: true }],
    ["an approved card with a numeric name", { ...COMMON, state: "approved", deciderName: 1 }],
    ["a declined card without a reason field", { ...COMMON, state: "declined", deciderName: null }],
  ])("refuses %s", (_name, data) => {
    expect(parsePublishDecisionCardState(data)).toBeNull();
  });

  it("drops fields the state does not carry", () => {
    expect(
      parsePublishDecisionCardState({ ...COMMON, state: "expired", deciderName: "Dana Okafor", extra: 1 }),
    ).toEqual({ state: "expired", ...COMMON });
    // Allow-only is drawn only on an explicit true.
    expect(parsePublishDecisionCardState({ ...COMMON, state: "pending", decisionId: "d1", mayDecide: true, resumeOnly: "yes" })).toEqual({
      state: "pending", ...COMMON, decisionId: "d1", mayDecide: true,
    });
  });
});

describe("the split between the shape and the read", () => {
  const src = (name: string) => readFileSync(join(__dirname, "..", name), "utf8");
  it("the shape module a card imports reaches no store, database or server-only module", () => {
    const code = src("publish-decision-card.ts").replace(/^import type .*$/gm, "");
    const imports = [...code.matchAll(/from\s+"([^"]+)"|import\s+"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
    expect(imports).toEqual([]);
  });
  it("the read is server-only and the session entry is a server action", () => {
    expect(src("publish-decision-card-core.ts")).toMatch(/^import "server-only";/m);
    expect(src("publish-decision-card-actions.ts").startsWith('"use server";')).toBe(true);
  });
});

// cinatra#4150 W4: the list row. A table over a surfaced list of records, its cells plain text, capped, with the total.
const LIST_DECL = {
  kind: "list" as const,
  label: "Recipients",
  input: "people",
  columns: [
    { label: "Name", field: "name" },
    { label: "Email", field: "email" },
  ],
};
const LIST_ROW = { kind: "list", label: "Recipients", columns: ["Name", "Email"], items: [["Ada", "ada@example.test"]], total: 3 };

describe("the list row (W4)", () => {
  it("the caps are four rows, four columns and fifty records", () => {
    expect([PUBLISH_ROWS_MAX, PUBLISH_ROW_COLUMNS_MAX, PUBLISH_LIST_ROW_ITEMS_MAX]).toEqual([4, 4, 50]);
  });

  it("projects each record into one cell per column, plain values only, an absent or nested field as an empty cell", () => {
    const rows = publishDecisionCardRows([{ label: "Title", input: "title" }, LIST_DECL], {
      title: "Autumn",
      people: [
        { name: "Ada", email: "ada@example.test", secretId: "row-77" },
        { name: "Bo", email: { raw: "x" } },
        "not a record",
        { name: 7, email: true },
      ],
    });
    expect(rows).toEqual([
      { label: "Title", value: "Autumn" },
      { kind: "list", label: "Recipients", columns: ["Name", "Email"], items: [["Ada", "ada@example.test"], ["Bo", ""], ["7", "true"]], total: 3 },
    ]);
    expect(JSON.stringify(rows)).not.toContain("row-77");
  });

  it("draws at most fifty records and counts them all", () => {
    const people = Array.from({ length: 120 }, (_, i) => ({ name: `P${i}`, email: `p${i}@example.test` }));
    const [row] = publishDecisionCardRows([LIST_DECL], { people });
    expect(row).toMatchObject({ kind: "list", total: 120 });
    expect((row as { items: string[][] }).items).toHaveLength(50);
    expect((row as { items: string[][] }).items[49]).toEqual(["P49", "p49@example.test"]);
  });

  it("a list with no record, a value that is not a list, and a missing input draw no row", () => {
    for (const surfaced of [{ people: [] }, { people: ["a", 1] }, { people: "Ada" }, {}]) {
      expect(publishDecisionCardRows([LIST_DECL], surfaced)).toEqual([]);
    }
  });

  it("a field named after an Object.prototype member reads as an empty cell", () => {
    const decl = { ...LIST_DECL, columns: [{ label: "C", field: "constructor" }] };
    expect(publishDecisionCardRows([decl], { people: [{}] })).toEqual([
      { kind: "list", label: "Recipients", columns: ["C"], items: [[""]], total: 1 },
    ]);
  });

  it("keeps the renderer's name and every fact of an item's header, and refuses a header that is not one", () => {
    const facts = Array.from({ length: 10 }, (_, i) => `Fact ${i}`);
    const header = { title: "Draft", typeLabel: "Page", objectType: "page", revisionId: "rev-1", facts, drawnBy: "page-view" };
    const row = { kind: "artifacts", label: null, ref: "Abc_123-xyz", islandSrc: null, headers: [header], target: null };
    const state = { state: "pending", ...COMMON, rows: [row], decisionId: "d1", mayDecide: true };
    expect(parsePublishDecisionCardState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    for (const bad of [null, "Draft", { ...header, facts: "none" }, { ...header, extra: "x" }]) {
      expect(parsePublishDecisionCardState({ ...state, rows: [{ ...row, headers: [bad] }] })).toBeNull();
    }
  });

  it("round-trips a card that holds a text row and a list row", () => {
    const state = { state: "pending", ...COMMON, rows: [...COMMON.rows, LIST_ROW], decisionId: "d1", mayDecide: true };
    expect(parsePublishDecisionCardState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it.each([
    ["an artifacts row that carries targets and no ref", { kind: "artifacts", label: "Page", targets: [] }],
    ["a text row that carries a kind", { kind: "text", label: "Title", value: "x" }],
    ["a list row with no items", { ...LIST_ROW, items: [] }],
    ["a list row with five columns", { ...LIST_ROW, columns: ["a", "b", "c", "d", "e"], items: [["1", "2", "3", "4", "5"]] }],
    ["a list row whose record has the wrong cell count", { ...LIST_ROW, items: [["Ada"]] }],
    ["a list row with a cell that is not text", { ...LIST_ROW, items: [["Ada", 1]] }],
    ["a list row whose total is under its items", { ...LIST_ROW, total: 0 }],
    ["a list row with 51 items", { ...LIST_ROW, items: Array.from({ length: 51 }, () => ["a", "b"]), total: 51 }],
  ])("refuses %s", (_name, row) => {
    // Red first at the base: the base reads a list row as unreadable too, so the valid list row is pinned first.
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [LIST_ROW] })).not.toBeNull();
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [row] })).toBeNull();
  });
});

// pre-2 findings 2 and 4: the transport holds the four-row cap, and every reader takes a row's kind from its OWN property
// only, so an inherited kind or a kind no reader draws is never drawn as something else. Each case is red at base 46f770fe.
describe("the row cap on the transport and the own-kind reading (pre-2)", () => {
  const TEXT = { label: "Title", value: "x" };

  it("four transported rows parse; five are unreadable", () => {
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [TEXT, TEXT, TEXT, LIST_ROW] })).not.toBeNull();
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [TEXT, TEXT, TEXT, TEXT, LIST_ROW] })).toBeNull();
  });

  it("publishRowKind reads only an own kind: none is text, own list is list, own artifacts is artifacts, any other is null", () => {
    const inherited = Object.assign(Object.create({ kind: "list" }), { label: "Title", value: "x" }) as object;
    expect(publishRowKind(inherited)).toBe("text");
    expect(publishRowKind({ kind: "list" })).toBe("list");
    expect(publishRowKind({ kind: "artifacts" })).toBe("artifacts");
    for (const kind of ["Artifacts", "table", "text", undefined, null]) expect(publishRowKind({ kind })).toBeNull();
  });

  it("a declaration whose list kind is inherited projects as the text row it is", () => {
    const proto = { kind: "list", columns: [{ label: "Name", field: "name" }] };
    const decl = Object.assign(Object.create(proto), { label: "Title", input: "title" }) as PublishRowDeclaration;
    expect(publishDecisionCardRows([decl], { title: "Autumn" })).toEqual([{ label: "Title", value: "Autumn" }]);
  });

  // fold3 NOTE 3: a transported list row meets the compiler's label rule (red at f3722269: only "is text" was checked).
  it.each([
    ["an empty list label", { ...LIST_ROW, label: "" }],
    ["a list label with a line break", { ...LIST_ROW, label: "Re\ncipients" }],
    ["a list label over 60 characters", { ...LIST_ROW, label: "x".repeat(61) }],
    ["an empty column label", { ...LIST_ROW, columns: ["", "Email"] }],
    ["a column label with a leading space", { ...LIST_ROW, columns: [" Name", "Email"] }],
  ])("a transported list row with %s is unreadable", (_name, row) => {
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [LIST_ROW] })).not.toBeNull();
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [row] })).toBeNull();
  });

  it("a declaration with an own kind no reader draws is dropped, never drawn as text", () => {
    const decl = { kind: "table", label: "Page", input: "page" } as unknown as PublishRowDeclaration;
    expect(publishDecisionCardRows([decl, { label: "Title", input: "title" }], { page: "row-77", title: "Autumn" })).toEqual([
      { label: "Title", value: "Autumn" },
    ]);
  });
});

// C1b: the artifacts row. The card carries the island ref for the row (never a target id) and, for a credential host,
// the server-minted island address. Every case is red at C1's head 2ea9dbd1, where the kind is unreadable.
describe("the artifacts row (C1b)", () => {
  const REF = "Abc_123-xyz";
  const ARTIFACTS_ROW = { kind: "artifacts", label: "Proposed page", ref: REF, islandSrc: null, headers: null, target: null };
  const DECL = { kind: "artifacts", label: "Proposed page", input: "reviewTargets" } as const;

  const aggregate = { ...ARTIFACTS_ROW, label: null };
  const heading = (revisionId: string) => ({ title: "Draft", typeLabel: "Page", objectType: "page", revisionId, facts: [] });
  const item = (revisionId: string) => ({
    ...aggregate, headers: [heading(revisionId)], target: revisionId,
  });
  const declared = (revisionId: string) => ({ ...item(revisionId), label: "Page" });
  const parse = (rows: unknown[]) => parsePublishDecisionCardState({ ...COMMON, state: "expired", rows });
  const dozen = Array.from({ length: 12 }, (_, i) => item(String(i)));

  it("counts the approved items separately from declared rows", () => {
    const rows = [...dozen, ...Array(4).fill(ARTIFACTS_ROW)];
    expect(parse(rows)).toMatchObject({ rows });
    expect(parse([item("a"), ...Array(5).fill(ARTIFACTS_ROW)])).toBeNull();
  });

  it("a declared row drawn as one box per item counts as one row", () => {
    const boxes = dozen.map((row) => ({ ...row, label: "Page" }));
    const rows = [item("a"), ...boxes, ...Array(3).fill(ARTIFACTS_ROW)];
    expect(parse(rows), "every box keeps its own header").toMatchObject({ rows });
    expect(parse([...rows, ARTIFACTS_ROW])).toBeNull();
    expect(parse([{ ...aggregate, label: "Page", headers: [heading("a"), heading("b")] }])).not.toBeNull();
  });

  it("one box for all items carries every header it was given, or none", () => {
    for (const headers of [null, [heading("a")], [heading("a"), heading("a"), heading("..")]]) {
      const rows = [{ ...aggregate, headers }];
      expect(parse(rows), "one box carries the readable headers").toMatchObject({ rows });
    }
  });

  it.each([
    ["missing headers", [{ kind: "artifacts", label: null, ref: REF, islandSrc: null, target: null }]],
    ["missing target", [{ kind: "artifacts", label: null, ref: REF, islandSrc: null, headers: null }]],
    ["no header in the list", [{ ...aggregate, headers: [] }]],
    ["target without its header", [{ ...aggregate, target: "a" }]],
    ["target of another item", [{ ...item("a"), target: "b" }]],
    ["target over two headers", [{ ...item("a"), headers: [heading("a"), heading("b")] }]],
    ["inherited headers", [Object.assign(Object.create({ headers: null, target: null }), { kind: "artifacts", label: null, ref: REF, islandSrc: null })]],
    ["undefined headers", [{ ...aggregate, headers: undefined }]],
    ["partial header", [{ ...aggregate, headers: [{ title: "Draft" }] }]],
    ["extra header field", [{ ...aggregate, headers: [{ ...heading("a"), extra: true }] }]],
    ["inexact revision", [item("..")]],
    ["missing ref", [{ ...item("a"), ref: null }]],
    ["text header", [{ ...COMMON.rows[0], headers: [heading("a")] }]],
    ["list header", [{ ...LIST_ROW, headers: [heading("a")] }]],
    ["duplicate revision in one declared row", [declared("a"), declared("a")]],
    ["too many items in one declared row", [...dozen.map((row) => ({ ...row, label: "Page" })), declared("extra")]],
    ["duplicate revision", [item("a"), item("a")]],
    ["two aggregate rows", [aggregate, aggregate]],
    ["aggregate first", [aggregate, item("a")]],
    ["aggregate last", [item("a"), aggregate]],
    ["late item", [item("a"), ARTIFACTS_ROW, item("b")]],
    ["too many items", [...dozen, item("extra")]],
  ] as const)("refuses %s", (_, rows) => {
    expect(parse([...rows])).toBeNull();
  });

  it.each([
    ["a cookie host's row", ARTIFACTS_ROW],
    ["a credential host's row", { ...ARTIFACTS_ROW, islandSrc: `/lifecycle/review-island?ref=${REF}&ic=sealed` }],
    ["a row that could not be shown", { ...ARTIFACTS_ROW, ref: null }],
  ])("round-trips %s beside a text row", (_name, row) => {
    const state = { state: "pending", ...COMMON, rows: [...COMMON.rows, row], decisionId: "d1", mayDecide: true };
    expect(parsePublishDecisionCardState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it.each([
    ["no ref field", { kind: "artifacts", label: "Proposed page", islandSrc: null, headers: null, target: null }],
    ["no islandSrc field", { kind: "artifacts", label: "Proposed page", ref: REF, headers: null, target: null }],
    ["a ref that is not one base64url word", { ...ARTIFACTS_ROW, ref: "a b" }],
    ["a ref over 512 characters", { ...ARTIFACTS_ROW, ref: "a".repeat(513) }],
    ["an empty ref", { ...ARTIFACTS_ROW, ref: "" }],
    ["an address with no ref", { ...ARTIFACTS_ROW, ref: null, islandSrc: "/lifecycle/review-island?ic=x" }],
    ["an empty address", { ...ARTIFACTS_ROW, islandSrc: "" }],
    ["an address over 2048 characters", { ...ARTIFACTS_ROW, islandSrc: "x".repeat(2049) }],
    ["an empty label", { ...ARTIFACTS_ROW, label: "" }],
    ["a label with a line break", { ...ARTIFACTS_ROW, label: "Pro\nposed" }],
    // pre-1 MUST-FIX 1: exactly the six own keys, as the compiler and the stored reader hold their shapes.
    ["an extra targets field", { ...ARTIFACTS_ROW, targets: [{ artifactId: "a", representationRevisionId: "r" }] }],
    ["an extra value field", { ...ARTIFACTS_ROW, value: "x" }],
    ["an inherited ref and islandSrc", Object.assign(Object.create({ ref: REF, islandSrc: null, headers: null, target: null }), { kind: "artifacts", label: "Proposed page" })],
    ["an inherited label", Object.assign(Object.create({ label: "Proposed page" }), { kind: "artifacts", ref: REF, islandSrc: null, headers: null, target: null })],
    // pre-2 MUST-FIX 1: a key with a comma joins to the same text as two keys, so a key-text comparison is not exact.
    [
      "an own \"label,ref\" key over an inherited label and ref",
      Object.assign(Object.create({ label: "Proposed page", ref: REF }), { kind: "artifacts", islandSrc: null, headers: null, target: null, "label,ref": 1 }),
    ],
    [
      "a hidden own label beside an extra field",
      Object.defineProperty({ kind: "artifacts", ref: REF, islandSrc: null, headers: null, target: null, targets: [] }, "label", { value: "Proposed page", enumerable: false }),
    ],
    ["an extra symbol key", { ...ARTIFACTS_ROW, [Symbol("targets")]: [] }],
  ])("refuses an artifacts row with %s", (_name, row) => {
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [ARTIFACTS_ROW] })).not.toBeNull();
    expect(parsePublishDecisionCardState({ ...COMMON, state: "expired", rows: [row] })).toBeNull();
  });

  it("the projection draws an artifacts row only through the server's drawer, in the declared order", () => {
    const decls = [{ label: "Title", input: "title" }, DECL] as const;
    const surfaced = { title: "About us", reviewTargets: [{ artifactId: "a", representationRevisionId: "r" }] };
    // The pure module alone drops it: it cannot mint the row's ref.
    expect(publishDecisionCardRows(decls, surfaced)).toEqual([{ label: "Title", value: "About us" }]);
    const seen: unknown[] = [];
    const rows = publishDecisionCardRows(decls, surfaced, (row, raw) => {
      seen.push([row, raw]);
      return { kind: "artifacts", label: row.label, ref: REF, islandSrc: null, headers: null, target: null };
    });
    expect(rows).toEqual([{ label: "Title", value: "About us" }, ARTIFACTS_ROW]);
    expect(seen).toEqual([[DECL, surfaced.reviewTargets]]);
  });

  it("an artifacts row whose input the stop did not surface is dropped before the drawer is asked", () => {
    let asked = false;
    expect(
      publishDecisionCardRows([DECL], { title: "x" }, () => {
        asked = true;
        return ARTIFACTS_ROW as never;
      }),
    ).toEqual([]);
    expect(asked).toBe(false);
  });

  it("declaredPublishRowsFor reads a node's rows by own key only", () => {
    const byNode = { publish: [DECL] };
    expect(declaredPublishRowsFor(byNode, "publish")).toEqual([DECL]);
    expect(declaredPublishRowsFor(byNode, "constructor")).toEqual([]);
    expect(declaredPublishRowsFor(null, "publish")).toEqual([]);
  });
});
