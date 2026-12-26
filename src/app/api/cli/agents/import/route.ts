// ---------------------------------------------------------------------------
// RETIRED: POST /api/cli/agents/import (cinatra#4920).
//
// It inserted a draft `agent_templates` row from an archive's `agent.json`,
// which held no agent definition, and applied none of the import rules. The
// `agent_import` tool reads `cinatra/oas.json` and applies them.
//
// 410, not 404: released command-line tools still call this address, and they
// print the `error` sentence to the person. Nothing is read from the request.
// ---------------------------------------------------------------------------
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST() {
  return NextResponse.json(
    { error: "The command-line agent import is retired. Use the agent_import tool of this instance instead." },
    { status: 410 },
  );
}
