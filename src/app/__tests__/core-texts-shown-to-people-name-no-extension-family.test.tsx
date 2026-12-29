/**
 * cinatra#5375: texts that core shows to people name no extension family.
 *
 * - The assistants page's tag help names no assistant handle: the field above
 *   it already shows the handle of the assistant that the card is for.
 * - The development page's email safety copy says what the override does: the
 *   host email system applies it to every outgoing email, not to the emails
 *   of one extension family.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

/** The visible text of rendered markup: tags dropped, entities and spaces folded. */
function visibleText(html: string): string {
  return html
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

  it("the development page's email safety copy speaks of every outgoing email", async () => {
    const previous = process.env.CINATRA_RUNTIME_MODE;
    delete process.env.CINATRA_RUNTIME_MODE;
    try {
      const page = await SettingsDevelopmentPage({ searchParams: Promise.resolve({ tab: "email" }) });
      const text = visibleText(renderToStaticMarkup(page));
      expect(text).toContain(
        "Email safety administration are only used in development mode. In production, outgoing emails are delivered to their stored recipient addresses without any override. The form below is read-only.",
      );
      expect(text).toContain(
        "In development mode, outgoing emails are redirected to one override address instead of the stored recipient addresses.",
      );
    } finally {
      if (previous === undefined) delete process.env.CINATRA_RUNTIME_MODE;
      else process.env.CINATRA_RUNTIME_MODE = previous;
    }
  });
});
