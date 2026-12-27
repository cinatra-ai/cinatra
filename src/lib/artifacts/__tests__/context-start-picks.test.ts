import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const resolveCandidates = vi.fn();
const buildActor = vi.fn(async (_run: unknown) => ({ principalId: "user-1" }));

vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: (run: unknown) => buildActor(run),
}));
vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: vi.fn(async () => ({})),
  resolveCandidates: (input: unknown) => resolveCandidates(input),
}));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: () => [
    { slotId: "brandVoice", acceptedArtifactExtensions: ["x"], selectionMode: "interactive", resolutionMode: "override" },
    { slotId: "ideas", acceptedArtifactExtensions: ["y"], selectionMode: "interactive", resolutionMode: "accumulate", maxItems: 2 },
  ],
}));

// Loaded inside each case: where the module is not there yet, the cases fail one by one.
// red-first-expect: context-start-picks
const checkStartPicks = async (input: Parameters<typeof import("../context-start-picks").checkStartPicks>[0]) =>
  (await import("../context-start-picks")).checkStartPicks(input);

const candidate = (id: string) => ({
  artifactId: id,
  representationRevisionId: `${id}-rev`,
  semanticAssertionId: `${id}-sem`,
});
const run = { id: "run-1", runBy: "user-1", orgId: "org-1" };
const check = (picks: Array<{ slotId: string; artifactId: string }>) =>
  checkStartPicks({ packageName: "@example/writer-agent", picks, run, projectId: undefined });

beforeEach(() => {
  vi.clearAllMocks();
  resolveCandidates.mockResolvedValue([candidate("a"), candidate("b"), candidate("c")]);
});

describe("items chosen when a run is started (cinatra#7756)", () => {
  it("keeps each item with its revision, read with the starting person's rights", async () => {
    const result = await check([{ slotId: "brandVoice", artifactId: "a" }]);
    expect(result).toEqual({
      ok: true,
      stored: JSON.stringify({ brandVoice: [candidate("a")] }),
    });
    expect(buildActor).toHaveBeenCalledWith(run);
  });

  it("refuses an item the person may not read or the slot does not take, and names it", async () => {
    const result = await check([{ slotId: "brandVoice", artifactId: "secret" }]);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain("Item secret cannot be used");
  });

  it("refuses one item too many and names it", async () => {
    for (const [slotId, ids, extra] of [
      ["brandVoice", ["a", "b"], "b"],
      ["ideas", ["a", "b", "c"], "c"],
    ] as const) {
      const result = await check(ids.map((artifactId) => ({ slotId, artifactId })));
      expect((result as { error: string }).error).toContain(`Item ${extra} is one too many`);
    }
  });

  it("refuses a slot the agent does not have", async () => {
    const result = await check([{ slotId: "nope", artifactId: "a" }]);
    expect((result as { error: string }).error).toContain('no context slot "nope"');
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("refuses a run that no person starts", async () => {
    const result = await checkStartPicks({
      packageName: "@example/writer-agent",
      picks: [{ slotId: "brandVoice", artifactId: "a" }],
      run: { ...run, runBy: null },
      projectId: undefined,
    });
    expect(result).toMatchObject({ ok: false });
    expect(buildActor).not.toHaveBeenCalled();
  });
});
