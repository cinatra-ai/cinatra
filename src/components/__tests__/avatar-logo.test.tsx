// @vitest-environment jsdom
//
// A logo in a round picture takes two thirds of the circle, in the text colour
// of the page (cinatra#7940).
//
//   pnpm exec vitest run src/components/__tests__/avatar-logo.test.tsx
//
// The logo of the assistant was too small more than once, because each place
// typed its own size. The share now has one source, AVATAR_LOGO_CLASS. The
// first part renders the real message list and the real account page, and
// calculates the share that they draw. The second part reads the source of the
// components: an avatar with a logo needs the class, and nothing beside the
// class gives the logo a size. It follows a name to its declaration in the same
// file. It knows the shapes that the application has or had, not each possible
// one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { ReactNode } from "react";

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

/** The rule of one class in the compiled stylesheet, with its variants. */
function ruleOf(className: string): string {
  const css = compiled.build([className]);
  const at = css.indexOf(`.${className.replace(/[^\w-]/g, "\\$&")} {`);
  if (at < 0) return "";
  let end = css.indexOf("{", at) + 1;
  for (let depth = 1; depth > 0; end += 1) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
  return css.slice(at, end);
}

/**
 * The value that one class gives a property. A colour with an opacity has two
 * values, and the browser takes the last one.
 */
function valueOf(className: string, property: string): string | undefined {
  return [...ruleOf(className).matchAll(new RegExp(`[\\s;{]${property}:\\s*([^;]+);`, "g"))].at(-1)?.[1];
}

/** The classes of a list that set one of these properties. */
function classesThatSet(classes: Iterable<string>, properties: RegExp): string[] {
  return [...classes].filter((c) =>
    [...ruleOf(c).matchAll(/[{;}\s]([\w-]+):\s[^;{}]+;/g)].some((m) => properties.test(m[1]!)),
  );
}

/** The width or the height that one class gives: px, or a share of the parent. */
function lengthOf(className: string, side: "width" | "height"): { px: number } | { share: number } | undefined {
  const value = valueOf(className, side);
  if (!value) return undefined;
  const steps = /^calc\(var\(--spacing\) \* ([\d.]+)\)$/.exec(value);
  if (steps) return { px: Number(steps[1]) * 4 };
  const share = /^calc\((\d+)\s*\/\s*(\d+) \* 100%\)$/.exec(value);
  if (share) return { share: Number(share[1]) / Number(share[2]) };
  if (value === "100%") return { share: 1 };
  throw new Error(`Unsupported ${side} of ${className}: ${value}`);
}

/** The diameter of the avatar in px, from the class of its size. */
function diameterOf(avatar: Element): number {
  const size = avatar.getAttribute("data-size");
  const own = [...avatar.classList].find((c) => c.startsWith(`data-[size=${size}]:size-`)) ?? "size-8";
  const width = lengthOf(own, "width");
  if (!width || !("px" in width)) throw new Error(`No diameter in ${own}`);
  return width.px;
}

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
    const lengths = [...logo.classList, ...[...fallback.classList].filter((c) => c.startsWith("[&>svg]:"))].map((c) => lengthOf(c, side));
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

/** The width and the height that react-simple-icons writes when a call site states no size. */
const LIBRARY_SIZE = "24";
/** What changes the box of the logo beside its width and its height. A padding makes the share smaller. */
const RESIZE = /^(padding.*|border(-[a-z]+)*-width|(min|max)-(width|height|inline-size|block-size)|transform|translate|scale|rotate|zoom|aspect-ratio|clip-path|object-fit)$/;
/** What changes the colour of the logo beside `color`. */
const TINT = /^(fill|stroke|opacity|filter|mix-blend-mode)$/;

/** Each thing beside the shared class that gives the logo a size or a colour. */
function secondSources(avatar: Element): string[] {
  const { fallback, logo } = partsOf(avatar);
  const { container } = render(
    <Avatar size={avatar.getAttribute("data-size") as "sm"}>
      <AvatarFallback>AB</AvatarFallback>
    </Avatar>,
  );
  const stock = [...container.querySelectorAll("*")].flatMap((el) => [...el.classList]);
  const added = [...avatar.classList, ...fallback.classList].filter((c) => !stock.includes(c));
  return [
    ...classesThatSet(added, RESIZE),
    ...classesThatSet(added, TINT),
    ...classesThatSet(logo.classList, /^(width|height|inline-size|block-size|color)$/),
    ...classesThatSet(logo.classList, RESIZE),
    ...classesThatSet(logo.classList, TINT),
    ...["width", "height"].filter((side) => (logo.getAttribute(side) ?? LIBRARY_SIZE) !== LIBRARY_SIZE).map((side) => `${side}=${logo.getAttribute(side)}`),
    ...[avatar, fallback, logo].filter((el) => el.hasAttribute("style")).map((el) => `style="${el.getAttribute("style")}"`),
  ];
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
      expect(logoColor(avatar)).toBe(valueOf("text-foreground", "color"));
      // No part of the logo has a colour of its own.
      const painted = ["fill", "stroke", "color", "opacity", "class", "style"];
      expect([...logo.querySelectorAll("*")].flatMap((part) => painted.filter((name) => part.hasAttribute(name)))).toEqual([]);
      expect(["stroke", "color", "opacity"].filter((name) => logo.hasAttribute(name))).toEqual([]);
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
  const SIZE = /^([\w-]+:)*!?((min-|max-)?[hw]|size|scale)-(?!full$)/;
  /** A class that makes the box smaller in which the logo takes its share. */
  const INSET = /^([\w-]+:)*!?(p[xytrbl]?-|border($|-(\d|\[|[xytrbl]($|-)))|scale-)/;

  type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement;
  const isJsx = (node: ts.Node): node is JsxNode => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
  const opening = (node: JsxNode) => (ts.isJsxElement(node) ? node.openingElement : node);
  const tagOf = (node: JsxNode) => opening(node).tagName.getText();
  const attribute = (node: JsxNode, name: string) =>
    opening(node).attributes.properties.find(
      (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name,
    );
  const classesOf = (node: JsxNode) =>
    [...(attribute(node, "className")?.getText().matchAll(/["'`]([^"'`]*)["'`]/g) ?? [])].flatMap((m) => m[1]!.split(/\s+/));

  /** The value or the function that a name stands for at this place, from the same file. */
  function declarationOf(name: ts.Identifier): ts.Node | undefined {
    for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
      // A parameter hides a name of the scopes around it, and its value comes from another place.
      if (ts.isFunctionLike(scope) && scope.parameters.some((p) => new RegExp(`\\b${name.text}\\b`).test(p.name.getText()))) return undefined;
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name.text) return statement.body;
        if (!ts.isVariableStatement(statement)) continue;
        const found = statement.declarationList.declarations.find((d) => d.name.getText() === name.text);
        if (found) return found.initializer;
      }
    }
    return undefined;
  }

  /** The outermost elements that a node can draw. It follows a name, a called function and a component of the same file. */
  function drawnBy(node: ts.Node, seen = new Set<ts.Node>()): JsxNode[] {
    if (seen.has(node)) return [];
    seen.add(node);
    const follow = (name: ts.Node) => {
      const value = ts.isIdentifier(name) ? declarationOf(name) : undefined;
      return value ? drawnBy(value, seen) : [];
    };
    if (isJsx(node)) return [node, ...follow(opening(node).tagName)];
    if (ts.isPropertyAccessExpression(node)) return drawnBy(node.expression, seen);
    if (ts.isIdentifier(node)) return follow(node);
    const drawn: JsxNode[] = [];
    ts.forEachChild(node, (child) => void drawn.push(...drawnBy(child, seen)));
    return drawn;
  }

  /** True for an expression with the name of a logo or an icon, also when its value comes from another file. */
  function namesLogo(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && /logo|icon|glyph|emblem/i.test(node.text)) return true;
    return ts.forEachChild(node, (child) => namesLogo(child) || undefined) ?? false;
  }

  function findingsIn(file: string, text: string): string[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const findings: string[] = [];
    const report = (node: ts.Node, message: string) =>
      findings.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${message}`);

    const visit = (node: ts.Node) => {
      if (ts.isJsxElement(node)) {
        const drawn = node.children.flatMap((child) => drawnBy(child));
        const classes = classesOf(node);
        if (tagOf(node) === "AvatarFallback") {
          const holdsLogo = drawn.length > 0 || node.children.some((child) => ts.isJsxExpression(child) && namesLogo(child));
          if (classes.some((c) => /^!?(\[&[^\]]*svg[^\]]*\]|\*\*?):/.test(c))) {
            report(node, "AVATAR_LOGO_CLASS alone gives the logo in an avatar its size and its colour");
          }
          if (holdsLogo && !/\bAVATAR_LOGO_CLASS\b/.test(attribute(node, "className")?.getText() ?? "")) {
            report(node, "a logo in an avatar needs AVATAR_LOGO_CLASS on the AvatarFallback");
          }
          if (holdsLogo && classes.some((c) => INSET.test(c))) {
            report(node, "a logo in an avatar takes its share of the whole circle, without a padding or a border");
          }
          for (const logo of drawn) {
            if (["size", "width", "height", "style"].some((name) => attribute(logo, name)) || classesOf(logo).some((c) => SIZE.test(c))) {
              report(logo, "a logo in an avatar states no size of its own");
            }
            if (/^[a-z]/.test(tagOf(logo)) && tagOf(logo) !== "svg") {
              report(logo, "a logo in an avatar stands directly in the AvatarFallback, because the class reaches no deeper");
            }
          }
        }
        if (classes.includes("rounded-full") && classes.some((c) => SIZE.test(c)) && drawn.some((d) => LOGO.test(tagOf(d)))) {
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

  const count = (jsx: string, before = "") => findingsIn("x.tsx", `${before}; const x = ${jsx};`).length;
  const fallback = (logo: string, className = "AVATAR_LOGO_CLASS") => `<AvatarFallback className={${className}}>${logo}</AvatarFallback>`;

  it.each([
    ["an icon by its name", "<AvatarFallback>{icon ?? initials}</AvatarFallback>"],
    ["an element", "<AvatarFallback><CinatraLogo /></AvatarFallback>"],
    ["a name that stands for an element", "<AvatarFallback>{picture}</AvatarFallback>", "const picture = <CinatraLogo />"],
  ])("is found when it leaves the share out: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(1);
  });

  it.each([
    ["a class", fallback('<CinatraLogo className="size-3" />')],
    ["a height", fallback('<CinatraLogo className="h-3" />')],
    ["a property", fallback("<SiAnthropic size={12} />")],
    ["a style", fallback("<SiAnthropic style={{ height: 12 }} />")],
    ["in an expression", fallback("{ready ? <SiAnthropic size={12} /> : initials}")],
    ["behind a name", fallback("{icon ?? initials}"), "const icon = <SiAnthropic size={12} />"],
    ["behind a function", fallback("{icon ?? initials}"), "function iconOf(h) { if (h) return <SiAnthropic size={12} />; return null; } const icon = iconOf(handle)"],
    ["in a component of the file", fallback("<Mark />"), 'function Mark() { return <svg className="size-3" />; }'],
    ["a second class on the fallback", fallback("<GoogleIcon />", 'cn(AVATAR_LOGO_CLASS, "[&>svg]:size-5")')],
    ["a padding on the fallback", fallback("<GoogleIcon />", 'cn(AVATAR_LOGO_CLASS, "p-1")')],
    ["an element around the logo", fallback("<span><GoogleIcon /></span>")],
    ["a circle built by hand", '<div className="flex h-10 w-10 rounded-full"><GoogleIcon className="h-5 w-5" /></div>'],
    ["a circle built by hand, behind a name", '<div className="size-10 rounded-full">{icon}</div>', "const icon = <GoogleIcon />"],
  ])("is found when it gets a second size: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(1);
  });

  it.each([
    ["the shared share", fallback("<CinatraLogo />")],
    ["the shared share behind a name", fallback("{icon ?? initials}"), "const icon = <SiAnthropic />"],
    ["another element with the same name in another function", fallback("{icon ?? initials}"), "function Row() { const icon = <Bell className=\"size-3\" />; return icon; }"],
    ["the initials of a person", "<AvatarFallback>{userInitials(user)}</AvatarFallback>"],
    ["one letter", "<AvatarFallback>{letter}</AvatarFallback>"],
    ["a text", '<AvatarFallback className="text-lg">AB</AvatarFallback>'],
    ["a circle without a logo", '<div className="size-10 rounded-full"><Bell className="size-5" /></div>'],
  ])("is not found by mistake: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(0);
  });
});
