// THE LIST FORM OF `artifact_materialize` (cinatra#5276).
//
// A list-form call is the existing single filing (`materializeToolArtifact`)
// repeated once per member, in member order. Each member is filed under its own
// ledger output id, `${nodeId}[${index}]`, so a repeat of the step finds the
// members already filed in the ledger and files only the rest.
//
// There is no check ahead of the writes: each member takes the single filing's
// own authorization and creation checks when it is filed. The first member that
// is refused or fails stops the call, which returns a refusal naming that member
// and NO review targets, so a review never opens on a partial list. Members
// filed before it stay as unreviewed drafts.
//
// MEMBER ECHO (cinatra#5278): a member may carry `echo`, the scalar fields the
// shaper took from that member (checked there, for every member, before the
// first write). Its entry in `artifacts` carries them next to the ids of the
// artifact filed for it, so the pairing holds by construction. The echo is
// output only: it is not filed, and it changes no ledger id or de-duplication.

import {
  MAX_MATERIALIZE_LIST_MEMBERS,
  materializeListMemberOutputId,
} from "@cinatra-ai/agents/artifact-binding";

import { materializeToolArtifact } from "./run-artifact-materializer";

type SingleFilingInput = Parameters<typeof materializeToolArtifact>[0];

export type ToolArtifactListMember = {
  memberKey?: string;
  content: string;
  title: string;
  /** cinatra#5278: the member's echoed fields, already checked by the shaper. */
  echo?: Readonly<Record<string, string | number | boolean | null>>;
};

/** One filed member: its ids, plus its echoed fields when the call names any. */
export type ToolArtifactListEntry = {
  artifactId: string;
  representationRevisionId: string;
  deduped: boolean;
  [echoedField: string]: string | number | boolean | null;
};

export type ToolArtifactListMaterialization =
  | {
      ok: true;
      /** One filed (artifact, revision) per member, in member order. */
      artifacts: ToolArtifactListEntry[];
    }
  | {
      ok: false;
      /** `member_refused`: a member was refused or failed; `empty_list` /
       *  `too_many_members`: nothing was filed; `publish_call_in_flight`: the
       *  single filing's temporary refusal, retryable. */
      reason: "member_refused" | "empty_list" | "too_many_members" | "publish_call_in_flight";
      /** The index of the member that stopped the call. */
      memberIndex?: number;
      error: string;
    };

export async function materializeToolArtifactList(
  input: Omit<SingleFilingInput, "title" | "content" | "ledgerOutputId" | "memberKey" | "installedCopyReads"> & {
    members: readonly ToolArtifactListMember[];
  },
): Promise<ToolArtifactListMaterialization> {
  const { members, ...base } = input;
  if (members.length === 0) {
    return { ok: false, reason: "empty_list", error: "the list is empty; nothing was filed" };
  }
  if (members.length > MAX_MATERIALIZE_LIST_MEMBERS) {
    return {
      ok: false,
      reason: "too_many_members",
      error: `the list has ${members.length} members, over the ${MAX_MATERIALIZE_LIST_MEMBERS}-member cap; nothing was filed`,
    };
  }
  const artifacts: ToolArtifactListEntry[] = [];
  // cinatra#5559: the members share ONE verified reading of an uploaded agent's
  // files; its install, version and flow are still checked for each member.
  const installedCopyReads: NonNullable<SingleFilingInput["installedCopyReads"]> = new Map();
  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    const outcome = await materializeToolArtifact({
      ...base,
      title: member.title,
      content: member.content,
      ledgerOutputId: materializeListMemberOutputId(base.nodeId, index),
      ...(member.memberKey !== undefined ? { memberKey: member.memberKey } : {}),
      installedCopyReads,
    });
    if (!outcome.ok) {
      // The ledger refuses another member key under the same identity, so a
      // repeat meets that refusal again and promises nothing about the rest.
      const rest = outcome.error.includes("different member key") ? "." : "; a repeat of the step files only the rest.";
      return {
        ok: false,
        reason: outcome.reason ?? "member_refused",
        memberIndex: index,
        error:
          `member ${index} of the list was not filed: ${outcome.error}. ` +
          (index > 0
            ? `Members 0 to ${index - 1} stay filed as unreviewed drafts${rest}`
            : "Nothing was filed."),
      };
    }
    artifacts.push({
      // The echoed fields first: the ids below always win (the grammar refuses
      // an echoed field named like one of them).
      ...member.echo,
      artifactId: outcome.artifactId,
      representationRevisionId: outcome.representationRevisionId,
      deduped: outcome.deduped,
    });
  }
  return { ok: true, artifacts };
}
