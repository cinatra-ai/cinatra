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
const runs = vi.fn<(runId: string) => Promise<boolean>>();
vi.mock("@/lib/assistant-answer-store", () => ({ answerRuns: (runId: string) => runs(runId) }));

import { issueChatMcpActorToken, verifyChatMcpActorToken, type ChatMcpActor } from "../chat-mcp-actor-token";
// Loaded here, so a missing module is a failed test and not a file that does not load.
const { resolveChatDelegatedActorForTransport } = (await import("../chat-mcp-actor-authorization")
  .catch(() => ({}))) as typeof import("../chat-mcp-actor-authorization");

const PERSON: ChatMcpActor = { delegation: "chat", userId: "u-1", orgId: "org-1", platformRole: "member", assistant: "assistant-1" };
const present = (token: string) => ({
  authHeader: `Bearer ${token}`,
  request: new Request(MCP_URL),
  expectedAudience: MCP_URL,
  expectedIssuer: "https://app.test/api/auth",
});
const admitted = async (token: string) => {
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
beforeEach(() => {
  runs.mockReset().mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the token of the signed-in chat", () => {
  it("names the person, and hands the run on to nobody", async () => {
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toStrictEqual(PERSON);
    expect(runs.mock.calls).toEqual([["run-1"]]);
  });

  it("is refused when its answer does not run any more, and when nobody can say so", async () => {
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    runs.mockResolvedValue(false);
    expect(await admitted(token)).toBeNull();
    runs.mockRejectedValue(new Error("no database"));
    expect(await admitted(token)).toBeNull();
    // The signature is not the reason.
    expect(verifyChatMcpActorToken(present(token))).toMatchObject(PERSON);
  });

  it("asks about its own answer, also while another one of the same person runs", async () => {
    runs.mockImplementation(async (runId) => runId === "run-2");
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toBeNull();
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-2" }))).toStrictEqual(PERSON);
  });

  it("cannot be made to name another run, or none", async () => {
    runs.mockImplementation(async (runId) => runId === "run-2");
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    expect(await admitted(withClaims(token, { run: "run-2" }))).toBeNull();
    expect(await admitted(withClaims(token, { run: undefined }))).toBeNull();
  });

  it("stays valid without a run: the answers of the box under a run have no row", async () => {
    runs.mockResolvedValue(false);
    const token = issueChatMcpActorToken(PERSON);
    expect(claimsOf(token)).not.toHaveProperty("run");
    expect(await admitted(token)).toStrictEqual(PERSON);
    expect(runs).not.toHaveBeenCalled();
  });

  it("is refused when its run is there and names nothing", async () => {
    for (const run of ["", null, 7]) {
      expect(await admitted(withClaims(issueChatMcpActorToken(PERSON), { run }, SECRET)), String(run)).toBeNull();
    }
    expect(runs).not.toHaveBeenCalled();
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
