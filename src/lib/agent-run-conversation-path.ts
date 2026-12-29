// The conversation an agent run belongs to. A file of its own, because
// `database.ts` brings the thread store into the module graph of every page, the
// sign-in page included, and the store itself does not need the card schema.
import { parseRenderableView } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import {
  proposalConsumeKey,
  verifyTriggerScheduleProposalTokenDetailed,
} from "@/lib/trigger-schedule-proposal-token";
import {
  agentRunTurnQuery,
  buildChatThreadPath,
  isRecord,
  reconstructThreadPayload,
  schemaIdent,
  slottedViewsOf,
} from "@/lib/assistant-thread-store";
import { getPostgresConnectionString } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";

const SCHEDULE_CARD_VIEW_TYPE = "trigger_schedule_proposal";

/**
 * The person's own chats where an answer holds a schedule card at one of its two
 * places: beside the answer, or at the call that made it. Newest chat first.
 * Confirm creates the run, so no turn names it; the record of Confirm names the
 * person and the proposal.
 */
function confirmedCardChatsQuery(runId: string): { text: string; values: unknown[] } {
  const schema = schemaIdent();
  return {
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
      runId,
      JSON.stringify({ dataParts: [{ viewType: SCHEDULE_CARD_VIEW_TYPE }] }),
      JSON.stringify({ parts: [{ views: [{ viewType: SCHEDULE_CARD_VIEW_TYPE }] }] }),
    ],
  };
}

/**
 * The path of the chat a run belongs to: the one with the turn that names it, else
 * the newest one that shows the card it was confirmed on and that the /chat route
 * itself opens for that person in the organization of Confirm.
 *
 * `null` means there is no such chat; a chat at a website is never named for a card
 * (see `chatThreadOpenedFor`). A READ THAT FAILS THROWS, in every step; the caller
 * then keeps the run link. Both questions go to the database in one call and
 * see one snapshot, so neither is answered without the other.
 */
export async function findChatConversationPathForAgentRun(
  agentRunId: string,
): Promise<string | null> {
  const id = agentRunId.trim();
  if (!id || id.length > 128) return null;
  ensurePostgresSchema();
  const [, turns, chats] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      { text: "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", values: [] },
      agentRunTurnQuery(id),
      confirmedCardChatsQuery(id),
    ],
  });
  const turn = turns.rows[0];
  if (turn) return pathOfThread(turn);

  const { chatThreadOpenedFor } = await import("@/lib/chat-route-resolver");
  for (const chat of chats.rows) {
    if (!showsConfirmedCard(chat)) continue;
    const path = pathOfThread(chat);
    const actor = { userId: String(chat.consumed_by), orgId: String(chat.org_id) };
    if (path && (await chatThreadOpenedFor(path, actor)) === chat.thread_row_id) return path;
  }
  return null;
}

/**
 * Whether the chat SHOWS the card, by the readings the chat itself uses:
 * `reconstructThreadPayload` for its messages, `parseRenderableView` for the card.
 * The chat draws cards on the assistant's messages only, and of an answer that
 * ended in an error only the cards beside it, not those at its calls.
 * A changed or expired card keeps its proposal, so both still count.
 */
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

function pathOfThread(row: Record<string, unknown>): string | null {
  return buildChatThreadPath({
    id: String(row.thread_row_id),
    assistantPackage:
      typeof row.assistant_package === "string" ? row.assistant_package : null,
    instanceId: typeof row.instance_id === "string" ? row.instance_id : null,
    titleSlug: typeof row.title_slug === "string" ? row.title_slug : null,
  });
}
