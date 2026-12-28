// @vitest-environment jsdom
//
// The markup of a logo in an avatar: the assistants in the chat and Google on
// the account page (cinatra#7940).
//
// This test compares markup. It does not measure the size or the colour that a
// browser draws.

import type { ReactNode } from "react";

import SiAnthropic from "@icons-pack/react-simple-icons/icons/SiAnthropic.mjs";
import SiGooglegemini from "@icons-pack/react-simple-icons/icons/SiGooglegemini.mjs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../../packages/agents/src/run-recommendation-actions", () => ({}));
vi.mock("../../../packages/agents/src/agent-hitl-screen-actions", () => ({}));
vi.mock("../../../packages/agents/src/hitl-actions", () => ({}));
vi.mock("../../../packages/agents/src/server-actions", () => ({}));
vi.mock("../../../packages/chat/src/pending-call-actions", () => ({}));
vi.mock("../../../packages/chat/src/undo-actions", () => ({}));
vi.mock("../../../packages/chat/src/inline-agent-run-card", () => ({ InlineAgentRunCard: () => null }));
// The Google logo stands in for the one in the package, which also takes only a class.
vi.mock("@daveyplate/better-auth-ui", async () => {
  const { createContext } = await import("react");
  const none = () => null;
  return {
    AuthUIContext: createContext({ hooks: { useListAccounts: () => ({ data: [] }) }, mutators: {} }),
    GoogleIcon: ({ className }: { className?: string }) => <svg className={className} data-logo="google" />,
    SettingsCard: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    SessionsCard: none,
  };
});
vi.mock("@/components/sidebar-nav", () => ({ SidebarNav: () => null }));

import { ChatMessagesView, type ChatMessagesViewProps } from "../../../packages/chat/src/chat-messages-view";
import { createChatWidgetRuntime } from "../../../packages/chat/src/widget-runtime";
import { AccountViewClient } from "@/components/account-view-client";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { AVATAR_LOGO_CLASS } from "@/lib/user-avatar";

afterEach(cleanup);

const markupOf = (node: ReactNode) => render(node).container.innerHTML;

/** A stock avatar whose fallback has exactly the shared class, up to its content. */
const avatarStart = (size: "sm" | "lg") =>
  markupOf(<Avatar size={size}><AvatarFallback className={AVATAR_LOGO_CLASS}>|</AvatarFallback></Avatar>).split("|")[0];

/** A chat with one message of this assistant. */
function chatWith(handle: string, isSlackMode: boolean) {
  const props = {
    messages: [{ id: "m1", role: "assistant", authorUserId: "id-1", content: "Hello." }],
    isSlackMode,
    theme: "light",
    assistantHandleMap: new Map([["id-1", handle]]),
    taggedAssistantUserIds: [],
    mentionables: [],
    pausedParticipants: [],
    isStreaming: () => false,
    widgetRuntime: createChatWidgetRuntime([], []),
    widgetSubmitRef: { current: null },
    typingIndicators: new Map(),
    chatViews: {},
  };
  return <ChatMessagesView {...(props as unknown as ChatMessagesViewProps)} />;
}

it("the shared class has exactly this text", () => {
  expect(AVATAR_LOGO_CLASS).toBe("[&>svg]:size-2/3 [&>svg]:text-foreground");
});

// The two icons of the library write a width and a height of 24 when nobody gives them a size.
it.each([
  ["cinatra", '<svg viewBox="0 0 192 192" xmlns="http://www.w3.org/2000/svg" fill="currentColor" fill-rule="evenodd" aria-label="Cinatra">'],
  ["claude", <SiAnthropic key="claude" />],
  ["gpt", '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'],
  ["gemini", <SiGooglegemini key="gemini" />],
])("the avatar of %s has the shared class in both layouts of the chat, and its logo has no size of its own", (handle, logo) => {
  const expected = avatarStart("sm") + (typeof logo === "string" ? logo : markupOf(logo));
  for (const isSlackMode of [false, true]) expect(markupOf(chatWith(handle, isSlackMode))).toContain(expected);
});

it("the avatar of Google on the account page has the shared class, and its logo has no class", () => {
  expect(markupOf(<AccountViewClient view="security" />)).toContain(`${avatarStart("lg")}<svg data-logo="google">`);
});
