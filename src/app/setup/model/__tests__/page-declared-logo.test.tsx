/**
 * cinatra#4517 — the AI provider step draws the logo that each provider's
 * connector declares (`cinatra.logo`), not an icon from a table in core keyed
 * by the connector's slug.
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage src/app/setup/model/__tests__/page-declared-logo.test.tsx
 *
 * The step resolves provider → package (the LIVE capability registration) →
 * the manifest's declared logo, and draws it on the logo tile the /connectors
 * card uses (cinatra#5714: white in every palette, navy ink, the mark contained
 * at the 20px glyph size). A provider whose connector declares no logo keeps the
 * tile and shows the first letter of its name (spec app-extensions §I).
 *
 * renderToStaticMarkup over the server component with every heavy seam stubbed
 * (same mock-shape conventions as ./page-provider-cards.test.tsx). Tailwind is
 * not compiled here, so the class list that reaches the markup is the reading.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({ user: { id: "user-1", role: "admin" } }),
}));

// Fixture packages: the provider's LIVE registration names the package, the
// manifest holds what that package declared. Both are per-test state.
const packageByProvider: Record<string, string | null> = {};
const manifest: Record<string, { logo?: string | null; displayName?: string }> = {};

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: () => ({}),
  getLlmProviderSurfacePackageName: (provider: string) => packageByProvider[provider] ?? null,
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: manifest,
}));
const offered = await import("@/lib/offered-llm-providers");
vi.spyOn(offered, "wizardOfferedLlmProviders").mockReturnValue(["openai", "anthropic"]);
vi.mock("@/lib/setup-readiness-saga", () => ({
  readAnthropicMcpMode: () => "native",
}));
vi.mock("@/lib/setup-provider-commit", () => ({
  deriveSetupAiStepState: async () => ({
    ready: false,
    locked: false,
    credentialFresh: false,
    commitState: { kind: "absent" },
  }),
}));
vi.mock("@/app/setup/model/readiness-state", () => ({
  SETUP_CREDENTIAL_SAVE_STEP_ID: "credential-save",
  readSetupProviderSelection: () => null,
  readSetupReadinessFailure: () => null,
}));
vi.mock("@/app/setup/model/actions", () => ({
  selectSetupProviderAction: vi.fn(),
  continueSetupModelStepAction: vi.fn(),
  enableAnthropicNativeSkillDeliveryAction: vi.fn(),
}));
vi.mock("@/app/setup/model/openai-provider-step", () => ({
  SetupOpenAIProviderStep: () => <div data-testid="openai-step" />,
  isOpenAIConnectionReady: async () => false,
}));
vi.mock("@/app/setup/model/anthropic-provider-step", () => ({
  SetupAnthropicProviderStep: () => <div data-testid="anthropic-step" />,
  isAnthropicConnectionReady: async () => false,
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn().mockResolvedValue([]),
  getFirstIncompleteStep: vi.fn().mockReturnValue({ id: "ai", href: "/setup/model" }),
}));

const svgDataUri = (body: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${body}</svg>`,
  ).toString("base64")}`;
const LOGO_FIRST = svgDataUri('<path d="M2 2h20v20H2z"/>');
const LOGO_SECOND = svgDataUri('<circle cx="12" cy="12" r="10"/>');

async function renderAiPage(): Promise<string> {
  const { default: SetupAiPage } = await import("../page");
  const ui = (await SetupAiPage({
    searchParams: Promise.resolve({}),
  })) as ReactElement;
  return renderToStaticMarkup(ui);
}

function cardOf(html: string, provider: string): string {
  const match = new RegExp(
    `<button[^>]*data-testid="setup-provider-${provider}"[^>]*>([\\s\\S]*?)</button>`,
  ).exec(html);
  expect(match, `the ${provider} card renders`).not.toBeNull();
  return (match as RegExpExecArray)[1];
}

const tileOf = (card: string) => /<span[^>]*data-slot="connector-logo-tile"[^>]*>/.exec(card);
const classesOf = (card: string) =>
  (attr(tileOf(card)?.[0] ?? "", "class") ?? "").split(/\s+/);
// The letter, only when it is all that stands inside the tile.
const letterOf = (card: string) =>
  /data-slot="connector-logo-tile"[^>]*><span[^>]*>([^<]*)<\/span><\/span>/.exec(card)?.[1] ?? null;
const imgOf = (card: string) => /<img[^>]*>/.exec(card);
const attr = (tag: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1] ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(packageByProvider)) delete packageByProvider[key];
  for (const key of Object.keys(manifest)) delete manifest[key];
});

describe("SetupAiPage — each provider card draws the logo its connector declares (cinatra#4517)", () => {
  it("draws the declared logo of each provider on its own card", async () => {
    packageByProvider.openai = "@fixture/first-llm";
    packageByProvider.anthropic = "@fixture/second-llm";
    manifest["@fixture/first-llm"] = { logo: LOGO_FIRST };
    manifest["@fixture/second-llm"] = { logo: LOGO_SECOND };

    const html = await renderAiPage();

    const first = imgOf(cardOf(html, "openai"));
    const second = imgOf(cardOf(html, "anthropic"));
    expect(first, "the first provider card draws an image").not.toBeNull();
    expect(second, "the second provider card draws an image").not.toBeNull();
    expect(attr((first as RegExpExecArray)[0], "src")).toBe(LOGO_FIRST);
    expect(attr((second as RegExpExecArray)[0], "src")).toBe(LOGO_SECOND);
  });

  it("draws it on the white logo tile with the /connectors rules: navy ink, contained, 20px", async () => {
    packageByProvider.openai = "@fixture/first-llm";
    manifest["@fixture/first-llm"] = { logo: LOGO_FIRST };

    const card = cardOf(await renderAiPage(), "openai");

    const tile = tileOf(card);
    expect(tile, "the card draws the connector logo tile").not.toBeNull();
    const tileClasses = (attr((tile as RegExpExecArray)[0], "class") ?? "").split(/\s+/);
    expect(tileClasses).toContain("bg-logo-tile");
    expect(tileClasses).toContain("text-brand-navy");
    expect(tileClasses).not.toContain("bg-surface");
    expect(tileClasses, "the step draws the 32px tile").toContain("size-8");

    const img = imgOf(card);
    expect(img, "the tile holds the declared mark as an image").not.toBeNull();
    const imgTag = (img as RegExpExecArray)[0];
    expect((attr(imgTag, "class") ?? "").split(/\s+/)).toEqual(
      expect.arrayContaining(["size-5", "object-contain"]),
    );
    // The mark is decoration beside the provider's name, never a second label.
    expect(attr(imgTag, "alt")).toBe("");
    expect(attr(imgTag, "aria-hidden")).toBe("true");
  });
});

describe("SetupAiPage — a provider without a declared logo shows its first letter on the tile, whatever its package is called (cinatra#4517)", () => {
  // The leaves below are ones the host icon table still keys. Before this
  // change the step looked the package leaf up in that table and borrowed the
  // mark it found; it must read the declaration only.
  it("a connector that declares no logo shows the first letter of its name, as a capital, and no mark", async () => {
    packageByProvider.openai = "@fixture/github-connector";
    manifest["@fixture/github-connector"] = { displayName: "github Fixture" };

    const card = cardOf(await renderAiPage(), "openai");

    expect(letterOf(card)).toBe("G");
    expect(classesOf(card)).toContain("size-8");
    expect(imgOf(card)).toBeNull();
    expect(card).not.toContain("<svg");
  });

  it("a connector that is not in the manifest (installed at run time) shows the first letter of the card's label, and no mark", async () => {
    packageByProvider.anthropic = "@fixture/plane-connector";

    const card = cardOf(await renderAiPage(), "anthropic");

    expect(letterOf(card)).toBe("A");
    expect(classesOf(card)).toContain("size-8");
    expect(imgOf(card)).toBeNull();
    expect(card).not.toContain("<svg");
  });
});

describe("the provider step does not use the host icon table (cinatra#4517)", () => {
  const STEP_DIR = path.join(process.cwd(), "src/app/setup/model");
  const stepSources = readdirSync(STEP_DIR)
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => ({ name, text: readFileSync(path.join(STEP_DIR, name), "utf8") }));

  it("no file of the step imports the icon table or its lookups", () => {
    expect(stepSources.map((s) => s.name)).toContain("page.tsx");
    for (const { name, text } of stepSources) {
      expect(text, `${name} imports the host icon table`).not.toMatch(
        /["'][^"'\n]*\bconnector-brand-icons["']/,
      );
      expect(text, `${name} calls an icon lookup`).not.toMatch(
        /\b(connectorBrandIcon|iconForSlug|ICON_BY_SLUG)\b/,
      );
    }
  });
});
