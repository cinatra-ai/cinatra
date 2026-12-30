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
// What is recorded is read by the same function as there: the fields the answer
// names, else the text as it is (cinatra#8711).
import { readWayflowSubmittedValues } from "../hitl-gate-submit";

export function resumeMessageFromInput(answer: {
  userResponse?: unknown;
  approvalNote?: unknown;
  answeredFields?: unknown;
}): { resumeText: string; trimmedNote: string; submittedValues: Record<string, unknown> | null } {
  const { userResponse, approvalNote, answeredFields } = answer;
  const trimmedNote = typeof approvalNote === "string" ? approvalNote.trim() : "";
  const given = typeof userResponse === "string" && userResponse.trim().length > 0;
  return {
    resumeText: given ? userResponse : trimmedNote || "[Approved by operator]",
    trimmedNote,
    submittedValues: given ? readWayflowSubmittedValues({ userResponse, answeredFields }) : null,
  };
}
