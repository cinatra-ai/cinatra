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

import {
  MAX_MATERIALIZE_LIST_MEMBERS,
  materializeListMemberOutputId,
} from "@cinatra-ai/agents/artifact-materialize-list-form";

import { materializeToolArtifact } from "./run-artifact-materializer";

type SingleFilingInput = Parameters<typeof materializeToolArtifact>[0];

export type ToolArtifactListMember = { content: string; title: string };

export type ToolArtifactListMaterialization =
  | {
      ok: true;
      /** One filed (artifact, revision) per member, in member order. */
      artifacts: Array<{ artifactId: string; representationRevisionId: string; deduped: boolean }>;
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
  input: Omit<SingleFilingInput, "title" | "content" | "ledgerOutputId"> & {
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
  const artifacts: Array<{ artifactId: string; representationRevisionId: string; deduped: boolean }> = [];
  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    const outcome = await materializeToolArtifact({
      ...base,
      title: member.title,
      content: member.content,
      ledgerOutputId: materializeListMemberOutputId(base.nodeId, index),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        reason: outcome.reason ?? "member_refused",
        memberIndex: index,
        error:
          `member ${index} of the list was not filed: ${outcome.error}. ` +
          (index > 0
            ? `Members 0 to ${index - 1} stay filed as unreviewed drafts; a repeat of the step files only the rest.`
            : "Nothing was filed."),
      };
    }
    artifacts.push({
      artifactId: outcome.artifactId,
      representationRevisionId: outcome.representationRevisionId,
      deduped: outcome.deduped,
    });
  }
  return { ok: true, artifacts };
}
