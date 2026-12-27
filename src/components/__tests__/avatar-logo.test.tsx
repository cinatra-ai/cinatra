// @vitest-environment jsdom
//
// A logo in a round picture takes two thirds of the circle, in the text colour
// of the page (cinatra#7940).
//
//   pnpm exec vitest run src/components/__tests__/avatar-logo.test.tsx
//
// The logo of the assistant was too small more than once, because each place
// typed its own size. The share now has one source, AVATAR_LOGO_CLASS. The
// first part renders the real message list and calculates the share that it
// draws. The second part reads the source of the components: an avatar with a
// logo needs the class, and nothing beside the class gives the logo a size. It
// knows the shapes that the application has or had, not each possible one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { cleanup, render } from "@testing-library/react";
import { compile } from "tailwindcss";
import ts from "typescript";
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

import { ChatMessagesView, type ChatMessagesViewProps } from "../../../packages/chat/src/chat-messages-view";
import type { UiMessage } from "../../../packages/chat/src/types";
import { createChatWidgetRuntime } from "../../../packages/chat/src/widget-runtime";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { AVATAR_LOGO_CLASS } from "@/lib/user-avatar";

const ROOT = process.cwd();
const SHARE = 2 / 3;

afterEach(cleanup);

let compiled: Awaited<ReturnType<typeof compile>>;

beforeAll(async () => {
  const stylesheet = path.join(ROOT, "src/app/globals.css");
  const require = createRequire(path.join(ROOT, "package.json"));
  compiled = await compile(readFileSync(stylesheet, "utf8"), {
    base: path.dirname(stylesheet),
    loadStylesheet: async (id, base) => {
      if (!id.startsWith(".") && id !== "tailwindcss") return { path: id, base, content: "" };
      const file = id.startsWith(".") ? path.resolve(base, id) : require.resolve(id, { paths: [base] });
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
  });
});

/** The value that one class gives a property, from the compiled stylesheet. */
function valueOf(className: string, property: string): string | undefined {
  const css = compiled.build([className]);
  const at = css.indexOf(`.${className.replace(/[^\w-]/g, "\\$&")} {`);
  if (at < 0) return undefined;
  return new RegExp(`[\\s;{]${property}:\\s*([^;]+);`).exec(css.slice(at, css.indexOf("\n  }", at)))?.[1];
}

/** The width that one class gives: px, or a share of the parent. */
function widthOf(className: string): { px: number } | { share: number } | undefined {
  const width = valueOf(className, "width");
  if (!width) return undefined;
  const steps = /^calc\(var\(--spacing\) \* ([\d.]+)\)$/.exec(width);
  if (steps) return { px: Number(steps[1]) * 4 };
  const share = /^calc\((\d+)\s*\/\s*(\d+) \* 100%\)$/.exec(width);
  if (share) return { share: Number(share[1]) / Number(share[2]) };
  if (width === "100%") return { share: 1 };
  throw new Error(`Unsupported width of ${className}: ${width}`);
}

/** The diameter of the avatar in px, from the class of its size. */
function diameterOf(avatar: Element): number {
  const size = avatar.getAttribute("data-size");
  const own = [...avatar.classList].find((c) => c.startsWith(`data-[size=${size}]:size-`)) ?? "size-8";
  const width = widthOf(own);
  if (!width || !("px" in width)) throw new Error(`No diameter in ${own}`);
  return width.px;
}

/** The width of the logo as a share of the circle, as the browser resolves it. */
function logoShare(avatar: Element): number {
  const fallback = avatar.querySelector('[data-slot="avatar-fallback"]')!;
  const logo = fallback.querySelector(":scope > svg")!;
  expect(fallback.classList.contains("size-full")).toBe(true);
  // A rule of the fallback for its svg is more specific than a class of the
  // svg, and a class wins over a width attribute.
  const fromFallback = [...fallback.classList].filter((c) => c.startsWith("[&>svg]:")).map(widthOf);
  const fromLogo = [...logo.classList].map(widthOf);
  const width = [...fromLogo, ...fromFallback].filter((w) => w !== undefined).at(-1)
    ?? { px: Number(logo.getAttribute("width")) };
  return "share" in width ? width.share : width.px / diameterOf(avatar);
}

/** The colour that the fallback gives its logo, or its own colour when it gives none. */
function logoColor(avatar: Element): string | undefined {
  const fallback = avatar.querySelector('[data-slot="avatar-fallback"]')!;
  const classes = [...fallback.classList];
  const colors = (only: (c: string) => boolean) =>
    classes.filter(only).map((c) => valueOf(c, "color")).filter((c) => c !== undefined);
  return colors((c) => c.startsWith("[&>svg]:")).at(-1) ?? colors((c) => !c.includes(":")).at(-1);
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

describe("the logo in a round picture", () => {
  for (const isSlackMode of [false, true]) {
    it.each([...ASSISTANTS.values()])(
      `takes two thirds of the circle for %s in the ${isSlackMode ? "side-by-side" : "default"} layout of the chat`,
      (handle) => {
        expect(logoShare(renderedLogos(isSlackMode).get(handle)!)).toBeCloseTo(SHARE, 5);
      },
    );

    it.each([...ASSISTANTS.values()])(
      `has the text colour of the page for %s in the ${isSlackMode ? "side-by-side" : "default"} layout of the chat`,
      (handle) => {
        const avatar = renderedLogos(isSlackMode).get(handle)!;
        expect(avatar.querySelector("svg")!.getAttribute("fill")).toBe("currentColor");
        expect(logoColor(avatar)).toBe(valueOf("text-foreground", "color"));
      },
    );
  }

  it.each([
    ["sm", 24, 16],
    ["default", 32, 21.33],
    ["lg", 40, 26.67],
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
    expect(logoShare(avatar) * diameter).toBeCloseTo(logo, 2);
  });
});

it("leaves the initials in the muted colour of the avatar", () => {
  const { container } = render(
    <Avatar size="sm">
      <AvatarFallback className={AVATAR_LOGO_CLASS}>AB</AvatarFallback>
    </Avatar>,
  );
  const own = [...container.querySelector('[data-slot="avatar-fallback"]')!.classList].filter((c) => !c.includes(":"));
  expect(own.map((c) => valueOf(c, "color")).filter(Boolean)).toEqual([valueOf("text-muted-foreground", "color")]);
});

describe("each component of the application", () => {
  /** A component that draws a logo. */
  const LOGO = /^(CinatraLogo|CinatraMark|Si[A-Z]\w*|\w*(Cinatra|Google|OpenAI|Anthropic|Claude|Gemini|GitHub)\w*(Icon|Logo|Mark))$/;
  /** A class that gives an element a size of its own. */
  const SIZE = /^(size|h|w)-(?!full$)/;

  type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement;
  const opening = (node: JsxNode) => (ts.isJsxElement(node) ? node.openingElement : node);
  const attribute = (node: JsxNode, name: string) =>
    opening(node).attributes.properties.find(
      (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name,
    );
  const classesOf = (node: JsxNode) =>
    [...(attribute(node, "className")?.getText().matchAll(/["'`]([^"'`]*)["'`]/g) ?? [])].flatMap((m) => m[1]!.split(/\s+/));

  /** True for an expression that names a logo or an icon, or draws an element. */
  function mayBeLogo(node: ts.Node): boolean {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) return true;
    if (ts.isIdentifier(node) && /logo|icon|glyph|emblem/i.test(node.text)) return true;
    return ts.forEachChild(node, (child) => mayBeLogo(child) || undefined) ?? false;
  }

  function findingsIn(file: string, text: string): string[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const findings: string[] = [];
    const report = (node: ts.Node, message: string) =>
      findings.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${message}`);

    const visit = (node: ts.Node) => {
      if (ts.isJsxElement(node)) {
        const inner = node.children.filter((c): c is JsxNode => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c));
        if (opening(node).tagName.getText() === "AvatarFallback") {
          const values = node.children.filter(ts.isJsxExpression).flatMap((c) => c.expression ?? []);
          const fallbackClasses = classesOf(node);
          if (fallbackClasses.some((c) => /^!?(\[&[^\]]*svg[^\]]*\]|\*\*?):/.test(c))) {
            report(node, "AVATAR_LOGO_CLASS alone gives the logo in an avatar its size and its colour");
          }
          if (inner.length > 0 || values.some(mayBeLogo)) {
            if (!/\bAVATAR_LOGO_CLASS\b/.test(attribute(node, "className")?.getText() ?? "")) {
              report(node, "a logo in an avatar needs AVATAR_LOGO_CLASS on the AvatarFallback");
            }
          }
          for (const logo of inner) {
            if (["size", "width", "height", "style"].some((name) => attribute(logo, name)) || classesOf(logo).some((c) => SIZE.test(c))) {
              report(logo, "a logo in an avatar states no size of its own");
            }
          }
        }
        const classes = classesOf(node);
        if (classes.includes("rounded-full") && classes.some((c) => SIZE.test(c)) && inner.some((c) => LOGO.test(opening(c).tagName.getText()))) {
          report(node, "a logo in a circle built by hand: use Avatar and AVATAR_LOGO_CLASS");
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return findings;
  }

  it("draws a logo in a circle with the shared share only", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src/*.tsx", "packages/*.tsx"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => file && !/__tests__|\.test\.tsx$/.test(file));
    expect(files.length).toBeGreaterThan(100);
    const findings = files.flatMap((file) => {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      return /AvatarFallback|rounded-full/.test(text) ? findingsIn(file, text) : [];
    });
    expect(findings).toEqual([]);
  });

  it("is found when it leaves the share out or types a size", () => {
    const check = (jsx: string) => findingsIn("x.tsx", `const x = ${jsx};`).length;
    expect(check("<AvatarFallback>{icon ?? initials}</AvatarFallback>")).toBe(1);
    expect(check("<AvatarFallback><CinatraLogo /></AvatarFallback>")).toBe(1);
    expect(check('<AvatarFallback className={AVATAR_LOGO_CLASS}><CinatraLogo className="size-3" /></AvatarFallback>')).toBe(1);
    expect(check('<div className="flex h-10 w-10 rounded-full"><GoogleIcon className="h-5 w-5" /></div>')).toBe(1);
    expect(check("<AvatarFallback className={AVATAR_LOGO_CLASS}><CinatraLogo /></AvatarFallback>")).toBe(0);
    expect(check('<AvatarFallback className={cn(AVATAR_LOGO_CLASS, "[&>svg]:size-5")}><GoogleIcon /></AvatarFallback>')).toBe(1);
    expect(check("<AvatarFallback>{userInitials(user)}</AvatarFallback>")).toBe(0);
    expect(check("<AvatarFallback>{letter}</AvatarFallback>")).toBe(0);
    expect(check("<AvatarFallback>AB</AvatarFallback>")).toBe(0);
  });
});
