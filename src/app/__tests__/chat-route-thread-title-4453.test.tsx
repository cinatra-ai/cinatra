// The /chat route reads the thread's name in its server render, after its route
// guard, and hands it to the page (cinatra#4453).
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  readTitle: vi.fn(),
  actor: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(async () => ({ user: { id: "u1" }, session: {} })),
  requireActorContext: mocks.actor,
}));
vi.mock("@/lib/projects-store-dao", () => ({
  readProjectById: async (id: string) => (id === "nowhere" ? null : { id, organizationId: "wood" }),
}));
vi.mock("@/lib/chat-widget-catalog.server", () => ({
  resolveChatWidgetCatalog: vi.fn(async () => ({ widgets: [], manifests: [] })),
}));
vi.mock("@/lib/chat-views-catalog.server", () => ({
  resolveChatViewCatalog: vi.fn(async () => ({})),
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatRouteForCurrentActor: mocks.resolve,
  readChatThreadNameForCurrentActor: mocks.readTitle,
}));
vi.mock("@/lib/assistants-directory.server", () => ({
  resolveRemoteChatForBoundRoute: vi.fn(async () => null),
}));
vi.mock("@cinatra-ai/chat/chat-page", () => ({ ChatPage: () => null }));

import { ScopedAssistantsRoute } from "../scoped-launch-routes";
import ChatPageMount from "../chat/[[...slug]]/page";

const THREAD_ID = "0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20";
const ASSISTANT = { packageName: "@example/helper-assistant", remoteCapable: false };

async function mount() {
  const element = await ChatPageMount({
    params: Promise.resolve({ slug: ["example", "helper-assistant", "a-thread"] }),
  });
  return (element as unknown as { props: Record<string, unknown> }).props;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the /chat route and the thread's name", () => {
  it.each([
    ["a readable project of the active organization", "project", "grove", "wood", true, "grove"],
    ["a readable project of another organization", "project", "grove", "forest", true, undefined],
    ["a project the person cannot read", "project", "grove", "wood", false, undefined],
    ["a project that does not exist", "project", "nowhere", "wood", true, undefined],
    ["a team", "team", "grove", "wood", true, undefined],
  ] as const)("hands a new chat of %s its project: %s %s, active %s, readable %s", async (_name, kind, id, active, readable, handed) => {
    mocks.resolve.mockResolvedValue({ kind: "resolved", assistant: ASSISTANT, route: {}, threadId: null });
    mocks.actor.mockResolvedValue({
      organizationId: active,
      platformRole: "member",
      projectGrants: readable ? [{ projectId: id }] : [],
    });
    const element = await ScopedAssistantsRoute({ scope: { kind, id }, segments: ["fern", "helper"] });
    expect((element as { props: Record<string, unknown> }).props.initialProjectId).toBe(handed);
  });

  it("hands the page the name read for the thread the guard resolved", async () => {
    mocks.resolve.mockResolvedValue({
      kind: "resolved",
      route: { instance: null },
      assistant: ASSISTANT,
      threadId: THREAD_ID,
    });
    mocks.readTitle.mockResolvedValue({ state: "named", name: "Quarterly plan" });
    const props = await mount();
    expect(mocks.readTitle).toHaveBeenCalledWith(THREAD_ID);
    expect(props.initialThreadId).toBe(THREAD_ID);
    expect(props.initialThreadName).toEqual({ state: "named", name: "Quarterly plan" });
  });

  it("reads no name for a new chat", async () => {
    mocks.resolve.mockResolvedValue({
      kind: "resolved",
      route: { instance: null },
      assistant: ASSISTANT,
      threadId: null,
    });
    const props = await mount();
    expect(mocks.readTitle).not.toHaveBeenCalled();
    expect(props.initialThreadName).toBeUndefined();
  });

  it("reads no name when the guard answers not-found", async () => {
    mocks.resolve.mockResolvedValue({ kind: "not-found" });
    await expect(mount()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.readTitle).not.toHaveBeenCalled();
  });

  it("reads no name when the guard answers a redirect", async () => {
    mocks.resolve.mockResolvedValue({ kind: "redirect", to: "/chat/example/helper-assistant" });
    await expect(mount()).rejects.toThrow("REDIRECT:/chat/example/helper-assistant");
    expect(mocks.readTitle).not.toHaveBeenCalled();
  });
});
