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

beforeEach(() => {
  vi.resetAllMocks();
  tools.readRunToolStatements.mockImplementation(async (name: string) => stated[name] ?? null);
});

describe("does the publishing step send the text of the released revision?", () => {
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
    const { publishStepSendsReleasedText } = await load();
    store.readRunBoundGraph.mockResolvedValue(graph(step(names)));
    expect(await publishStepSendsReleasedText("run-1", "send")).toBe(answer);
    for (const call of tools.readRunToolStatements.mock.calls) expect(call[1]).toBe("run-1");
  });

  it.each([
    ["no bound graph", null],
    ["a graph that is no JSON", "{"],
    ["a step that calls its tool without a model", graph(step(undefined, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "sends" } }))],
    ["a step that calls another agent", graph(step(["sends"], { component_type: "AgentNode" }))],
    ["a step that is not declared as publishing", graph(step(["sends"], { metadata: { cinatra: { tools: ["sends"] } } }))],
  ])("%s is no", async (_name, source) => {
    const { publishStepSendsReleasedText } = await load();
    store.readRunBoundGraph.mockResolvedValue(source);
    expect(await publishStepSendsReleasedText("run-1", "send")).toBe(false);
    expect(await publishStepSendsReleasedText("run-1", "another-step")).toBe(false);
  });

  it("a read that fails is no", async () => {
    const { publishStepSendsReleasedText } = await load();
    store.readRunBoundGraph.mockResolvedValue(graph(step(["sends"])));
    tools.readRunToolStatements.mockRejectedValue(new Error("the tools could not be read"));
    expect(await publishStepSendsReleasedText("run-1", "send")).toBe(false);
  });
});

describe("the revisions the card shows", () => {
  const decision = (status: string) => ({ runId: "run-1", nodeId: "send", status, declaredRows: [], surfacedValues: {}, releasedItems: null }) as never;

  it("are the corrected ones only where the step sends them", async () => {
    const { readShownItemVersions } = await load();
    store.readPublishItemVersions.mockResolvedValue({ "rev-1": "rev-2" });
    store.readRunBoundGraph.mockResolvedValue(graph(step(["sends"])));
    expect(await readShownItemVersions("org-1", decision("parked"))).toEqual({ "rev-1": "rev-2" });
    store.readRunBoundGraph.mockResolvedValue(graph(step(["outward"])));
    expect(await readShownItemVersions("org-1", decision("parked"))).toEqual({});
  });

  it("are asked of no tool when no item moved, or when the card was answered", async () => {
    const { readShownItemVersions } = await load();
    store.readPublishItemVersions.mockResolvedValue({});
    expect(await readShownItemVersions("org-1", decision("parked"))).toEqual({});
    store.readPublishItemVersions.mockResolvedValue({ "rev-1": "rev-2" });
    expect(await readShownItemVersions("org-1", decision("released"))).toEqual({ "rev-1": "rev-2" });
    expect(store.readRunBoundGraph).not.toHaveBeenCalled();
  });
});

describe("the revisions a reader's card names", () => {
  const WHO = { actor: { actorType: "human", source: "ui", userId: "user-a" }, roleHints: { actorOrganizationId: "org-1" } } as never;
  const items = [{ artifactId: "art-1", representationRevisionId: "rev-1" }, { artifactId: "art-2", representationRevisionId: "rev-2" }];
  const decision = { runId: "run-1", nodeId: "send", status: "parked", releasedItems: null,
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
