// The conversation an agent run belongs to. A file of its own, because
// `database.ts` brings the thread store into the module graph of every page, the
// sign-in page included, and the store itself does not need the card schema.
import { parseRenderableView } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import {
  proposalConsumeKey,
  verifyTriggerScheduleProposalTokenDetailed,
} from "@/lib/trigger-schedule-proposal-token";
import {
  buildChatThreadPath,
  isRecord,
  readAgentRunTurnRow,
  reconstructThreadPayload,
  schemaIdent,
  slottedViewsOf,
} from "@/lib/assistant-thread-store";
import { getPostgresConnectionString } from "@/lib/postgres-config";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";

const SCHEDULE_CARD_VIEW_TYPE = "trigger_schedule_proposal";

/**
 * The chat that shows the schedule card a run was confirmed on. Confirm creates
 * the run, so no turn names it; the record of Confirm names the person and the
 * proposal.
 *
 * The query only picks the person's own chats where an answer holds a schedule
 * card at one of its two places: beside the answer, or at the call that made it.
 * Whether a chat SHOWS the card is answered by the readings the chat itself uses:
 * `reconstructThreadPayload` for its messages, `parseRenderableView` for the card.
 * The chat draws cards on the assistant's messages only, and of an answer that
 * ended in an error only the cards beside it, not those at its calls.
 * Newest chat first, up to the first hit.
 * A changed or expired card keeps its proposal, so both still count.
 *
 * Only a path that the /chat route itself opens for the person, in the
 * organization of Confirm, and that leads to this very chat is named.
 */
async function findConfirmedProposalPath(agentRunId: string): Promise<string | null> {
  const id = agentRunId.trim();
  if (!id) return null;
  try {
    const schema = schemaIdent();
    const [res] = runPostgresQueriesSync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text: `SELECT th.id AS thread_row_id, th.assistant_package, th.instance_id, th.title_slug,
                        c.consume_key, c.consumed_by, c.org_id
                 FROM "${schema}"."trigger_schedule_proposal_consumes" c
                 JOIN "${schema}"."assistant_threads" th ON th.owner_user_id = c.consumed_by
                 WHERE c.run_id = $1
                   AND EXISTS (SELECT 1 FROM "${schema}"."assistant_turns" tt
                               WHERE tt.thread_id = th.id AND tt.role = 'assistant'
                                 AND (tt.content @> $2::jsonb OR tt.content @> $3::jsonb))
                 ORDER BY th.updated_at DESC, th.id`,
          values: [
            id,
            JSON.stringify({ dataParts: [{ viewType: SCHEDULE_CARD_VIEW_TYPE }] }),
            JSON.stringify({ parts: [{ views: [{ viewType: SCHEDULE_CARD_VIEW_TYPE }] }] }),
          ],
        },
      ],
    });
    const { chatThreadOpenedFor } = await import("@/lib/chat-route-resolver");
    for (const row of res.rows) {
      if (!showsConfirmedCard(row)) continue;
      const path = pathOfThread(row);
      const actor = { userId: String(row.consumed_by), orgId: String(row.org_id) };
      if (path && (await chatThreadOpenedFor(path, actor)) === row.thread_row_id) return path;
    }
    return null;
  } catch {
    // Meant: whatever fails here, the notification still goes out with the run link.
    return null;
  }
}

function showsConfirmedCard(row: Record<string, unknown>): boolean {
  const messages = reconstructThreadPayload(String(row.thread_row_id))?.messages;
  if (!Array.isArray(messages)) return false;
  return messages.filter(isRecord).filter((message) => message.role === "assistant").some((message) =>
    [...(Array.isArray(message.dataParts) ? message.dataParts : []), ...(message.error ? [] : slottedViewsOf(message.parts))].some((raw) => {
      const view = parseRenderableView(raw);
      if (view?.viewType !== SCHEDULE_CARD_VIEW_TYPE) return false;
      const verified = verifyTriggerScheduleProposalTokenDetailed({
        token: view.ref,
        expectedUserId: String(row.consumed_by),
        expectedOrgId: String(row.org_id),
      });
      return verified.outcome !== "refused" && proposalConsumeKey(verified.proposal.nonce) === row.consume_key;
    }),
  );
}

export async function findChatConversationPathForAgentRun(
  agentRunId: string,
): Promise<string | null> {
  const row = readAgentRunTurnRow(agentRunId);
  return row ? pathOfThread(row) : findConfirmedProposalPath(agentRunId);
}

function pathOfThread(row: Record<string, unknown>): string | null {
  return buildChatThreadPath({
    id: String(row.thread_row_id),
    assistantPackage:
      typeof row.assistant_package === "string" ? row.assistant_package : null,
    instanceId: typeof row.instance_id === "string" ? row.instance_id : null,
    titleSlug: typeof row.title_slug === "string" ? row.title_slug : null,
  });
}
