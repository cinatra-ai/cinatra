// THE STEP CARD'S STATE CARRIES THE PAUSED STEP'S PUBLISHED SURFACE (cinatra#5649).
// The state read the step card calls (`getAgentHitlScreenStateAction`, through
// `resolveAgentHitlScreenStateForActor`) adds the frames of the step's surface,
// read by the run log reader the run stream shares (`readRunGateSurfaceFrames`),
// by surface id, beside the gate, with the log entry that created the surface.
// A step with no surface keeps the state as it was. Made-up runs and steps only.
import { afterEach, describe, expect, it, vi } from "vitest";

const deriveRunHitlContext = vi.fn();
vi.mock("../hitl-context", () => ({
  deriveRunHitlContext: (run: unknown) => deriveRunHitlContext(run),
}));
const readAgentRunById = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => null);
vi.mock("../store", () => ({
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
}));
const readRunGateSurfaceFrames = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => null);
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  readRunGateSurfaceFrames: (...a: unknown[]) => readRunGateSurfaceFrames(...a),
}));

import * as core from "../agent-hitl-screen-core";

type Run = Parameters<typeof core.agentHitlScreenStateForRun>[0];
const RUN = {
  id: "run-made-up-5649",
  lifecycleMoment: null,
  lifecycleCardKind: null,
  lifecycleCardRef: null,
} as unknown as Run;
const GATE = {
  xRenderer: "cinatra.schema-field",
  childRunId: null,
  reviewTaskId: "quill-step",
  inputSchema: { type: "object", properties: { zorbel: { type: "string" } } },
  currentValues: {},
  fieldName: undefined,
};
const SURFACE_ID = `${RUN.id}:hitl:quill-step`;
const FRAMES = [
  { kind: "createSurface", surfaceId: SURFACE_ID, message: { createSurface: { surfaceId: SURFACE_ID } } },
  { kind: "updateComponents", surfaceId: SURFACE_ID, message: { updateComponents: { surfaceId: SURFACE_ID } } },
];
const READ = { creation: "12-0", frames: FRAMES };
const withSurface = (run: Run) => core.agentHitlScreenStateWithSurfaceForRun(run);

afterEach(() => {
  vi.clearAllMocks();
  readRunGateSurfaceFrames.mockImplementation(async () => null);
  readAgentRunById.mockImplementation(async () => null);
});

describe("the step card's state carries the paused step's published surface", () => {
  // red-first-expect: is not a function
  it("adds the step's frames by surface id and their creation, read for the run and the paused step", async () => {
    deriveRunHitlContext.mockResolvedValue(GATE);
    readRunGateSurfaceFrames.mockResolvedValue(READ);
    const state = await withSurface(RUN);
    expect(readRunGateSurfaceFrames).toHaveBeenCalledWith(RUN.id, "quill-step");
    // Everything else is the state the run panel's gate answers with.
    const plain = await core.agentHitlScreenStateForRun(RUN);
    if (plain.state !== "asking") throw new Error("not asking");
    expect(state).toEqual({
      ...plain,
      gate: { ...plain.gate, a2uiSurfaces: { [SURFACE_ID]: FRAMES }, a2uiSurfaceCreation: "12-0" },
    });
  });

  // red-first-expect: is not a function
  it("keeps the state as it was for a step with no surface or a surface that cannot be read", async () => {
    deriveRunHitlContext.mockResolvedValue(GATE);
    const plain = await core.agentHitlScreenStateForRun(RUN);
    readRunGateSurfaceFrames.mockResolvedValue(null);
    expect(await withSurface(RUN)).toEqual(plain);
    readRunGateSurfaceFrames.mockRejectedValue(new Error("log unavailable"));
    expect(await withSurface(RUN)).toEqual(plain);
  });

  // red-first-expect: is not a function
  it("reads no surface for a run that is not asking", async () => {
    deriveRunHitlContext.mockResolvedValue(null);
    expect(await withSurface(RUN)).toEqual({ state: "none" });
    expect(readRunGateSurfaceFrames).not.toHaveBeenCalled();
  });

  // red-first-expect: expected undefined to deeply equal
  it("is what the step card's state read answers for a reader who may see the run", async () => {
    deriveRunHitlContext.mockResolvedValue(GATE);
    readRunGateSurfaceFrames.mockResolvedValue(READ);
    readAgentRunById.mockResolvedValue(RUN);
    const state = await core.resolveAgentHitlScreenStateForActor({
      runId: RUN.id,
      who: { actor: { actorType: "human", source: "ui", userId: "u-1" }, roleHints: {} } as never,
    });
    expect(state.state === "asking" && state.gate.a2uiSurfaces).toEqual({ [SURFACE_ID]: FRAMES });
  });
});
