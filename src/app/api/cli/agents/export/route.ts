// ---------------------------------------------------------------------------
// RETIRED: GET /api/cli/agents/export (cinatra#4920).
//
// It packed `agent_templates` columns into an `agent.json` that held no agent
// definition. An agent's one definition file is `cinatra/oas.json`, and the
// `agent_export` tool already packs that file with the rest of the package.
//
// 410, not 404: released command-line tools still call this address, and they
// print the `error` sentence to the person. Nothing is read from the request.
// ---------------------------------------------------------------------------
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(
    { error: "The command-line agent export is retired. Use the agent_export tool of this instance instead." },
    { status: 410 },
  );
}
