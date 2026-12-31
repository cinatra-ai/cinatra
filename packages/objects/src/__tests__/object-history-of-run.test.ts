// What a run gets from the history of an object that it reads now (cinatra#7659):
// each stored state is judged by the owner and the share it had then. The access
// check is the real one; only the store of the history is replaced.
// red-first-pin: a call outside a run gets what it got before
// Before the reading rule both runs are refused the object itself.
// red-first-expect: AuthzError: Not found.
import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ events: [] as unknown[], now: {} as object }));
const OPEN = { owner_level: "organization", owner_id: "org-1", visibility: "organization", project_id: null };
const PRIVATE = { owner_level: "user", owner_id: "person-1", visibility: "private", project_id: null };
vi.mock("@/lib/object-history", () => ({
  listEventsForObject: () => store.events,
  loadChangeSet: () => ({ changeSet: { id: "changes" }, events: store.events }),
  readObjectScopeById: () => store.now,
}));

import { createObjectHistoryPrimitiveHandlers } from "../mcp/object-history-handlers";

type Scope = { owner_level: string; owner_id: string; visibility: string | null; project_id: null };
const state = (scope: Scope, text: string) => ({ payload: { org_id: "org-1", ...scope, data: { text } } });
const event = (id: string, before: ReturnType<typeof state> | null, scope: Scope, text: string) => ({
  id, objectId: "memory", orgId: "org-1", beforeSnapshot: before, afterSnapshot: state(scope, text),
  ownerLevel: scope.owner_level, ownerId: scope.owner_id, visibility: scope.visibility, projectId: scope.project_id,
});

const person = { actorType: "human", source: "agent", userId: "person-1", orgId: "org-1", platformRole: "member", orgRole: "member" };
const floor = { tier: "organization", id: "org-1" };
const TEAM_RUN = { ...person, teamIds: ["team-a"], oboCeiling: [{ tier: "team", id: "team-a" }, floor] };
const PERSONAL_RUN = { ...person, oboCeiling: [{ tier: "user", id: "person-1" }, floor] };

const ORGANIZATION_RUN = { ...person, userId: "person-2", oboCeiling: [floor] };

const handlers = createObjectHistoryPrimitiveHandlers();
const texts = (events: unknown) => (events as Array<{ id: string; beforeSnapshot: never; afterSnapshot: never }>).map((e) => {
  const text = (snapshot: { payload: { data: { text: string } } } | null) => snapshot?.payload.data.text ?? null;
  return [e.id, text(e.beforeSnapshot), text(e.afterSnapshot)];
});

const now = (scope: Scope) => ({
  id: "memory", orgId: "org-1", projectId: null, ownerLevel: scope.owner_level, ownerId: scope.owner_id, visibility: scope.visibility,
});

beforeEach(() => {
  store.now = now(OPEN);
  store.events = [
    event("edited", state(OPEN, "shared"), OPEN, "edited"),
    event("shared", state(PRIVATE, "private draft"), OPEN, "shared"),
    event("created", null, PRIVATE, "private draft"),
  ];
});

it.each([
  ["a run of a team gets no state from the time when the object was private", TEAM_RUN,
    [["edited", "shared", "edited"], ["shared", null, "shared"], ["created", null, null]]],
  ["a run of the organization gets no state from the time when the object was private to another person", ORGANIZATION_RUN,
    [["edited", "shared", "edited"], ["shared", null, "shared"], ["created", null, null]]],
  ["a run of the organization for the owner gets every state", { ...ORGANIZATION_RUN, userId: "person-1" },
    [["edited", "shared", "edited"], ["shared", "private draft", "shared"], ["created", null, "private draft"]]],
  ["a personal run of the owner gets every state", PERSONAL_RUN,
    [["edited", "shared", "edited"], ["shared", "private draft", "shared"], ["created", null, "private draft"]]],
  ["a call outside a run gets what it got before", person,
    [["edited", "shared", "edited"], ["shared", "private draft", "shared"], ["created", null, "private draft"]]],
])("%s", async (_name, actor, expected) => {
  const ask = async (primitiveName: "object_history_list" | "change_set_get", input: object) => {
    const answer = await handlers[primitiveName]({ primitiveName, mode: "deterministic", actor, input } as never);
    return texts((answer as { events: unknown }).events);
  };
  await expect(ask("object_history_list", { objectId: "memory" })).resolves.toEqual(expected);
  await expect(ask("change_set_get", { changeSetId: "changes", includeEligibility: false })).resolves.toEqual(expected);
});

it("a run of the organization gets no history of an object that is private to another person", async () => {
  store.now = now(PRIVATE);
  const ask = (actor: object) => handlers.object_history_list(
    { primitiveName: "object_history_list", mode: "deterministic", actor, input: { objectId: "memory" } } as never);
  await expect(ask(ORGANIZATION_RUN)).rejects.toMatchObject({ statusCode: 404, message: "Not found." });
  await expect(ask({ ...ORGANIZATION_RUN, userId: "person-1" })).resolves.toMatchObject({ ok: true });
});

it("a state that stored no share value is open to no run by it (cinatra#7659)", async () => {
  const unsaid = { ...PRIVATE, visibility: null };
  store.events = [event("shared", state(unsaid, "private draft"), OPEN, "shared"), event("created", null, unsaid, "private draft")];
  const answer = await handlers.object_history_list(
    { primitiveName: "object_history_list", mode: "deterministic", actor: TEAM_RUN, input: { objectId: "memory" } } as never);
  expect(texts((answer as { events: unknown }).events)).toEqual([["shared", null, "shared"], ["created", null, null]]);
});
