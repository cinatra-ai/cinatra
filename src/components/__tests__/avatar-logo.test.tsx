// @vitest-environment jsdom
//
// A logo in a round picture takes two thirds of the circle, in the text colour
// of the page (cinatra#7940).
//
//   pnpm exec vitest run src/components/__tests__/avatar-logo.test.tsx
//
// The logo of the assistant was too small more than once, because each place
// typed its own size. The share now has one source, AVATAR_LOGO_CLASS. This
// test renders the real message list and the real account page, which are the
// places with a logo in an avatar, and calculates the share that they draw. It
// does not look for a new place.

import type { ReactNode } from "react";

import SiAnthropic from "@icons-pack/react-simple-icons/icons/SiAnthropic.mjs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../../packages/agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: async () => ({ state: "none" }),
  confirmRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
  skipRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
}));
vi.mock("../../../packages/agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: async () => ({ state: "none" }),
}));
vi.mock("../../../packages/agents/src/hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../../../packages/agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: async () => [],
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../../packages/chat/src/pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../../../packages/chat/src/undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => null,
}));
vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));
vi.mock("../../../packages/chat/src/inline-agent-run-card", () => ({
  InlineAgentRunCard: () => null,
}));
// The account page takes its cards from a package and its accounts from a
// server. The Google logo has the shape of the one in the package.
vi.mock("@daveyplate/better-auth-ui", async () => {
  const { createContext } = await import("react");
  const none = () => null;
  return {
    AuthUIContext: createContext({ hooks: { useListAccounts: () => ({ data: [] }) }, mutators: {} }),
    GoogleIcon: ({ className }: { className?: string }) => <svg className={className} viewBox="0 0 24 24" data-logo="google" />,
    SettingsCard: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    AccountSettingsCards: none,
    ChangePasswordCard: none,
    DeleteAccountCard: none,
    PasskeysCard: none,
    SessionsCard: none,
    TwoFactorCard: none,
  };
});
vi.mock("@/lib/auth-client", () => ({ authClient: {} }));
vi.mock("@/components/sidebar-nav", () => ({ SidebarNav: () => null }));

import { ChatMessagesView, type ChatMessagesViewProps } from "../../../packages/chat/src/chat-messages-view";
import type { UiMessage } from "../../../packages/chat/src/types";
import { createChatWidgetRuntime } from "../../../packages/chat/src/widget-runtime";
import { AccountViewClient } from "@/components/account-view-client";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { AVATAR_LOGO_CLASS } from "@/lib/user-avatar";

import { classesThatSet, compileStylesheet, RESIZE, stylesThatSet, TINT, valueOf } from "./compiled-stylesheet";

const SHARE = 2 / 3;
const COLOR = /^color$/;

beforeAll(compileStylesheet);
afterEach(cleanup);

/** The width or the height that one class gives: px, or a share of the parent. */
function lengthOf(className: string, side: "width" | "height"): { px: number } | { share: number } | undefined {
  const value = valueOf(className, side);
  if (!value) return undefined;
  const steps = /^calc\(var\(--spacing\) \* ([\d.]+)\)$/.exec(value);
  if (steps) return { px: Number(steps[1]) * 4 };
  const share = /^calc\((\d+)\s*\/\s*(\d+) \* 100%\)$/.exec(value);
  if (share) return { share: Number(share[1]) / Number(share[2]) };
  const plain = /^([\d.]+)(px|%)$/.exec(value);
  if (plain) return plain[2] === "px" ? { px: Number(plain[1]) } : { share: Number(plain[1]) / 100 };
  throw new Error(`Unsupported ${side} of ${className}: ${value}`);
}

/** The diameter of the avatar in px. The class for its size wins over the one without a condition. */
function diameterOf(avatar: Element): number {
  const widths = (classes: string[]) => classes.map((c) => lengthOf(c, "width")).filter((width) => width !== undefined);
  const classes = [...avatar.classList];
  const width =
    widths(classes.filter((c) => c.startsWith(`data-[size=${avatar.getAttribute("data-size")}]:`))).at(-1)
    ?? widths(classes.filter((c) => !c.includes(":"))).at(-1);
  if (!width || !("px" in width)) throw new Error(`No diameter in ${avatar.className}`);
  return width.px;
}

/** True for a class of the fallback that is a rule for its logo. */
const isForLogo = (className: string) => /svg[^:]*\]:/.test(className);

function partsOf(avatar: Element): { fallback: Element; logo: Element } {
  const fallback = avatar.querySelector('[data-slot="avatar-fallback"]')!;
  const logo = fallback.querySelector(":scope > svg");
  // The shared class reaches a direct child of the fallback only.
  if (!logo) throw new Error("The logo is not a direct child of the fallback");
  return { fallback, logo };
}

/** The width and the height of the logo as shares of the circle, as the browser resolves them. */
function logoShares(avatar: Element): { width: number; height: number } {
  const { fallback, logo } = partsOf(avatar);
  expect(fallback.classList.contains("size-full")).toBe(true);
  const share = (side: "width" | "height") => {
    // A rule of the fallback for its svg is more specific than a class of the
    // svg, and a class wins over an attribute.
    const lengths = [...logo.classList, ...[...fallback.classList].filter(isForLogo)].map((c) => lengthOf(c, side));
    const length = lengths.filter((l) => l !== undefined).at(-1) ?? { px: Number(logo.getAttribute(side)) };
    return "share" in length ? length.share : length.px / diameterOf(avatar);
  };
  return { width: share("width"), height: share("height") };
}

/** Two thirds of the circle, in the width and in the height. */
function expectTheShare(avatar: Element) {
  const shares = logoShares(avatar);
  expect(shares.width).toBeCloseTo(SHARE, 5);
  expect(shares.height).toBeCloseTo(SHARE, 5);
}

/** The classes of the stock avatar and its fallback, for initials. */
function stockClasses(): string[] {
  const { container } = render(<Avatar><AvatarFallback>AB</AvatarFallback></Avatar>);
  return [...container.querySelectorAll("*")].flatMap((el) => [...el.classList]);
}

/** Each thing beside the shared class that gives the logo a size, or a colour other than the one of the text. */
function secondSources(avatar: Element): string[] {
  const { fallback, logo } = partsOf(avatar);
  const stock = stockClasses();
  const added = [...avatar.classList, ...fallback.classList].filter((c) => !stock.includes(c));
  // An icon of the library has a width and a height also when nobody states a size.
  const natural = render(<SiAnthropic />).container.querySelector("svg")!;
  const SIDES = /^(width|height|inline-size|block-size)$/;
  return [
    ...[RESIZE, TINT].flatMap((list) => classesThatSet(added, list)),
    ...[avatar, fallback].flatMap((el) => [RESIZE, TINT].flatMap((list) => stylesThatSet(el, list))),
    ...[RESIZE, SIDES, TINT, COLOR].flatMap((list) => [...classesThatSet(logo.classList, list), ...stylesThatSet(logo, list)]),
    ...["width", "height"].filter((side) => logo.hasAttribute(side) && logo.getAttribute(side) !== natural.getAttribute(side)),
    ...[logo, ...logo.querySelectorAll("*")].flatMap((el) => ["transform", "opacity", "filter", "mask", "visibility"].filter((name) => el.hasAttribute(name))),
  ];
}

/** Each thing that gives a part of the logo another colour than the one of the text. */
function colorsOfParts(logo: Element): string[] {
  return [...logo.querySelectorAll("*")].flatMap((part) => [
    ...["fill", "stroke", "color"].filter((name) => !["currentColor", "none", null].includes(part.getAttribute(name))),
    ...["fill-opacity", "stroke-opacity"].filter((name) => part.hasAttribute(name)),
    ...[TINT, COLOR].flatMap((list) => [...classesThatSet(part.classList, list), ...stylesThatSet(part, list)]),
  ]);
}

/** The colour that the fallback gives its logo, or its own colour when it gives none. */
function logoColor(avatar: Element): string | undefined {
  const fallback = avatar.querySelector('[data-slot="avatar-fallback"]')!;
  const classes = [...fallback.classList];
  const colors = (only: (c: string) => boolean) =>
    classes.filter(only).map((c) => valueOf(c, "color")).filter((c) => c !== undefined);
  return colors(isForLogo).at(-1) ?? colors((c) => !c.includes(":")).at(-1);
}

/** The assistants of one conversation, by the id of the author of a message. */
const ASSISTANTS = new Map([
  ["id-cinatra", "cinatra"],
  ["id-claude", "claude"],
  ["id-gpt", "gpt"],
  ["id-gemini", "gemini"],
]);

/** The avatars that hold a logo, by the name of the assistant. */
function renderedLogos(isSlackMode: boolean): Map<string, Element> {
  const messages: UiMessage[] = [
    { id: "u1", role: "user", content: "Hello" },
    ...[...ASSISTANTS.keys()].map((authorUserId) => ({
      id: `m-${authorUserId}`,
      role: "assistant" as const,
      authorUserId,
      content: "Hello back.",
    })),
  ];
  const props: ChatMessagesViewProps = {
    messages,
    isSlackMode,
    animating: false,
    theme: "light" as ChatMessagesViewProps["theme"],
    userId: "user-ada",
    sessionUser: { name: "Grace Hopper", image: null },
    activeThreadId: "thread-7940",
    assistantHandleMap: ASSISTANTS,
    taggedAssistantUserIds: [],
    mentionables: [],
    pausedParticipants: [],
    onTogglePause: () => {},
    requestEditMessageId: null,
    onRequestEditMessage: () => {},
    onEditStarted: () => {},
    hasActiveStream: false,
    isStreaming: () => false,
    onEditAndResend: () => {},
    onActivateResource: () => {},
    widgetRuntime: createChatWidgetRuntime([], []),
    widgetSubmitRef: { current: null },
    widgetRefreshKey: 0,
    onActiveGateChange: () => {},
    pendingExternalHandle: null,
    typingIndicators: new Map(),
    chatViews: {},
  };
  const { container } = render(<ChatMessagesView {...props} />);
  const avatars = [...container.querySelectorAll('[data-slot="avatar"]')].filter((a) => a.querySelector("svg"));
  expect(avatars).toHaveLength(ASSISTANTS.size);
  return new Map([...ASSISTANTS.values()].map((handle, i) => [handle, avatars[i]!]));
}

/** The avatar of Google on the account page. */
function renderedAccountLogo(): Element {
  const { container } = render(<AccountViewClient view="security" />);
  const avatar = container.querySelector('[data-logo="google"]')?.closest('[data-slot="avatar"]');
  if (!avatar) throw new Error("The Google logo does not stand in an Avatar");
  return avatar;
}

describe("the logo in a round picture", () => {
  for (const isSlackMode of [false, true]) {
    const layout = `the ${isSlackMode ? "side-by-side" : "default"} layout of the chat`;

    it.each([...ASSISTANTS.values()])(`takes two thirds of the circle for %s in ${layout}, in width and in height`, (handle) => {
      expectTheShare(renderedLogos(isSlackMode).get(handle)!);
    });

    it.each([...ASSISTANTS.values()])(`gets its size and its colour from the shared class alone for %s in ${layout}`, (handle) => {
      expect(secondSources(renderedLogos(isSlackMode).get(handle)!)).toEqual([]);
    });

    it.each([...ASSISTANTS.values()])(`has the text colour of the page for %s in ${layout}`, (handle) => {
      const avatar = renderedLogos(isSlackMode).get(handle)!;
      const { logo } = partsOf(avatar);
      expect(logo.getAttribute("fill")).toBe("currentColor");
      expect(colorsOfParts(logo)).toEqual([]);
      expect(logoColor(avatar)).toBe(valueOf("text-foreground", "color"));
    });
  }

  it("takes two thirds of the circle for Google on the account page, from the shared class alone", () => {
    const avatar = renderedAccountLogo();
    expectTheShare(avatar);
    expect(secondSources(avatar)).toEqual([]);
  });

  it("is the mark of Cinatra up to the edges of its box, so the share is the one that a person sees", () => {
    const { logo } = partsOf(renderedLogos(false).get("cinatra")!);
    const [x, y, width, height] = logo.getAttribute("viewBox")!.split(" ").map(Number) as [number, number, number, number];
    const points = [...logo.querySelector("path")!.getAttribute("d")!.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)];
    for (const [axis, start, length] of [[1, x, width], [2, y, height]] as const) {
      const values = points.map((point) => Number(point[axis]));
      expect(Math.abs(Math.min(...values) - start) / length).toBeLessThan(0.005);
      expect(Math.abs(Math.max(...values) - start - length) / length).toBeLessThan(0.005);
    }
  });

  it.each([
    ["sm", 24, 16],
    ["default", 32, 21.33],
    ["lg", 40, 26.67],
    // An avatar without a size.
    [undefined, 32, 21.33],
  ] as const)("follows the avatar size %s: in a circle of %ipx the logo is %spx", (size, diameter, logo) => {
    const { container } = render(
      <Avatar size={size}>
        <AvatarFallback className={AVATAR_LOGO_CLASS}>
          <svg viewBox="0 0 1 1" className="size-3" />
        </AvatarFallback>
      </Avatar>,
    );
    const avatar = container.querySelector('[data-slot="avatar"]')!;
    expect(diameterOf(avatar)).toBe(diameter);
    expect(logoShares(avatar).width * diameter).toBeCloseTo(logo, 2);
    expect(logoShares(avatar).height * diameter).toBeCloseTo(logo, 2);
  });
});

it.each([
  ["alone", "AB"],
  ["in an element", <span key="initials">AB</span>],
])("leaves initials as the stock avatar draws them: %s", (_, initials) => {
  const { container } = render(
    <Avatar>
      <AvatarFallback className={AVATAR_LOGO_CLASS}>{initials}</AvatarFallback>
    </Avatar>,
  );
  const fallback = container.querySelector('[data-slot="avatar-fallback"]')!;
  expect(fallback.textContent).toBe("AB");
  const others = [container.firstElementChild!, fallback].flatMap((el) => [...el.classList]).filter((c) => !isForLogo(c));
  expect(others).toEqual(stockClasses());
});
