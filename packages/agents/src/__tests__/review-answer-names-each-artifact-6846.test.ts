import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";

import {
  buildReviewApproveEnvelope,
  withReviewedArtifacts,
  type ReviewedArtifact,
} from "@/lib/artifacts/artifact-review-rejection";

/**
 * cinatra#6846 — the answer of a review step states the decision on EACH artifact
 * in `review.artifacts`, beside the fields it always carried.
 *
 * A flow reads the answer with its own steps: a template step puts the answer into
 * one text, and an extract step runs one jq program per output on that text. Both
 * are run here as the runtime runs them, with the jq command line tool. What this
 * does not run: the flow runtime itself.
 */

const target = (artifactId: string, representationRevisionId: string) => ({ artifactId, representationRevisionId });
const answerFor = (t: ReturnType<typeof target>, comment: string | null = null) =>
  JSON.stringify(buildReviewApproveEnvelope({ reviewTaskId: "wayflow-task", comment, targets: [t] }));
const jq = (program: string, text: string): unknown =>
  JSON.parse(execFileSync("jq", ["-c", program], { input: text, encoding: "utf8" }));

const REVIEWED: ReviewedArtifact[] = [
  { ...target("mail-1", "rev-1"), decision: "approved", comment: "Good" },
  { ...target("mail-2", "rev-2"), decision: "not_approved", comment: "Too `long`" },
  { ...target("mail-3", "rev-3b"), decision: "approved", comment: null },
];

describe("review.artifacts beside the answer a flow reads today (#6846)", () => {
  // red-first-expect: withReviewedArtifacts) is not a function
  it("adds one part and changes no field that was there", () => {
    // The whole text, byte for byte: the stored one with the part at the end of `review`.
    const before = answerFor(target("mail-1", "rev-1"), "Zo\u00eb: \"fine\"\n<b> \\ \u2028 \ud83d\ude42 }}");
    expect(before.endsWith("}}")).toBe(true);
    expect(withReviewedArtifacts(before, REVIEWED)).toBe(`${before.slice(0, -2)},"artifacts":${JSON.stringify(REVIEWED)}}}`);
  });

  // red-first-expect: withReviewedArtifacts) is not a function
  it("leaves a text with no typed review block as it is", () => {
    for (const text of ["yes, go on", "{}", "null", '{"review":[]}', '{"review":"x"}']) {
      expect(withReviewedArtifacts(text, REVIEWED)).toBe(text);
    }
  });

  // red-first-expect: withReviewedArtifacts) is not a function
  it("a made-up flow's extract step reads the decision on each artifact and hands on only the approved ones", () => {
    const text = JSON.stringify({ answer: withReviewedArtifacts(answerFor(target("mail-1", "rev-1")), REVIEWED) });
    expect(jq(".answer | fromjson | [.review.artifacts[] | {(.artifactId): .decision}] | add", text)).toEqual({
      "mail-1": "approved", "mail-2": "not_approved", "mail-3": "approved",
    });
    expect(jq(
      '.answer | fromjson | [.review.artifacts[] | select(.decision == "approved") | {artifactId, representationRevisionId}]', text,
    )).toEqual([target("mail-1", "rev-1"), target("mail-3", "rev-3b")]);
  });
});

// A made-up flow written for the answer as it was: it goes on only with one approved
// target that is the artifact it asked about, and reads every field the answer had.
const STRICT = {
  verdict: `.answer | fromjson | if .approved == true and .review.decision == "approved" and .review.envelopeVersion == 1
    and (.review.targets | type == "array" and length == 1) and .review.targets[0].artifactId == "post" then "go" else "stop" end`,
  revision: ".answer | fromjson | .review.targets[0].representationRevisionId",
  comment: ".answer | fromjson | .review.comment",
  task: ".answer | fromjson | .review.reviewTaskId",
};
const strictly = (answer: string) =>
  Object.fromEntries(Object.entries(STRICT).map(([k, program]) => [k, jq(program, JSON.stringify({ answer }))]));

describe("a flow written for the answer as it was reads the same with the added part (#6846)", () => {
  const post = target("post", "rev-post");
  const waived = JSON.parse(answerFor(post)) as { review: { decision: string } };
  waived.review.decision = "waived";
  // red-first-expect: withReviewedArtifacts) is not a function
  it.each([
    ["the approved artifact", answerFor(post, "Too `long`"), "go"],
    ["another artifact", answerFor(target("picture", "rev-p")), "stop"],
    ["a waived step", JSON.stringify(waived), "stop"],
    ["two targets", JSON.stringify(buildReviewApproveEnvelope({ reviewTaskId: "wayflow-task", comment: null, targets: [post, target("picture", "rev-p")] })), "stop"],
  ])("%s", (_name, before, verdict) => {
    const today = strictly(before);
    expect(today.verdict).toBe(verdict);
    expect(strictly(withReviewedArtifacts(before, REVIEWED))).toEqual(today);
  });

  // red-first-pin: an artifact stated as waived beside the approved one changes nothing it reads
  it("an artifact stated as waived beside the approved one changes nothing it reads", () => {
    const before = answerFor(post, "Good");
    const artifacts: ReviewedArtifact[] = [
      { ...target("picture", "rev-p"), decision: "waived", comment: null }, { ...post, decision: "approved", comment: "Good" },
    ];
    expect(strictly(before).verdict).toBe("go");
    expect(strictly(withReviewedArtifacts(before, artifacts))).toEqual(strictly(before));
  });
});
