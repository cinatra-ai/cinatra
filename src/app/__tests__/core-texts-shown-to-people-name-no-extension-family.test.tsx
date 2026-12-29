/**
 * cinatra#5375: texts that core shows to people name no extension family.
 *
 * - The assistants page's tag help names no assistant handle: the field above
 *   it already shows the handle of the assistant that the card is for.
 * - The development page's email safety copy still names one family in two
 *   places, recorded below. Without the word each sentence would speak of every
 *   outgoing email, which is another statement.
 * - The refusal of a custom sender address still names one too, recorded below.
 *
 * The recorded lists only shrink: a new place fails, and a place that is gone
 * has to leave its list.
 */
// red-first-pin: the development page's email safety copy names a family only in its recorded places in development mode
// red-first-pin: the development page's email safety copy names a family only in its recorded places outside development mode
// red-first-pin: the sentences of the email system name a family only in the one recorded place
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/app/configuration/assistants/actions", () => ({ renameAssistantTagAction: vi.fn() }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: vi.fn(async () => ({})) }));
vi.mock("@/lib/email-system", () => ({
  getEmailSystemDevelopmentSettings: () => ({ developmentModeEnabled: false, overrideRecipientEmail: "" }),
}));
vi.mock("@/components/page-header", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/components/settings-tab-nav", () => ({ SettingsTabNav: () => null }));
vi.mock("@/app/configuration/development/save-development-form", () => ({
  SaveEmailSafetyForm: ({ children }: { children: ReactNode }) => <form>{children}</form>,
}));
vi.mock("@/app/configuration/development/tunnel-tab", () => ({ TunnelTabContent: () => null }));
vi.mock("@/app/configuration/development/extensions-tab", () => ({ ExtensionsTabContent: () => null }));

import { AssistantsTable } from "@/app/configuration/assistants/assistants-table";
import type { AssistantAdminRow } from "@/lib/assistant-admin-registry";
import SettingsDevelopmentPage from "@/app/configuration/development/page";

/** cinatra#5375: `src/app/configuration/development/page.tsx`: the card's description, and before it the notice that only stands outside development mode. */
const RECORDED_EMAIL_SAFETY_PLACES = {
  "in development mode": ["outgoing campaign and test emails"],
  "outside development mode": ["outgoing campaign emails", "outgoing campaign and test emails"],
};

/** cinatra#5375: `src/lib/email-system.ts`, the refusal of a sender address that a connector cannot use. */
const RECORDED_EMAIL_SYSTEM_SENTENCES = ["${activeConnector.name} does not support sending from a campaign-defined sender email."];

/** What a person reads in rendered markup: the text, a field's example and a tooltip. Tags dropped, entities and spaces folded. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*?\s(?:placeholder|title|aria-label|alt)="[^>]*>/g, (tag) =>
      [...tag.matchAll(/\s(?:placeholder|title|aria-label|alt)="([^"]*)"/g)].map(([, value]) => ` ${value} `).join(""))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** An assistant that a made-up extension installs. */
const EXAMPLE_ASSISTANT = {
  assistantUserId: "assistant-1",
  username: null,
  email: null,
  clientId: null,
  handle: "notes",
  origin: "extension",
  packageName: "@example-org/notes-agent",
  displayName: "Notes",
  isBuiltin: false,
  isExtensionOwned: true,
  installStatus: "active",
  launchKind: null,
  instanceCount: null,
  delivery: "inline",
  deliveryReady: true,
  webhookConfigured: false,
  preferredTag: null,
  preferredTagState: "none",
  aliases: [],
} as unknown as AssistantAdminRow;

describe("cinatra#5375: core texts shown to people name no extension family", () => {
  it("the assistants page's tag help names no handle of any assistant", () => {
    const text = visibleText(renderToStaticMarkup(<AssistantsTable rows={[EXAMPLE_ASSISTANT]} />));
    expect(text).toContain("The tag people type in chat to @-mention this assistant. Change it any time.");
    // An "@" followed by a handle anywhere in the card's text: the field shows
    // the handle as its value (without "@"), so the text names none.
    expect(text.match(/@[a-z0-9][\w.-]*/gi) ?? []).toEqual([]);
  });

  it.each([
    ["in development mode", "development"],
    ["outside development mode", undefined],
  ] as const)("the development page's email safety copy names a family only in its recorded places %s", async (name, mode) => {
    vi.stubEnv("CINATRA_RUNTIME_MODE", mode);
    vi.stubEnv("APP_RUNTIME_MODE", undefined);
    try {
      const page = await SettingsDevelopmentPage({ searchParams: Promise.resolve({ tab: "email" }) });
      const text = visibleText(renderToStaticMarkup(page));
      // The page is really drawn for this mode.
      expect(text.includes("The form below is read-only.")).toBe(mode === undefined);
      const recorded = RECORDED_EMAIL_SAFETY_PLACES[name];
      expect(text.match(/\w+ campaigns?( and \w+)? \w+/gi) ?? []).toEqual(recorded);
      expect(text.match(/campaign/gi) ?? []).toHaveLength(recorded.length);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the sentences of the email system name a family only in the one recorded place", () => {
    const file = path.resolve(__dirname, "../../lib/email-system.ts");
    // Every text of the file that has a space in it, wherever it stands: in an
    // error, in a constant, in a returned value. A key such as "campaignId" is no
    // sentence. A text that the file takes from another file is not read.
    const sentences: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) sentences.push(node.getText().slice(1, -1));
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
    expect(sentences).toContain("No connected email connector is available.");
    expect(sentences.filter((text) => /\s/.test(text) && /\bcampaigns?\b/i.test(text))).toEqual(RECORDED_EMAIL_SYSTEM_SENTENCES);
  });
});
