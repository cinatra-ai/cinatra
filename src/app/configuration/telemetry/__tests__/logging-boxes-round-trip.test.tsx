// The logging boxes of Configuration > Telemetry: the real page draws them, the fields it drew are posted to the real
// save action, and the page is drawn a second time from what is stored then. The session, the connectors, the store,
// the notices and the functions of Next are stand-ins. No browser runs here.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: {} as Record<string, boolean>,
  absent: new Set<string>(),
  readOnly: new Set<string>(),
  saves: [] as string[],
  mcpWrites: [] as unknown[],
  revalidated: [] as string[],
  config: {} as Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: (path: string) => h.revalidated.push(path), revalidateTag: vi.fn(), unstable_noStore: vi.fn() }));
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

/** The two connectors that do not offer the save that all others offer in the same way. */
const NO_SAVE = ["linkedin", "wordpress"];

const reader = (id: string) => () => ({ enabled: h.stored[id] === true, directory: `/logs/${id}` });
const writer = (id: string) => async (enabled: boolean) => {
  h.saves.push(id);
  h.stored[id] = enabled;
};
const surface = (id: string) => {
  if (h.absent.has(id) || NO_SAVE.includes(id)) return null;
  const readable = { providerId: id, getLoggingSettings: reader(id) };
  return h.readOnly.has(id) ? readable : { ...readable, saveLoggingSettings: writer(id) };
};

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => surface(id),
  requireLlmProviderSurface: (id: string) => surface(id),
  listLlmProviderSurfaces: () => [],
}));
vi.mock("@/lib/connector-client-providers", () => ({
  resolveLinkedInConnectionClient: () => (h.absent.has("linkedin") ? null : { getLoggingSettings: reader("linkedin") }),
  resolveWordPressInstanceAdmin: () => (h.absent.has("wordpress") ? null : { getWordPressLoggingSettings: reader("wordpress") }),
  requireWordPressInstanceAdmin: vi.fn(),
}));
// The settings of the two MCP logs live in the connector config store.
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => h.config[key] ?? fallback,
  updateConnectorConfigInDatabase: (key: string, change: (stored: object) => object) => {
    h.config[key] = change((h.config[key] as object | undefined) ?? {});
    // What the change sets by itself.
    h.mcpWrites.push(change({}));
  },
}));

import { requireAdminSession } from "@/lib/auth-session";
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

const names = async () => [...(await boxes()).keys()];
const ticked = async () => [...(await boxes())].filter(([, on]) => on).map(([name]) => name);
/** The boxes whose setting the page can save. */
const savable = async () => (await names()).filter((name) => !NO_SAVE.some((id) => name === `${id}LoggingEnabled`));

/** Posts the form as a browser does: a ticked box sends its name with "on", an empty box sends nothing. */
async function post(boxesTicked: string[]) {
  const form = new FormData();
  for (const [name, value] of drawnHidden) form.append(name, value);
  for (const name of boxesTicked) form.set(name, "on");
  await saveDevelopmentLoggingAction(form);
}

/** Empties both stores. */
function forgetStored() {
  h.stored = {};
  h.config = {};
}

beforeEach(() => {
  forgetStored();
  h.absent.clear();
  h.readOnly.clear();
  h.saves = [];
  h.mcpWrites = [];
  h.revalidated = [];
});

describe("the logging boxes of Configuration > Telemetry", () => {
  it("draws eight boxes when every connector is active", async () => {
    expect(await boxes()).toHaveProperty("size", 8);
  });

  it("draws every box ticked that was saved ticked", async () => {
    const names = await savable();
    await post(names);
    expect(await ticked()).toEqual(names);
  });

  it.each([true, false])("changes one box alone to %s, for each box that has a save, and writes no other setting", async (on) => {
    const all = await savable();
    for (const one of all) {
      const others = on ? [] : all.filter((name) => name !== one);
      forgetStored();
      await boxes();
      if (!on) await post(all);
      h.saves = [];
      h.mcpWrites = [];
      expect(await ticked(), one).toEqual(on ? [] : all);

      await post(on ? [one] : others);
      expect(await ticked(), one).toEqual(on ? [one] : others);
      const isMcp = one.startsWith("mcp");
      expect(h.saves, one).toEqual(isMcp ? [] : [one.replace("LoggingEnabled", "")]);
      expect(h.mcpWrites, one).toEqual(
        isMcp ? [{ [one === "mcpServerLoggingEnabled" ? "serverLoggingEnabled" : "clientLoggingEnabled"]: on }] : [],
      );
    }
  });

  it("keeps the setting of a connector that became active after the page was drawn", async () => {
    h.stored = { openai: true };
    h.absent.add("openai");
    const names = await savable();
    h.absent.clear();
    await post(names);
    expect(await ticked()).toEqual(await savable());
  });

  it("saves the other boxes when a connector is absent", async () => {
    h.absent.add("wordpress").add("openai");
    const names = await savable();
    expect(names).toHaveLength(5);
    await post(names);
    expect(await ticked()).toEqual(names);
  });

  it("fails for the changed box of a connector that went away after the page was drawn, and saves the others", async () => {
    const names = await savable();
    h.absent.add("openai");
    await expect(post(names)).rejects.toThrow('No active connector saves the log "openai".');
    h.absent.clear();
    expect(await ticked()).toEqual(names.filter((name) => name !== "openaiLoggingEnabled"));
  });

  it("changes from the MCP client log to the MCP server log in one write", async () => {
    await boxes();
    await post(["mcpClientLoggingEnabled"]);
    await boxes();
    await post(["mcpServerLoggingEnabled"]);
    expect(h.mcpWrites).toEqual([
      { clientLoggingEnabled: true },
      { serverLoggingEnabled: true, clientLoggingEnabled: false },
    ]);
  });

  it.each([["mcpServerLoggingEnabled", "mcpClientLoggingEnabled"], ["mcpClientLoggingEnabled", "mcpServerLoggingEnabled"]])("keeps %s on when only %s is changed", async (kept, changed) => {
    await boxes();
    await post([kept]);
    await boxes();
    await post([kept, changed]);
    expect((await ticked()).sort()).toEqual([kept, changed].sort());
  });

  it("fails for a changed box when its connector offers no save, and saves the others", async () => {
    h.readOnly.add("gemini");
    const names = await savable();
    await expect(post(names)).rejects.toThrow('No active connector saves the log "gemini".');
    expect(await ticked()).toEqual(names.filter((name) => name !== "geminiLoggingEnabled"));
  });

  it.each(NO_SAVE.flatMap((id) => [{ id, drawn: true }, { id, drawn: false }]))("fails for the $id box when it was drawn ticked: $drawn and then changed, and saves the others", async ({ id, drawn }) => {
    h.stored = { [id]: drawn };
    await boxes();
    const others = ["openaiLoggingEnabled"];
    await expect(post(drawn ? others : [...others, `${id}LoggingEnabled`])).rejects.toThrow(`No active connector saves the log "${id}".`);
    // The page is drawn a second time: this log as before, the other one as saved.
    expect(await ticked()).toEqual(expect.arrayContaining(others));
    expect((await boxes()).get(`${id}LoggingEnabled`)).toBe(drawn);
  });

  it.each(NO_SAVE.flatMap((id) => [{ id, drawn: true }, { id, drawn: false }]))("does not fail for the $id box that stays as it was drawn (ticked: $drawn)", async ({ id, drawn }) => {
    h.stored = { [id]: drawn };
    await boxes();
    const wanted = ["openaiLoggingEnabled", ...(drawn ? [`${id}LoggingEnabled`] : [])];
    await post(wanted);
    expect(await ticked()).toEqual((await names()).filter((name) => wanted.includes(name)));
    expect(h.saves).toEqual(["openai"]);
  });

  it("asks Next to draw the page anew", async () => {
    await boxes();
    await post([]);
    expect(h.revalidated).toContain("/configuration/telemetry");
  });

  it("asks Next to draw the page anew also when the save fails", async () => {
    await boxes();
    await expect(post(["linkedinLoggingEnabled"])).rejects.toThrow();
    expect(h.revalidated).toContain("/configuration/telemetry");
  });

  it.each([
    { id: "made-up", shown: "logsShownEmpty", ticks: ["made-upLoggingEnabled"] },
    { id: "constructor", shown: "logsShownTicked", ticks: [] },
  ])("refuses the id '$id' that no log of an active connector has, and passes it to no connector", async ({ id, shown, ticks }) => {
    h.absent.add(id);
    drawnHidden = [[shown, id]];
    await expect(post(ticks)).rejects.toThrow(`No active connector saves the log "${id}".`);
    expect(h.saves).toEqual([]);
    expect(h.mcpWrites).toEqual([]);
  });

  it("passes a ticked box to no connector when the form did not show it", async () => {
    const all = await names();
    drawnHidden = [];
    await post(all);
    expect(h.saves).toEqual([]);
    expect(h.mcpWrites).toEqual([]);
  });

  it("saves nothing for a person who is not an administrator", async () => {
    const names = await savable();
    vi.mocked(requireAdminSession).mockRejectedValueOnce(new Error("not an administrator"));
    await expect(post(names)).rejects.toThrow("not an administrator");
    expect(h.saves).toEqual([]);
    expect(h.mcpWrites).toEqual([]);
  });
});
