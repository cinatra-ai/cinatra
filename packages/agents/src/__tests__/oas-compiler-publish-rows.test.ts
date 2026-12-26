/**
 * cinatra#4150 — the rows the publish card shows, declared by the pack.
 *
 * A declared publishing node may add `metadata.cinatra.publishRows`: one to
 * four rows (W4), each `{ label, input }` or a list row, where `label` is the pack's own words and
 * `input` names one of the node's own inputs (the values the stop surfaces).
 * The compiler reads the key into `publishRows`, keyed by node id. The key is
 * valid only beside `publishes: true` on a top-level node; any other place or
 * form refuses the compile, and the error names the field and the node id
 * unless the node declares the reserved input.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/oas-compiler-publish-rows.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as compiler from "../oas-compiler";
import { PUBLISH_ROW_INPUT_MAX, publishRowKind, type PublishListRowDeclaration } from "../publish-decision-card";

type Node = Record<string, unknown>;
// The compiler's own result type (text and list rows, readonly), never a narrower stand-in.
type Result = ReturnType<typeof compiler.collectPublishRows>;
const collect = (doc: Record<string, unknown>, steps: string[]): Result => compiler.collectPublishRows(doc, steps);

const INPUTS = [
  { title: "content", type: "string" },
  { title: "destination", type: "string" },
  { title: "account_ref", type: "string" },
  { title: "recipients", type: "array" },
  { title: "count", type: "number" },
];
const ROWS = [
  { label: "Post", input: "content" },
  { label: "Where", input: "destination" },
];

function publishNode(cinatra: Record<string, unknown>, extra: Node = {}): Node {
  return { component_type: "ApiNode", id: "publish", inputs: INPUTS, metadata: { cinatra }, ...extra };
}
const flowWith = (refs: Record<string, Node>, listed = Object.keys(refs)) => ({
  nodes: listed.map((id) => ({ $component_ref: id })),
  $referenced_components: refs,
});

describe("cinatra#4150 — publishRows on a declared publishing node", () => {
  it("reads one or two text rows, in the declared order, keyed by node id (four rows: below)", () => {
    expect(collect(flowWith({ publish: publishNode({ publishes: true, publishRows: ROWS }) }), ["publish"])).toEqual({
      ok: true,
      rows: { publish: ROWS },
    });
    expect(collect(flowWith({ publish: publishNode({ publishes: true, publishRows: [ROWS[1]] }) }), ["publish"])).toEqual({
      ok: true,
      rows: { publish: [ROWS[1]] },
    });
  });

  it("a declared node without the key, and a flow without any, give no entry", () => {
    expect(collect(flowWith({ publish: publishNode({ publishes: true }) }), ["publish"])).toEqual({ ok: true, rows: {} });
    expect(collect(flowWith({ draft: { component_type: "ApiNode", id: "draft" } }), [])).toEqual({ ok: true, rows: {} });
  });
});

describe("cinatra#4150 — publishRows anywhere else refuses the compile", () => {
  it("on a node that does not declare publishes: true (absent or false)", () => {
    for (const cinatra of [{ publishRows: ROWS }, { publishes: false, publishRows: ROWS }]) {
      const res = collect(flowWith({ publish: publishNode(cinatra) }), []);
      expect(res).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MISPLACED: node "publish" /) });
    }
  });

  it("on the flow root, and on a node inside a nested subflow", () => {
    const root = { ...flowWith({ publish: publishNode({ publishes: true }) }), metadata: { cinatra: { publishRows: ROWS } } };
    expect(collect(root, ["publish"])).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MISPLACED: /) });
    const nested = flowWith({
      sub: { component_type: "FlowNode", id: "sub", subflow: { $referenced_components: { inner: publishNode({ publishRows: ROWS }, { id: "inner" }) } } },
    });
    expect(collect(nested, [])).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MISPLACED: node "inner" /) });
  });
});

describe("cinatra#4150 — a malformed declaration refuses the compile", () => {
  const refused = (publishRows: unknown) => collect(flowWith({ publish: publishNode({ publishes: true, publishRows }) }), ["publish"]);

  for (const [label, value] of [
    ["an empty list", []],
    ["five rows", [...ROWS, { label: "Account", input: "account_ref" }, { label: "To", input: "recipients" }, { label: "Count", input: "count" }]],
    ["an object", { label: "Post", input: "content" }],
    ["a string", "content"],
    ["null", null],
  ] as const) {
    it(`${label} is refused`, () => {
      expect(refused(value)).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MALFORMED: node "publish" /) });
    });
  }

  for (const [label, row] of [
    ["a row with an extra key", { label: "Post", input: "content", value: "x" }],
    ["a row with no input", { label: "Post" }],
    ["an empty label", { label: "", input: "content" }],
    ["a label with a line break", { label: "Po\nst", input: "content" }],
    ["a label with a leading space", { label: " Post", input: "content" }],
    ["a label over 60 characters", { label: "x".repeat(61), input: "content" }],
    ["a label that is not a string", { label: 7, input: "content" }],
  ] as const) {
    it(`${label} is refused`, () => {
      expect(refused([row])).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MALFORMED: node "publish" metadata\.cinatra\.publishRows\[0\]/) });
    });
  }

  it("an input that the node does not have is refused, and so is a repeated input", () => {
    expect(refused([{ label: "Post", input: "body" }])).toEqual({
      ok: false,
      error: expect.stringMatching(/^PUBLISH_ROWS_UNKNOWN_INPUT: node "publish" metadata\.cinatra\.publishRows\[0\]\.input /),
    });
    expect(refused([ROWS[0], { label: "Again", input: "content" }])).toEqual({
      ok: false,
      error: expect.stringMatching(/^PUBLISH_ROWS_MALFORMED: node "publish" metadata\.cinatra\.publishRows\[1\]\.input /),
    });
  });

  it("an error never quotes a label or an input the pack wrote", () => {
    const SECRET = "sk-live-SECRET-0123";
    for (const rows of [[{ label: SECRET, input: "content", x: 1 }], [{ label: "Post", input: SECRET }], [{ label: `${SECRET}\n`, input: "content" }]]) {
      const res = refused(rows);
      expect(res.ok).toBe(false);
      expect((res as { error: string }).error).not.toContain("SECRET");
    }
  });
});

// cinatra#4150 W4: up to four rows, an explicit text kind, and the list row (a table over a surfaced list of records).
const LIST = {
  kind: "list",
  label: "Recipients",
  input: "recipients",
  columns: [
    { label: "Name", field: "name" },
    { label: "Email", field: "email" },
  ],
};

describe("cinatra#4150 W4 — four rows, the text kind and the list row", () => {
  const read = (publishRows: unknown) => collect(flowWith({ publish: publishNode({ publishes: true, publishRows }) }), ["publish"]);

  it("reads four rows, and says 1 to 4 when a step declares five", () => {
    const four = [...ROWS, { label: "Account", input: "account_ref" }, { label: "Count", input: "count" }];
    expect(read(four)).toEqual({ ok: true, rows: { publish: four } });
    const five = [...four, { label: "To", input: "recipients" }];
    expect(read(five)).toEqual({ ok: false, error: expect.stringMatching(/^PUBLISH_ROWS_MALFORMED: node "publish" .* 1 to 4 rows$/) });
  });

  it("a row with kind text compiles to exactly the row without a kind", () => {
    expect(read([{ kind: "text", label: "Post", input: "content" }])).toEqual({ ok: true, rows: { publish: [ROWS[0]] } });
  });

  it("a list row compiles with its columns, frozen through", () => {
    const res = read([ROWS[0], LIST]);
    expect(res).toEqual({ ok: true, rows: { publish: [ROWS[0], LIST] } });
    if (!res.ok) throw new Error("unreachable");
    const row = res.rows.publish![1]!;
    expect(publishRowKind(row)).toBe("list");
    const list = row as PublishListRowDeclaration;
    expect(Object.isFrozen(list)).toBe(true);
    expect(Object.isFrozen(list.columns)).toBe(true);
    expect(Object.isFrozen(list.columns[0])).toBe(true);
  });

  // pre-2 finding 5: the compiled rows are readonly in their TYPE as well as frozen at run time. Red at base 46f770fe in the
  // typecheck (the column list was typed mutable there, so the expect-error below is unused) and at run time (publishRowKind
  // does not exist there).
  it("a compiled list row's columns cannot be pushed, by type or at run time", () => {
    const res = read([LIST]);
    if (!res.ok) throw new Error("unreachable");
    const list = res.rows.publish![0] as PublishListRowDeclaration;
    expect(publishRowKind(list)).toBe("list");
    // @ts-expect-error a compiled column list is readonly
    expect(() => list.columns.push({ label: "More", field: "more" })).toThrow(TypeError);
  });

  it("a kind the card cannot draw is refused, naming the field only", () => {
    for (const kind of ["table", "Artifacts", 7, null]) {
      expect(read([{ ...LIST, kind }])).toEqual({
        ok: false,
        error: "PUBLISH_ROWS_MALFORMED: node \"publish\" metadata.cinatra.publishRows[0].kind must be text, list or artifacts",
      });
    }
  });

  for (const [label, row, where] of [
    ["a list row with no columns key", { kind: "list", label: "Recipients", input: "recipients" }, "\\[0\\] must be an object with exactly the keys kind"],
    ["a text row with a columns key", { kind: "text", label: "Post", input: "content", columns: [] }, "\\[0\\] must be an object with exactly the keys label and input \\(and kind text\\)$"],
    ["no columns", { ...LIST, columns: [] }, "\\[0\\]\\.columns must be a list of 1 to 4 columns"],
    ["five columns", { ...LIST, columns: ["a", "b", "c", "d", "e"].map((f) => ({ label: f, field: f })) }, "\\[0\\]\\.columns must be a list of 1 to 4"],
    ["columns not a list", { ...LIST, columns: { label: "Name", field: "name" } }, "\\[0\\]\\.columns must be a list"],
    ["a column with an extra key", { ...LIST, columns: [{ label: "Name", field: "name", width: 2 }] }, "\\[0\\]\\.columns\\[0\\] must be an object with exactly the keys label and field"],
    ["a column with an empty label", { ...LIST, columns: [{ label: "", field: "name" }] }, "\\[0\\]\\.columns\\[0\\]\\.label "],
    ["a column with an empty field", { ...LIST, columns: [{ label: "Name", field: "" }] }, "\\[0\\]\\.columns\\[0\\]\\.field "],
    ["a field over 64 characters", { ...LIST, columns: [{ label: "Name", field: "f".repeat(65) }] }, "\\[0\\]\\.columns\\[0\\]\\.field "],
    ["a repeated field", { ...LIST, columns: [{ label: "Name", field: "name" }, { label: "Again", field: "name" }] }, "\\[0\\]\\.columns\\[1\\]\\.field repeats"],
  ] as const) {
    it(`${label} is refused`, () => {
      expect(read([row])).toEqual({
        ok: false,
        error: expect.stringMatching(new RegExp(`^PUBLISH_ROWS_MALFORMED: node "publish" metadata\\.cinatra\\.publishRows${where}`)),
      });
    });
  }

  it("a list row over an input the node does not have is refused", () => {
    expect(read([{ ...LIST, input: "people" }])).toEqual({
      ok: false,
      error: expect.stringMatching(/^PUBLISH_ROWS_UNKNOWN_INPUT: node "publish" metadata\.cinatra\.publishRows\[0\]\.input /),
    });
  });

  // C1b: the artifacts row, drawn through the review-target island. Red at C1's head 2ea9dbd1, which refuses the kind.
  const ARTIFACTS = { kind: "artifacts", label: "Proposed page", input: "recipients" };

  it("an artifacts row compiles to exactly kind, label and input, frozen", () => {
    const res = read([ROWS[0], ARTIFACTS]);
    expect(res).toEqual({ ok: true, rows: { publish: [ROWS[0], ARTIFACTS] } });
    if (!res.ok) throw new Error("unreachable");
    const row = res.rows.publish![1]!;
    expect(publishRowKind(row)).toBe("artifacts");
    expect(Object.isFrozen(row)).toBe(true);
  });

  for (const [label, row, where] of [
    ["an artifacts row with columns", { ...ARTIFACTS, columns: [{ label: "Name", field: "name" }] }, "\\[0\\] must be an object with exactly the keys kind, label and input$"],
    ["an artifacts row with an extra key", { ...ARTIFACTS, targets: [] }, "\\[0\\] must be an object with exactly the keys kind, label and input$"],
    ["an artifacts row with no label", { kind: "artifacts", input: "recipients" }, "\\[0\\] must be an object with exactly the keys kind, label and input$"],
    ["an artifacts row with a two-line label", { ...ARTIFACTS, label: "Proposed\npage" }, "\\[0\\]\\.label must be one line"],
  ] as const) {
    it(`${label} is refused`, () => {
      expect(read([row])).toEqual({
        ok: false,
        error: expect.stringMatching(new RegExp(`^PUBLISH_ROWS_MALFORMED: node "publish" metadata\\.cinatra\\.publishRows${where}`)),
      });
    });
  }

  it("an artifacts row over an input the node does not have, or one another row shows, is refused", () => {
    expect(read([{ ...ARTIFACTS, input: "pages" }])).toEqual({
      ok: false,
      error: expect.stringMatching(/^PUBLISH_ROWS_UNKNOWN_INPUT: node "publish" metadata\.cinatra\.publishRows\[0\]\.input /),
    });
    expect(read([LIST, ARTIFACTS])).toEqual({
      ok: false,
      error: expect.stringMatching(/^PUBLISH_ROWS_MALFORMED: node "publish" metadata\.cinatra\.publishRows\[1\]\.input repeats/),
    });
  });

  // cinatra#4738 round 2: the artifacts row's island ref carries the input name, and the ref codec refuses a field
  // longer than its bound. Such a row used to compile and then never draw (its ref was always null). Red at ffe421ea,
  // which compiles it.
  describe("an artifacts row over an input the island ref cannot carry", () => {
    const withInput = (title: string, row: Record<string, unknown>) =>
      collect(
        flowWith({ publish: publishNode({ publishes: true, publishRows: [row] }, { inputs: [...INPUTS, { title, type: "array" }] }) }),
        ["publish"],
      );
    const input = "cinatra_reviewed_items";
    const inputs = [{ title: input, type: "array" }];
    const reserved = (id: string) => ({
      ok: false,
      error: `PUBLISH_ROWS_RESERVED_INPUT: node "${id}" declares the input "${input}", which the application fills itself`,
    });
    it("reserves the reviewed items input for both row kinds", () => {
      expect(withInput(input, { ...ARTIFACTS, input })).toEqual(reserved("publish"));
      expect(withInput(input, { label: "Title", input })).toEqual(reserved("publish"));
    });

    it("reserves the input on a publishing node without rows", () => {
      expect(collect(flowWith({ publish: publishNode({ publishes: true }, { inputs }) }), ["publish"])).toEqual(reserved("publish"));
    });

    it("reserves the input on another node", () => {
      const flow = flowWith({ publish: publishNode({ publishes: true }), draft: publishNode({}, { id: "draft", inputs }) });
      expect(collect(flow, ["publish"])).toEqual(reserved("draft"));
    });

    it("reserves the input inside a nested flow", () => {
      const subflow = flowWith({ inner: publishNode({}, { id: "inner", inputs }) });
      expect(collect(flowWith({ sub: { component_type: "FlowNode", subflow } }), [])).toEqual(reserved("inner"));
    });

    const TOO_LONG = /^PUBLISH_ROWS_MALFORMED: node "publish" metadata\.cinatra\.publishRows\[0\]\.input of an artifacts row must name an input of at most 128 characters \(128 bytes\)$/;

    it("a 129-character input is refused at compile time, with the codec's own bound", () => {
      const name = "p".repeat(129);
      expect(withInput(name, { ...ARTIFACTS, input: name })).toEqual({ ok: false, error: expect.stringMatching(TOO_LONG) });
    });

    it("a 128-character input of 3-byte characters is refused: it is 384 bytes, past the ref's bound", () => {
      const name = "页".repeat(128);
      expect(withInput(name, { ...ARTIFACTS, input: name })).toEqual({ ok: false, error: expect.stringMatching(TOO_LONG) });
    });

    it("a 128-character ASCII input compiles, and its row's ref encodes", async () => {
      const name = "p".repeat(128);
      expect(withInput(name, { ...ARTIFACTS, input: name })).toMatchObject({ ok: true });
      process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";
      const { encodePublishDecisionIslandRef } = await import("@/lib/lifecycle/lifecycle-card-ref");
      const ids = { runId: "0b8c6a2e-6f7d-4c1e-9a55-1d2e3f4a5b6c", decisionId: "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" };
      expect(encodePublishDecisionIslandRef({ ...ids, input: name })).not.toBeNull();
    });

    it("a text row over a long input still compiles: it carries no ref", () => {
      const name = "p".repeat(129);
      expect(withInput(name, { label: "Long", input: name })).toMatchObject({ ok: true });
    });
  });

  // The decision store freezes a step's declared rows at dispatch and keeps none whose input is past its bound, so a
  // row the compiler accepted over a longer input would lose its frozen declaration and the card would read the
  // current template instead. The compiler refuses every row kind past the store's own bound.
  describe("a row over an input the decision store does not keep (empty, or longer than 256)", () => {
    const withInput = (title: string, row: Record<string, unknown>) =>
      collect(
        flowWith({ publish: publishNode({ publishes: true, publishRows: [row] }, { inputs: [...INPUTS, { title, type: "array" }] }) }),
        ["publish"],
      );
    const PAST_STORE = /^PUBLISH_ROWS_MALFORMED: node "publish" metadata\.cinatra\.publishRows\[0\]\.input must name an input of 1 to 256 characters$/;
    const long = "p".repeat(257);

    it("the bound is 256 characters (the store reads the same constant)", () => {
      expect(PUBLISH_ROW_INPUT_MAX).toBe(256);
    });

    it("a text row over a 257-character input is refused", () => {
      expect(withInput(long, { label: "Long", input: long })).toEqual({ ok: false, error: expect.stringMatching(PAST_STORE) });
    });

    it("a list row over a 257-character input is refused", () => {
      expect(withInput(long, { ...LIST, input: long })).toEqual({ ok: false, error: expect.stringMatching(PAST_STORE) });
    });

    it("a text or list row over an input with an empty title is refused", () => {
      expect(withInput("", { label: "Empty", input: "" })).toEqual({ ok: false, error: expect.stringMatching(PAST_STORE) });
      expect(withInput("", { ...LIST, input: "" })).toEqual({ ok: false, error: expect.stringMatching(PAST_STORE) });
    });

    it("a text row over a 256-character input compiles", () => {
      const name = "p".repeat(256);
      expect(withInput(name, { label: "Long", input: name })).toMatchObject({ ok: true });
    });
  });

  it("an error never quotes a column label or a field the pack wrote", () => {
    const SECRET = "sk-live-SECRET-0123";
    for (const columns of [[{ label: SECRET, field: "x", y: 1 }], [{ label: `${SECRET}\n`, field: "x" }], [{ label: "A", field: `${SECRET}\n` }]]) {
      const res = read([{ ...LIST, columns }]);
      expect(res.ok).toBe(false);
      expect((res as { error: string }).error).toMatch(/publishRows\[0\]\.columns\[0\]/);
      expect((res as { error: string }).error).not.toContain("SECRET");
    }
  });
});

// The compile emits the field and runs the check: a flow written the way the
// publishing-steps suite writes them.
let tempDir: string;
beforeEach(() => {
  compiler.__resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas4150rows-"));
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

function linearFlow(middle: Node[]): Record<string, unknown> {
  const start = { component_type: "StartNode", id: "start", name: "start", inputs: [], metadata: { cinatra: { required: [] } } };
  const end = { component_type: "EndNode", id: "end", name: "end", outputs: [] };
  const chain: Node[] = [start, ...middle, end];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "rows-flow",
    name: "Rows Flow",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: chain.map((n) => ({ $component_ref: n.id as string })),
    control_flow_connections: chain.slice(1).map((n, i) => ({
      component_type: "ControlFlowEdge",
      name: `e${i}`,
      from_node: { $component_ref: chain[i]!.id as string },
      to_node: { $component_ref: n.id as string },
    })),
    data_flow_connections: [],
    $referenced_components: Object.fromEntries(chain.map((n) => [n.id as string, n])),
  };
}
const apiNode = (id: string, cinatra?: Record<string, unknown>): Node => ({
  component_type: "ApiNode",
  id,
  name: id,
  // A publishing node calls the host's model bridge, where its call is checked (cinatra#4762).
  url: cinatra?.publishes === true ? "{{CINATRA_BASE_URL}}/api/llm-bridge" : `https://example.invalid/${id}`,
  http_method: "POST",
  data: {},
  outputs: [{ title: `${id}_out`, type: "string" }],
  ...(cinatra === undefined ? {} : { metadata: { cinatra } }),
});

async function compile(doc: Record<string, unknown>) {
  const p = path.join(tempDir, "agent.json");
  writeFileSync(p, JSON.stringify(doc, null, 2));
  return compiler.compileOasAgentJson({
    packageName: "@cinatra-ai/publish-fixture-agent",
    oasSourcePath: p,
    registryPath: path.join(tempDir, "components.json"),
  });
}

describe("cinatra#4150 — compileOasAgentJson emits publishRows", () => {
  it("a flow that declares no rows compiles with an empty map (not undefined)", async () => {
    const res = await compile(linearFlow([apiNode("publish", { publishes: true })]));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    expect((res.value as unknown as { publishRows?: unknown }).publishRows).toEqual({});
  });

  it("rows on a node that does not publish refuse the compile", async () => {
    const res = await compile(linearFlow([apiNode("publish", { publishRows: [{ label: "Post", input: "content" }] })]));
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("unreachable");
    expect(res.error).toMatch(/^PUBLISH_ROWS_MISPLACED: node "publish" /);
  });
});

// The agents package holds its own copy of the island ref's input bound (it cannot import the app's codec); the two
// must agree on every name the compiler decides about.
describe("the compiler's island ref bound agrees with the ref codec", () => {
  it("accepts and refuses the same names", async () => {
    process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";
    const codec = await import("@/lib/lifecycle/lifecycle-card-ref");
    const card = await import("../publish-decision-card");
    expect(card.PUBLISH_DECISION_ISLAND_REF_FIELD_MAX).toBe(codec.PUBLISH_DECISION_ISLAND_REF_FIELD_MAX);
    for (const name of ["", "p", "p".repeat(128), "p".repeat(129), "页".repeat(42), "页".repeat(43), "页".repeat(128), 'a"b', "\\".repeat(64), "\\".repeat(65), 7]) {
      expect(card.publishDecisionIslandRefInputFits(name), String(name)).toBe(codec.publishDecisionIslandRefInputFits(name));
    }
  });
});
