import "server-only";
import { NextResponse } from "next/server";
import { stopRunWindowTurn } from "@/lib/lifecycle/run-window-turn";

// POST /api/agents/runs/<runId>/window-turn/stop { turnKey } — stop the answer
// to one message in the box under a run (cinatra#7836). A route and not a
// server action: Next.js runs the actions of a page one after another, so an
// action would wait for the very answer it should stop.
//   200  { stopped }: true when an answer to this message was open and was told
//        to stop, false when none is (it has finished, or it has not begun yet;
//        the call does not wait for it);
//   400  a body of another shape;
//   404  the person cannot write in this box, or there is no such run.

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;
  const body = (await request.json().catch(() => null)) as { turnKey?: unknown } | null;
  try {
    const stopped = await stopRunWindowTurn({ runId, turnKey: body?.turnKey });
    return stopped === null
      ? NextResponse.json({ error: "body_invalid" }, { status: 400 })
      : NextResponse.json({ stopped });
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === "RunWindowAccessDenied") {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    console.error(`[run-window] stop failed: ${err instanceof Error ? err.name : "unknown"}`);
    return NextResponse.json({ error: "unavailable" }, { status: 500 });
  }
}
