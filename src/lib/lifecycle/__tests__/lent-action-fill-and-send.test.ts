// FILL AND SEND, IN ONE MESSAGE, HONOURED ON THE FIRST ATTEMPT (cinatra#2934,
// lifecycle-b W5c — after the graded picture leg).
//
// THE SHAPE THIS REPRODUCES. The picture leg recorded submit-asking turns that
// came back `This message is not allowed to operate that control. Nothing was
// done.` while the FILL of the same message applied. That combination is itself
// a measurement: the fill's own gates prove the grant was on the frame, verified
// and matched the card and the person; and the runs' rows show no spend, so the
// grant was not consumed either. What was left is the one thing the CALL still
// supplied for itself — the control it named.
//
// THE REPAIR. Which control a message may press is the SERVER'S answer, decided
// at send time from the card's kind and sealed into the grant. The model never
// had a say in it, and an argument whose only correct value the server already
// holds can add no safety — only refusals. So the argument is OPTIONAL: a call
// with the ref alone presses the control this message was granted.
//
// WHAT DOES NOT MOVE, and is asserted here so it cannot: naming a DIFFERENT
// control is still refused; a `fill` grant still presses nothing; and the
// refusal sentence is byte-identical for every one of them, so a genuinely
// unauthorised caller learns exactly as little as before.
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lent-action-fill-and-send";

const frame: { store: Record<string, unknown> | undefined } = { store: undefined };

vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => frame.store },
}));
vi.mock("@cinatra-ai/agents/review-task-actions", () => ({
  approveReviewTaskInternal: vi.fn(),
}));
vi.mock(
  "@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/actions",
  () => ({ submitReviewDecisionAction: vi.fn() }),
);
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  enforceReviewRunAccess: vi.fn(),
  readGatePinnedTargets: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readLatestDurableHitlGateArtifact: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/db", () => ({ agentBuilderPool: { query: vi.fn() } }));

import { encodeLifecycleGateRef } from "../lifecycle-card-ref";
import { mintLentActionGrant } from "../lent-action-grant";
import {
  LENT_ACTION_CARD_UNAVAILABLE,
  LENT_ACTION_NO_AUTHORITY,
  LENT_ACTION_NOTHING_PLACED_TO_SEND,
  handleLentAction,
} from "../lent-action-mcp";
import type { ReviewActorContext } from "@/app/artifacts/[id]/review-gate-ports";

const PERSON = { userId: "usr_1", orgId: "org_1" };
const RUN = "run_1";
const GATE = "gate_1";
const REF = encodeLifecycleGateRef({ runId: RUN, reviewTaskId: GATE })!;

const OWN_CREDENTIAL = {
  actor: { actorType: "human", source: "agent", userId: PERSON.userId, orgId: PERSON.orgId },
  orgId: PERSON.orgId,
  roleHints: { actorOrganizationId: PERSON.orgId, orgRole: "member", platformRole: "member" },
} as unknown as ReviewActorContext;

/** The waiting screen the person is looking at, with its one field. */
const SCREEN_BINDING = {
  kind: "hitl_screen" as const,
  runId: RUN,
  reviewTaskId: GATE,
  screenRef: GATE,
  form: { fieldName: "idea", values: { idea: { title: "" } } },
};

/** The scheduler form, whose button is the person's — it lends only a fill. */
const SCHEDULE_BINDING = {
  kind: "schedule_form" as const,
  runId: RUN,
  reviewTaskId: GATE,
  screenRef: GATE,
  form: { fieldName: "schedule", values: {} },
};

let spent: Set<string>;
let approveScreen: ReturnType<typeof vi.fn>;

/** THE SAME MESSAGE'S OWN FILL — the thing that DID apply on the refused turns. */
const THIS_MESSAGE_FILLED = [
  { ref: REF, values: { idea: { title: "Why cadence beats bursts for blog reach" } } },
];

function deps(over: Record<string, unknown> = {}) {
  return {
    resolve: vi.fn(async () => SCREEN_BINDING),
    resolveActor: vi.fn(async () => OWN_CREDENTIAL),
    consume: vi.fn(async ({ jti }: { jti: string }) => {
      if (spent.has(jti)) return { outcome: "refused" as const };
      spent.add(jti);
      return { outcome: "consumed" as const, messageText: "and send it" };
    }),
    readFills: vi.fn(async () => THIS_MESSAGE_FILLED),
    readAttachments: vi.fn(async () => []),
    buildPayload: vi.fn((input: { values: Record<string, unknown> }) => ({ payload: input.values })),
    approveScreen,
    ...over,
  } as never;
}

function grantFor(over: Record<string, unknown> = {}) {
  const minted = mintLentActionGrant({
    ...PERSON,
    messageId: "msg_1",
    cardRef: REF,
    control: "submit",
    ...over,
  } as never);
  if (!minted) throw new Error("mint failed");
  return minted.grant;
}

function setFrame(grant: string) {
  frame.store = {
    userId: PERSON.userId,
    orgId: PERSON.orgId,
    delegatedActor: {
      delegation: "chat",
      userId: PERSON.userId,
      orgId: PERSON.orgId,
      platformRole: "member",
    },
    lentActionGrant: grant,
  };
}

const said = (r: { structuredContent: Record<string, unknown> }) => r.structuredContent;

beforeEach(() => {
  spent = new Set();
  approveScreen = vi.fn(async () => undefined);
  frame.store = undefined;
});

describe("the message that fills and asks to be sent is honoured on the first attempt", () => {
  it("presses the control THIS MESSAGE was granted when the call names none", async () => {
    setFrame(grantFor());
    const out = await handleLentAction({ ref: REF }, deps());
    expect(said(out).ok).toBe(true);
    expect(said(out)).toMatchObject({ outcome: { kind: "submitted" } });
    expect(approveScreen).toHaveBeenCalledTimes(1);
  });

  it("is the SAME press as naming the granted control explicitly", async () => {
    setFrame(grantFor());
    const named = await handleLentAction({ ref: REF, control: "submit" }, deps());
    expect(said(named)).toEqual(said(await (async () => {
      spent = new Set();
      approveScreen = vi.fn(async () => undefined);
      setFrame(grantFor());
      return handleLentAction({ ref: REF }, deps());
    })()));
  });

  it("still fires AT MOST ONCE — the second call of one grant is refused", async () => {
    setFrame(grantFor());
    const d = deps();
    expect(said(await handleLentAction({ ref: REF }, d)).ok).toBe(true);
    expect(said(await handleLentAction({ ref: REF }, d))).toEqual({
      ok: false,
      message: LENT_ACTION_NO_AUTHORITY,
    });
    expect(approveScreen).toHaveBeenCalledTimes(1);
  });
});

describe("nothing an unauthorised caller could learn has moved", () => {
  it("a call naming ANOTHER control is refused, with the same sentence", async () => {
    setFrame(grantFor());
    const out = await handleLentAction({ ref: REF, control: "approve" }, deps());
    expect(said(out)).toEqual({ ok: false, message: LENT_ACTION_NO_AUTHORITY });
    expect(approveScreen).not.toHaveBeenCalled();
  });

  it("a FILL grant presses nothing, named or not", async () => {
    for (const call of [{ ref: REF }, { ref: REF, control: "submit" as const }]) {
      spent = new Set();
      approveScreen = vi.fn(async () => undefined);
      setFrame(grantFor({ control: "fill" }));
      const out = await handleLentAction(call, deps({ resolve: vi.fn(async () => SCHEDULE_BINDING) }));
      expect(said(out)).toEqual({ ok: false, message: LENT_ACTION_NO_AUTHORITY });
      expect(approveScreen).not.toHaveBeenCalled();
    }
  });

  it("a press with NOTHING filled in this message is still refused — in TRUE words", async () => {
    // THE BEHAVIOUR IS UNCHANGED and that is the point: an induced bare press
    // still presses nothing. What changed is the SENTENCE. This person's screen
    // resolved, their grant matched and their own button is live in front of
    // them, so "that card is not available to you" was a reason they could
    // disprove by looking at it (convergence round 2, finding 4). It is reached
    // only after identity, the grant, the live card and what the card lends have
    // all been checked, so it tells a caller nothing they could not already see.
    setFrame(grantFor());
    const out = await handleLentAction(
      { ref: REF },
      deps({ readFills: vi.fn(async () => []) }),
    );
    expect(said(out)).toEqual({
      ok: false,
      outcome: { kind: "nothing-placed" },
      message: LENT_ACTION_NOTHING_PLACED_TO_SEND,
    });
    expect(said(out).message).not.toBe(LENT_ACTION_CARD_UNAVAILABLE);
    expect(approveScreen).not.toHaveBeenCalled();
  });

  it("an unknown argument is still refused — the input stays strict", async () => {
    setFrame(grantFor());
    const out = await handleLentAction(
      { ref: REF, text: "the model's own words" },
      deps(),
    );
    expect(said(out)).toEqual({ ok: false, message: LENT_ACTION_NO_AUTHORITY });
    expect(approveScreen).not.toHaveBeenCalled();
  });
});

vi.mock("@cinatra-ai/agents/publish-decision-card-core", async () =>
  import("../../../../packages/agents/src/publish-decision-card"));
vi.mock("../run-window-turn", () => ({ canActorRespondToRun: vi.fn() }));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  readRunWindowMessages: async () => [],
  appendRunWindowMessage: vi.fn(),
}));

it("rechecks the publish note on fill and refuses every press before spending", async () => {
  const { resolveBoundReference, controlsLentBy } = await import("../bound-reference-resolver");
  const { LENT_ACTION_CONTROLS } = await import("../lent-action-grant");
  const { PUBLISH_DECISION_MAX_NOTE_LENGTH: limit } = await import("@cinatra-ai/agents/publish-decision-card-core");
  const ref = `publish-note:${RUN}:open`;
  const card = {
    state: "pending" as const, decisionId: "open", runId: RUN, mayDecide: true, rows: [], agentName: "Publisher",
  };
  const readPublish = vi.fn(async (): Promise<import("@cinatra-ai/agents/publish-decision-card-core").PublishDecisionCardState> => card);
  const resolve = () => resolveBoundReference({
    ref, actorCtx: OWN_CREDENTIAL, ports: { readPublish, decodeHoldRef: async () => null, readScheduleProposal: async () => { throw Error(); } },
  });
  const bound = await resolve();
  // red-first-expect: publish lends only fill
  expect(controlsLentBy(bound), "publish lends only fill").toEqual(["fill"]);
  expect(bound.kind).toBe("publish_note");
  expect(readPublish).toHaveBeenCalledWith(RUN, { actor: OWN_CREDENTIAL.actor, roleHints: OWN_CREDENTIAL.roleHints });
  const { typedControlMenuFor, resolveBoundCard, issueTurnLentActionGrant } = await import("../bound-card-binding");
  expect(typedControlMenuFor(bound, "approve and submit")).toEqual(["fill"]);
  expect(await resolveBoundCard({ actorCtx: OWN_CREDENTIAL, resolve, claim: { candidateRefs: [ref], focusedRef: ref } }))
    .toEqual({ kind: "none" });
  const issued = await issueTurnLentActionGrant({
    ...PERSON, messageId: "msg_1", messageText: "approve and submit",
    claim: { candidateRefs: [], focusedRef: null, publishNoteRef: ref },
    deps: {
      resolveActor: async () => OWN_CREDENTIAL,
      resolveBinding: (input) => resolveBoundCard({ ...input, resolve }),
      record: async () => true,
      sweep: async () => {},
    },
  });
  expect(issued.systemContext).toContain("lifecycle_bound_screen_fill");
  expect(issued.systemContext).not.toContain("lifecycle_bound_card_decide");
  expect(issued.grant).toBeTruthy();
  setFrame(issued.grant!);
  expect(said(await handleLentAction({ ref }, deps({ resolve }))).ok).toBe(false);
  for (const control of LENT_ACTION_CONTROLS) {
    setFrame(grantFor({ cardRef: ref, control }));
    const result = await handleLentAction({ ref, control }, deps({ resolve }));
    expect(said(result).ok).toBe(false);
  }
  expect(spent.size).toBe(0);
  expect(approveScreen).not.toHaveBeenCalled();

  const { recordBoundScreenFill } = await import("../bound-screen-fill");
  const append = vi.fn();
  const fill = (note: string | null) => recordBoundScreenFill({
    ref, actorCtx: OWN_CREDENTIAL, values: { note, approve: true }, messageId: "msg_1",
    deps: { resolve, append, canRespond: async () => true },
  });
  expect((await fill("x".repeat(limit + 1))).kind).toBe("too-large");
  for (const state of [
    { ...card, mayDecide: false }, { ...card, resumeOnly: true as const },
    { ...card, decisionId: "next" }, { ...card, state: "expired" as const },
  ]) {
    readPublish.mockResolvedValueOnce(state);
    expect((await fill("ignored")).kind).toBe("unavailable");
  }
  expect(append).not.toHaveBeenCalled();
  expect((await fill(null)).kind).toBe("filled");
  expect(append).toHaveBeenLastCalledWith(expect.objectContaining({ fill: { ref, values: { note: "" } } }));
  const note = "x".repeat(limit);
  expect((await fill(note)).kind).toBe("filled");
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ fill: { ref, values: { note } } }));
});
