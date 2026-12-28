// cinatra#7965: which assistant answers from outside. How the messages reach it is asked in
// `src/lib/__tests__/outside-assistants-7965.integration.test.ts`.
import { beforeEach, expect, it, vi } from "vitest";

const list = vi.hoisted(() => ({ resolveContext: vi.fn(), readVisibleRegistry: vi.fn() }));
vi.mock("@/lib/assistant-audience-closure", () => ({ DEFAULT_AUDIENCE_CLOSURE_DEPS: list }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { outsideAssistant } = (await import("@/lib/assistant-runtime/outside-answer")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/outside-answer");

const person = { userId: "u-1", sessionOrgId: "org-1", platformRole: "member" } as Parameters<typeof outsideAssistant>[1];
const chosen = (handle: string) => {
  expect(outsideAssistant, "the server knows an assistant from outside").toBeTypeOf("function");
  return outsideAssistant(handle, person);
};

beforeEach(() => {
  vi.resetAllMocks();
  list.resolveContext.mockImplementation(async (caller: object) => ({ of: caller }));
  list.readVisibleRegistry.mockResolvedValue([
    { assistantUserId: "a-1", handle: "writer", delivery: "host-runtime" },
    { assistantUserId: "a-2", handle: "helper", delivery: "mcp-poll" },
    { assistantUserId: "a-3", handle: "caller", delivery: "webhook" },
  ]);
});

it.each([
  ["helper", { assistantUserId: "a-2", handle: "helper" }],
  [" Helper ", { assistantUserId: "a-2", handle: "helper" }],
  ["caller", { assistantUserId: "a-3", handle: "caller" }],
  ["writer", null],
  ["nobody", null],
])("the assistant that the person chose, when it answers from outside: %s", async (handle, expected) => {
  expect(await chosen(handle)).toEqual(expected);
});

it("is looked for among those that this person may see today", async () => {
  await chosen("helper");
  expect(list.readVisibleRegistry).toHaveBeenCalledExactlyOnceWith({ of: { userId: "u-1", orgId: "org-1", platformRole: "member" } });
});

it("is not known when the list cannot be read", async () => {
  list.readVisibleRegistry.mockRejectedValue(new Error("no reply"));
  await expect(chosen("helper")).rejects.toThrow("no reply");
});
