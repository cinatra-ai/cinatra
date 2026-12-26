/** The refusal of a resume after a stop at a step that still waits for a pick, with what a person can do. */
export const CHOICE_STOP_RESUME_REFUSAL =
  "This run was stopped while a step waited for a pick, and resuming it would answer that step with no pick. Start the run again to answer it.";

/** The same for a step that still waits for a decision. */
export const DECISION_STOP_RESUME_REFUSAL =
  "This run was stopped while a step waited for a decision. Start a new run to answer it.";
