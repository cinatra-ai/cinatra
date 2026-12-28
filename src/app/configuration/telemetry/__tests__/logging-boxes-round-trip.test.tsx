// The logging boxes of Configuration > Telemetry, from the page to the store and back: the real page draws them,
// their real field names are posted to the real save action, and each setting is then what its box said. Only the
// session and the stores behind the settings are replaced.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: {} as Record<string, boolean>,
  absent: new Set<string>(),
  config: {} as Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), usePathname: () => "/configuration/telemetry" }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin" } })),
  requireAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(() => true),
  resolveOrgRoleForSession: vi.fn(),
  getActorContext: vi.fn(),
}));
vi.mock("@/context/notification-context", () => ({ useNotify: () => ({ addNotification: vi.fn() }) }));
vi.mock("@/components/settings-tab-nav", () => ({ SettingsTabNav: () => null }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));

const reader = (id: string) => () => ({ enabled: h.stored[id] === true, directory: `/logs/${id}` });
const writer = (id: string) => async (enabled: boolean) => {
  h.stored[id] = enabled;
};
// Only the connectors that exist: a wrong id finds nothing, as in the product.
const CONNECTORS = ["apollo", "gemini", "openai", "anthropic", "linkedin"];
const surface = (id: string) => (h.absent.has(id) || !CONNECTORS.includes(id) ? null : { providerId: id, getLoggingSettings: reader(id), saveLoggingSettings: writer(id) });

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => surface(id),
  requireLlmProviderSurface: (id: string) => surface(id),
  listLlmProviderSurfaces: () => [],
}));
vi.mock("@/lib/connector-client-providers", () => ({
  resolveLinkedInConnectionClient: () => surface("linkedin"),
  resolveWordPressInstanceAdmin: () =>
    h.absent.has("wordpress") ? null : { getWordPressLoggingSettings: reader("wordpress"), saveWordPressLoggingSettings: writer("wordpress") },
  requireWordPressInstanceAdmin: vi.fn(),
}));
// The suite's config puts a stand-in in place of this module.
vi.mock("@/lib/logging", async () => await vi.importActual("../../../../lib/logging"));
// The host's own settings (MCP, and the value the Anthropic log writer reads) live in the connector config store.
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  ANTHROPIC_LOGGING_CONFIG_KEY: "anthropic-logging",
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => h.config[key] ?? fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    h.config[key] = value;
    if (key === "anthropic-logging") h.stored.anthropic = (value as { enabled: boolean }).enabled;
  },
}));

import SettingsTelemetryPage from "@/app/configuration/telemetry/page";
import { saveDevelopmentLoggingAction } from "@/app/campaigns/actions";

/** The hidden fields of the page as it was drawn last: a browser sends them with every save. */
let drawnHidden: [string, string][] = [];

/** The boxes the page draws now: field name, and whether it is ticked. */
async function boxes(): Promise<Map<string, boolean>> {
  const html = renderToStaticMarkup((await SettingsTelemetryPage({})) as React.ReactElement);
  drawnHidden = [...html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map(([tag]): [string, string] => [/name="([^"]+)"/.exec(tag)![1], /value="([^"]*)"/.exec(tag)![1]]);
  const inputs = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
  return new Map(inputs.map((tag): [string, boolean] => [/name="([^"]+)"/.exec(tag)![1], /\schecked=/.test(tag)]));
}

/** Posts the form as a browser does: a ticked box sends its name with "on", an empty box sends nothing. */
async function post(ticked: string[]) {
  const form = new FormData();
  for (const [name, value] of drawnHidden) form.append(name, value);
  for (const name of ticked) form.set(name, "on");
  await saveDevelopmentLoggingAction(form);
}

beforeEach(() => {
  h.stored = {};
  h.config = {};
  h.absent.clear();
});

describe("the logging boxes of Configuration > Telemetry", () => {
  it("draws a box for each of the eight logs", async () => {
    expect([...(await boxes()).keys()]).toEqual([
      ...["apolloLoggingEnabled", "geminiLoggingEnabled", "linkedinLoggingEnabled", "mcpServerLoggingEnabled"],
      ...["mcpClientLoggingEnabled", "openaiLoggingEnabled", "anthropicLoggingEnabled", "wordpressLoggingEnabled"],
    ]);
  });

  it("keeps every box ticked that was saved ticked", async () => {
    const names = [...(await boxes()).keys()];
    await post(names);
    expect(await boxes()).toEqual(new Map(names.map((name) => [name, true])));
  });

  it("saves each box alone, without a change to the others", async () => {
    const names = [...(await boxes()).keys()];
    for (const one of names) {
      await post([one]);
      expect(await boxes(), one).toEqual(new Map(names.map((name) => [name, name === one])));
    }
  });

  it("keeps the setting of a connector that became active after the page was drawn", async () => {
    h.stored = { wordpress: true, openai: true };
    h.absent.add("wordpress").add("openai");
    const names = [...(await boxes()).keys()];
    h.absent.clear();
    await post(names);
    expect(h.stored).toMatchObject({ wordpress: true, openai: true });
    expect([...(await boxes()).values()]).toEqual(Array(8).fill(true));
  });

  it("saves the other boxes when a connector is absent", async () => {
    h.absent.add("wordpress").add("openai");
    const names = [...(await boxes()).keys()];
    expect(names).toHaveLength(6);
    await post(names);
    expect(await boxes()).toEqual(new Map(names.map((name) => [name, true])));
  });
});
