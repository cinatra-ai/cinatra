import { readFileSync } from "node:fs";
import path from "node:path";

/** What the transport of the tool endpoint asks to find out who calls. */
type Verifier = (input: { authHeader: string | null; request: Request; expectedAudience: string; expectedIssuer: string }) => Promise<never>;

/**
 * The verifier that `src/lib/mcp-server.ts` hands to the transport of the tool endpoint
 * (cinatra#7964). That file assembles most of the application, and no test can load it. So
 * its own lines run here with the real functions that it names: a test cannot have another
 * list, and it fails when somebody takes a check out of them.
 */
export async function verifierOfTheApplication(): Promise<Verifier> {
  const source = readFileSync(path.resolve(__dirname, "../mcp-server.ts"), "utf8");
  const lines = /\n {2}verifyDelegatedActorToken: (async \(input\) => \{\n[\s\S]*?\n {2}\}),\n/.exec(source)?.[1];
  if (!lines) throw new Error("mcp-server.ts has no verifyDelegatedActorToken of the known form");
  const named = {
    ...(await import("@/lib/chat-mcp-actor-token")),
    ...(await import("@/lib/chat-mcp-actor-authorization")),
    ...(await import("@/lib/agent-run-mcp-actor-token")),
    ...(await import("@/lib/widget-mcp-actor-token")),
    ...(await import("@/lib/widget-mcp-actor-authorization")),
  };
  return new Function(...Object.keys(named), `return ${lines}`)(...Object.values(named));
}
