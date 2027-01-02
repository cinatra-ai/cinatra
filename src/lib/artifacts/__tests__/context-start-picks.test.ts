import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const resolveCandidates = vi.fn();
const person = vi.fn();

const flow = vi.hoisted(() => ({ installed: true, readable: true }));
const readFlow = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: flow.installed ? "/flow/oas.json" : null, roots: [] }),
}));
vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: readFlow,
  resolveCandidates: (input: unknown) => resolveCandidates(input),
  deriveContextPersonForRun: (run: unknown) => person(run),
  contextProjectOfRun: () => undefined,
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({ readAssignedContextForAgentScope: async () => [] }));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: () => [
    { slotId: "brandVoice", acceptedArtifactExtensions: ["x"], selectionMode: "interactive", resolutionMode: "override" },
    { slotId: "ideas", acceptedArtifactExtensions: ["y"], selectionMode: "interactive", resolutionMode: "accumulate", maxItems: 2 },
    { slotId: "sources", acceptedArtifactExtensions: ["z"], selectionMode: "interactive", resolutionMode: "accumulate", minItems: 2 },
  ],
}));

// Loaded inside each case: where the module is not there yet, the cases fail one by one.
// red-first-expect: context-start-picks
type Input = Parameters<typeof import("../context-start-picks").checkStartPicks>[0];
const checkStartPicks = async (input: Input) => (await import("../context-start-picks")).checkStartPicks(input);

const candidate = (id: string) => ({
  artifactId: id,
  representationRevisionId: `${id}-rev`,
  semanticAssertionId: `${id}-sem`,
  extension: "x",
  sourceScope: "organization",
});
const run: Input["run"] = {
  id: "run-1", orgId: "org-1", runBy: "user-1", projectId: null, sourceType: "agent_builder",
  oboCeiling: [{ tier: "organization", id: "org-1" }], assignmentScopeSnapshot: null,
};
const check = (picks: Input["picks"], over: Partial<Input["run"]> = {}) =>
  checkStartPicks({ packageName: "@example/writer-agent", picks, run: { ...run, ...over } });
const errorOf = async (answer: ReturnType<typeof check>) => ((await answer) as { error: string }).error;

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(flow, { installed: true, readable: true });
  readFlow.mockImplementation(async () => (flow.readable ? {} : null));
  person.mockResolvedValue({ principalId: "user-1" });
  resolveCandidates.mockResolvedValue([candidate("a"), candidate("b"), candidate("c")]);
});

describe("items chosen when a run is started (cinatra#7756)", () => {
  it("keeps each item with its revision, read by the person inside the limits of the run", async () => {
    expect(await check([{ slotId: "brandVoice", artifactId: "b" }])).toEqual({
      ok: true,
      stored: JSON.stringify({
        brandVoice: [{ artifactId: "b", representationRevisionId: "b-rev", semanticAssertionId: "b-sem" }],
      }),
    });
    expect(person).toHaveBeenCalledWith(run);
    for (const [asked] of resolveCandidates.mock.calls) {
      expect(asked).toMatchObject({ actor: { principalId: "user-1", oboCeiling: run.oboCeiling } });
    }
  });

  it("refuses an item the card would not offer, and names it", async () => {
    expect(await errorOf(check([{ slotId: "brandVoice", artifactId: "secret" }]))).toContain("Item secret cannot be used");
  });

  it("refuses one item too many and names it", async () => {
    for (const [slotId, ids, extra] of [
      ["brandVoice", ["a", "b"], "b"],
      ["ideas", ["a", "b", "c"], "c"],
    ] as const) {
      const error = await errorOf(check(ids.map((artifactId) => ({ slotId, artifactId }))));
      expect(error).toContain(`Item ${extra} is one too many`);
    }
  });

  it("refuses fewer items than the slot needs, with a reason of its own", async () => {
    const error = await errorOf(check([{ slotId: "sources", artifactId: "a" }, { slotId: "sources", artifactId: "a" }]));
    expect(error).toContain('Too few items for the slot "sources": it needs at least 2, and only a was chosen');
    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(await check([{ slotId: "sources", artifactId: "a" }, { slotId: "sources", artifactId: "b" }])).toMatchObject({ ok: true });
  });

  it("refuses a slot the agent does not have, and names its slots", async () => {
    expect(await errorOf(check([{ slotId: "nope", artifactId: "a" }]))).toMatch(/no context slot "nope".*"brandVoice", "ideas"/);
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("refuses a run without a person of standing or without a stored limit", async () => {
    expect(await errorOf(check([{ slotId: "ideas", artifactId: "a" }], { oboCeiling: null }))).toContain("cannot be checked");
    person.mockResolvedValue(null);
    expect(await errorOf(check([{ slotId: "ideas", artifactId: "a" }]))).toContain("cannot be checked");
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("lists no slot for an agent without an installed flow, and asks no reader that would log a miss", async () => {
    flow.installed = false;
    const { listAgentContextSlots } = await import("../context-start-picks");
    expect(await listAgentContextSlots("@example/writer-agent")).toEqual([]);
    expect(readFlow).not.toHaveBeenCalled();
  });

  it("refuses the start when the slots of the agent cannot be read, and never says that it has none", async () => {
    flow.readable = false;
    const { listAgentContextSlots } = await import("../context-start-picks");
    await expect(listAgentContextSlots("@example/writer-agent")).rejects.toThrow("cannot be read");
    expect(await errorOf(check([{ slotId: "brandVoice", artifactId: "a" }]))).toContain("the context slots of the agent cannot be read");
  });
});
