/**
 * The author agent's draft, filed as a proposal (cinatra#6322).
 *
 * The chat does not draft a new agent itself. It recognises the request,
 * confirms it with the person and starts the agent that holds the
 * `agent-author` role as a run. That run drafts the agent, and its last flow
 * step posts the draft to `agent_creation_request_propose` on the deterministic
 * passthrough, which hands the call here with the run the bridge binding
 * proved. Filing is no write to an outside system, so no publish card stands in
 * front of it (cinatra#6472); an administrator decides on the proposal, and only
 * that approval writes the package to the registry.
 *
 * What this function guarantees:
 *   - Only a run of the package bound to the `agent-author` role files. The
 *     role is read at call time (`requireAgentRole`), never cached at module
 *     load, and core names no extension: the binding is the generated role map.
 *   - The draft passes the strict typed-artifact gate (`extractAuthorDraftFromText`):
 *     prose or a malformed envelope is refused, never reinterpreted.
 *   - It is an agent, and it ships no skill: an agent package carries no
 *     SKILL.md; behaviour guidance lives in a skill package the agent declares
 *     as a dependency.
 *   - What is filed is what the run's author step answered: the passthrough
 *     compares the step's one argument with the answer the model bridge recorded
 *     and refuses any other. For a flow that still declares the step as
 *     publishing it is the text the person released on the card.
 *   - A run files once: the passthrough takes the run's one claim before the
 *     filing, and `checkAuthorRunProposal` refuses a bad draft before that. The
 *     claim is given back only for a refusal that names `nothingSaved`.
 *   - The proposal is filed by the run's owner through the SAME handler the
 *     chat used, so the creation review runs and the row waits at `proposed`.
 *     The administrator's instant grant is withheld (`delegatedRestricted`),
 *     exactly as for a proposal the chat files: an administrator decides on
 *     the approvals screen.
 */

import "server-only";

import { requireAgentRole } from "./agent-roles";
import { extractAuthorDraftFromText, AuthorDraftExtractionError } from "./author-draft";
import { readAgentTemplateById } from "./store";

export type AuthorRunProposalOutcome =
  | {
      ok: true;
      result: { requestId: string | null; status: string | null; packageName: string };
    }
  /** `nothingSaved`: the refusal is known to have saved no proposal. */
  | { ok: false; status: number; code: string; error: string; nothingSaved?: true };

type AuthorRun = {
  readonly id: string;
  readonly templateId: string | null | undefined;
  readonly runBy: string | null | undefined;
};

function refuse(status: number, code: string, error: string): { ok: false; status: number; code: string; error: string } {
  return { ok: false, status, code, error };
}

/**
 * The author's draft as the strict extractor's input text. The flow hands the
 * step's `draft` value: the inner draft object, its JSON text, or the whole
 * `{"draft":{…}}` envelope. Anything else is passed through as text, so the
 * extractor refuses it.
 */
function toEnvelopeText(draft: unknown): string {
  let value: unknown = draft;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return value as string;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return typeof draft === "string" ? draft : JSON.stringify(draft ?? null);
  }
  const keys = Object.keys(value as Record<string, unknown>);
  const envelope = keys.length === 1 && keys[0] === "draft" ? value : { draft: value };
  return JSON.stringify(envelope);
}

type CheckedAuthorDraft = ReturnType<typeof extractAuthorDraftFromText>;

export type AuthorRunProposalCheck =
  | { ok: true; draft: CheckedAuthorDraft }
  | { ok: false; status: number; code: string; error: string };

/**
 * Every refusal of the filing, with no write: the run's owner, the role of the
 * run's package, the typed draft, the agent kind and the empty skill list. The
 * passthrough asks it BEFORE it uses a person's release and the run's one filing,
 * so a draft the host would refuse leaves both unused; `fileAuthorRunProposal`
 * asks it again.
 */
export async function checkAuthorRunProposal(params: {
  run: AuthorRun;
  draft: unknown;
}): Promise<AuthorRunProposalCheck> {
  const { run } = params;
  if (!run.runBy) {
    return refuse(403, "author_run_has_no_owner", "the author run has no owner to file the proposal");
  }

  const authorPackage = requireAgentRole("agent-author");
  const template = run.templateId
    ? await readAgentTemplateById(run.templateId).catch(() => null)
    : null;
  if (!template || template.packageName !== authorPackage) {
    return refuse(
      403,
      "not_the_author_agent",
      "only a run of the agent that holds the agent-author role files a drafted proposal",
    );
  }

  let draft: CheckedAuthorDraft;
  try {
    draft = extractAuthorDraftFromText(toEnvelopeText(params.draft));
  } catch (err) {
    const detail = err instanceof AuthorDraftExtractionError ? `${err.code}: ${err.message}` : "unreadable draft";
    return refuse(422, "draft_not_typed", `the author's draft is not a typed draft (${detail})`);
  }
  if (draft.package.cinatra.kind !== "agent") {
    return refuse(
      422,
      "draft_not_an_agent",
      `the author's draft declares kind "${draft.package.cinatra.kind}"; only an agent is proposed here`,
    );
  }
  if (draft.skills.length > 0) {
    return refuse(
      422,
      "agent_package_ships_a_skill",
      "an agent package ships no skill; put the guidance in a skill package the agent declares as a dependency",
    );
  }
  return { ok: true, draft };
}

export async function fileAuthorRunProposal(params: {
  /** The run the bridge binding proved. */
  run: AuthorRun;
  /** The author step's draft, as the passthrough proved it. */
  draft: unknown;
  /** The primitive actor of the run's owner (built from the run row). */
  actor: Record<string, unknown>;
}): Promise<AuthorRunProposalOutcome> {
  const { actor } = params;
  const checked = await checkAuthorRunProposal({ run: params.run, draft: params.draft });
  if (!checked.ok) return { ...checked, nothingSaved: true };
  const { draft } = checked;

  const packageSlug = draft.package.name.split("/")[1] ?? "";
  const { handleAgentCreationRequestPropose } = await import("./mcp/agent-creation-request-handlers");
  const answer = (await handleAgentCreationRequestPropose({
    primitiveName: "agent_creation_request_propose",
    input: {
      packageSlug,
      packageName: draft.package.name,
      packageVersion: draft.package.version,
      oas: draft.oas,
      packageJson: draft.packageJson,
      skillMd: null,
    },
    // The run's owner files it. Never the administrator's instant grant: a
    // drafted proposal waits at `proposed` like every proposal from the chat.
    actor: { ...(actor as { actorType: string; source: string }), delegatedRestricted: true },
    mode: "agentic",
    // The draft is built and checked now; the registry gets the package only with the administrator's approval.
  }, { publishAtApproval: true })) as {
    error?: unknown;
    structuredContent?: {
      request?: { id?: unknown; status?: unknown } | null;
      buildError?: { error?: unknown; code?: unknown } | null;
    };
  };
  if (answer && typeof answer === "object" && "error" in answer && answer.error) {
    // The handler answers `error` only before it saves (an administrator's instant grant is withheld above).
    return { ...refuse(422, "proposal_refused", String(answer.error)), nothingSaved: true };
  }
  // cinatra#6400 — a proposal that was filed but could not be built and
  // published is a failure of the run, not a success: the handler answers it
  // as `buildError` beside the saved row.
  const buildError = answer?.structuredContent?.buildError;
  if (buildError) {
    const code = typeof buildError.code === "string" && buildError.code ? buildError.code : "proposal_build_failed";
    const text = typeof buildError.error === "string" && buildError.error ? buildError.error : "the proposal could not be built";
    return refuse(422, code, text);
  }
  const request = answer?.structuredContent?.request ?? null;
  return {
    ok: true,
    result: {
      requestId: typeof request?.id === "string" ? request.id : null,
      status: typeof request?.status === "string" ? request.status : null,
      packageName: draft.package.name,
    },
  };
}
