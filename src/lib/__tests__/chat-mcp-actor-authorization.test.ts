// cinatra#7964: the token of the signed-in chat works only while its answer runs.
// `chat-token-7964.integration.test.ts` asks the same on a real database, through
// the real transport.
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const MCP_URL = "https://app.test/api/mcp";
vi.mock("@cinatra-ai/mcp-server/credentials", () => ({
  getLocalMcpServerUrl: (route: string) => `http://localhost:3000${route}`,
  getPublicMcpServerUrl: () => MCP_URL,
}));
const activity = vi.fn<(runId: unknown) => "active" | "ended" | "unknown">(() => "active");
vi.mock("@/lib/assistant-thread-store", () => ({ readAssistantTurnActivityByRunId: (runId: unknown) => activity(runId) }));

import { issueChatMcpActorToken, verifyChatMcpActorToken, type ChatMcpActor } from "../chat-mcp-actor-token";
// Loaded here, so a missing module is a failed test and not a file that does not load.
const { resolveChatDelegatedActorForTransport } = (await import("../chat-mcp-actor-authorization")
  .catch(() => ({}))) as typeof import("../chat-mcp-actor-authorization");

const PERSON: ChatMcpActor = { delegation: "chat", userId: "u-1", orgId: "org-1", platformRole: "member" };
const present = (token: string) => ({
  authHeader: `Bearer ${token}`,
  request: new Request(MCP_URL),
  expectedAudience: MCP_URL,
  expectedIssuer: "https://app.test/api/auth",
});
const admitted = (token: string) => {
  expect(resolveChatDelegatedActorForTransport, "the check exists").toBeTypeOf("function");
  return resolveChatDelegatedActorForTransport(present(token));
};
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
/** A token with other claims; `secret` undefined leaves the old signature. */
function withClaims(token: string, claims: Record<string, unknown>, secret?: string): string {
  const [header, , signature] = token.split(".");
  const signed = `${header}.${Buffer.from(JSON.stringify({ ...claimsOf(token), ...claims })).toString("base64url")}`;
  return `${signed}.${secret ? createHmac("sha256", secret).update(signed).digest("base64url") : signature}`;
}

const SECRET = "chat-token-7964";
const before = process.env.BETTER_AUTH_SECRET;
beforeAll(() => { process.env.BETTER_AUTH_SECRET = SECRET; });
afterAll(() => {
  if (before === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = before;
});
beforeEach(() => activity.mockReset().mockReturnValue("active"));

describe("the token of the signed-in chat", () => {
  it("names the person, and hands the run on to nobody", () => {
    expect(admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toStrictEqual(PERSON);
    expect(activity.mock.calls).toEqual([["run-1"]]);
  });

  it("is refused when its answer has ended, and when nobody can say so", () => {
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    for (const state of ["ended", "unknown"] as const) {
      activity.mockReturnValue(state);
      expect(admitted(token), state).toBeNull();
    }
    // The signature is not the reason.
    expect(verifyChatMcpActorToken(present(token))).toMatchObject(PERSON);
  });

  it("asks about its own answer, also while another one of the same person runs", () => {
    activity.mockImplementation((runId) => (runId === "run-2" ? "active" : "ended"));
    expect(admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toBeNull();
    expect(admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-2" }))).toStrictEqual(PERSON);
  });

  it("cannot be made to name another run, or none", () => {
    activity.mockImplementation((runId) => (runId === "run-2" ? "active" : "ended"));
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    expect(admitted(withClaims(token, { run: "run-2" }))).toBeNull();
    expect(admitted(withClaims(token, { run: undefined }))).toBeNull();
  });

  it("stays valid without a run: a server from before this rule made it", () => {
    activity.mockReturnValue("ended");
    const token = issueChatMcpActorToken(PERSON);
    expect(claimsOf(token)).not.toHaveProperty("run");
    expect(admitted(token)).toStrictEqual(PERSON);
    expect(activity).not.toHaveBeenCalled();
  });

  it("is refused when its run is there and names nothing", () => {
    for (const run of ["", null, 7]) {
      expect(admitted(withClaims(issueChatMcpActorToken(PERSON), { run }, SECRET)), String(run)).toBeNull();
    }
    expect(activity).not.toHaveBeenCalled();
  });

  it("is checked at one place only: nobody else calls the check of the signature", () => {
    const callers: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory)) {
        const file = path.join(directory, entry);
        if (entry === "node_modules" || entry === "__tests__") continue;
        if (statSync(file).isDirectory()) walk(file);
        else if (/\.tsx?$/.test(entry) && readFileSync(file, "utf8").includes("verifyChatMcpActorToken")) {
          callers.push(path.relative(process.cwd(), file));
        }
      }
    };
    for (const root of ["src", "packages"]) walk(path.join(process.cwd(), root));
    expect(callers.sort()).toEqual(["src/lib/chat-mcp-actor-authorization.ts", "src/lib/chat-mcp-actor-token.ts"]);
  });
});
