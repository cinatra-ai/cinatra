// agent_run_resume's WayFlow resume message: EXTRACTED from handlers.ts
// (file-size ratchet: keep the primitive hub under its ceiling).
//
// Precedence, kept identical to approveReviewTaskInternal (review-task-actions.ts)
// so UI and MCP paths stay in lockstep:
//   1. userResponse (string, non-empty after trim)  — structured-form path,
//      passed through UNCHANGED to preserve JSON formatting.
//   2. approvalNote (string, non-empty after trim) — legacy bare-approval, trimmed.
//   3. fallback "[Approved by operator]"           — bare click-to-approve.
// userResponse wins over approvalNote when both are present; renderers needing
// the approval note delivered to WayFlow must embed it inside the JSON payload.
//
// What is recorded is read by the same function as there (`readGateAnswer`,
// cinatra#8711): the fields the answer names, else the text as it is.
import type { readGateAnswer } from "../hitl-gate-submit";

/** The tool takes the answer once: as named fields or as a text. */
export const RESUME_ANSWER_TWICE =
  "Give the answer once: either answeredFields or userResponse, not both. Nothing was sent and the run still waits.";

export function resumeMessageFromInput(answer: ReturnType<typeof readGateAnswer>): {
  resumeText: string;
  trimmedNote: string;
  submittedValues: Record<string, unknown> | null;
} {
  const { userResponse, approvalNote } = (answer.values ?? {}) as { userResponse?: unknown; approvalNote?: unknown };
  const trimmedNote = typeof approvalNote === "string" ? approvalNote.trim() : "";
  const given = typeof userResponse === "string" && userResponse.trim().length > 0;
  return {
    resumeText: given ? userResponse : trimmedNote || "[Approved by operator]",
    trimmedNote,
    submittedValues: given ? answer.submittedValues : null,
  };
}
