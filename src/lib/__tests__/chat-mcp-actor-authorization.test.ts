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
const order = vi.fn<(runId: string, how: object) => Promise<"go-on" | "stop" | "ended">>();
vi.mock("@/lib/assistant-answer-store", () => ({ checkAnswer: (runId: string, how: object) => order(runId, how) }));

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
  order.mockReset().mockResolvedValue("go-on");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the token of the signed-in chat", () => {
  it("names the person, and the answer that shows what the call starts", async () => {
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toStrictEqual({ ...PERSON, answerRunId: "run-1" });
    // It only asks: the renewal belongs to the run.
    expect(order.mock.calls).toEqual([["run-1", { renew: false }]]);
  });

  it("is refused when its answer has ended or has to stop, and when nobody can say so", async () => {
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    for (const state of ["ended", "stop"] as const) {
      order.mockResolvedValue(state);
      expect(await admitted(token), state).toBeNull();
    }
    order.mockRejectedValue(new Error("no database"));
    expect(await admitted(token)).toBeNull();
    // The signature is not the reason.
    expect(verifyChatMcpActorToken(present(token))).toMatchObject(PERSON);
  });

  it("asks about its own answer, also while another one of the same person runs", async () => {
    order.mockImplementation(async (runId) => (runId === "run-2" ? "go-on" : "ended"));
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-1" }))).toBeNull();
    expect(await admitted(issueChatMcpActorToken(PERSON, { turnRunId: "run-2" }))).toStrictEqual({ ...PERSON, answerRunId: "run-2" });
  });

  it("cannot be made to name another run, or none", async () => {
    order.mockImplementation(async (runId) => (runId === "run-2" ? "go-on" : "ended"));
    const token = issueChatMcpActorToken(PERSON, { turnRunId: "run-1" });
    expect(await admitted(withClaims(token, { run: "run-2" }))).toBeNull();
    expect(await admitted(withClaims(token, { run: undefined }))).toBeNull();
  });

  it("stays valid without a run: the answers of the box under a run have no row", async () => {
    order.mockResolvedValue("ended");
    const token = issueChatMcpActorToken(PERSON);
    expect(claimsOf(token)).not.toHaveProperty("run");
    expect(await admitted(token)).toStrictEqual(PERSON);
    expect(order).not.toHaveBeenCalled();
  });

  it("is refused when its run is there and names nothing", async () => {
    for (const run of ["", null, 7]) {
      expect(await admitted(withClaims(issueChatMcpActorToken(PERSON), { run }, SECRET)), String(run)).toBeNull();
    }
    expect(order).not.toHaveBeenCalled();
  });

  /** The files that are not tests and hold this text. */
  const filesWith = (text: RegExp): string[] => {
    const found: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory)) {
        const file = path.join(directory, entry);
        if (entry === "node_modules" || entry === "__tests__") continue;
        if (statSync(file).isDirectory()) walk(file);
        else if (/\.tsx?$/.test(entry) && text.test(readFileSync(file, "utf8"))) {
          found.push(path.relative(process.cwd(), file));
        }
      }
    };
    for (const root of ["src", "packages"]) walk(path.join(process.cwd(), root));
    return found.sort();
  };

  it("is checked at one place only: nobody else calls the check of the signature", () => {
    expect(filesWith(/verifyChatMcpActorToken/)).toEqual(["src/lib/chat-mcp-actor-authorization.ts", "src/lib/chat-mcp-actor-token.ts"]);
  });

  it("gives the name of the answer to one reader only, which keeps the agent with it: it is no right", () => {
    expect(filesWith(/\.answerRunId\b/)).toEqual(["packages/mcp-server/src/runtime-server.ts"]);
  });
});
