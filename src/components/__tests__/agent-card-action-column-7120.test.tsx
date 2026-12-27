// @vitest-environment jsdom
/**
 * cinatra#7120 — the action column of the agent card and of the assistant row.
 *
 * The design draws this card (app-extensions, "Agent card (All Agents)") with a
 * 208px action column, the two text links with a 4px side padding and a 13px
 * play glyph. At the installed card (176px) and the link button size (12px side
 * padding) the pair "Settings" + "More details" is wider than the column and
 * runs onto both borders.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/marketplace-detail-actions", () => ({
  getAgentMarketplaceDetailAction: async () => ({ status: "error", message: "stub" }),
}));

import { AgentAllCard } from "@/components/extensions/agent-all-card";
import { InstalledExtensionCard } from "@/components/extensions/installed-extension-card";
import { ScopeAssistantsTab } from "@/components/scope-surfaces/scope-assistants-tab";

const host = (html: string) => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
};
const classes = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/);

const agentCard = () =>
  host(
    renderToStaticMarkup(
      <AgentAllCard
        row={{
          key: "a",
          name: "Draft Writer",
          description: "Writes drafts.",
          host: "local",
          runHref: "/agents/acme/draft-writer/new",
          packageName: "@acme/draft-writer",
          detailHref: "/configuration/marketplace/acme/draft-writer",
          settingsHref: "/workspace/agents/acme/draft-writer/settings",
        }}
      />,
    ),
  );

const assistantCards = () =>
  host(
    renderToStaticMarkup(
      <ScopeAssistantsTab
        rows={[
          {
            key: "s",
            packageName: "@acme/site-assistant",
            vendor: "acme",
            slug: "site-assistant",
            version: null,
            status: "active",
            displayName: "Site Assistant",
            description: null,
            remoteCapable: true,
            chatHref: "/chat",
            settingsHref: "/teams/t/assistants/acme/site-assistant/settings",
            remoteInstances: [
              {
                instanceId: "site-1",
                name: "Marketing site",
                localChatHref: "/chat?site=site-1",
                remoteHref: "https://site.example/wp-admin",
              },
            ],
          },
        ]}
      />,
    ),
  );

/** The column is the parent of the Settings + More details row. */
const linkRow = (card: Element, slot: string) => card.querySelector(`[data-slot="${slot}"]`)!.parentElement!;

describe("the action column of the agent and assistant cards", () => {
  it.each([
    ["agent", agentCard, "agent-card-settings"],
    ["assistant", assistantCards, "scope-assistant-settings"],
  ] as const)("%s card: 208px column and 4px side padding on both text links", (_n, draw, slot) => {
    const row = linkRow(draw(), slot);
    expect(classes(row.parentElement)).toContain("lg:w-[208px]");
    expect(classes(row.parentElement)).not.toContain("md:w-[176px]");
    expect(classes(row)).toEqual(expect.arrayContaining(["[&>a]:px-1", "[&>button]:px-1"]));
  });

  it.each([
    ["agent", agentCard],
    ["assistant", assistantCards],
  ] as const)("%s card: the three panels stand side by side only from lg, where all three fit", (_n, draw) => {
    const card = draw().querySelector('[data-slot="installed-extension-card"]');
    expect(classes(card)).toContain("lg:flex-row");
    expect(classes(card)).not.toContain("md:flex-row");
  });

  it("draws the play glyph at the 13px of the design", () => {
    const icon = agentCard().querySelector("svg.lucide-play");
    expect(classes(icon)).toContain("size-3.25");
  });

  it("wraps a connected site and its two buttons inside the column", () => {
    const pair = assistantCards().querySelector('[data-slot="scope-assistant-remote-chat"]')!.parentElement!;
    expect(classes(pair)).toEqual(expect.arrayContaining(["flex-wrap", "justify-center"]));
  });

  it("leaves the installed extension card at its own 176px column", () => {
    const card = host(
      renderToStaticMarkup(
        <InstalledExtensionCard
          name="Mail"
          accentColor="olive"
          emblem={null}
          kindLabel="Connector"
          actions={<span data-slot="probe">x</span>}
        />,
      ),
    );
    expect(classes(card.querySelector('[data-slot="probe"]')!.parentElement)).toContain("md:w-[176px]");
  });
});
