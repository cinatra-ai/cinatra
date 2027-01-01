/**
 * cinatra#3745 — the application verifies the step identity the flow runtime
 * signs on a run's calls, and the step the runtime records when a run pauses.
 *
 * A step pair is `X-Cinatra-Step-Node: <nodeId>` plus
 * `X-Cinatra-Step-Attestation: s1:<expiry>:<hex>`, the hex being HMAC-SHA256
 * with the runtime's dedicated key over `s1\n<contextId>\n<nodeId>\n<expiry>`.
 * A gate claim is `{ node, attestation: "g1:<hex>" }` over
 * `g1\n<contextId>\n<taskId>\n<nodeId>`. The runtime's own stop for held calls has
 * a claim of the form `h1`, which also signs the execution attempt (cinatra#6469). Each verifier answers the verified
 * node id or null. A source-bound pair (`s2`) also signs the execution attempt
 * the task was sent under and the three digests of the executing source, sent
 * in their own headers; its verifier answers the frozen step, attempt and
 * digests, or null. These cases drive the real functions.
 */
import { afterAll, describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";

vi.mock("server-only", () => ({}));

import * as runToken from "@/lib/agent-run-token";

const KEY = "step-attest-key-under-test";
const OTHER_KEY = "another-key-under-test";
const CTX = "ctx-run-1";
const NODE = "step-node-1";
const TASK = "task-gate-1";
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

type StepVerifyInput = {
  key: string | null | undefined;
  contextId: string | null | undefined;
  node: string | null | undefined;
  attestation: string | null | undefined;
  nowMs?: number;
};
type GateVerifyInput = {
  key: string | null | undefined;
  contextId: string | null | undefined;
  taskId: string | null | undefined;
  claim: unknown;
};

type SourceVerifyInput = {
  key?: string | null;
  contextId?: string | null;
  node?: string | null;
  executionAttemptId?: string | null;
  attestation?: string | null;
  sourceSha256?: string | null;
  executedSourceSha256?: string | null;
  declarationSourceSha256?: string | null;
  nowMs?: number;
};

const api = runToken as unknown as {
  verifyRunStepAttestation: (input: StepVerifyInput) => string | null;
  verifyGateNodeClaim: (input: GateVerifyInput) => string | null;
  verifyHeldCallsStopClaim: (input: { key?: string | null; contextId?: unknown; taskId?: unknown; attemptId?: unknown; claim?: unknown }) => string | null;
  gateNodeClaimForm: (claim: unknown) => "g1" | "h1" | null;
  verifySourceBoundRunStep?: (input: SourceVerifyInput) => Record<string, string> | null;
  RUN_STEP_NODE_HEADER: string;
  RUN_STEP_ATTESTATION_HEADER: string;
  RUN_RAW_SOURCE_HEADER?: string;
  RUN_EXECUTED_SOURCE_HEADER?: string;
  RUN_DECLARATION_SOURCE_HEADER?: string;
  RUN_EXECUTION_ATTEMPT_HEADER?: string;
  CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY?: string;
  verifyRunStepPublishDecision?: (input: Record<string, unknown>) => string | null;
  RUN_STEP_CALL_HEADER?: string;
  RUN_STEP_CALL_ATTESTATION_HEADER?: string;
  verifyRunStepCall?: (input: Record<string, unknown>) => string | null;
  RUN_PUBLISH_DECISION_HEADER?: string;
  RUN_PUBLISH_DECISION_ATTESTATION_HEADER?: string;
  CINATRA_PUBLISH_DECISION_MESSAGE_KEY?: string;
};

function hmacHex(key: string, material: string): string {
  return createHmac("sha256", key).update(material).digest("hex");
}

function stepPair(opts: {
  key?: string;
  ctx?: string;
  node?: string;
  expiry?: number;
}): { node: string; attestation: string } {
  const key = opts.key ?? KEY;
  const ctx = opts.ctx ?? CTX;
  const node = opts.node ?? NODE;
  const expiry = opts.expiry ?? NOW_S + 300;
  return {
    node,
    attestation: `s1:${expiry}:${hmacHex(key, `s1\n${ctx}\n${node}\n${expiry}`)}`,
  };
}

function gateClaim(opts: { key?: string; ctx?: string; task?: string; node?: string }) {
  const key = opts.key ?? KEY;
  const ctx = opts.ctx ?? CTX;
  const task = opts.task ?? TASK;
  const node = opts.node ?? NODE;
  return { node, attestation: `g1:${hmacHex(key, `g1\n${ctx}\n${task}\n${node}`)}` };
}

describe("step identity verification", () => {
  // (a1)
  it("a pair signed with the key over the given context answers the node id", () => {
    expect(api.RUN_STEP_NODE_HEADER).toBe("x-cinatra-step-node");
    expect(api.RUN_STEP_ATTESTATION_HEADER).toBe("x-cinatra-step-attestation");
    const pair = stepPair({});
    expect(
      api.verifyRunStepAttestation({ key: KEY, contextId: CTX, ...pair, nowMs: NOW_MS }),
    ).toBe(NODE);
  });

  // (a2)
  it("a changed node, context, expiry or signature, or another key, answers null", () => {
    const pair = stepPair({});
    const [, expiry, sig] = pair.attestation.split(":");
    const cases: StepVerifyInput[] = [
      { key: KEY, contextId: CTX, node: "step-node-2", attestation: pair.attestation },
      { key: KEY, contextId: "ctx-run-2", node: NODE, attestation: pair.attestation },
      { key: KEY, contextId: CTX, node: NODE, attestation: `s1:${Number(expiry) + 1}:${sig}` },
      {
        key: KEY,
        contextId: CTX,
        node: NODE,
        attestation: `s1:${expiry}:${sig!.slice(0, -1)}${sig!.endsWith("0") ? "1" : "0"}`,
      },
      { key: KEY, contextId: CTX, ...stepPair({ key: OTHER_KEY }) },
      { key: OTHER_KEY, contextId: CTX, node: NODE, attestation: pair.attestation },
    ];
    for (const input of cases) {
      expect(api.verifyRunStepAttestation({ ...input, nowMs: NOW_MS })).toBeNull();
    }
  });

  // (a3)
  it("an expiry past the window or too far ahead answers null", () => {
    const past = stepPair({ expiry: NOW_S - 61 });
    const ahead = stepPair({ expiry: NOW_S + 601 });
    const edgePast = stepPair({ expiry: NOW_S - 59 });
    const edgeAhead = stepPair({ expiry: NOW_S + 599 });
    expect(api.verifyRunStepAttestation({ key: KEY, contextId: CTX, ...past, nowMs: NOW_MS })).toBeNull();
    expect(api.verifyRunStepAttestation({ key: KEY, contextId: CTX, ...ahead, nowMs: NOW_MS })).toBeNull();
    expect(api.verifyRunStepAttestation({ key: KEY, contextId: CTX, ...edgePast, nowMs: NOW_MS })).toBe(NODE);
    expect(api.verifyRunStepAttestation({ key: KEY, contextId: CTX, ...edgeAhead, nowMs: NOW_MS })).toBe(NODE);
  });

  // (a4)
  it("a context-resolution pair presented as a step pair answers null", () => {
    const expiry = NOW_S + 300;
    const v2 = `v2:${expiry}:${hmacHex(KEY, `v2\n${CTX}\n${NODE}\n${expiry}`)}`;
    expect(
      api.verifyRunStepAttestation({ key: KEY, contextId: CTX, node: NODE, attestation: v2, nowMs: NOW_MS }),
    ).toBeNull();
    // the same v2 material under the step prefix does not verify either
    const relabelled = `s1:${expiry}:${hmacHex(KEY, `v2\n${CTX}\n${NODE}\n${expiry}`)}`;
    expect(
      api.verifyRunStepAttestation({ key: KEY, contextId: CTX, node: NODE, attestation: relabelled, nowMs: NOW_MS }),
    ).toBeNull();
    // a gate claim's attestation is not a step pair
    expect(
      api.verifyRunStepAttestation({
        key: KEY,
        contextId: CTX,
        node: NODE,
        attestation: gateClaim({}).attestation,
        nowMs: NOW_MS,
      }),
    ).toBeNull();
  });

  // (a5)
  it("no key, no context id or a missing half of the pair answers null", () => {
    const pair = stepPair({});
    const cases: StepVerifyInput[] = [
      { key: undefined, contextId: CTX, ...pair },
      { key: "", contextId: CTX, ...pair },
      { key: KEY, contextId: null, ...pair },
      { key: KEY, contextId: "", ...pair },
      { key: KEY, contextId: CTX, node: null, attestation: pair.attestation },
      { key: KEY, contextId: CTX, node: "", attestation: pair.attestation },
      { key: KEY, contextId: CTX, node: NODE, attestation: null },
      { key: KEY, contextId: CTX, node: NODE, attestation: "" },
      { key: KEY, contextId: CTX, node: NODE, attestation: "s1:notanumber:abcd" },
    ];
    for (const input of cases) {
      expect(api.verifyRunStepAttestation({ ...input, nowMs: NOW_MS })).toBeNull();
    }
  });
});

describe("recorded pause step verification", () => {
  // (a6)
  it("a gate claim answers its node for its own context and task, and null otherwise", () => {
    const claim = gateClaim({});
    expect(api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: TASK, claim })).toBe(NODE);
    expect(api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: "task-gate-2", claim })).toBeNull();
    expect(api.verifyGateNodeClaim({ key: KEY, contextId: "ctx-run-2", taskId: TASK, claim })).toBeNull();
    expect(api.verifyGateNodeClaim({ key: OTHER_KEY, contextId: CTX, taskId: TASK, claim })).toBeNull();
    expect(
      api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: TASK, claim: { ...claim, node: "step-node-2" } }),
    ).toBeNull();
    for (const malformed of [
      null,
      undefined,
      "g1:00",
      42,
      [],
      {},
      { node: NODE },
      { attestation: claim.attestation },
      { node: 7, attestation: claim.attestation },
      { node: NODE, attestation: 7 },
      { node: NODE, attestation: claim.attestation.replace("g1:", "s1:") },
      { node: NODE, attestation: "g1:not-hex" },
    ]) {
      expect(
        api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: TASK, claim: malformed }),
      ).toBeNull();
    }
    expect(api.verifyGateNodeClaim({ key: undefined, contextId: CTX, taskId: TASK, claim })).toBeNull();
    expect(api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: "", claim })).toBeNull();
  });
});

// The format of the runtime's own stop, on fixed bytes: the hex of each line comes from
//   printf 'h1\nctx-run-1\ntask-gate-1\nstep-node-1\nattempt-1' | openssl dgst -sha256 -hmac 'step-attest-key-under-test'
// so a change of the material, the key or the digest shows here and not only in both halves of a round trip.
describe("the stop for held calls (h1, cinatra#6469)", () => {
  const ATTEMPT = "attempt-1";
  const H1 = "8ba7752119ce4c9b43a7e979b9287d4866178d9bcad498a5411d9d3d7eea2ebd";
  const G1 = "612b404120dc0dd07283db2703d0db46b655f564598b91fc5bc8b733e966b0d4";
  const verify = (attestation: unknown, over: { node?: unknown; key?: string | null; contextId?: unknown; taskId?: unknown; attemptId?: unknown } = {}) => {
    const { node = NODE, ...input } = over;
    return api.verifyHeldCallsStopClaim({ key: KEY, contextId: CTX, taskId: TASK, attemptId: ATTEMPT, claim: { node, attestation }, ...input });
  };
  const asPause = (attestation: string) => api.verifyGateNodeClaim({ key: KEY, contextId: CTX, taskId: TASK, claim: { node: NODE, attestation } });

  // red-first-expect: api.verifyHeldCallsStopClaim is not a function
  it("a claim of the form h1 answers its node for exactly its own bytes", () => {
    expect(verify(`h1:${H1}`)).toBe(NODE);
    // A name outside ASCII is signed as UTF-8.
    expect(verify("h1:1cf1cd754fa65a06f64acd950be7623ef9d092d81ffb07f2f4de3c60c2c8c9a1", { node: "sch\u00f6ner Schritt" })).toBe("sch\u00f6ner Schritt");
    for (const over of [{ key: OTHER_KEY }, { contextId: "ctx-run-2" }, { taskId: "task-gate-2" }, { node: "step-node-2" }, { attemptId: "attempt-2" }]) {
      expect(verify(`h1:${H1}`, over)).toBeNull();
    }
    // A pair of surrogates is one character; half of one is written as U+FFFD, so it would pass for a name with that character.
    expect(verify(`h1:${hmacHex(KEY, `h1\n${CTX}\n${TASK}\nstep-\u{1f600}\n${ATTEMPT}`)}`, { node: "step-\u{1f600}" })).toBe("step-\u{1f600}");
    expect(verify(`h1:${hmacHex(KEY, `h1\n${CTX}\n${TASK}\nstep-\ufffd\n${ATTEMPT}`)}`, { node: "step-\ud800" })).toBeNull();
    // The same text without the attempt.
    expect(verify("h1:2ed3fe93f365086fdcb65bd11828145e03fb447bd205cb68a25955ed406d868e")).toBeNull();
  });

  // Each part of the material, with a value that no part may have. The claim is signed for the text the value turns into.
  // red-first-expect: api.verifyHeldCallsStopClaim is not a function
  it.each((["contextId", "taskId", "node", "attemptId"] as const).flatMap((part) =>
    [undefined, null, "", false, 0, 42, {}, [], ["a"], "a\nb", "a\rb", "\na", "a\n", "a\ud800", "\udc00a"].map((value) => [part, value] as const)))("a claim whose %s is %j is no stop, also when it is signed for that text", (part, value) => {
    const parts = { contextId: CTX, taskId: TASK, node: NODE, attemptId: ATTEMPT, [part]: value };
    const attestation = `h1:${hmacHex(KEY, `h1\n${parts.contextId}\n${parts.taskId}\n${parts.node}\n${parts.attemptId}`)}`;
    const { node, ...input } = parts;
    expect(api.verifyHeldCallsStopClaim({ key: KEY, ...input, claim: { node, attestation } })).toBeNull();
  });

  // red-first-expect: api.verifyHeldCallsStopClaim is not a function
  it.each([undefined, null, "", " ", "   ", "\t\n"])("with the key %j nothing is a stop, also when it is signed with that key", (key) => {
    expect(verify(`h1:${hmacHex(key ?? "", `h1\n${CTX}\n${TASK}\n${NODE}\n${ATTEMPT}`)}`, { key })).toBeNull();
  });

  // red-first-expect: api.verifyHeldCallsStopClaim is not a function
  it("a signature of the form g1 is never a stop for held calls", () => {
    expect(asPause(`g1:${G1}`)).toBe(NODE);
    expect(verify(`g1:${G1}`)).toBeNull();
    expect(verify(`h1:${G1}`)).toBeNull();
    expect(verify(`g1:${H1}`)).toBeNull();
  });

  // red-first-pin: a stop for held calls is never a pause at a step
  it("a stop for held calls is never a pause at a step", () => {
    for (const attestation of [`h1:${H1}`, `g1:${H1}`, `h1:${G1}`]) expect(asPause(attestation)).toBeNull();
  });

  // red-first-expect: api.verifyHeldCallsStopClaim is not a function
  it("a stop whose signature is cut, empty or too long is not verified", () => {
    for (const attestation of [`h1:${H1.slice(0, -1)}`, `h1:${H1.slice(0, 8)}`, "h1:", "h1", "", `h1:${H1}0`, `h1:${H1}${H1}`, `h1:${H1}${"0".repeat(100_000)}`, `h1:${H1}\n`, ` h1:${H1}`, `h1:h1:${H1}`]) {
      expect(verify(attestation)).toBeNull();
    }
  });

  // red-first-expect: api.gateNodeClaimForm is not a function
  it.each<[shape: string, attestation: unknown, form: "g1" | "h1" | null]>([
    ["a text", `h1:${H1}`, "h1"], ["a text", `g1:${G1}`, "g1"],
    ["a text with a form and nothing else", "h1:", "h1"], ["a text with a form and nothing else", "h1", "h1"], ["a text with a form and nothing else", "g1", "g1"],
    ["a text with a form and a wrong signature", "h1:wrong", "h1"], ["a text with a form and more behind it", "h10:", "h1"], ["a text with a form and more behind it", "h1x", "h1"], ["a text with a form and more behind it", "g12", "g1"], ["a text in capitals", `H1:${H1}`, "h1"], ["a text with a blank in front", ` h1:${H1}`, "h1"],
    ["a text of no form", "made-up h1:", null], ["a text of no form", `s1:1:${H1}`, null], ["a text of no form", "h", null], ["an empty text", "", null], ["a blank", " ", null],
    ["a list that begins with a text", [`h1:${H1}`], "h1"], ["a list that begins with a text", ["g1:", `h1:${H1}`], "g1"], ["a list that begins with a text", [`h1:${H1}`, "g1:"], "h1"],
    ["a list that begins with a text of no form", ["", `h1:${H1}`], null],
    ["a list in a list", [["h1"]], null], ["a list in a list", [[`h1:${H1}`]], null], ["a list in a list", [[["g1:"]]], null], ["an empty list in a list", [[], `h1:${H1}`], null],
    ["a list that begins with no text", [null, `h1:${H1}`], null], ["a list that begins with no text", [{ attestation: `h1:${H1}` }], null], ["a list that begins with no text", [0, "h1:"], null],
    ["an empty list", [], null], ["an object", {}, null], ["an object that turns into a text", { toString: () => `h1:${H1}` }, null],
    ["a number", 42, null], ["zero", 0, null], ["true", true, null], ["false", false, null], ["null", null, null], ["missing", undefined, null],
  ])("the form is read from the attestation alone, whatever the other fields are: %s (%j) says %j", (_shape, attestation, form) => {
    for (const rest of [{ node: NODE }, {}, { node: "" }, { node: 42 }, { node: form === "h1" ? "g1:" : "h1:" }]) expect(api.gateNodeClaimForm({ ...rest, attestation })).toBe(form);
  });

  // red-first-expect: api.gateNodeClaimForm is not a function
  it("what is no claim says no form", () => {
    for (const claim of [null, undefined, `h1:${H1}`, 42, true, [], [{ attestation: `h1:${H1}` }], {}]) expect(api.gateNodeClaimForm(claim)).toBeNull();
  });
});

describe("source-bound step verification (s2)", () => {
  const RAW = "a".repeat(64);
  const EXECUTED = "b".repeat(64);
  const DECLARATION = "c".repeat(64);
  const ATTEMPT = "attempt-a";
  function signed(opts: { key?: string; expiry?: number; attempt?: string } = {}): string {
    const expiry = opts.expiry ?? NOW_S + 300;
    const attempt = opts.attempt ?? ATTEMPT;
    return `s2:${expiry}:${hmacHex(opts.key ?? KEY, `s2\n${CTX}\n${NODE}\n${attempt}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}`;
  }
  const input = (): SourceVerifyInput => ({
    key: KEY, contextId: CTX, node: NODE, executionAttemptId: ATTEMPT, attestation: signed(),
    sourceSha256: RAW, executedSourceSha256: EXECUTED, declarationSourceSha256: DECLARATION, nowMs: NOW_MS,
  });
  function verify(value: SourceVerifyInput) {
    expect(typeof api.verifySourceBoundRunStep).toBe("function");
    return api.verifySourceBoundRunStep!(value);
  }

  // (s1)
  it("names its three source headers, its attempt header and the attempt's message key", () => {
    expect([api.RUN_RAW_SOURCE_HEADER, api.RUN_EXECUTED_SOURCE_HEADER, api.RUN_DECLARATION_SOURCE_HEADER])
      .toEqual(["x-cinatra-raw-source", "x-cinatra-executed-source", "x-cinatra-declaration-source"]);
    expect(api.RUN_EXECUTION_ATTEMPT_HEADER).toBe("x-cinatra-execution-attempt");
    // A cross-language ABI with docker/wayflow/agent_loader.py (no shared import).
    expect(api.CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY).toBe("__cinatra_execution_attempt__");
  });

  // (s2)
  it("a pair signed over the step, the attempt and all three digests answers them, frozen", () => {
    const proof = verify(input());
    expect(proof).toEqual({ stepId: NODE, contextId: CTX, executionAttemptId: ATTEMPT, sourceSha256: RAW,
      executedSourceSha256: EXECUTED, declarationSourceSha256: DECLARATION });
    expect(Object.isFrozen(proof)).toBe(true);
  });

  // (s3)
  it("refuses a change of any signed value, another key, an s1 pair, a line break or a malformed digest", () => {
    for (const change of [
      { sourceSha256: "f".repeat(64) },
      { executedSourceSha256: "f".repeat(64) },
      { declarationSourceSha256: "f".repeat(64) },
      { contextId: "ctx-run-2" },
      { node: "step-node-2" },
      { executionAttemptId: "attempt-b" },
      { attestation: signed({ attempt: "attempt-b" }) },
      { executionAttemptId: null },
      { executionAttemptId: "" },
      { executionAttemptId: "attempt\nother" },
      { executionAttemptId: "attempt\rother" },
      { executionAttemptId: "a".repeat(513) },
      { key: OTHER_KEY },
      { attestation: stepPair({}).attestation },
      { attestation: signed().replace(/:[a-f0-9]{64}$/, ":" + "A".repeat(64)) },
      { attestation: signed() + "0" },
      { node: "step\nother" },
      { contextId: "ctx\rother" },
      { sourceSha256: null },
      { executedSourceSha256: "B".repeat(64) },
      { declarationSourceSha256: "c".repeat(63) },
      { key: null },
      { attestation: null },
    ] satisfies SourceVerifyInput[]) {
      expect(verify({ ...input(), ...change }), JSON.stringify(change)).toBeNull();
    }
  });

  // (s4)
  it("refuses an expiry more than 60 seconds past or more than 600 seconds ahead", () => {
    expect(verify({ ...input(), attestation: signed({ expiry: NOW_S - 60 }) })).not.toBeNull();
    expect(verify({ ...input(), attestation: signed({ expiry: NOW_S - 61 }) })).toBeNull();
    expect(verify({ ...input(), attestation: signed({ expiry: NOW_S + 600 }) })).not.toBeNull();
    expect(verify({ ...input(), attestation: signed({ expiry: NOW_S + 601 }) })).toBeNull();
  });

  // (s5)
  it("an s2 pair is no s1 pair: the step-only verifier refuses it", () => {
    expect(api.verifyRunStepAttestation({ key: KEY, contextId: CTX, node: NODE, attestation: signed(), nowMs: NOW_MS }))
      .toBeNull();
  });

  // (s6)
  it("refuses a line break in the context id or the step id even when the signature covers the joined values", () => {
    const expiry = NOW_S + 300;
    const over = (contextId: string, node: string) =>
      `s2:${expiry}:${hmacHex(KEY, `s2\n${contextId}\n${node}\n${ATTEMPT}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}`;
    // Control: the same signing answers a pair without a line break, so a null below comes from the line-break refusal.
    expect(verify({ ...input(), contextId: "ctx-a", node: "step-b", attestation: over("ctx-a", "step-b") }))
      .not.toBeNull();
    // "ctx\nother" + "step" and "ctx" + "other\nstep" join to the same signed text; each split is refused.
    const joined = over("ctx\nother", "step");
    expect(over("ctx", "other\nstep")).toBe(joined);
    expect(verify({ ...input(), contextId: "ctx\nother", node: "step", attestation: joined })).toBeNull();
    expect(verify({ ...input(), contextId: "ctx", node: "other\nstep", attestation: joined })).toBeNull();
  });

  // (s7)
  it("binds the pair to the attempt it was signed under: one signed without an attempt, or under another, is refused", () => {
    const expiry = NOW_S + 300;
    // The material without the attempt: a pair a task of any attempt of the run could present.
    const noAttempt = `s2:${expiry}:${hmacHex(KEY, `s2\n${CTX}\n${NODE}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}`;
    expect(verify({ ...input(), attestation: noAttempt })).toBeNull();
    expect(verify({ ...input(), executionAttemptId: undefined, attestation: noAttempt })).toBeNull();
    // Attempt A's pair presented with attempt B's id, and the reverse.
    expect(verify({ ...input(), executionAttemptId: "attempt-b", attestation: signed() })).toBeNull();
    expect(verify({ ...input(), attestation: signed({ attempt: "attempt-b" }) })).toBeNull();
    expect(verify({ ...input(), executionAttemptId: "attempt-b", attestation: signed({ attempt: "attempt-b" }) }))
      .toMatchObject({ executionAttemptId: "attempt-b" });
  });

  // (s8)
  it("accepts a signed context id, step id or attempt of 512 characters and refuses one of 513, as the run-source proof does", () => {
    const expiry = NOW_S + 300;
    const at = (field: "contextId" | "node" | "executionAttemptId", length: number): SourceVerifyInput => {
      const v = { contextId: CTX, node: NODE, executionAttemptId: ATTEMPT, [field]: "x".repeat(length) };
      return { ...input(), ...v,
        attestation: `s2:${expiry}:${hmacHex(KEY, `s2\n${v.contextId}\n${v.node}\n${v.executionAttemptId}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}` };
    };
    for (const field of ["contextId", "node", "executionAttemptId"] as const) {
      expect(verify(at(field, 512)), `${field} 512`).not.toBeNull();
      // Correctly signed, so the null comes from the length refusal alone.
      expect(verify(at(field, 513)), `${field} 513`).toBeNull();
    }
  });
});

describe("the publish decision a step's call was made under (s3)", () => {
  const RAW = "a".repeat(64);
  const EXECUTED = "b".repeat(64);
  const DECLARATION = "c".repeat(64);
  const ATTEMPT = "attempt-a";
  const DECISION = "decision-2";
  // The proof as the s2 verifier answered it for the same call.
  const proof = { stepId: NODE, contextId: CTX, executionAttemptId: ATTEMPT, sourceSha256: RAW,
    executedSourceSha256: EXECUTED, declarationSourceSha256: DECLARATION };
  // The call's own s2 value, as the runtime signs it beside the s3 pair.
  function stepSigned(expiry = NOW_S + 300): string {
    return `s2:${expiry}:${hmacHex(KEY, `s2\n${CTX}\n${NODE}\n${ATTEMPT}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}`;
  }
  function signed(opts: { key?: string; expiry?: number; decision?: string; node?: string; step?: string } = {}): string {
    const expiry = opts.expiry ?? NOW_S + 300;
    const stepSig = (opts.step ?? stepSigned(expiry)).split(":")[2];
    return `s3:${expiry}:${hmacHex(opts.key ?? KEY,
      `s3\n${CTX}\n${opts.node ?? NODE}\n${ATTEMPT}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${opts.decision ?? DECISION}\n${stepSig}\n${expiry}`)}`;
  }
  const input = (over: Record<string, unknown> = {}) => ({ key: KEY, proof, publishDecisionId: DECISION,
    attestation: signed(), stepAttestation: stepSigned(), nowMs: NOW_MS, ...over });
  function verify(value: Record<string, unknown>) {
    expect(typeof api.verifyRunStepPublishDecision).toBe("function");
    return api.verifyRunStepPublishDecision!(value);
  }

  it("names its two headers and the resume message's key", () => {
    expect([api.RUN_PUBLISH_DECISION_HEADER, api.RUN_PUBLISH_DECISION_ATTESTATION_HEADER])
      .toEqual(["x-cinatra-publish-decision", "x-cinatra-publish-decision-attestation"]);
    // A cross-language ABI with docker/wayflow/agent_loader.py (no shared import).
    expect(api.CINATRA_PUBLISH_DECISION_MESSAGE_KEY).toBe("__cinatra_publish_decision__");
  });

  it("answers the decision id signed over the same step, attempt and source as the call's proof", () => {
    expect(verify(input())).toBe(DECISION);
  });

  it("answers null for another decision, step, key or expiry window, a missing value or an s2 value", () => {
    expect(verify(input({ publishDecisionId: "decision-1" }))).toBeNull();
    expect(verify(input({ attestation: signed({ decision: "decision-1" }) }))).toBeNull();
    expect(verify(input({ attestation: signed({ node: "other-step" }) }))).toBeNull();
    expect(verify(input({ attestation: signed({ key: OTHER_KEY }) }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S - 61 }), stepAttestation: stepSigned(NOW_S - 61) }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S + 601 }), stepAttestation: stepSigned(NOW_S + 601) }))).toBeNull();
    expect(verify(input({ key: "" }))).toBeNull();
    expect(verify(input({ publishDecisionId: null }))).toBeNull();
    expect(verify(input({ attestation: null }))).toBeNull();
    expect(verify(input({ attestation: signed().replace(/^s3/, "s2") }))).toBeNull();
    expect(verify(input({ proof: { ...proof, extra: "x" } }))).toBeNull();
  });

  it("is valid only beside the s2 value it was signed with", () => {
    // Another s2 value of the same step, attempt and source, a second later (for example a later visit's call).
    const later = stepSigned(NOW_S + 301);
    expect(verify(input({ stepAttestation: later }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S + 301 }), stepAttestation: later }))).toBe(DECISION);
    // The same expiry but another s2 signature.
    expect(verify(input({ stepAttestation: `s2:${NOW_S + 300}:${"e".repeat(64)}` }))).toBeNull();
    expect(verify(input({ attestation: signed({ step: `s2:${NOW_S + 300}:${"e".repeat(64)}` }) }))).toBeNull();
    expect(verify(input({ stepAttestation: null }))).toBeNull();
    expect(verify(input({ stepAttestation: signed() }))).toBeNull();
  });

  it("refuses a decision id with a line break or longer than 512 characters", () => {
    const at = (decision: string) => input({ publishDecisionId: decision, attestation: signed({ decision }) });
    expect(verify(at("d\nx"))).toBeNull();
    expect(verify(at("d".repeat(513)))).toBeNull();
    expect(verify(at("d".repeat(512)))).toBe("d".repeat(512));
  });
});

describe("the id of one visit of a model step (s4)", () => {
  const RAW = "a".repeat(64);
  const EXECUTED = "b".repeat(64);
  const DECLARATION = "c".repeat(64);
  const ATTEMPT = "attempt-a";
  const CALL = "3f0f7c1e-2f43-4b0a-9c55-0d9a4a5b6c7d";
  const proof = { stepId: NODE, contextId: CTX, executionAttemptId: ATTEMPT, sourceSha256: RAW,
    executedSourceSha256: EXECUTED, declarationSourceSha256: DECLARATION };
  const stepSigned = (expiry = NOW_S + 300) =>
    `s2:${expiry}:${hmacHex(KEY, `s2\n${CTX}\n${NODE}\n${ATTEMPT}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${expiry}`)}`;
  function signed(opts: { key?: string; expiry?: number; call?: string; node?: string; step?: string; prefix?: string } = {}): string {
    const expiry = opts.expiry ?? NOW_S + 300;
    const stepSig = (opts.step ?? stepSigned(expiry)).split(":")[2];
    const prefix = opts.prefix ?? "s4";
    return `s4:${expiry}:${hmacHex(opts.key ?? KEY,
      `${prefix}\n${CTX}\n${opts.node ?? NODE}\n${ATTEMPT}\n${RAW}\n${EXECUTED}\n${DECLARATION}\n${opts.call ?? CALL}\n${stepSig}\n${expiry}`)}`;
  }
  const input = (over: Record<string, unknown> = {}) => ({ key: KEY, proof, stepCallId: CALL,
    attestation: signed(), stepAttestation: stepSigned(), nowMs: NOW_MS, ...over });
  function verify(value: Record<string, unknown>) {
    expect(typeof api.verifyRunStepCall).toBe("function");
    return api.verifyRunStepCall!(value);
  }

  it("names its two headers", () => {
    expect([api.RUN_STEP_CALL_HEADER, api.RUN_STEP_CALL_ATTESTATION_HEADER])
      .toEqual(["x-cinatra-step-call", "x-cinatra-step-call-attestation"]);
  });

  it("answers the id signed over the same step, attempt and source as the call's proof", () => {
    expect(verify(input())).toBe(CALL);
  });

  it("answers null for a forged, expired or missing value", () => {
    expect(verify(input({ stepCallId: "00000000-0000-4000-8000-000000000000" }))).toBeNull();
    expect(verify(input({ attestation: signed({ node: "other-step" }) }))).toBeNull();
    expect(verify(input({ attestation: signed({ key: OTHER_KEY }) }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S - 61 }), stepAttestation: stepSigned(NOW_S - 61) }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S + 601 }), stepAttestation: stepSigned(NOW_S + 601) }))).toBeNull();
    for (const missing of [{ key: "" }, { key: " " }, { proof: null }, { stepCallId: null }, { stepCallId: "" },
      { attestation: null }, { stepAttestation: null }]) expect(verify(input(missing)), JSON.stringify(missing)).toBeNull();
    expect(verify(input({ proof: { ...proof, extra: "x" } }))).toBeNull();
  });

  it("a publish decision's signature is no step call's, and the other way round", () => {
    expect(verify(input({ attestation: signed({ prefix: "s3" }) }))).toBeNull();
    expect(verify(input({ attestation: signed().replace(/^s4/, "s3") }))).toBeNull();
    expect(api.verifyRunStepPublishDecision!({ key: KEY, proof, publishDecisionId: CALL,
      attestation: signed().replace(/^s4/, "s3"), stepAttestation: stepSigned(), nowMs: NOW_MS })).toBeNull();
  });

  it("is valid only beside the s2 value it was signed with", () => {
    const later = stepSigned(NOW_S + 301);
    expect(verify(input({ stepAttestation: later }))).toBeNull();
    expect(verify(input({ attestation: signed({ expiry: NOW_S + 301 }), stepAttestation: later }))).toBe(CALL);
    expect(verify(input({ stepAttestation: `s2:${NOW_S + 300}:${"e".repeat(64)}` }))).toBeNull();
  });

  it("refuses an id with a line break or longer than 512 characters", () => {
    const at = (call: string) => input({ stepCallId: call, attestation: signed({ call }) });
    expect(verify(at("c\nx"))).toBeNull();
    expect(verify(at("c".repeat(513)))).toBeNull();
    expect(verify(at("c".repeat(512)))).toBe("c".repeat(512));
  });
});

// Leave the module registry as this file found it.
afterAll(() => {
  vi.doUnmock("server-only");
  vi.resetModules();
});
