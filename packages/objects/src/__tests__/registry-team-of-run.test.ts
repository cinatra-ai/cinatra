// What the object tools are told about the teams of the person behind a call
// (cinatra#7659): the team of the place of a run, and nothing outside a run.
import { beforeEach, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server";

const seen = vi.fn<(request: { actor: Record<string, unknown> }) => Promise<unknown>>(async () => ({ items: [] }));
vi.mock("../mcp/handlers", () => ({ createObjectsPrimitiveHandlers: () => ({ objects_list: seen }) }));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: ["team-a", "team-b"], projectGrants: [] }),
}));

import { registerObjectsPrimitives } from "../mcp/registry";

type Handler = (input: unknown) => Promise<unknown>;
let list: Handler;
registerObjectsPrimitives({
  registerTool: (name: string, _meta: unknown, handler: Handler) => {
    if (name === "objects_list") list = handler;
  },
} as never);

const person = { userId: "person-1", orgId: "org-1" };
const floor = { tier: "organization", id: "org-1" };

beforeEach(() => seen.mockClear());

it.each([
  ["a run of a team names this team only", { ...person, oboCeiling: [{ tier: "team", id: "team-a" }, floor] }, ["team-a"]],
  ["a run of a team the person has left names none", { ...person, oboCeiling: [{ tier: "team", id: "team-c" }, floor] }, []],
  ["a run of the organization names none", { ...person, oboCeiling: [floor] }, undefined],
  ["a call outside a run names none", person, undefined],
])("%s", async (_case, frame, teamIds) => {
  await mcpRequestContextStorage.run(frame as McpRequestContext, () => list({}));
  expect(seen.mock.calls[0]![0].actor.teamIds).toEqual(teamIds);
});
