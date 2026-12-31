/**
 * The kinds of an extension that can be built in the chat and submitted for
 * approval, with their names (cinatra#8895). It is the one list: the filter of
 * the page Submissions, its column Kind and every link to one kind read it, so
 * a kind that is added here appears in all of them. A connector is not built in
 * the chat, so it is not in the list.
 */
export type SubmissionKindEntry = {
  readonly kind: string;
  /** The name of one submission of the kind. */
  readonly label: string;
  /** The name of the kind in a filter or a link. */
  readonly plural: string;
  /**
   * The address under which one submission of the kind has its screen, or null
   * while the kind has none (cinatra#6306). A name is a link only with a screen.
   */
  readonly screenPath: string | null;
};

export const SUBMISSION_KINDS = [
  { kind: "agent", label: "Agent", plural: "Agents", screenPath: "/configuration/agents/approvals" },
  { kind: "skill", label: "Skill", plural: "Skills", screenPath: null },
  { kind: "artifact", label: "Artifact", plural: "Artifacts", screenPath: null },
] as const satisfies readonly SubmissionKindEntry[];

export type SubmissionKind = (typeof SUBMISSION_KINDS)[number]["kind"];

export const SUBMISSIONS_PATH = "/configuration/extensions/submissions";

/** The address of the page Submissions, for one kind or for all. */
export function submissionsHref(kind?: string): string {
  return kind ? `${SUBMISSIONS_PATH}?kind=${encodeURIComponent(kind)}` : SUBMISSIONS_PATH;
}
