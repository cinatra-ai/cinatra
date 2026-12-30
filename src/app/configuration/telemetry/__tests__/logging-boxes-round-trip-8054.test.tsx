// @vitest-environment jsdom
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
  /** All saves in one list: what a connector is told to save, and the rows core saves in the connector config store. */
  writes: [] as [target: string, value: unknown][],
  revalidated: [] as string[],
  /** The save of this log fails: the id of a connector's log, or "mcp". */
  broken: "",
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
  if (h.broken === id) throw new Error(`the save of ${id} failed`);
  h.writes.push([id, enabled]);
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
// The connector config store. The row of the two MCP logs lives there. The two functions of core that save a
// row, whole or as a change of what is stored, are both recorded.
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  // Core wrote this row itself before #8054.
  ANTHROPIC_LOGGING_CONFIG_KEY: "anthropic-logging",
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => (key === "mcp_logging" ? h.mcpRow : fallback),
  writeConnectorConfigToDatabase: (key: string, value: Record<string, unknown>) => {
    h.writes.push([`whole row ${key}`, value]);
    if (key === "mcp_logging") h.mcpRow = value;
  },
}));
vi.mock("@/lib/connector-config-update", () => ({
  updateConnectorConfigInDatabase: (key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
    if (h.broken === "mcp") throw new Error("the save of mcp failed");
    // What the change sets by itself.
    h.writes.push([`change of ${key}`, change({})]);
    if (key === "mcp_logging") h.mcpRow = change(h.mcpRow);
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
/** The boxes of the connectors. The two others belong to core. */
const CONNECTORS = ALL.filter((id) => !id.startsWith("mcp"));
const field = (id: string) => `${id}LoggingEnabled`;

/** The form of the page as it was drawn last. */
let form: HTMLFormElement;

const drawnBoxes = () => [...form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];

/** Draws the page and returns every box it drew, in order: field name, and whether it is ticked. */
async function draw(): Promise<[name: string, ticked: boolean][]> {
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup((await SettingsTelemetryPage({})) as React.ReactElement);
  form = page.querySelector("form")!;
  return drawnBoxes().map((box) => [box.name, box.checked]);
}

const names = async () => (await draw()).map(([name]) => name);
const ticked = async () => (await draw()).filter(([, on]) => on).map(([name]) => name);

/** Ticks these boxes of the form that was drawn last, empties all others, and posts what the form itself then holds. */
async function post(ids: string[]) {
  for (const id of ids) expect(drawnBoxes().map((box) => box.name)).toContain(field(id));
  for (const box of drawnBoxes()) box.checked = ids.map(field).includes(box.name);
  await saveDevelopmentLoggingAction(new FormData(form));
}

/** Stores these logs on and all others off. */
function store(ids: string[]) {
  h.stored = Object.fromEntries(ALL.map((id) => [id, ids.includes(id)]));
  h.mcpRow = { serverLoggingEnabled: ids.includes("mcpServer"), clientLoggingEnabled: ids.includes("mcpClient") };
}

/** The saves so far, in a fixed order, because the order of the saves does not matter. */
const inFixedOrder = (writes: unknown[]) => writes.map((write) => JSON.stringify(write)).sort();

/** Exactly these logs were saved as `on`, each connector once and the MCP logs in one change of their row. */
function expectOnlySaved(ids: string[], on = true) {
  const rowFields = { mcpServer: "serverLoggingEnabled", mcpClient: "clientLoggingEnabled" };
  const mcp = Object.entries(rowFields).filter(([id]) => ids.includes(id)).map(([, name]) => [name, on]);
  expect(inFixedOrder(h.writes)).toEqual(
    inFixedOrder([
      ...ids.filter((id) => CONNECTORS.includes(id)).map((id) => [id, on]),
      ...(mcp.length ? [["change of mcp_logging", Object.fromEntries(mcp)]] : []),
    ]),
  );
}

beforeEach(() => {
  store([]);
  h.absent.clear();
  h.linkedinSaves = false;
  h.writes = [];
  h.revalidated = [];
  h.broken = "";
});

describe("the logging boxes of Configuration > Telemetry (#8054)", () => {
  // red-first-pin: the logging boxes of Configuration > Telemetry (#8054) draws exactly one box for each of the eight logs, in this order, with its label and the folder of its log
  it("draws exactly one box for each of the eight logs, in this order, with its label and the folder of its log", async () => {
    await draw();
    const rows = drawnBoxes().map((box) => {
      const row = box.closest("label")!;
      return [box.name, row.querySelector("span > span")!.textContent, row.querySelector("code")!.textContent];
    });
    expect(rows).toEqual([
      [field("apollo"), "Apollo", "/logs/apollo"],
      [field("gemini"), "Gemini API", "/logs/gemini"],
      [field("linkedin"), "LinkedIn API", "/logs/linkedin"],
      [field("mcpServer"), "MCP server", expect.stringMatching(/logs\/mcp-server$/)],
      [field("mcpClient"), "MCP client", expect.stringMatching(/logs\/mcp-client$/)],
      [field("openai"), "OpenAI API", "/logs/openai"],
      [field("anthropic"), "Anthropic API", "/logs/anthropic"],
      [field("wordpress"), "WordPress API", "/logs/wordpress"],
    ]);
  });

  it("saves all boxes but LinkedIn ticked in one post, and draws them ticked", async () => {
    await draw();
    await post(SAVABLE);
    expectOnlySaved(SAVABLE);
    expect(await ticked()).toEqual(SAVABLE.map(field));
  });

  it.each(SAVABLE.flatMap((id) => [{ id, on: true }, { id, on: false }]))("saves only the $id log when its box alone is changed to $on", async ({ id, on }) => {
    const wanted = on ? [id] : SAVABLE.filter((other) => other !== id);
    store(on ? [] : SAVABLE);
    await draw();
    await post(wanted);
    expectOnlySaved([id], on);
    expect(await ticked()).toEqual(wanted.map(field));
  });

  it("changes from the MCP client log to the MCP server log in one write", async () => {
    store(["mcpClient"]);
    await draw();
    await post(["mcpServer"]);
    expect(h.writes).toEqual([["change of mcp_logging", { serverLoggingEnabled: true, clientLoggingEnabled: false }]]);
    expect(await ticked()).toEqual([field("mcpServer")]);
  });

  it.each(CONNECTORS)("draws no %s box while its connector is not active, saves the others and does not save its log", async (id) => {
    const others = SAVABLE.filter((other) => other !== id);
    store([id]);
    h.absent.add(id);
    expect(await names()).toEqual(ALL.filter((other) => other !== id).map(field));
    await post(others);
    expectOnlySaved(others);
  });

  it.each(CONNECTORS)("does not save the %s log when its connector became active after the page was drawn", async (id) => {
    store([id]);
    h.absent.add(id);
    await draw();
    h.absent.clear();
    await post(["mcpServer"]);
    expectOnlySaved(["mcpServer"]);
  });

  it.each(SAVABLE)("does not save the %s log when it was changed elsewhere after the page was drawn", async (id) => {
    const changed = id === "gemini" ? "apollo" : "gemini";
    await draw();
    store([id]);
    await post([changed]);
    expectOnlySaved([changed]);
    expect((await ticked()).sort()).toEqual([changed, id].map(field).sort());
  });

  it.each(SAVABLE.filter((id) => CONNECTORS.includes(id)))("fails for the changed %s box when its connector went away after the page was drawn, and saves the others", async (id) => {
    await draw();
    h.absent.add(id);
    await expect(post(SAVABLE)).rejects.toThrow(`No active connector saves the log "${id}".`);
    expectOnlySaved(SAVABLE.filter((other) => other !== id));
  });

  it.each([...SAVABLE.filter((id) => CONNECTORS.includes(id)), "mcp"])("fails when the save of %s itself fails, and saves the others", async (broken) => {
    h.broken = broken;
    await draw();
    await expect(post(SAVABLE)).rejects.toThrow(`the save of ${broken} failed`);
    expectOnlySaved(SAVABLE.filter((id) => !id.startsWith(broken)));
  });

  it.each([true, false])("fails for the LinkedIn box that was drawn ticked: %s and then changed, while its connector offers no save, and saves the other changed box", async (drawn) => {
    store(drawn ? ["linkedin"] : []);
    await draw();
    await expect(post(drawn ? ["openai"] : ["linkedin", "openai"])).rejects.toThrow('No active connector saves the log "linkedin".');
    expectOnlySaved(["openai"]);
    expect(await ticked()).toEqual((drawn ? ["linkedin", "openai"] : ["openai"]).map(field));
  });

  it.each([true, false])("does not fail for the LinkedIn box that stays as it was drawn (ticked: %s)", async (drawn) => {
    store(drawn ? ["linkedin"] : []);
    await draw();
    await post(drawn ? ["linkedin", "openai"] : ["openai"]);
    expectOnlySaved(["openai"]);
  });

  it.each([true, false])("saves only the LinkedIn log when its box alone is changed to %s and its connector offers the save", async (on) => {
    h.linkedinSaves = true;
    store(on ? [] : ["linkedin"]);
    await draw();
    await post(on ? ["linkedin"] : []);
    expectOnlySaved(["linkedin"], on);
    expect(await ticked()).toEqual(on ? [field("linkedin")] : []);
  });

  it("calls revalidatePath for the page once in each save, also in one that fails", async () => {
    await draw();
    await post([]);
    expect(h.revalidated).toEqual(["/configuration/telemetry"]);
    await expect(post(["linkedin"])).rejects.toThrow();
    expect(h.revalidated).toEqual(["/configuration/telemetry", "/configuration/telemetry"]);
  });

  it.each(["made-up", "constructor"])("refuses the id '%s' that is not in the list, and saves nothing", async (id) => {
    const made = new FormData();
    made.append("logsShownEmpty", id);
    made.append(field(id), "on");
    await expect(saveDevelopmentLoggingAction(made)).rejects.toThrow(`No active connector saves the log "${id}".`);
    expectOnlySaved([]);
  });

  // red-first-pin: the logging boxes of Configuration > Telemetry (#8054) saves nothing for a person who is not an administrator
  it("saves nothing for a person who is not an administrator", async () => {
    await draw();
    vi.mocked(requireAdminSession).mockRejectedValueOnce(new Error("not an administrator"));
    await expect(post(SAVABLE)).rejects.toThrow("not an administrator");
    expectOnlySaved([]);
  });
});
