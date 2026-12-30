// What a run gets from the history of an object that it reads now (cinatra#7659):
// each stored state is judged by the owner and the share it had then. The access
// check is the real one; only the store of the history is replaced.
// red-first-pin: a personal run of the owner gets every state
// red-first-pin: a call outside a run gets what it got before
import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ events: [] as unknown[] }));
const OPEN = { owner_level: "organization", owner_id: "org-1", visibility: "organization", project_id: null };
const PRIVATE = { owner_level: "user", owner_id: "person-1", visibility: "private", project_id: null };
vi.mock("@/lib/object-history", () => ({
  listEventsForObject: () => store.events,
  loadChangeSet: () => ({ changeSet: { id: "changes" }, events: store.events }),
  readObjectScopeById: () => ({
    id: "memory", orgId: "org-1", projectId: null, ownerLevel: "organization", ownerId: "org-1", visibility: "organization",
  }),
}));

import { createObjectHistoryPrimitiveHandlers } from "../mcp/object-history-handlers";

type Scope = typeof OPEN | typeof PRIVATE;
const state = (scope: Scope, text: string) => ({ payload: { org_id: "org-1", ...scope, data: { text } } });
const event = (id: string, before: ReturnType<typeof state> | null, scope: Scope, text: string) => ({
  id, objectId: "memory", orgId: "org-1", beforeSnapshot: before, afterSnapshot: state(scope, text),
  ownerLevel: scope.owner_level, ownerId: scope.owner_id, visibility: scope.visibility, projectId: scope.project_id,
});

const person = { actorType: "human", source: "agent", userId: "person-1", orgId: "org-1", platformRole: "member", orgRole: "member" };
const floor = { tier: "organization", id: "org-1" };
const TEAM_RUN = { ...person, teamIds: ["team-a"], oboCeiling: [{ tier: "team", id: "team-a" }, floor] };
const PERSONAL_RUN = { ...person, oboCeiling: [{ tier: "user", id: "person-1" }, floor] };

const handlers = createObjectHistoryPrimitiveHandlers();
const texts = (events: unknown) => (events as Array<{ id: string; beforeSnapshot: never; afterSnapshot: never }>).map((e) => {
  const text = (snapshot: { payload: { data: { text: string } } } | null) => snapshot?.payload.data.text ?? null;
  return [e.id, text(e.beforeSnapshot), text(e.afterSnapshot)];
});

beforeEach(() => {
  store.events = [
    event("edited", state(OPEN, "shared"), OPEN, "edited"),
    event("shared", state(PRIVATE, "private draft"), OPEN, "shared"),
    event("created", null, PRIVATE, "private draft"),
  ];
});

it.each([
  ["a run of a team gets no state from the time when the object was private", TEAM_RUN,
    [["edited", "shared", "edited"], ["shared", null, "shared"], ["created", null, null]]],
  ["a personal run of the owner gets every state", PERSONAL_RUN,
    [["edited", "shared", "edited"], ["shared", "private draft", "shared"], ["created", null, "private draft"]]],
  ["a call outside a run gets what it got before", person,
    [["edited", "shared", "edited"], ["shared", "private draft", "shared"], ["created", null, "private draft"]]],
])("%s", async (_name, actor, expected) => {
  const listed = await handlers.object_history_list({ primitiveName: "object_history_list", mode: "deterministic", actor, input: { objectId: "memory" } } as never);
  expect(texts((listed as { events: unknown }).events)).toEqual(expected);
  const loaded = await handlers.change_set_get({ primitiveName: "change_set_get", mode: "deterministic", actor, input: { changeSetId: "changes", includeEligibility: false } } as never);
  expect(texts((loaded as { events: unknown }).events)).toEqual(expected);
});
