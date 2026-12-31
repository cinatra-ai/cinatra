// cinatra#7468: the card shows a person's correction only where the step really sends it, and it knows that from the
// step's own tool list and from what each tool's registration states. Every tool here is made up.
// The module is loaded inside the tests, so before the fix this file loads and each test fails on the missing module.
// red-first-expect: publish-item-versions
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ readRunBoundGraph: vi.fn(), readPublishItemVersions: vi.fn() }));
vi.mock("../publish-decision-store", async (original) => ({ ...(await original<object>()), ...store }));
const tools = vi.hoisted(() => ({ readRunToolStatements: vi.fn() }));
vi.mock("@/lib/extension-self-mcp", () => tools);

const artifacts = vi.hoisted(() => ({ readArtifactForDetail: vi.fn(), readArtifactForSettledReview: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-service", () => artifacts);
const texts = vi.hoisted(() => ({ readArtifactRepresentationText: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-representation-text", () => texts);
vi.mock("@/lib/authz/build-actor-context", () => ({ buildActorContextFromPrimitive: (actor: unknown, orgId: string, hints: unknown) => ({ actor, orgId, hints }) }));

const load = () => import("../publish-item-versions");

const SENDS = { declaredOutward: { subject: { artifactId: "a", representationRevisionId: "r" }, bind: { fromRow: {}, revisionText: "body" } }, onlyReads: false };
const SENDS_ROWS_ONLY = { declaredOutward: { ...SENDS.declaredOutward, bind: { fromRow: { to: { input: "to" } }, revisionText: null } }, onlyReads: false };
const ACTS_OUTWARD = { declaredOutward: { subject: { artifactId: "a", representationRevisionId: "r" } }, onlyReads: false };
const READS = { declaredOutward: null, onlyReads: true };
const WRITES = { declaredOutward: null, onlyReads: false };

const step = (toolNames: string[] | undefined, over: Record<string, unknown> = {}) => ({
  component_type: "ApiNode", id: "send", name: "send", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
  metadata: { cinatra: { publishes: true, ...(toolNames ? { tools: toolNames } : {}) } }, ...over });
const graph = (node: Record<string, unknown>) => JSON.stringify({ component_type: "Flow", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: [{ $component_ref: "start" }, { $component_ref: "send" }],
  $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start" }, send: node } });

const stated: Record<string, unknown> = { sends: SENDS, rows_only: SENDS_ROWS_ONLY, outward: ACTS_OUTWARD, reads: READS, writes: WRITES };

type Item = { artifactId: string; representationRevisionId: string };
const A1: Item = { artifactId: "art-1", representationRevisionId: "rev-1" };
const B1: Item = { artifactId: "art-2", representationRevisionId: "rev-2" };
const MOVED = { "rev-1": "rev-1b" };
const ITEMS_ROW = { kind: "artifacts", label: "Items", input: "items" };
const card = (over: Record<string, unknown> = {}) => ({ orgId: "org-1", runId: "run-1", nodeId: "send", status: "parked", releasedItems: null,
  declaredRows: [ITEMS_ROW], surfacedValues: { items: [A1] }, ...over }) as never;
const shownVersions = async (decision: never) => (await load()).readShownItemVersions("org-1", decision);

beforeEach(() => {
  vi.resetAllMocks();
  tools.readRunToolStatements.mockImplementation(async (name: string) => stated[name] ?? null);
  store.readPublishItemVersions.mockResolvedValue(MOVED);
  store.readRunBoundGraph.mockResolvedValue(graph(step(["sends"])));
  texts.readArtifactRepresentationText.mockImplementation(async (asked: Item) => ({ ...asked, text: "The corrected text.", truncated: false }));
});

describe("a correction is shown only where the step sends the text of the released revision", () => {
  it.each([
    ["one tool that sends it", ["sends"], true],
    ["a tool that sends it beside one that only reads", ["reads", "sends"], true],
    ["a tool that takes its values from the rows only", ["rows_only"], false],
    ["an outward tool the host fills nothing for", ["outward"], false],
    ["a tool that sends it beside one that does not", ["sends", "outward"], false],
    ["a tool that sends it beside one that writes", ["sends", "writes"], false],
    ["only a tool that reads", ["reads"], false],
    ["a tool that does not resolve for the run", ["sends", "gone"], false],
    ["no tool", [], false],
    ["no tool list", undefined, false],
  ])("%s", async (_name, names, answer) => {
    store.readRunBoundGraph.mockResolvedValue(graph(step(names)));
    expect(await shownVersions(card())).toEqual(answer ? MOVED : {});
    for (const call of tools.readRunToolStatements.mock.calls) expect(call[1]).toBe("run-1");
  });

  it.each([
    ["no bound graph", null],
    ["a graph that is no JSON", "{"],
    ["a step that calls its tool without a model", graph(step(undefined, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "sends" } }))],
    ["a step that calls another agent", graph(step(["sends"], { component_type: "AgentNode" }))],
    ["a step that is not declared as publishing", graph(step(["sends"], { metadata: { cinatra: { tools: ["sends"] } } }))],
    ["a step the run may carry on past", graph(step(["sends"], { metadata: { cinatra: { publishes: true, tools: ["sends"], optional: true } } }))],
  ])("%s is no", async (_name, source) => {
    store.readRunBoundGraph.mockResolvedValue(source);
    expect(await shownVersions(card())).toEqual({});
    expect(await shownVersions(card({ nodeId: "another-step" }))).toEqual({});
  });

  it("a read that fails is no", async () => {
    tools.readRunToolStatements.mockRejectedValue(new Error("the tools could not be read"));
    expect(await shownVersions(card())).toEqual({});
  });

  it("no tool is asked when no item moved, or when the card was answered", async () => {
    store.readPublishItemVersions.mockResolvedValue({});
    expect(await shownVersions(card())).toEqual({});
    store.readPublishItemVersions.mockResolvedValue(MOVED);
    expect(await shownVersions(card({ status: "released" }))).toEqual(MOVED);
    expect(store.readRunBoundGraph).not.toHaveBeenCalled();
  });
});

// Every case is a refusal the call itself makes (run-action-decision-consumption.ts, extension-host-context.ts): the
// card runs the call's own checks, so a correction the call would refuse is not shown and cannot be allowed.
describe("a correction is not shown on a card the step's call would refuse", () => {
  const LIST_ROW = { kind: "list", label: "People", input: "people", columns: [{ label: "Address", field: "address" }] };
  const person = (item: string, address: unknown = `${item}@example.test`) => ({ item, address });
  const sendsWith = (bind: Record<string, unknown>) => ({ ...SENDS, declaredOutward: { ...SENDS.declaredOutward, bind: { revisionText: "body", ...bind } } });
  const TO = { fromRow: { to: { input: "people", field: "address", key: "item" } } };
  const HEADING = { fromRow: { heading: { input: "title" } } };

  it.each<[string, Record<string, unknown>]>([
    ["the item is listed twice in one row", { surfacedValues: { items: [A1, { ...A1 }] } }],
    ["the item is listed in two rows", { declaredRows: [ITEMS_ROW, { ...ITEMS_ROW, input: "more" }], surfacedValues: { items: [A1], more: [{ ...A1 }] } }],
    ["one row is declared twice", { declaredRows: [ITEMS_ROW, ITEMS_ROW] }],
    ["another item of the card is listed twice", { surfacedValues: { items: [A1, B1, { ...B1 }] } }],
    ["the decision names no organization", { orgId: null }],
    ["the decision names another organization", { orgId: "org-2" }],
  ])("%s", async (_name, over) => {
    expect(await shownVersions(card())).toEqual(MOVED);
    expect(await shownVersions(card(over))).toEqual({});
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]>([
    ["a value the call needs is empty", HEADING, { title: "A heading" }, { title: "  " }],
    ["a value the call needs is no text", HEADING, { title: "A heading" }, { title: ["A heading"] }],
    ["the list has another length than the items", TO, { people: [person("art-1"), person("art-2")] }, { people: [person("art-1")] }],
    ["the list is in another order than the items", TO, { people: [person("art-1"), person("art-2")] }, { people: [person("art-2"), person("art-1")] }],
    ["the value of the item that was not corrected is missing", TO, { people: [person("art-1"), person("art-2")] }, { people: [person("art-1"), person("art-2", "")] }],
    ["the reference it belongs to is no text", { ...HEADING, belongsTo: { input: "reference" } }, { title: "A heading", reference: "ref-1" }, { title: "A heading", reference: 7 }],
  ])("%s", async (_name, bind, good, bad) => {
    stated.bound = sendsWith(bind);
    store.readRunBoundGraph.mockResolvedValue(graph(step(["bound"])));
    const declaredRows = [ITEMS_ROW, { label: "Title", input: "title" }, LIST_ROW];
    expect(await shownVersions(card({ declaredRows, surfacedValues: { items: [A1, B1], ...good } }))).toEqual(MOVED);
    expect(await shownVersions(card({ declaredRows, surfacedValues: { items: [A1, B1], ...bad } }))).toEqual({});
  });

  it("the card draws no row a value comes from", async () => {
    stated.bound = sendsWith(HEADING);
    store.readRunBoundGraph.mockResolvedValue(graph(step(["bound"])));
    expect(await shownVersions(card({ surfacedValues: { items: [A1], title: "A heading" } }))).toEqual({});
  });

  it("one of two sending tools would be refused", async () => {
    stated.bound = sendsWith(HEADING);
    store.readRunBoundGraph.mockResolvedValue(graph(step(["sends", "bound"])));
    expect(await shownVersions(card())).toEqual({});
  });

  it.each<[string, (asked: Item) => unknown]>([
    ["is longer than a call can take", (asked) => ({ ...asked, text: "x", truncated: true })],
    ["is over the size of a call's arguments", (asked) => ({ ...asked, text: "\n".repeat(200_000), truncated: false })],
    ["is of another item", (asked) => ({ ...asked, artifactId: "art-9", text: "x", truncated: false })],
    ["is blank", (asked) => ({ ...asked, text: " \n ", truncated: false })],
    ["is no text", () => { throw Object.assign(new Error("no text"), { reason: "not-text" }); }],
  ])("the corrected text %s", async (_name, read) => {
    expect(await shownVersions(card())).toEqual(MOVED);
    expect(texts.readArtifactRepresentationText).toHaveBeenCalledWith({ orgId: "org-1", artifactId: "art-1", representationRevisionId: "rev-1b" });
    texts.readArtifactRepresentationText.mockImplementation(async (asked: Item) => read(asked));
    expect(await shownVersions(card())).toEqual({});
  });
});

describe("the revisions a reader's card names", () => {
  const WHO = { actor: { actorType: "human", source: "ui", userId: "user-a" }, roleHints: { actorOrganizationId: "org-1" } } as never;
  const items = [{ artifactId: "art-1", representationRevisionId: "rev-1" }, { artifactId: "art-2", representationRevisionId: "rev-2" }];
  const decision = { orgId: "org-1", runId: "run-1", nodeId: "send", status: "parked", releasedItems: null,
    declaredRows: [{ kind: "artifacts", label: "Items", input: "items" }], surfacedValues: { items } } as never;
  const opens = (...ids: string[]) => artifacts.readArtifactForDetail.mockImplementation(
    ({ artifactId }: { artifactId: string }) => ({ kind: ids.includes(artifactId) ? "ok" : "not-found" }));

  beforeEach(() => {
    store.readPublishItemVersions.mockResolvedValue({ "rev-1": "rev-1b", "rev-2": "rev-2b" });
    store.readRunBoundGraph.mockResolvedValue(graph(step(["sends"])));
  });

  it("are the corrected ones for a reader who may open every item of the card", async () => {
    const { readShownItemVersionsFor } = await load();
    expect(readShownItemVersionsFor, "the reading for one reader exists").toBeTypeOf("function");
    opens("art-1", "art-2");
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({ "rev-1": "rev-1b", "rev-2": "rev-2b" });
    expect(artifacts.readArtifactForDetail).toHaveBeenCalledWith({ artifactId: "art-1", orgId: "org-1",
      actor: { actor: (WHO as { actor: unknown }).actor, orgId: "org-1", hints: { actorOrganizationId: "org-1" } } });
    opens("art-2");
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({});
    // Also when only the item that reader may open was corrected: the card stays as one whole.
    store.readPublishItemVersions.mockResolvedValue({ "rev-2": "rev-2b" });
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({});
    opens();
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({});
  });

  it("are the recorded ones for another organization's reader and when the items cannot be read", async () => {
    const { readShownItemVersionsFor } = await load();
    expect(readShownItemVersionsFor, "the reading for one reader exists").toBeTypeOf("function");
    opens("art-1", "art-2");
    expect(await readShownItemVersionsFor("org-1", decision, { ...(WHO as object), orgId: "org-2" } as never)).toEqual({});
    expect(await readShownItemVersionsFor("org-1", decision, { actor: {}, roleHints: {} } as never)).toEqual({});
    artifacts.readArtifactForDetail.mockImplementation(() => { throw new Error("read failed"); });
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({});
  });

  it("read a deleted item only on an answered card: a waiting card never moves to an item that cannot go out", async () => {
    const { readShownItemVersionsFor } = await load();
    expect(readShownItemVersionsFor, "the reading for one reader exists").toBeTypeOf("function");
    opens("art-1");
    artifacts.readArtifactForSettledReview.mockReturnValue({ kind: "ok" });
    expect(await readShownItemVersionsFor("org-1", decision, WHO)).toEqual({});
    expect(await readShownItemVersionsFor("org-1", { ...(decision as object), status: "released" } as never, WHO))
      .toEqual({ "rev-1": "rev-1b", "rev-2": "rev-2b" });
  });
});
