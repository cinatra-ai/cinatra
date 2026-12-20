// cinatra#5317, step 1 — one in-memory view of the INSTALLED connectors: loaded
// at boot from the install records, refreshed in this process on every
// install-record write (the lifecycle primitive's change signal), and read
// through from the database on a miss (another process installed it). Every
// package is made up; the canonical store is mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ rows: [] as Row[], delays: [] as number[] }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async (f: { kind?: string } = {}) => db.rows.filter((r) => !f.kind || r.kind === f.kind),
  readInstalledExtensionsByPackageName: async (name: string) => {
    // A snapshot taken at the call, returned after an optional delay: an older read that finishes late.
    const snapshot = db.rows.filter((r) => r.packageName === name);
    const delay = db.delays.shift() ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    return snapshot;
  },
}));

const MAIL = "@made-up/mail-connector";
const CHAT = "@other-vendor/chat-connector";

function row(packageName: string, over: Row = {}): Row {
  return {
    id: `row-${packageName}-${String(over.organizationId ?? "platform")}`,
    packageName,
    kind: "connector",
    status: "active",
    version: "1.0.0",
    ownerLevel: "platform",
    organizationId: null,
    isDefault: true,
    connectorConnectionDeclaration: { mcpPrimitivePrefixes: ["mail_"] },
    ...over,
  };
}

type View = {
  loadInstalledConnectorView: () => Promise<void>;
  isInstalledConnectorViewLoaded: () => boolean;
  listInstalledConnectors: () => { packageName: string; connectionDeclaration: unknown; status: string }[];
  getInstalledConnector: (p: string) => { packageName: string; connectionDeclaration: unknown }[];
  readInstalledConnector: (p: string) => Promise<{ packageName: string }[]>;
  __resetInstalledConnectorViewForTests: () => void;
};

async function view(): Promise<View> {
  const path = "@/lib/static-bundle-lifecycle";
  const mod = (await import(/* @vite-ignore */ path).catch(() => ({}))) as Partial<View>;
  expect(typeof mod.loadInstalledConnectorView, "core has a view of the installed connectors").toBe("function");
  return mod as View;
}

async function signal(packageName: string | null) {
  const { notifyInstalledExtensionChanged } = await import("@cinatra-ai/extensions/lifecycle-primitive");
  notifyInstalledExtensionChanged({ packageName });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  db.rows = [];
  db.delays = [];
});
afterEach(async () => {
  (await view()).__resetInstalledConnectorViewForTests();
});

describe("the installed-connector view", () => {
  it("loads the live connector records, each with the connection fields it declares", async () => {
    db.rows = [
      row(MAIL),
      row(CHAT, { connectorConnectionDeclaration: null, status: "locked" }),
      row("@made-up/retired-connector", { status: "archived" }),
      row("@made-up/writer-agent", { kind: "agent" }),
    ];
    const v = await view();
    expect(v.isInstalledConnectorViewLoaded()).toBe(false);
    await v.loadInstalledConnectorView();
    expect(v.isInstalledConnectorViewLoaded()).toBe(true);
    expect(v.listInstalledConnectors().map((e) => [e.packageName, e.status, e.connectionDeclaration])).toEqual([
      [MAIL, "active", { mcpPrimitivePrefixes: ["mail_"] }],
      [CHAT, "locked", null],
    ]);
  });

  it("an install in this process joins the view through the change signal", async () => {
    const v = await view();
    await v.loadInstalledConnectorView();
    expect(v.getInstalledConnector(MAIL)).toEqual([]);
    db.rows = [row(MAIL)];
    await signal(MAIL);
    expect(v.getInstalledConnector(MAIL).map((e) => e.packageName)).toEqual([MAIL]);
  });

  it("an archive or uninstall in this process leaves the view through the change signal", async () => {
    db.rows = [row(MAIL), row(CHAT)];
    const v = await view();
    await v.loadInstalledConnectorView();
    db.rows = [row(MAIL, { status: "archived" }), row(CHAT)];
    await signal(MAIL);
    expect(v.getInstalledConnector(MAIL)).toEqual([]);
    db.rows = [row(MAIL, { status: "archived" })];
    await signal(null);
    expect(v.listInstalledConnectors()).toEqual([]);
  });

  it("a miss is read through from the install records (another process installed it)", async () => {
    const v = await view();
    await v.loadInstalledConnectorView();
    db.rows = [row(CHAT)];
    expect(v.getInstalledConnector(CHAT)).toEqual([]);
    expect((await v.readInstalledConnector(CHAT)).map((e) => e.packageName)).toEqual([CHAT]);
    expect(v.getInstalledConnector(CHAT).map((e) => e.packageName)).toEqual([CHAT]);
  });

  it("overlapping reloads of one package apply in the order they were asked for", async () => {
    db.rows = [row(MAIL)];
    const v = await view();
    await v.loadInstalledConnectorView();
    // The first reload reads "installed" and is slow; the second reads "archived" and is fast.
    db.delays = [40, 0];
    const { notifyInstalledExtensionChanged } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    notifyInstalledExtensionChanged({ packageName: MAIL });
    // Let the first reload take its snapshot ("installed") before the row changes.
    await new Promise((r) => setTimeout(r, 0));
    db.rows = [row(MAIL, { status: "archived" })];
    notifyInstalledExtensionChanged({ packageName: MAIL });
    await new Promise((r) => setTimeout(r, 120));
    expect(v.getInstalledConnector(MAIL)).toEqual([]);
  });

  it("compares a stored declaration by value, whatever the order of its keys", async () => {
    const { sameJsonValue } = (await import("@/lib/static-bundle-lifecycle")) as { sameJsonValue: (a: unknown, b: unknown) => boolean };
    expect(sameJsonValue({ connectionKeys: ["a"], mcpPrimitivePrefixes: ["x_"] }, { mcpPrimitivePrefixes: ["x_"], connectionKeys: ["a"] })).toBe(true);
    expect(sameJsonValue({ mcpPrimitivePrefixes: ["x_", "y_"] }, { mcpPrimitivePrefixes: ["y_", "x_"] })).toBe(false);
    expect(sameJsonValue(null, null)).toBe(true);
    expect(sameJsonValue(null, {})).toBe(false);
  });

  it("hands out copies, never its own entries", async () => {
    db.rows = [row(MAIL)];
    const v = await view();
    await v.loadInstalledConnectorView();
    const [entry] = v.getInstalledConnector(MAIL) as { packageName: string }[];
    entry.packageName = "@changed/by-a-caller";
    expect(v.getInstalledConnector(MAIL).map((e) => e.packageName)).toEqual([MAIL]);
  });
});
