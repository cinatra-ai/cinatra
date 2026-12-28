import "server-only";
import { handleChangeWaiting, handleDeleteWaiting } from "@/lib/assistant-waiting-http";

// /api/assistants/threads/<threadId>/waiting/<messageId>: one message that waits
// (cinatra#7965). `page` is a name that a page gives itself.
//   PATCH   { editing: "begin", page }  the page changes it, for two minutes from now;
//           { editing: "renew", page }  it still does, for two minutes more;
//           { editing: "leave", page }  it left the change;
//           { text, page }              the new text, and the end of the change;
//   DELETE  with `?page=` when that page changes it now.
//   204     done; 400, 401 and 404 as one level above, 404 also for a message that does not wait;
//   409     { code }: "being-edited", "already-sent", "edit-lost", "no-organization".
export const dynamic = "force-dynamic";

export const PATCH = handleChangeWaiting;
export const DELETE = handleDeleteWaiting;
