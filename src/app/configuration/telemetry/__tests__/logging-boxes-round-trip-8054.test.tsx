// The logging boxes of Configuration > Telemetry: the real page draws them, the fields it drew are posted to the real
// save action, and the page is drawn a second time from what is stored then. The session, the connectors, the store,
// the notices and the functions of Next are stand-ins. No browser runs here.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** The setting of each connector, by the id of its log. */
  stored: {} as Record<string, boolean>,
  /** The stored row of the two MCP logs. */
  mcpRow: {} as Record<string, unknown>,
  absent: new Set<string>(),
  /** Whether the LinkedIn connector offers its save to core. The pinned version does not, its newest version does. */
  linkedinSaves: false,
  saves: [] as string[],
  mcpWrites: [] as unknown[],
  revalidated: [] as string[],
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

const reader = (id: string) => () => ({ enabled: h.stored[id] === true, directory: `/logs/${id}` });
const writer = (id: string) => async (enabled: boolean) => {
  h.saves.push(id);
  h.stored[id] = enabled;
};
const surface = (id: string) => {
  if (h.absent.has(id) || id === "wordpress" || (id === "linkedin" && !h.linkedinSaves)) return null;
  return { providerId: id, getLoggingSettings: reader(id), saveLoggingSettings: writer(id) };
};

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => surface(id),
  requireLlmProviderSurface: (id: string) => surface(id),
  listLlmProviderSurfaces: () => [],
}));
vi.mock("@/lib/connector-client-providers", () => ({
  resolveLinkedInConnectionClient: () => (h.absent.has("linkedin") ? null : { getLoggingSettings: reader("linkedin") }),
  resolveWordPressInstanceAdmin: () =>
    h.absent.has("wordpress") ? null : { getWordPressLoggingSettings: reader("wordpress"), saveWordPressLoggingSettings: writer("wordpress") },
  requireWordPressInstanceAdmin: vi.fn(),
}));
// The row of the two MCP logs lives in the connector config store. Any other row that core itself writes there counts as
// a save of that name.
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  // Core wrote this row itself before #8054.
  ANTHROPIC_LOGGING_CONFIG_KEY: "anthropic-logging",
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => (key === "mcp_logging" ? h.mcpRow : fallback),
  writeConnectorConfigToDatabase: (key: string, value: Record<string, unknown>) => {
    if (key === "mcp_logging") h.mcpRow = value;
    else h.saves.push(key);
  },
}));
vi.mock("@/lib/connector-config-update", () => ({
  updateConnectorConfigInDatabase: (key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
    if (key !== "mcp_logging") throw new Error(`unexpected row ${key}`);
    h.mcpRow = change(h.mcpRow);
    // What the change sets by itself.
    h.mcpWrites.push(change({}));
  },
}));

// The test setup puts a stub in the place of this module. Here it is the real one.
vi.mock("@/lib/logging", () => vi.importActual("../../../../lib/logging"));

import { requireAdminSession } from "@/lib/auth-session";
import SettingsTelemetryPage from "@/app/configuration/telemetry/page";
import { saveDevelopmentLoggingAction } from "@/app/campaigns/actions";

/** The boxes in the order of the page. */
const ALL = ["apollo", "gemini", "linkedin", "mcpServer", "mcpClient", "openai", "anthropic", "wordpress"];
/** The boxes the page can save with the pinned connectors. */
const SAVABLE = ALL.filter((id) => id !== "linkedin");
const field = (id: string) => `${id}LoggingEnabled`;

/** The hidden fields of the page as it was drawn last: a browser sends them with every save. */
let drawnHidden: [string, string][] = [];

const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)![1];

/** Draws the page and returns its boxes: field name, and whether it is ticked. */
async function draw(): Promise<Map<string, boolean>> {
  const html = renderToStaticMarkup((await SettingsTelemetryPage({})) as React.ReactElement);
  drawnHidden = (html.match(/<input[^>]*type="hidden"[^>]*>/g) ?? []).map((tag): [string, string] => [attribute(tag, "name"), attribute(tag, "value")]);
  const boxes = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
  return new Map(boxes.map((tag): [string, boolean] => [attribute(tag, "name"), /\schecked=/.test(tag)]));
}

const ticked = async () => [...(await draw())].filter(([, on]) => on).map(([name]) => name);

/** Posts the form that was drawn last as a browser does: a ticked box sends its name with "on", an empty box sends nothing. */
async function post(ids: string[]) {
  const form = new FormData();
  for (const [name, value] of drawnHidden) form.append(name, value);
  for (const id of ids) form.set(field(id), "on");
  await saveDevelopmentLoggingAction(form);
}

/** Stores these logs on and all others off. */
function store(ids: string[]) {
  h.stored = Object.fromEntries(ALL.map((id) => [id, ids.includes(id)]));
  h.mcpRow = { serverLoggingEnabled: ids.includes("mcpServer"), clientLoggingEnabled: ids.includes("mcpClient") };
}

beforeEach(() => {
  store([]);
  h.absent.clear();
  h.linkedinSaves = false;
  h.saves = [];
  h.mcpWrites = [];
  h.revalidated = [];
});

describe("the logging boxes of Configuration > Telemetry (#8054)", () => {
  // red-first-pin: the logging boxes of Configuration > Telemetry (#8054) draws one box for each of the eight logs, in this order
  it("draws one box for each of the eight logs, in this order", async () => {
    expect([...(await draw()).keys()]).toEqual(ALL.map(field));
  });

  it("draws every box ticked that was saved ticked", async () => {
    await draw();
    await post(SAVABLE);
    expect(await ticked()).toEqual(SAVABLE.map(field));
  });

  it.each(SAVABLE.flatMap((id) => [{ id, on: true }, { id, on: false }]))("changes the $id box alone to $on and writes no other setting", async ({ id, on }) => {
    const others = on ? [] : SAVABLE.filter((other) => other !== id);
    store(on ? [] : SAVABLE);
    await draw();
    await post(on ? [id] : others);

    expect(await ticked()).toEqual((on ? [id] : others).map(field));
    const side = { mcpServer: "serverLoggingEnabled", mcpClient: "clientLoggingEnabled" }[id];
    expect(h.saves).toEqual(side ? [] : [id]);
    expect(h.mcpWrites).toEqual(side ? [{ [side]: on }] : []);
  });

  it("changes from the MCP client log to the MCP server log in one write", async () => {
    store(["mcpClient"]);
    await draw();
    await post(["mcpServer"]);
    expect(h.mcpWrites).toEqual([{ serverLoggingEnabled: true, clientLoggingEnabled: false }]);
  });

  it.each(ALL.filter((id) => !id.startsWith("mcp")))("draws no $0 box while its connector is not active, saves the others and keeps its setting", async (id) => {
    const others = SAVABLE.filter((other) => other !== id);
    store([id]);
    h.absent.add(id);
    expect([...(await draw()).keys()]).toEqual(ALL.filter((other) => other !== id).map(field));
    await post(others);
    expect(h.saves).not.toContain(id);
    expect(h.saves).not.toContain(`${id}-logging`);
    h.absent.clear();
    expect(await ticked()).toEqual(ALL.filter((other) => other === id || others.includes(other)).map(field));
  });

  it("keeps the setting of a connector that became active after the page was drawn", async () => {
    store(["openai"]);
    h.absent.add("openai");
    await draw();
    h.absent.clear();
    await post(["gemini"]);
    expect(await ticked()).toEqual(["gemini", "openai"].map(field));
  });

  it.each(["openai", "wordpress"])("fails for the changed %s box when its connector went away after the page was drawn, and saves the others", async (id) => {
    await draw();
    h.absent.add(id);
    await expect(post(SAVABLE)).rejects.toThrow(`No active connector saves the log "${id}".`);
    h.absent.clear();
    expect(await ticked()).toEqual(SAVABLE.filter((other) => other !== id).map(field));
  });

  it.each([true, false])("fails for the LinkedIn box that was drawn ticked: %s and then changed, because its connector offers no save, and saves the others", async (drawn) => {
    store(drawn ? ["linkedin"] : []);
    await draw();
    await expect(post(drawn ? ["openai"] : ["linkedin", "openai"])).rejects.toThrow('No active connector saves the log "linkedin".');
    expect(await ticked()).toEqual((drawn ? ["linkedin", "openai"] : ["openai"]).map(field));
  });

  it.each([true, false])("does not fail for the LinkedIn box that stays as it was drawn (ticked: %s)", async (drawn) => {
    const wanted = drawn ? ["linkedin", "openai"] : ["openai"];
    store(drawn ? ["linkedin"] : []);
    await draw();
    await post(wanted);
    expect(await ticked()).toEqual(wanted.map(field));
    expect(h.saves).toEqual(["openai"]);
  });

  it("saves the LinkedIn box when its connector offers the save", async () => {
    h.linkedinSaves = true;
    await draw();
    await post(ALL);
    expect(await ticked()).toEqual(ALL.map(field));
  });

  it("asks Next to draw the page anew, also when the save fails", async () => {
    await draw();
    await post([]);
    expect(h.revalidated).toEqual(["/configuration/telemetry"]);
    await expect(post(["linkedin"])).rejects.toThrow();
    expect(h.revalidated).toEqual(["/configuration/telemetry", "/configuration/telemetry"]);
  });

  it.each(["made-up", "constructor"])("refuses the id '%s' that is not in the list, and passes it to no connector", async (id) => {
    drawnHidden = [["logsShownEmpty", id]];
    await expect(post([id])).rejects.toThrow(`No active connector saves the log "${id}".`);
    expect(h.saves).toEqual([]);
    expect(h.mcpWrites).toEqual([]);
  });

  // red-first-pin: the logging boxes of Configuration > Telemetry (#8054) saves nothing for a person who is not an administrator
  it("saves nothing for a person who is not an administrator", async () => {
    await draw();
    vi.mocked(requireAdminSession).mockRejectedValueOnce(new Error("not an administrator"));
    await expect(post(SAVABLE)).rejects.toThrow("not an administrator");
    expect(h.saves).toEqual([]);
    expect(h.mcpWrites).toEqual([]);
  });
});
