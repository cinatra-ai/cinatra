/**
 * The connection of this instance to an account on the marketplace
 * (marketplace#519), driven through its two route handlers. The
 * database, the administrator's session and the marketplace are doubles; the
 * store of the instance record and the encryption are the real ones. The
 * marketplace double answers like the real routes, error bodies included.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  rows: new Map<string, string>(),
  refuseSwapOf: null as string | null,
  afterRawRead: null as ((key: string) => void) | null,
  /** Runs once before the next write of the instance record lands. */
  beforeRecordWrite: null as (() => void) | null,
}));

vi.mock("@/lib/database", () => ({
  postgresSchema: "cinatra",
  getPostgresConnectionString: () => "unused",
  readMetadataValueFromDatabase: (key: string, fallback: unknown) =>
    db.rows.has(key) ? JSON.parse(db.rows.get(key)!) : fallback,
  writeMetadataValueToDatabase: (key: string, value: unknown) => {
    const first = key === "instance_identity" ? db.beforeRecordWrite : null;
    if (first) {
      db.beforeRecordWrite = null;
      first();
    }
    db.rows.set(key, JSON.stringify(value));
  },
  readRawMetadataStringFromDatabase: (key: string) => {
    const raw = db.rows.get(key) ?? null;
    db.afterRawRead?.(key);
    return raw;
  },
  compareAndSwapMetadataValueFromDatabase: (key: string, value: unknown, expected: string) => {
    const first = key === "instance_identity" ? db.beforeRecordWrite : null;
    if (first) {
      db.beforeRecordWrite = null;
      first();
    }
    if (db.refuseSwapOf === key || db.rows.get(key) !== expected) return false;
    db.rows.set(key, JSON.stringify(value));
    return true;
  },
}));

type Session = { user: { id: string; role: string }; session: { id: string } } | null;
const auth = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/lib/auth-session", () => {
  const isPlatformAdmin = (session: Session) => Boolean(session?.user.role.split(",").includes("admin"));
  return {
    isPlatformAdmin,
    getAuthSession: async () => auth.current,
    requireAdminSession: async () => {
      if (!isPlatformAdmin(auth.current as Session)) throw new Error("NEXT_REDIRECT");
      return auth.current;
    },
  };
});

import { invalidateInstanceIdentityCache } from "@/lib/instance-identity-cache";
import { readInstanceIdentity, writeInstanceIdentity } from "@/lib/instance-identity-store";

const OWN = "https://cinatra.example";
const ISSUER = "https://marketplace.cinatra.ai";
const SETTINGS = `${OWN}/configuration/environment`;
const ADMIN = { user: { id: "user-1", role: "admin" }, session: { id: "session-1" } };
const IDENTITY_KEY = "instance_identity";
const REQUEST_KEY = "marketplace_connection_request";

// ---------------------------------------------------------------------------
// The marketplace
// ---------------------------------------------------------------------------

type Route = "request" | "token" | "activate" | "show" | "end";
type Fault = "lost-before" | "lost-after" | { status: number; code: string } | { status: number; html: true };
type Connection = { key: string; status: "issued" | "active" | "ended"; account: string; instance: string };
type Started = Record<string, string> & { code?: string };

const market = {
  requests: new Map<string, Started>(),
  connections: new Map<string, Connection>(),
  faults: {} as Partial<Record<Route, Fault[]>>,
  calls: [] as { route: Route; url: string; authorization?: string; redirect?: string }[],
  account: "account-1",
  staff: false,
  accountEnded: false,
  /** Runs once while the next activation is on its way. */
  duringActivate: null as (() => Promise<unknown>) | null,
  /** Runs once while the next exchange is on its way. */
  duringToken: null as (() => Promise<unknown>) | null,
  /** Runs once before the next read of a connection is looked at. */
  beforeShow: null as (() => Promise<unknown>) | null,
  /** Runs once while the next end of a connection is on its way. */
  duringEnd: null as (() => Promise<unknown>) | null,

  reset() {
    this.beforeShow = null;
    this.duringEnd = null;
    this.duringActivate = null;
    this.duringToken = null;
    this.requests.clear();
    this.connections.clear();
    this.faults = {};
    this.calls = [];
    this.account = "account-1";
    this.staff = false;
    this.accountEnded = false;
  },

  /** The person presses Confirm on the page of the marketplace. */
  confirm(reference: string): string {
    const started = this.requests.get(reference)!;
    started.code = randomBytes(32).toString("base64url");
    return started.code;
  },

  count(route: Route): number {
    return this.calls.filter((c) => c.route === route).length;
  },

  async fetch(url: string, init: RequestInit): Promise<Response> {
    const path = url.slice(`${ISSUER}/wp-json/cinatra/v1`.length);
    const method = init.method!;
    const route: Route =
      path === "/connection-requests" ? "request"
      : path === "/connection-token" ? "token"
      : path === "/connection/activate" ? "activate"
      : method === "DELETE" ? "end"
      : "show";
    const authorization = (init.headers as Record<string, string>).Authorization;
    this.calls.push({ route, url, authorization, redirect: init.redirect });
    const fault = this.faults[route]?.shift();
    if (fault === "lost-before") throw new TypeError("fetch failed");
    if (fault && fault !== "lost-after") {
      return "html" in fault
        ? new Response("<p>no</p>", { status: fault.status })
        : error(fault.status, fault.code);
    }
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, string>) : {};
    const before = route === "show" ? this.beforeShow : null;
    if (before) {
      this.beforeShow = null;
      await before();
    }
    const response = this.answer(route, body, authorization);
    const during = route === "activate" ? this.duringActivate : route === "token" ? this.duringToken : null;
    if (during) {
      if (route === "activate") this.duringActivate = null;
      else this.duringToken = null;
      await during();
    }
    const ending = route === "end" ? this.duringEnd : null;
    if (ending) {
      this.duringEnd = null;
      await ending();
    }
    if (fault === "lost-after") throw new TypeError("fetch failed");
    return response;
  },

  answer(route: Route, body: Record<string, string>, authorization?: string): Response {
    if (route === "request") {
      const reference = randomBytes(32).toString("base64url");
      this.requests.set(reference, body);
      return json({ request: reference, expires_in: 600 });
    }
    if (route === "token") {
      const started = [...this.requests.values()].find((r) => r.code && r.code === body.code);
      if (
        !started ||
        createHash("sha256").update(body.code_verifier).digest("base64url") !== started.code_challenge ||
        body.return_address !== started.return_address ||
        body.instance_id !== started.instance_id
      ) {
        return error(400, "invalid_grant");
      }
      delete started.code;
      const id = randomUUID();
      const key = `cmk_${id}_${randomBytes(32).toString("hex")}`;
      this.connections.set(id, { key, status: "issued", account: this.account, instance: started.instance_id });
      return json({ connection_id: id, key, activate_within: 600 });
    }
    const key = authorization?.replace(/^Bearer /, "") ?? "";
    const id = key.split("_")[1];
    const connection = this.connections.get(id);
    if (!connection) return error(401, "cinatra.connection_invalid");
    if (connection.status === "ended") return error(401, "cinatra.connection_ended");
    if (connection.key !== key) return error(401, "cinatra.connection_invalid");
    if (this.staff && route !== "end") return error(403, "cinatra.staff_account");
    if (this.accountEnded) return error(403, "cinatra.account_ended");
    if (route === "end") {
      connection.status = "ended";
      return json({ ended: true });
    }
    if (route === "show" && connection.status !== "active") return error(403, "cinatra.connection_not_active");
    if (route === "activate") {
      for (const other of this.connections.values()) {
        if (other !== connection && other.status === "active" && other.account === connection.account && other.instance === connection.instance) {
          other.status = "ended";
        }
      }
      connection.status = "active";
    }
    return json({
      connection_id: id,
      account_name: `Name of ${connection.account}`,
      vendor_state: "approved",
      vendor_namespace: "@acme",
      connected_at: "2027-01-01T10:00:00Z",
    });
  },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const error = (status: number, code: string) =>
  json({ code, message: "Message of the marketplace.", data: { status, ...(status === 429 || status === 503 ? { retry_after: 30 } : {}) } }, status);

// ---------------------------------------------------------------------------
// The instance
// ---------------------------------------------------------------------------

type ConnectRoute = typeof import("@/app/configuration/marketplace/connect/route");
type CallbackRoute = typeof import("@/app/configuration/marketplace/connect/callback/route");

async function routes(): Promise<{ connect: ConnectRoute; callback: CallbackRoute }> {
  const paths = [
    "@/app/configuration/marketplace/connect/route",
    "@/app/configuration/marketplace/connect/callback/route",
  ];
  const [connect, callback] = await Promise.all(paths.map((path) => import(/* @vite-ignore */ path).catch(() => null)));
  expect(connect, "the route that starts, reads and ends a connection").not.toBeNull();
  expect(callback, "the callback route").not.toBeNull();
  return { connect: connect as ConnectRoute, callback: callback as CallbackRoute };
}

const request = (method: string, headers: Record<string, string> = {}) =>
  new Request(`${OWN}/configuration/marketplace/connect`, { method, headers });

async function start(): Promise<string> {
  const { connect } = await routes();
  const response = await connect.POST(request("POST", { origin: OWN }));
  expect(response.status).toBe(200);
  const address = new URL(((await response.json()) as { address: string }).address);
  return address.searchParams.get("request")!;
}

async function read() {
  const { connect } = await routes();
  return (await (await connect.GET()).json()) as { status: string; connection?: Record<string, unknown> };
}

async function disconnect() {
  const { connect } = await routes();
  return (await (await connect.DELETE(request("DELETE", { origin: OWN }))).json()) as Record<string, boolean>;
}

/** The browser arrives at the callback; `query` overrides what the marketplace sends. */
async function arrive(reference: string, query: Record<string, string | null> = {}) {
  const { callback } = await routes();
  const started = market.requests.get(reference)!;
  const sent: Record<string, string | null> = {
    code: started.code ?? market.confirm(reference),
    state: started.state,
    iss: ISSUER,
    ...query,
  };
  const url = new URL(`${OWN}/configuration/marketplace/connect/callback`);
  for (const [name, value] of Object.entries(sent)) if (value !== null) url.searchParams.set(name, value);
  const response = await callback.GET(new Request(url));
  const location = response.headers.get("location")!;
  return { response, location, outcome: new URL(location).searchParams.get("marketplaceConnection") };
}

const connect = async () => arrive(await start());

const stored = () => readInstanceIdentity()?.marketplaceConnection;
/** No key is stored, in whatever empty form the record has. */
const holdsNoKey = () => {
  const record = stored();
  return !record || (!record.active && !record.pending && record.replaced.length === 0);
};
const statuses = () => [...market.connections.values()].map((c) => c.status);
const keys = () => [...market.connections.values()].map((c) => c.key);

const logged: unknown[] = [];

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("BETTER_AUTH_URL", OWN);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", OWN);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => market.fetch(url, init));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  logged.length = 0;
  market.reset();
  auth.current = structuredClone(ADMIN);
  db.refuseSwapOf = null;
  db.afterRawRead = null;
  db.beforeRecordWrite = null;
  db.rows.clear();
  db.rows.set(
    IDENTITY_KEY,
    JSON.stringify({
      instanceNamespace: "acme",
      instanceDisplayName: "Acme",
      instanceId: "1b4e28ba-2fa1-4d3b-a3f5-ef19b5a2c9d1",
      instanceAttachSecretCiphertext: "c",
      instanceAttachSecretIv: "i",
      instanceAttachSecretAlgo: "aes-256-gcm",
      consumerAttachment: { marketplaceUsername: "kept-as-it-is" },
      firstPublishedAt: null,
      createdAt: "2027-01-01T00:00:00.000Z",
    }),
  );
  invalidateInstanceIdentityCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a connection from start to end", () => {
  it("answers the start with the page of the marketplace and keeps state and verifier unreadable", async () => {
    const reference = await start();
    const sent = market.requests.get(reference)!;
    expect(sent).toMatchObject({
      instance_id: "1b4e28ba-2fa1-4d3b-a3f5-ef19b5a2c9d1",
      instance_name: "Acme",
      namespace: "@acme",
      return_address: `${OWN}/configuration/marketplace/connect/callback`,
    });
    expect(sent.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(db.rows.get(REQUEST_KEY)).not.toContain(sent.state);
    expect(db.rows.get(REQUEST_KEY)).not.toContain("session-1");
    expect(holdsNoKey()).toBe(true);
  });

  it("exchanges, stores the key encrypted, activates and goes back to the settings", async () => {
    const reference = await start();
    const code = market.confirm(reference);
    const { response, location, outcome } = await arrive(reference);
    expect(outcome).toBe("connected");
    expect(response.status).toBe(303);
    expect(location).toBe(`${SETTINGS}?marketplaceConnection=connected`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(statuses()).toEqual(["active"]);
    expect(stored()?.active).toMatchObject({ accountName: "Name of account-1", vendorState: "approved" });
    expect(stored()?.pending).toBeNull();
    expect(db.rows.get(IDENTITY_KEY)).not.toContain(keys()[0]);
    expect(Object.keys(JSON.parse(db.rows.get(REQUEST_KEY)!))).toEqual(["taken"]);
    expect(JSON.parse(db.rows.get(IDENTITY_KEY)!).consumerAttachment).toEqual({
      marketplaceUsername: "kept-as-it-is",
    });
    expect(market.calls.every((c) => c.redirect === "error" && !c.url.includes(code) && !c.url.includes("cmk_"))).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(code);
    expect(JSON.stringify(logged)).not.toContain("cmk_");
  });

  it("reads the connection without the key or anything taken from it", async () => {
    await connect();
    const answer = await read();
    expect(answer).toEqual({
      status: "connected",
      connection: {
        accountName: "Name of account-1",
        vendorState: "approved",
        vendorNamespace: "@acme",
        connectedAt: "2027-01-01T10:00:00Z",
      },
    });
    const [id] = market.connections.keys();
    expect(JSON.stringify(answer)).not.toContain(id);
  });

  it("ends the connection with its key and writes null", async () => {
    await connect();
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: true });
    expect(statuses()).toEqual(["ended"]);
    expect(JSON.parse(db.rows.get(IDENTITY_KEY)!).marketplaceConnection).toBeNull();
    expect(await read()).toEqual({ status: "not_connected" });
  });

  it("removes the key when the marketplace says it has ended already", async () => {
    await connect();
    [...market.connections.values()][0].status = "ended";
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: true });
    expect(stored()).toBeNull();
  });

  it.each<[string, Fault]>([
    ["cannot be reached", "lost-before"],
    ["answers 503", { status: 503, code: "cinatra.temporarily_unavailable" }],
  ])("removes the key and says so when the marketplace %s at the end", async (_name, fault) => {
    await connect();
    market.faults.end = [fault];
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: false });
    expect(stored()).toBeNull();
  });

  it("does not connect after an end from a request that was still on its way", async () => {
    const reference = await start();
    await disconnect();
    expect((await arrive(reference)).outcome).toBe("no_request");
    expect(market.count("token")).toBe(0);
  });

  it("stores and activates nothing when the connection was ended during the exchange", async () => {
    market.duringToken = disconnect;
    expect((await connect()).outcome).toBe("not_stored");
    expect(market.count("activate")).toBe(0);
    expect(statuses()).toEqual(["ended"]);
    expect(holdsNoKey()).toBe(true);
  });

  it("stores nothing when an end and a new start came during the exchange", async () => {
    market.duringToken = async () => {
      await disconnect();
      await start();
    };
    expect((await connect()).outcome).toBe("not_stored");
    expect(market.count("activate")).toBe(0);
    expect(statuses()).toEqual(["ended"]);
    expect(holdsNoKey()).toBe(true);
  });

  it("stores nothing when another process ends between the check and the write of the key", async () => {
    let ended: Promise<unknown> | undefined;
    const { endMarketplaceConnection } = await import("@/lib/marketplace-connection");
    market.duringToken = async () => {
      db.beforeRecordWrite = () => {
        ended = endMarketplaceConnection();
      };
    };
    expect((await connect()).outcome).toBe("not_stored");
    await ended;
    expect(holdsNoKey()).toBe(true);
    expect(statuses()).toEqual(["ended"]);
  });

  it("keeps a connection another process stored while the instance record was being saved", async () => {
    await connect();
    const withKey = stored()!;
    const other = { ...withKey, active: { ...withKey.active!, accountName: "Stored meanwhile" } };
    db.beforeRecordWrite = () => {
      const row = JSON.parse(db.rows.get(IDENTITY_KEY)!);
      db.rows.set(IDENTITY_KEY, JSON.stringify({ ...row, marketplaceConnection: other }));
    };
    writeInstanceIdentity({ ...readInstanceIdentity()!, instanceDisplayName: "Renamed" });
    invalidateInstanceIdentityCache();
    expect(stored()?.active?.accountName).toBe("Stored meanwhile");
    expect(readInstanceIdentity()?.instanceDisplayName).toBe("Renamed");
  });

  it("keeps the key when a temporary failure carries the code of an ended connection", async () => {
    await connect();
    market.faults.show = [{ status: 503, code: "cinatra.connection_invalid" }];
    expect((await read()).status).toBe("unreachable");
    expect(stored()?.active).not.toBeNull();
  });

  it("never activates a key refused for a staff account, also when it could not be ended at once", async () => {
    market.staff = true;
    market.faults.end = ["lost-before"];
    expect((await connect()).outcome).toBe("staff_account");
    expect(stored()?.pending).toBeNull();
    market.staff = false;
    expect(await read()).toEqual({ status: "not_connected" });
    expect(market.count("activate")).toBe(1);
    expect(statuses()).toEqual(["ended"]);
  });

  it("changes the instance record at every start, so a write that read it before fails", async () => {
    await start();
    const before = db.rows.get(IDENTITY_KEY);
    await start();
    expect(db.rows.get(IDENTITY_KEY)).not.toBe(before);
  });

  it("finishes a new connection when a read dropped the old key while the person was away", async () => {
    await connect();
    const reference = await start();
    [...market.connections.values()][0].status = "ended";
    expect((await read()).status).toBe("not_connected");
    expect((await arrive(reference)).outcome).toBe("connected");
    expect(stored()?.active).not.toBeNull();
  });

  it("keeps a waiting key when a temporary failure carries the code of a staff account", async () => {
    const staff = { status: 503, code: "cinatra.staff_account" };
    market.faults.activate = [staff, staff];
    expect((await connect()).outcome).toBe("activation_pending");
    expect(stored()?.pending).not.toBeNull();
    market.faults.activate = [staff];
    expect((await read()).status).toBe("activation_pending");
    expect((await read()).status).toBe("connected");
    market.faults.show = [staff];
    expect((await read()).status).toBe("unreachable");
  });

  it("says the key still waits when a refusal could not be recorded", async () => {
    market.staff = true;
    market.faults.end = ["lost-before"];
    market.duringActivate = async () => {
      db.refuseSwapOf = IDENTITY_KEY;
    };
    expect((await connect()).outcome).toBe("activation_pending");
    expect(stored()?.pending).not.toBeNull();
  });

  it("keeps the mark of the newest start when a key is removed or activated", async () => {
    await connect();
    const reference = await start();
    const marked = stored()!.changed;
    expect(marked).toBeDefined();
    [...market.connections.values()][0].status = "ended";
    await read();
    expect(stored()!.changed).toBe(marked);
    await arrive(reference);
    expect(stored()!.changed).toBe(marked);
  });

  it("keeps a request that was started while an end was still on its way", async () => {
    await connect();
    let reference = "";
    market.duringEnd = async () => {
      reference = await start();
    };
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: true });
    expect((await arrive(reference)).outcome).toBe("connected");
  });

  it("says connected when a read ended the old key while the callback's own answer was lost", async () => {
    await connect();
    market.account = "account-2";
    const reference = await start();
    market.faults.end = ["lost-after"];
    market.duringEnd = read;
    expect((await arrive(reference)).outcome).toBe("connected");
    expect(stored()?.replaced).toEqual([]);
  });

  it("does not say connected when the connection was ended during the activation", async () => {
    market.duringActivate = disconnect;
    expect((await connect()).outcome).toBe("not_activated");
    expect(statuses()).toEqual(["ended"]);
    expect(stored()).toBeNull();
  });

  it("answers with a fixed word, not an error, when reading the session fails", async () => {
    const reference = await start();
    auth.current = { get user(): never { throw new Error("session store is down"); } };
    expect((await arrive(reference)).outcome).toBe("failed");
  });

  it("keeps the connection when an older copy of the instance record is written back", async () => {
    const before = readInstanceIdentity()!;
    await connect();
    writeInstanceIdentity({ ...before, instanceDisplayName: "Renamed" });
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect(readInstanceIdentity()?.instanceDisplayName).toBe("Renamed");
  });
});

describe("a callback that is refused without an exchange", () => {
  it("wrong state, and the started request stays for the right answer", async () => {
    const reference = await start();
    expect((await arrive(reference, { state: "another-state" })).outcome).toBe("no_request");
    expect((await arrive(reference, { state: null })).outcome).toBe("no_request");
    expect(market.count("token")).toBe(0);
    expect((await arrive(reference)).outcome).toBe("connected");
  });

  it.each([["https://other.example"], [null]])("issuer %s", async (issuer) => {
    const reference = await start();
    expect((await arrive(reference, { iss: issuer })).outcome).toBe("wrong_issuer");
    expect(market.count("token")).toBe(0);
  });

  it.each([
    ["another session of the same administrator", { ...ADMIN, session: { id: "session-2" } }],
    ["another administrator", { user: { id: "user-2", role: "admin" }, session: { id: "session-1" } }],
  ])("%s", async (_name, session) => {
    const reference = await start();
    auth.current = session;
    expect((await arrive(reference)).outcome).toBe("other_session");
    expect(market.count("token")).toBe(0);
  });

  it("an ended session: sign-in, with no code in the address", async () => {
    const reference = await start();
    const code = market.confirm(reference);
    auth.current = null;
    const { location } = await arrive(reference);
    expect(location).toBe(`${OWN}/sign-in?next=%2Fconfiguration%2Fenvironment`);
    expect(location).not.toContain(code);
    expect(market.count("token")).toBe(0);
  });

  it("a person who is no administrator", async () => {
    const reference = await start();
    auth.current = { user: { id: "user-1", role: "user" }, session: { id: "session-1" } };
    expect((await arrive(reference)).location).toBe(`${OWN}/not-authorized`);
    expect(market.count("token")).toBe(0);
  });

  it("a request older than ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const reference = await start();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect((await arrive(reference)).outcome).toBe("expired");
    expect(market.count("token")).toBe(0);
  });

  it("a refusal on the page of the marketplace, which also uses the request up", async () => {
    const reference = await start();
    const refusal = { code: null, iss: null, error: "access_denied" };
    expect((await arrive(reference, refusal)).outcome).toBe("refused");
    expect((await arrive(reference)).outcome).toBe("no_request");
    expect(market.count("token")).toBe(0);
  });

  it("the first administrator, after a second one started", async () => {
    const first = await start();
    auth.current = { user: { id: "user-2", role: "admin" }, session: { id: "session-2" } };
    const second = await start();
    auth.current = structuredClone(ADMIN);
    expect((await arrive(first)).outcome).toBe("no_request");
    auth.current = { user: { id: "user-2", role: "admin" }, session: { id: "session-2" } };
    expect((await arrive(second)).outcome).toBe("connected");
    expect(market.count("token")).toBe(1);
  });

  it("two callbacks at once exchange once", async () => {
    const reference = await start();
    market.confirm(reference);
    const results = await Promise.all([arrive(reference), arrive(reference)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["connected", "no_request"]);
    expect(market.count("token")).toBe(1);
    expect(statuses()).toEqual(["active"]);
  });

  it("a request another process took between the read and the take", async () => {
    const reference = await start();
    db.afterRawRead = (key) => {
      if (key === REQUEST_KEY) db.rows.set(REQUEST_KEY, "null");
    };
    expect((await arrive(reference)).outcome).toBe("no_request");
    expect(market.count("token")).toBe(0);
  });
});

describe("a step that fails after the callback was accepted", () => {
  /** An active connection of account-1; the next exchange is for `account`. */
  async function connectedAndStarting(account = "account-2") {
    await connect();
    market.account = account;
    return start();
  }

  it.each<[string, Fault, string]>([
    ["429", { status: 429, code: "cinatra.rate_limited" }, "try_again"],
    ["503", { status: 503, code: "cinatra.temporarily_unavailable" }, "try_again"],
    ["a refused code", { status: 400, code: "invalid_grant" }, "invalid_grant"],
    ["a lost answer", "lost-after", "unreachable"],
    ["a page that is no answer of the marketplace", { status: 200, html: true }, "unreachable"],
  ])("exchange: %s keeps the old connection", async (_name, fault, outcome) => {
    const reference = await connectedAndStarting();
    market.faults.token = [fault];
    expect((await arrive(reference)).outcome).toBe(outcome);
    expect(market.count("activate")).toBe(1);
    expect(statuses()[0]).toBe("active");
    expect((await read()).connection?.accountName).toBe("Name of account-1");
  });

  it("a key that cannot be stored is not activated, is ended, and the old connection stays", async () => {
    const reference = await connectedAndStarting();
    db.refuseSwapOf = IDENTITY_KEY;
    expect((await arrive(reference)).outcome).toBe("not_stored");
    expect(market.count("activate")).toBe(1);
    expect(statuses()).toEqual(["active", "ended"]);
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect(stored()?.pending).toBeNull();
  });

  it("a read that finds the old connection ended does not lose the key that waits", async () => {
    const reference = await connectedAndStarting("account-1");
    market.faults.activate = ["lost-after", "lost-after"];
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(statuses()).toEqual(["ended", "active"]);
    market.faults.activate = [{ status: 503, code: "cinatra.temporarily_unavailable" }];
    expect(await read()).toEqual({ status: "activation_pending" });
    expect((await read()).status).toBe("connected");
  });

  it("a read that ran while the new key was activated says the new connection", async () => {
    const reference = await connectedAndStarting("account-1");
    market.beforeShow = () => arrive(reference);
    expect(await read()).toMatchObject({ status: "connected", connection: { accountName: "Name of account-1" } });
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.active?.connectionId).toBe([...market.connections.keys()][1]);
  });

  it("does not say connected when the connection was ended while the old key was ended", async () => {
    const reference = await connectedAndStarting();
    market.duringEnd = disconnect;
    expect((await arrive(reference)).outcome).toBe("not_activated");
    expect(stored()).toBeNull();
  });

  it.each([
    ["a read activated the key", read, "connected"],
    ["the connection was ended", disconnect, "not_activated"],
  ] as const)("says what is stored when %s while the second answer was lost", async (_name, meanwhile, outcome) => {
    market.faults.activate = [{ status: 503, code: "cinatra.temporarily_unavailable" }, "lost-after"];
    market.duringActivate = meanwhile;
    expect((await connect()).outcome).toBe(outcome);
    expect(stored()?.pending ?? null).toBeNull();
  });

  it("one lost answer to activate is asked for again at once", async () => {
    market.faults.activate = ["lost-after"];
    expect((await connect()).outcome).toBe("connected");
    expect(market.count("activate")).toBe(2);
    expect(statuses()).toEqual(["active"]);
  });

  it("says connected when a read activated the key while the answer to the callback was lost", async () => {
    market.faults.activate = ["lost-after"];
    market.duringActivate = read;
    expect((await connect()).outcome).toBe("connected");
    expect(statuses()).toEqual(["active"]);
    expect(stored()?.pending).toBeNull();
  });

  it.each<[string, Fault]>([
    ["is lost", "lost-after"],
    ["is 429", { status: 429, code: "cinatra.rate_limited" }],
    ["is 503", { status: 503, code: "cinatra.temporarily_unavailable" }],
  ])("when the answer to activate %s twice, a later read activates the stored key", async (_name, fault) => {
    const reference = await connectedAndStarting();
    market.faults.activate = [fault, fault];
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(stored()?.pending).not.toBeNull();
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect((await read()).connection?.accountName).toBe("Name of account-2");
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.pending).toBeNull();
    expect(stored()?.replaced).toEqual([]);
  });

  it("ends the connection of another account with the old key and then drops that key", async () => {
    const reference = await connectedAndStarting();
    expect((await arrive(reference)).outcome).toBe("connected");
    expect(statuses()).toEqual(["ended", "active"]);
    expect(market.calls.filter((c) => c.route === "end").map((c) => c.authorization)).toEqual([`Bearer ${keys()[0]}`]);
    expect(stored()?.replaced).toEqual([]);
  });

  it("replaces a connection of the same account", async () => {
    const reference = await connectedAndStarting("account-1");
    expect((await arrive(reference)).outcome).toBe("connected");
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.replaced).toEqual([]);
  });

  it("keeps an old key it could not end and ends it at the next read", async () => {
    const reference = await connectedAndStarting();
    market.faults.end = ["lost-before"];
    expect((await arrive(reference)).outcome).toBe("connected_old_not_ended");
    expect(stored()?.replaced).toHaveLength(1);
    expect(statuses()).toEqual(["active", "active"]);
    await read();
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.replaced).toEqual([]);
  });

  it("ends a key that still waited when a newer one is stored", async () => {
    market.faults.activate = ["lost-before", "lost-before"];
    expect((await connect()).outcome).toBe("activation_pending");
    expect((await connect()).outcome).toBe("connected");
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.replaced).toEqual([]);
  });

  it.each<[string, Fault, string]>([
    ["has ended", { status: 401, code: "cinatra.connection_ended" }, "not_activated"],
    ["has an ended account", { status: 403, code: "cinatra.account_ended" }, "account_ended"],
    ["belongs to staff", { status: 403, code: "cinatra.staff_account" }, "staff_account"],
  ])("a new key that %s is dropped and the old connection stays", async (_name, fault, outcome) => {
    const reference = await connectedAndStarting();
    market.faults.activate = [fault];
    expect((await arrive(reference)).outcome).toBe(outcome);
    expect(stored()?.pending).toBeNull();
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect(statuses()[0]).toBe("active");
    if (outcome === "staff_account") expect(statuses()[1]).toBe("ended");
  });
});

describe("reading a connection", () => {
  it.each<[string, Fault]>([
    ["cannot be reached", "lost-before"],
    ["answers 429", { status: 429, code: "cinatra.rate_limited" }],
    ["answers 503", { status: 503, code: "cinatra.temporarily_unavailable" }],
    ["sends a 401 that is not its own", { status: 401, html: true }],
  ])("keeps the key when the marketplace %s", async (_name, fault) => {
    await connect();
    market.faults.show = [fault];
    expect((await read()).status).toBe("unreachable");
    expect(stored()?.active).not.toBeNull();
  });

  it("keeps the key of an account that became staff", async () => {
    await connect();
    market.staff = true;
    expect((await read()).status).toBe("staff_account");
    expect(stored()?.active).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ["has ended", () => void ([...market.connections.values()][0].status = "ended")],
    ["is unknown", () => market.connections.clear()],
    ["has an ended account", () => void (market.accountEnded = true)],
  ])("removes the key of a connection that %s", async (_name, arrange) => {
    await connect();
    arrange();
    expect(await read()).toEqual({ status: "not_connected" });
    expect(holdsNoKey()).toBe(true);
  });
});

describe("who may call the routes", () => {
  it.each(["GET", "POST", "DELETE"] as const)("%s refuses a person who is no administrator", async (method) => {
    await connect();
    const calls = market.calls.length;
    const rows = new Map(db.rows);
    auth.current = { user: { id: "user-1", role: "user" }, session: { id: "session-1" } };
    const { connect: route } = await routes();
    const refused = await route[method](request(method, { origin: OWN }));
    expect([refused.status, await refused.json()]).toEqual([403, { error: "Forbidden" }]);
    auth.current = null;
    expect((await route[method](request(method, { origin: OWN }))).status).toBe(401);
    expect(market.calls.length).toBe(calls);
    expect(db.rows).toEqual(rows);
  });

  it.each(["POST", "DELETE"] as const)("%s refuses a request from another site", async (method) => {
    vi.stubEnv("NODE_ENV", "production");
    await connect();
    const calls = market.calls.length;
    const rows = new Map(db.rows);
    const { connect: route } = await routes();
    const response = await route[method](request(method, { origin: "https://other.example" }));
    expect(response.status).toBe(403);
    expect(market.calls.length).toBe(calls);
    expect(db.rows).toEqual(rows);
  });

  it("keeps the earlier started request when the marketplace refuses a new one", async () => {
    const reference = await start();
    market.faults.request = [{ status: 429, code: "cinatra.rate_limited" }];
    const { connect: route } = await routes();
    const response = await route.POST(request("POST", { origin: OWN }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ reason: "try_again" });
    expect((await arrive(reference)).outcome).toBe("connected");
  });
});

describe("the development server's request log", () => {
  it("leaves out the callback, whose query holds the code, and no neighbouring path", async () => {
    const { PHASE_DEVELOPMENT_SERVER } = await import("next/constants");
    const config = (await import("../../../next.config")).default(PHASE_DEVELOPMENT_SERVER) as {
      logging?: { incomingRequests?: { ignore?: RegExp[] } };
    };
    const ignored = (address: string) =>
      (config.logging?.incomingRequests?.ignore ?? []).some((pattern) => pattern.test(address));
    expect(ignored("/configuration/marketplace/connect/callback?code=x&state=y")).toBe(true);
    expect(ignored("/configuration/marketplace/connect")).toBe(false);
  });
});
