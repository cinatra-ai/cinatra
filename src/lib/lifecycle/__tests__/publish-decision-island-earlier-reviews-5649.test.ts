// cinatra#5649: the publish card's island, and its sealed serving paths, draw the items the subject read admitted as
// items a person approved in an earlier run (a run with no review of its own; the subject read marks them
// `itemsFrom: "earlier-reviews"`). A subject without that mark keeps the run-made proof as before. Made-up fixtures.
// red-first-expect: expected { kind: 'refused' } to deeply equal
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";

const subjectModule = vi.hoisted(() => ({
  readPublishDecisionIslandSubject: vi.fn(),
  readPublishDecisionIslandRows: vi.fn(),
  readRevisionsMadeByRun: vi.fn(),
}));
vi.mock("../../../../packages/agents/src/publish-decision-island-subject", async (original) => ({ ...(await original<object>()), ...subjectModule }));
vi.mock("@cinatra-ai/agents/publish-decision-island-subject", async (original) => ({ ...(await original<object>()), ...subjectModule }));

const gatePorts = vi.hoisted(() => ({ bindReviewRunGatePorts: vi.fn(), streamReviewTargets: vi.fn() }));
vi.mock("@/app/artifacts/[id]/review-gate-ports", () => gatePorts);
const prepare = vi.hoisted(() => ({ beginArtifactReviewTargets: vi.fn() }));
vi.mock("@/app/artifacts/[id]/review-target-prepare", () => prepare);
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: (actor: unknown, orgId: string) => ({ kernel: true, actor, orgId }),
}));
const readable = vi.hoisted(() => ({ readIslandTargetsReadableBy: vi.fn() }));
vi.mock("@/lib/lifecycle/island-target-read-access", () => readable);

import { publishDecisionIslandSubjectKey, publishItemVersionsKey } from "../lifecycle-card-ref";
import { loadPublishDecisionIslandSurfaceWith, type PublishDecisionIslandPorts } from "../publish-decision-island";
import { readPublishDecisionIslandPinnedTargets } from "../publish-decision-island-pins";

const ACTOR = {
  actor: { actorType: "human" as const, source: "ui" as const, userId: "user-a" },
  orgId: "org-1",
  roleHints: { orgRole: "member" as const, actorOrganizationId: "org-1" },
};
const TARGETS = [
  { artifactId: "art-1", representationRevisionId: "rev-1" },
  { artifactId: "art-2", representationRevisionId: "rev-2" },
];
const ARGS = { runId: "run-1", decisionId: "dec-1", input: "messages", versions: "", actorCtx: ACTOR };
const SUBJECT = { runId: "run-1", orgId: "org-1", decided: false, targets: TARGETS };
const STARTED = TARGETS.map((target) => ({ target, prepared: Promise.resolve({}) }));
const STREAMS = [{ stream: 1 }, { stream: 2 }];

function ports(subject: unknown) {
  return {
    readSubject: vi.fn(async () => subject),
    // The run made none of the items.
    revisionsMadeByRun: vi.fn(async () => false),
    begin: vi.fn(async () => ({ ok: true as const, targets: STARTED })),
    stream: vi.fn(() => STREAMS),
  } as unknown as PublishDecisionIslandPorts & Record<string, ReturnType<typeof vi.fn>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Set and asserted here, so a tree without the key loads this file and fails on this line (cinatra#7468).
  expect(publishItemVersionsKey, "the key of the shown revisions exists").toBeTypeOf("function");
  ARGS.versions = publishItemVersionsKey(TARGETS);
});

describe("cinatra#5649 — the island draws items a person approved in an earlier run", () => {
  it("draws the admitted set through the one core, with no run-made proof", async () => {
    const p = ports({ ...SUBJECT, itemsFrom: "earlier-reviews" });
    expect(await loadPublishDecisionIslandSurfaceWith(ARGS, p)).toEqual({ kind: "ready", decided: false, targets: STREAMS });
    expect(p.revisionsMadeByRun).not.toHaveBeenCalled();
    expect(p.begin).toHaveBeenCalledWith(expect.objectContaining({ targets: TARGETS, actorCtx: ACTOR }));
  });

  it("keeps the run-made proof for a subject without the mark", async () => {
    const p = ports(SUBJECT);
    expect(await loadPublishDecisionIslandSurfaceWith(ARGS, p)).toEqual({ kind: "refused" });
    expect(p.begin).not.toHaveBeenCalled();
  });
});

describe("cinatra#5649 — the sealed serving paths serve items a person approved in an earlier run", () => {
  const ASK = { runId: "run-1", subjectKey: publishDecisionIslandSubjectKey({ decisionId: "dec-1", input: "messages" }),
    userId: "user-a", orgId: "org-1" };
  beforeEach(() => {
    subjectModule.readPublishDecisionIslandRows.mockResolvedValue({ decisionId: "dec-1", inputs: ["messages"] });
    subjectModule.readRevisionsMadeByRun.mockResolvedValue(false);
    readable.readIslandTargetsReadableBy.mockImplementation(async (input: { targets: unknown[] }) => input.targets);
  });

  it("serves the admitted targets this reader may read", async () => {
    subjectModule.readPublishDecisionIslandSubject.mockResolvedValue({ ...SUBJECT, itemsFrom: "earlier-reviews" });
    expect(await readPublishDecisionIslandPinnedTargets(ASK)).toEqual(TARGETS);
    expect(subjectModule.readRevisionsMadeByRun).not.toHaveBeenCalled();
  });

  it("serves nothing the run did not make for a subject without the mark", async () => {
    subjectModule.readPublishDecisionIslandSubject.mockResolvedValue(SUBJECT);
    expect(await readPublishDecisionIslandPinnedTargets(ASK)).toBeNull();
  });
});
