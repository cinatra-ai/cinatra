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
  /** Every key a write went to. */
  written: [] as string[],
  refuseWriteOf: null as string | null,
  failRelease: false,
  afterRead: null as ((key: string) => void) | null,
  afterWrite: null as ((key: string) => void) | null,
  /** Runs each time an operation has just taken the lease. */
  onLeaseTaken: null as (() => void) | null,
  /** Runs before each token-bound write. */
  beforeWrite: null as ((key: string, value: unknown) => void) | null,
}));

vi.mock("@/lib/database", () => ({
  postgresSchema: "cinatra",
  getPostgresConnectionString: () => "unused",
  readMetadataValueFromDatabase: (key: string, fallback: unknown) =>
    db.rows.has(key) ? JSON.parse(db.rows.get(key)!) : fallback,
  writeMetadataValueToDatabase: (key: string, value: unknown) => {
    db.written.push(key);
    db.rows.set(key, JSON.stringify(value));
  },
  readRawMetadataStringFromDatabase: (key: string) => {
    const raw = db.rows.get(key) ?? null;
    db.afterRead?.(key);
    return raw;
  },
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (db.rows.has(key)) return false;
    db.written.push(key);
    db.rows.set(key, JSON.stringify(value));
    if ((value as { token?: unknown } | null)?.token) db.onLeaseTaken?.();
    return true;
  },
  writeMetadataValueIfGuardTokenHeldToDatabase: (key: string, value: unknown, guard: string, token: string) => {
    if (db.refuseWriteOf === key) throw new Error("the database refuses the write");
    db.beforeWrite?.(key, value);
    if (JSON.parse(db.rows.get(guard) ?? "null")?.token !== token) return false;
    db.written.push(key);
    db.rows.set(key, JSON.stringify(value));
    db.afterWrite?.(key);
    return true;
  },
  compareAndSwapMetadataValueFromDatabase: (key: string, value: unknown, expected: string) => {
    if (db.failRelease && (value as { token?: unknown }).token === null) throw new Error("connection lost");
    if (db.rows.get(key) !== expected) return false;
    db.written.push(key);
    db.rows.set(key, JSON.stringify(value));
    if ((value as { token?: unknown }).token) db.onLeaseTaken?.();
    return true;
  },
}));

/** The two updates that add missing identity fields: the id, and the attach secret. */
vi.mock("@/lib/postgres-sync", () => ({
  quotePostgresIdentifier: (name: string) => name,
  runPostgresQueriesSync: ({ queries }: { queries: { values: string[] }[] }) => {
    for (const { values } of queries) {
      const key = values[values.length - 1];
      const row = JSON.parse(db.rows.get(key)!) as Record<string, string>;
      if (values.length === 2) row.instanceId ??= values[0];
      else [row.instanceAttachSecretCiphertext, row.instanceAttachSecretIv, row.instanceAttachSecretAlgo] = values;
      db.written.push(key);
      db.rows.set(key, JSON.stringify(row));
    }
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

import { buildSignInPath } from "@/lib/auth-redirect-target";
import { invalidateInstanceIdentityCache } from "@/lib/instance-identity-cache";
import { readInstanceIdentity, writeInstanceIdentity } from "@/lib/instance-identity-store";

const OWN = "https://cinatra.example";
const ISSUER = "https://marketplace.cinatra.ai";
const SETTINGS = `${OWN}/configuration/environment`;
const ADMIN = { user: { id: "user-1", role: "admin" }, session: { id: "session-1" } };
const IDENTITY_KEY = "instance_identity";
const REQUEST_KEY = "marketplace_connection_request";
const CONNECTION_KEY = "marketplace_connection";
const LEASE_KEY = "marketplace_connection_lease";

// ---------------------------------------------------------------------------
// The marketplace
// ---------------------------------------------------------------------------

type Route = "request" | "token" | "activate" | "show" | "end";
type Fault = "lost-before" | "lost-after" | { status: number; code: string } | { status: number; html: true };
type Connection = { key: string; status: "issued" | "active" | "ended"; account: string; instance: string };
type Started = Record<string, string> & { code?: string };

const ROUTES: Record<string, Route> = {
  "POST /connection-requests": "request",
  "POST /connection-token": "token",
  "POST /connection/activate": "activate",
  "GET /connection": "show",
  "DELETE /connection": "end",
};

const market = {
  requests: new Map<string, Started>(),
  connections: new Map<string, Connection>(),
  faults: {} as Partial<Record<Route, Fault[]>>,
  calls: [] as { route: Route; url: string; authorization?: string; redirect?: string }[],
  account: "account-1",
  vendorState: "approved",
  /** A view, an end or a refusal that names this connection, whatever key asked. */
  viewId: null as string | null,
  /** A view that names no connection. */
  viewUnnamed: false,
  /** What the exchange names instead of the id of the key it hands out. */
  tokenId: null as string | null,
  /** What the request route answers instead of a well-formed reference. */
  reference: null as string | null,
  staff: false,
  accountEnded: false,
  /** Runs once while the next start is on its way. */
  duringRequest: null as (() => Promise<unknown>) | null,
  /** Runs once while the next activation is on its way. */
  duringActivate: null as (() => Promise<unknown>) | null,
  /** Runs once while the next exchange is on its way. */
  duringToken: null as (() => Promise<unknown>) | null,
  /** Runs once while the next end of a connection is on its way. */
  duringEnd: null as (() => Promise<unknown>) | null,

  /** Runs when a call arrives. */
  onCall: null as (() => void) | null,

  /** What a hook threw: the client would take it for a lost answer. */
  failures: [] as unknown[],

  async run(hook: () => Promise<unknown>) {
    await hook().catch((failure: unknown) => void this.failures.push(failure));
  },

  reset() {
    this.failures = [];
    this.onCall = null;
    this.duringEnd = null;
    this.duringActivate = null;
    this.duringToken = null;
    this.duringRequest = null;
    this.requests.clear();
    this.connections.clear();
    this.faults = {};
    this.calls = [];
    this.account = "account-1";
    this.vendorState = "approved";
    this.viewId = null;
    this.viewUnnamed = false;
    this.tokenId = null;
    this.reference = null;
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
    const api = `${ISSUER}/wp-json/cinatra/v1`;
    const path = url.startsWith(`${api}/`) ? url.slice(api.length) : url;
    const method = init.method!;
    // Exactly the five routes: any other method or path is one the marketplace lacks.
    const route = ROUTES[`${method} ${path}`];
    if (!route) return error(404, "rest_no_route");
    const authorization = (init.headers as Record<string, string>).Authorization;
    this.calls.push({ route, url, authorization, redirect: init.redirect });
    this.onCall?.();
    const fault = this.faults[route]?.shift();
    if (fault === "lost-before") throw new TypeError("fetch failed");
    if (fault && fault !== "lost-after") {
      return "html" in fault
        ? new Response("<p>no</p>", { status: fault.status })
        : error(fault.status, fault.code, this.viewId);
    }
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, string>) : {};
    const response = this.answer(route, body, authorization);
    const during = route === "activate" ? this.duringActivate : route === "token" ? this.duringToken : null;
    if (during) {
      if (route === "activate") this.duringActivate = null;
      else this.duringToken = null;
      await this.run(during);
    }
    const starting = route === "request" ? this.duringRequest : null;
    if (starting) {
      this.duringRequest = null;
      await this.run(starting);
    }
    const ending = route === "end" ? this.duringEnd : null;
    if (ending) {
      this.duringEnd = null;
      await this.run(ending);
    }
    if (fault === "lost-after") throw new TypeError("fetch failed");
    return response;
  },

  answer(route: Route, body: Record<string, string>, authorization?: string): Response {
    if (route === "request") {
      const reference = randomBytes(32).toString("base64url");
      this.requests.set(reference, body);
      return json({ request: this.reference ?? reference, expires_in: 600 });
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
      return json({ connection_id: this.tokenId ?? id, key, activate_within: 600 });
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
      return json({ ended: true, ...(this.viewId ? { connection_id: this.viewId } : {}) });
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
      ...(this.viewUnnamed ? {} : { connection_id: this.viewId ?? id }),
      account_name: `Name of ${connection.account}`,
      vendor_state: this.vendorState,
      vendor_namespace: "@acme",
      connected_at: "2027-01-01T10:00:00Z",
    });
  },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const error = (status: number, code: string, names: string | null = null) =>
  json({ ...(names ? { connection_id: names } : {}), code, message: "Message of the marketplace.", data: { status, ...(status === 429 || status === 503 ? { retry_after: 30 } : {}) } }, status);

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
  expect(`${address.origin}${address.pathname}`).toBe(`${ISSUER}/connect/`);
  return address.searchParams.get("request")!;
}

async function startAnswer() {
  const { connect } = await routes();
  const response = await connect.POST(request("POST", { origin: OWN }));
  return [response.status, await response.json()];
}

type Status = { status: string; connection?: Record<string, unknown> };

async function read() {
  const { connect } = await routes();
  return (await (await connect.GET()).json()) as Status;
}

const refreshRoute = (): Promise<typeof import("@/app/configuration/marketplace/connect/refresh/route")> =>
  import(/* @vite-ignore */ ["@/app/configuration/marketplace/connect", "refresh/route"].join("/"));

async function refreshAnswer(): Promise<[number, unknown]> {
  const { POST } = await refreshRoute();
  const response = await POST(request("POST", { origin: OWN }));
  return [response.status, await response.json()];
}

const refresh = async () => (await refreshAnswer())[1] as Status;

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

const stored = () =>
  JSON.parse(db.rows.get(CONNECTION_KEY) ?? "null") as {
    active: Record<string, string> | null;
    pending: Record<string, string> | null;
    replaced: Record<string, string>[];
  } | null;
/** No key is stored, in whatever empty form the row has. */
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
  // The return address is made from the variable above, the routes' origin check
  // reads this one: a deployment sets both to the application's address.
  vi.stubEnv("NEXT_PUBLIC_APP_URL", OWN);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => market.fetch(url, init));
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  logged.length = 0;
  market.reset();
  auth.current = structuredClone(ADMIN);
  db.refuseWriteOf = null;
  db.failRelease = false;
  db.beforeWrite = null;
  db.afterRead = null;
  db.onLeaseTaken = null;
  db.afterWrite = null;
  db.rows.clear();
  db.written = [];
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
  expect(market.failures).toEqual([]);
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
    expect(db.rows.get(CONNECTION_KEY)).not.toContain(keys()[0]);
    expect(db.rows.get(REQUEST_KEY)).toBe("null");
    expect(JSON.parse(db.rows.get(IDENTITY_KEY)!).consumerAttachment).toEqual({
      marketplaceUsername: "kept-as-it-is",
    });
    expect(market.calls.every((c) => c.redirect === "error" && !c.url.includes(code) && !c.url.includes("cmk_"))).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(code);
    expect(JSON.stringify(logged)).not.toContain("cmk_");
  });

  it("reads the connection without the key or anything taken from it", async () => {
    await connect();
    const answer = await refresh();
    expect(await read()).toEqual(answer);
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
    expect(db.rows.get(CONNECTION_KEY)).toBe("null");
    expect(await refresh()).toEqual({ status: "not_connected" });
  });

  it("writing the instance record never touches the connection", async () => {
    const before = readInstanceIdentity()!;
    await connect();
    const row = db.rows.get(CONNECTION_KEY);
    writeInstanceIdentity({ ...before, instanceDisplayName: "Renamed" });
    expect(db.rows.get(CONNECTION_KEY)).toBe(row);
    expect(readInstanceIdentity()?.instanceDisplayName).toBe("Renamed");
  });

  async function connectReadAndEnd() {
    expect((await connect()).outcome).toBe("connected");
    expect((await refresh()).status).toBe("connected");
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: true });
  }

  it("connecting, reading and ending write nothing to an instance record that has its identity fields", async () => {
    await connectReadAndEnd();
    expect(db.written).toContain(CONNECTION_KEY);
    expect(db.written).not.toContain(IDENTITY_KEY);
  });

  it("they add the identity fields an instance record lacks, and nothing of the connection", async () => {
    const added = ["instanceId", "instanceAttachSecretCiphertext", "instanceAttachSecretIv", "instanceAttachSecretAlgo"];
    const whole = JSON.parse(db.rows.get(IDENTITY_KEY)!) as Record<string, unknown>;
    const lacking = Object.fromEntries(Object.entries(whole).filter(([name]) => !added.includes(name)));
    db.rows.set(IDENTITY_KEY, JSON.stringify(lacking));
    invalidateInstanceIdentityCache();
    await connectReadAndEnd();
    const after = JSON.parse(db.rows.get(IDENTITY_KEY)!) as Record<string, unknown>;
    expect(Object.keys(after).sort()).toEqual([...Object.keys(lacking), ...added].sort());
    expect(after).toMatchObject(lacking);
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

  it("keeps the key when a temporary failure carries the code of an ended connection", async () => {
    await connect();
    market.faults.show = [{ status: 503, code: "cinatra.connection_invalid" }];
    expect((await refresh()).status).toBe("unreachable");
    expect(stored()?.active).not.toBeNull();
  });

  it("never activates a key refused for a staff account, also when it could not be ended at once", async () => {
    market.staff = true;
    market.faults.end = ["lost-before"];
    expect((await connect()).outcome).toBe("staff_account");
    expect(stored()?.pending).toBeNull();
    // One try, and the key stays listed for the next operation.
    expect(market.count("end")).toBe(1);
    expect(stored()?.replaced).toHaveLength(1);
    market.staff = false;
    expect(await refresh()).toEqual({ status: "not_connected" });
    expect(market.count("end")).toBe(2);
    expect(market.count("activate")).toBe(1);
    expect(statuses()).toEqual(["ended"]);
  });

  it("a refresh that activates asks once to end the old key; the next operation asks again", async () => {
    await connect();
    market.account = "account-2";
    market.faults.activate = ["lost-before"];
    await connect();
    market.faults.end = [{ status: 429, code: "cinatra.rate_limited" }];
    expect(await refresh()).toMatchObject({ status: "connected", oldNotEnded: true });
    expect(market.count("end")).toBe(1);
    expect(stored()?.replaced).toHaveLength(1);
    expect(await refresh()).not.toHaveProperty("oldNotEnded");
    expect(market.count("end")).toBe(2);
    expect(stored()?.replaced).toEqual([]);
    expect(statuses()).toEqual(["ended", "active"]);
  });

  it("finishes a new connection when a read dropped the old key while the person was away", async () => {
    await connect();
    const reference = await start();
    [...market.connections.values()][0].status = "ended";
    expect((await refresh()).status).toBe("not_connected");
    expect((await arrive(reference)).outcome).toBe("connected");
    expect(stored()?.active).not.toBeNull();
  });

  it("keeps a waiting key when a temporary failure carries the code of a staff account", async () => {
    const staff = { status: 503, code: "cinatra.staff_account" };
    market.faults.activate = [staff];
    expect((await connect()).outcome).toBe("activation_pending");
    expect(stored()?.pending).not.toBeNull();
    market.faults.activate = [staff];
    expect((await refresh()).status).toBe("activation_pending");
    expect((await refresh()).status).toBe("connected");
    market.faults.show = [staff];
    expect((await refresh()).status).toBe("unreachable");
  });

  it("answers with a fixed word, not an error, when reading the session fails", async () => {
    const reference = await start();
    auth.current = { get user(): never { throw new Error("session store is down"); } };
    expect((await arrive(reference)).outcome).toBe("failed");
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
    expect(results.map((r) => r.outcome).sort()).toEqual(["busy", "connected"]);
    expect(market.count("token")).toBe(1);
    expect(statuses()).toEqual(["active"]);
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
    expect((await refresh()).connection?.accountName).toBe("Name of account-1");
  });

  it("a key that cannot be stored is not activated, is ended, and the old connection stays", async () => {
    const reference = await connectedAndStarting();
    db.refuseWriteOf = CONNECTION_KEY;
    expect((await arrive(reference)).outcome).toBe("not_stored");
    expect(market.count("activate")).toBe(1);
    expect(statuses()).toEqual(["active", "ended"]);
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect(stored()?.pending).toBeNull();
  });

  it("a read that finds the old connection ended does not lose the key that waits", async () => {
    const reference = await connectedAndStarting("account-1");
    market.faults.activate = ["lost-after"];
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(statuses()).toEqual(["ended", "active"]);
    market.faults.activate = [{ status: 503, code: "cinatra.temporarily_unavailable" }];
    expect(await refresh()).toEqual({ status: "activation_pending", activationPending: true });
    expect((await refresh()).status).toBe("connected");
  });

  // The callback asks once; the refresh is the second try, started by a person or a page.
  it.each<[string, Fault]>([
    ["is lost", "lost-after"],
    ["is 429", { status: 429, code: "cinatra.rate_limited" }],
    ["is 503", { status: 503, code: "cinatra.temporarily_unavailable" }],
  ])("when the answer to activate %s, a refresh activates the stored key", async (_name, fault) => {
    const reference = await connectedAndStarting();
    const asked = market.count("activate") + 1;
    market.faults.activate = [fault];
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(market.count("activate")).toBe(asked);
    expect(stored()?.pending).not.toBeNull();
    expect(stored()?.active?.accountName).toBe("Name of account-1");
    expect((await refresh()).connection?.accountName).toBe("Name of account-2");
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
    await refresh();
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()?.replaced).toEqual([]);
  });

  it("ends a key that still waited when a newer one is stored", async () => {
    market.faults.activate = ["lost-before"];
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

describe("whoever writes holds the lease, and answers success only from its last write", () => {
  const takenOver = () => db.rows.set(LEASE_KEY, JSON.stringify({ token: "another", until: Date.now() + 60_000 }));
  const runOut = () => {
    const lease = JSON.parse(db.rows.get(LEASE_KEY)!);
    db.rows.set(LEASE_KEY, JSON.stringify({ ...lease, until: 0 }));
  };
  const BUSY_END = { ended: false, endedOnMarketplace: false, reason: "busy" };

  it("while one writes, every other writer is told so and changes nothing", async () => {
    market.duringToken = async () => {
      const rows = new Map(db.rows);
      expect(await startAnswer()).toEqual([409, { reason: "busy" }]);
      expect(await refreshAnswer()).toEqual([409, { reason: "busy" }]);
      expect(await disconnect()).toEqual(BUSY_END);
      expect(db.rows).toEqual(rows);
    };
    expect((await connect()).outcome).toBe("connected");
    expect(statuses()).toEqual(["active"]);
  });

  type Lost = {
    /** Brings the instance to the point before the operation. */
    prepare: () => Promise<() => Promise<unknown>>;
    lastWrite: (key: string, value: { active?: unknown } | null) => boolean;
    answer: unknown;
  };
  it.each<[string, Lost]>([
    ["start", {
      prepare: async () => startAnswer,
      lastWrite: (key) => key === REQUEST_KEY,
      answer: [409, { reason: "busy" }],
    }],
    ["callback", {
      prepare: async () => {
        await connect();
        market.account = "account-2";
        const reference = await start();
        return async () => (await arrive(reference)).outcome;
      },
      lastWrite: (key, value) =>
        key === CONNECTION_KEY && Boolean(value?.active) && market.count("end") === 1,
      answer: "busy",
    }],
    ["end", {
      prepare: async () => {
        await connect();
        return disconnect;
      },
      lastWrite: (key, value) => key === CONNECTION_KEY && value === null,
      answer: BUSY_END,
    }],
    ["refresh", {
      prepare: async () => {
        await connect();
        market.vendorState = "suspended";
        return refreshAnswer;
      },
      lastWrite: (key) => key === CONNECTION_KEY,
      answer: [409, { reason: "busy" }],
    }],
  ])("%s, taken over right before its last write: the row stays and no success is said", async (_name, lost) => {
    const operation = await lost.prepare();
    let target = "";
    let row: string | undefined;
    const later: string[] = [];
    db.beforeWrite = (key, value) => {
      if (!lost.lastWrite(key, value as { active?: unknown } | null)) return;
      target = key;
      row = db.rows.get(key);
      takenOver();
      db.beforeWrite = (written) => void later.push(written);
    };
    expect(await operation()).toEqual(lost.answer);
    expect(target).not.toBe("");
    expect(db.rows.get(target)).toBe(row);
    expect(later).toEqual([]);
    expect(db.rows.get(LEASE_KEY)).toContain("another");
    // The second caller, while the new holder has it.
    expect(await startAnswer()).toEqual([409, { reason: "busy" }]);
  });

  it("a callback whose lease ran out in the middle writes nothing after another took over", async () => {
    let theirs: string | undefined;
    market.faults.activate = ["lost-after"];
    market.duringActivate = async () => {
      runOut();
      market.account = "account-2";
      expect((await connect()).outcome).toBe("connected");
      theirs = db.rows.get(CONNECTION_KEY);
    };
    expect((await connect()).outcome).toBe("busy");
    expect(db.rows.get(CONNECTION_KEY)).toBe(theirs);
    expect(market.count("activate")).toBe(2);
  });

  it("GET only reads: the stored row, also while another writes and a key waits", async () => {
    market.faults.activate = ["lost-before"];
    await connect();
    takenOver();
    const rows = new Map(db.rows);
    const calls = market.calls.length;
    expect(await read()).toEqual({ status: "activation_pending", activationPending: true });
    expect(db.rows).toEqual(rows);
    expect(market.calls.length).toBe(calls);
  });

  it.each<[string, () => Promise<() => Promise<unknown>>]>([
    ["a replaced key", async () => {
      await connect();
      market.account = "account-2";
      const reference = await start();
      return () => arrive(reference);
    }],
    ["a refused key", async () => {
      const reference = await start();
      market.staff = true;
      return () => arrive(reference);
    }],
    ["every key of an end", async () => {
      await connect();
      return disconnect;
    }],
  ])("%s is written down as one to be ended before it is ended", async (_name, prepare) => {
    const operation = await prepare();
    let during: ReturnType<typeof stored> = null;
    market.duringEnd = async () => {
      during = stored();
    };
    await operation();
    const row = during as ReturnType<typeof stored>;
    expect(row?.pending).toBeNull();
    expect(row?.replaced).toHaveLength(1);
    const ending = market.calls.find((c) => c.route === "end")!.authorization!;
    expect(ending).toContain(row!.replaced[0].connectionId);
  });

  it("stopped between that write and the end: never activated, and ended by the next operation", async () => {
    const reference = await start();
    market.staff = true;
    db.afterWrite = (key) => {
      if (key !== CONNECTION_KEY || stored()?.replaced.length !== 1) return;
      db.afterWrite = null;
      takenOver();
    };
    expect((await arrive(reference)).outcome).toBe("busy");
    expect(market.count("end")).toBe(0);
    expect(stored()?.pending).toBeNull();
    expect(stored()?.replaced).toHaveLength(1);
    market.staff = false;
    runOut();
    expect(await refresh()).toEqual({ status: "not_connected" });
    expect(market.count("activate")).toBe(1);
    expect(statuses()).toEqual(["ended"]);
    expect(stored()?.replaced).toEqual([]);
  });

  it("takes over from a process that died, and frees the lease afterwards", async () => {
    db.rows.set(LEASE_KEY, JSON.stringify({ token: "another", until: Date.now() - 1 }));
    expect((await connect()).outcome).toBe("connected");
    expect(db.rows.get(LEASE_KEY)).toBe(JSON.stringify({ token: null }));
  });

  it("frees the lease when an operation fails", async () => {
    market.faults.activate = ["lost-before"];
    await connect();
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", Buffer.alloc(32, 8).toString("base64"));
    await expect(refreshAnswer()).rejects.toThrow();
    expect(db.rows.get(LEASE_KEY)).toBe(JSON.stringify({ token: null }));
  });

  it("a lease that could not be given back blocks no longer than it lasts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    db.failRelease = true;
    await start();
    db.failRelease = false;
    expect(await startAnswer()).toEqual([409, { reason: "busy" }]);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await start();
  });
});

it("activates the same key again after a write of the active one was refused", async () => {
  const reference = await start();
  market.duringActivate = async () => {
    db.refuseWriteOf = CONNECTION_KEY;
  };
  expect((await arrive(reference)).outcome).toBe("failed");
  expect(stored()?.pending).not.toBeNull();
  db.refuseWriteOf = null;
  expect((await refresh()).status).toBe("connected");
  expect(market.count("activate")).toBe(2);
  expect(statuses()).toEqual(["active"]);
});

describe("no call to the marketplace after the lease is lost", () => {
  const takeOver = () => db.rows.set(LEASE_KEY, JSON.stringify({ token: "another", until: Date.now() + 60_000 }));

  /** An active connection, and a request of another account the browser is about to arrive for. */
  async function replacing() {
    await connect();
    market.account = "account-2";
    return start();
  }

  /** Each operation: its state is made, then it is run. `calls` is what it asks when nobody takes over. */
  const operations: Record<string, { calls: Route[]; prepare: () => Promise<() => Promise<boolean>> }> = {
    "a start": {
      calls: ["request"],
      prepare: async () => async () => (await startAnswer())[0] === 409,
    },
    "a callback": {
      calls: ["token", "activate", "end"],
      prepare: async () => {
        const reference = await replacing();
        return async () => (await arrive(reference)).outcome === "busy";
      },
    },
    "a callback that cannot store the key": {
      calls: ["token", "end"],
      prepare: async () => {
        const reference = await start();
        db.refuseWriteOf = CONNECTION_KEY;
        return async () => (await arrive(reference)).outcome === "busy";
      },
    },
    "a refresh with a waiting key": {
      calls: ["activate", "show", "end"],
      prepare: async () => {
        const reference = await replacing();
        market.faults.activate = ["lost-before"];
        await arrive(reference);
        return async () => (await refreshAnswer())[0] === 409;
      },
    },
    "a refresh whose activation stays unanswered": {
      calls: ["activate", "show"],
      prepare: async () => {
        const reference = await replacing();
        market.faults.activate = ["lost-before"];
        await arrive(reference);
        market.faults.activate = ["lost-before"];
        return async () => (await refreshAnswer())[0] === 409;
      },
    },
    "a refresh of an active connection": {
      calls: ["show"],
      prepare: async () => {
        await connect();
        return async () => (await refreshAnswer())[0] === 409;
      },
    },
    "an end": {
      calls: ["end", "end"],
      prepare: async () => {
        const reference = await replacing();
        market.faults.activate = ["lost-before"];
        await arrive(reference);
        return async () => String((await disconnect()).reason) === "busy";
      },
    },
  };

  /** `lost`: the number of the call before which the lease is lost; one more than there are calls: never. */
  const table = Object.entries(operations).flatMap(([operation, { calls }]) =>
    [...calls, null].map((route, index) => ({ operation, lost: index + 1, route: route ?? "none" })),
  );

  it.each(table)("$operation, lease lost before call $lost ($route)", async ({ operation, lost }) => {
    const { calls, prepare } = operations[operation];
    const run = await prepare();
    const before = market.calls.length;
    const asked = () => market.calls.slice(before).map((call) => call.route);
    if (lost === 1) db.onLeaseTaken = takeOver;
    market.onCall = () => {
      if (lost <= calls.length && asked().length === lost - 1) takeOver();
    };
    const busy = await run();
    db.onLeaseTaken = null;
    db.refuseWriteOf = null;
    expect(asked()).toEqual(calls.slice(0, lost - 1));
    expect(busy).toBe(lost <= calls.length);
  });
});

describe("a key is opened only for the marketplace that issued it", () => {
  const elsewhere = () => vi.stubEnv("MARKETPLACE_BASE_URL", "http://localhost:8099");
  const back = () => vi.stubEnv("MARKETPLACE_BASE_URL", "");

  it("refresh sends nothing, removes nothing and answers like after a changed encryption key", async () => {
    await connect();
    const row = db.rows.get(CONNECTION_KEY);
    const calls = market.calls.length;
    elsewhere();
    await expect(refreshAnswer()).rejects.toThrow();
    expect(market.calls.length).toBe(calls);
    expect(db.rows.get(CONNECTION_KEY)).toBe(row);
    back();
    expect((await refresh()).status).toBe("connected");
  });

  it("a waiting key is neither sent nor dropped", async () => {
    market.faults.activate = ["lost-before"];
    await connect();
    const calls = market.calls.length;
    elsewhere();
    await expect(refreshAnswer()).rejects.toThrow();
    expect(market.calls.length).toBe(calls);
    expect(stored()?.pending).not.toBeNull();
    back();
    expect((await refresh()).status).toBe("connected");
  });

  it("a key on the list of keys to be ended is neither sent nor dropped", async () => {
    await connect();
    market.account = "account-2";
    const reference = await start();
    market.faults.end = ["lost-before"];
    await arrive(reference);
    const listed = stored()!.replaced;
    const calls = market.calls.length;
    elsewhere();
    await expect(refreshAnswer()).rejects.toThrow();
    expect(market.calls.length).toBe(calls);
    expect(stored()!.replaced).toEqual(listed);
    back();
    await refresh();
    expect(statuses()).toEqual(["ended", "active"]);
    expect(stored()!.replaced).toEqual([]);
  });

  it("the same origin written with a slash at the end still opens the key", async () => {
    await connect();
    vi.stubEnv("MARKETPLACE_BASE_URL", `${ISSUER}/`);
    expect((await refresh()).status).toBe("connected");
  });

  it("another path on the same host is another marketplace", async () => {
    await connect();
    const calls = market.calls.length;
    vi.stubEnv("MARKETPLACE_BASE_URL", `${ISSUER}/market-b`);
    await expect(refreshAnswer()).rejects.toThrow();
    expect(market.calls.length).toBe(calls);
  });

  it("the same address with its host written in capitals is the same marketplace", async () => {
    await connect();
    vi.stubEnv("MARKETPLACE_BASE_URL", ISSUER.replace("marketplace.cinatra.ai", "Marketplace.Cinatra.AI"));
    expect((await refresh()).status).toBe("connected");
  });

  it("disconnect clears the row, sends nothing and says the marketplace was not told", async () => {
    await connect();
    const calls = market.calls.length;
    elsewhere();
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: false });
    expect(market.calls.length).toBe(calls);
    expect(db.rows.get(CONNECTION_KEY)).toBe("null");
  });
});

it("ends a displaced waiting key also when its replacement is refused", async () => {
  market.faults.activate = ["lost-after"];
  expect((await connect()).outcome).toBe("activation_pending");
  market.account = "account-2";
  const reference = await start();
  market.faults.activate = [{ status: 401, code: "cinatra.connection_ended" }];
  expect((await arrive(reference)).outcome).toBe("not_activated");
  expect(statuses()[0]).toBe("ended");
  expect(holdsNoKey()).toBe(true);
});

it("a HEAD request to the callback uses nothing up", async () => {
  const reference = await start();
  const { callback } = await routes();
  const url = new URL(`${OWN}/configuration/marketplace/connect/callback`);
  url.searchParams.set("code", market.confirm(reference));
  url.searchParams.set("state", market.requests.get(reference)!.state);
  url.searchParams.set("iss", ISSUER);
  const handler = (callback as { HEAD?: (request: Request) => Response }).HEAD ?? callback.GET;
  const response = await handler(new Request(url, { method: "HEAD" }));
  expect(response.status).toBe(405);
  expect(market.count("token")).toBe(0);
  expect((await arrive(reference)).outcome).toBe("connected");
});

it("a refresh that lost its lease while it waited says so also when it has nothing to write", async () => {
  market.faults.activate = ["lost-before"];
  await connect();
  market.faults.activate = ["lost-after"];
  market.duringActivate = async () => {
    db.rows.set(LEASE_KEY, JSON.stringify({ token: "another", until: Date.now() + 60_000 }));
  };
  expect(await refreshAnswer()).toEqual([409, { reason: "busy" }]);
});

it("a callback taken over while its activation stays unanswered says busy", async () => {
  market.faults.activate = ["lost-after"];
  market.duringActivate = async () => {
    db.rows.set(LEASE_KEY, JSON.stringify({ token: "another", until: Date.now() + 60_000 }));
  };
  expect((await connect()).outcome).toBe("busy");
});

describe("an old key that is still to be ended is told by every answer that names the connection", () => {
  /** An active connection, and one of another account for which the browser is about to arrive. */
  async function replacing() {
    await connect();
    market.account = "account-2";
    return start();
  }

  it("the callback's word, and the read after it", async () => {
    const reference = await replacing();
    market.faults.end = ["lost-before"];
    expect((await arrive(reference)).outcome).toBe("connected_old_not_ended");
    expect(await read()).toMatchObject({ status: "connected", oldNotEnded: true });
  });

  it("a refresh that activates the new key and cannot end the old one, until one can", async () => {
    const reference = await replacing();
    market.faults.activate = ["lost-before"];
    await arrive(reference);
    market.faults.end = ["lost-before"];
    const told = { status: "connected", oldNotEnded: true, connection: { accountName: "Name of account-2" } };
    expect(await refresh()).toMatchObject(told);
    expect(await read()).toMatchObject(told);
    market.faults.show = ["lost-before"];
    market.faults.end = ["lost-before"];
    expect(await refresh()).toMatchObject({ status: "unreachable", oldNotEnded: true });
    expect(await refresh()).not.toHaveProperty("oldNotEnded");
    expect(await read()).not.toHaveProperty("oldNotEnded");
  });
});

describe("the answer about the connection says everything the row still has open", () => {
  /** A stored key of the kind asked for, made by the real flow on an emptied row. */
  async function mint(account: string, activates: boolean) {
    db.rows.delete(CONNECTION_KEY);
    market.account = account;
    market.faults.activate = activates ? [] : ["lost-before"];
    await connect();
    return (activates ? stored()!.active : stored()!.pending)!;
  }

  const yes = [false, true];
  const rows = yes.flatMap((active) => yes.flatMap((waiting) => yes.map((listed) => ({ active, waiting, listed }))));

  it.each(rows)("active $active, waiting $waiting, to be ended $listed", async ({ active, waiting, listed }) => {
    const row = {
      active: await mint("account-1", true),
      pending: await mint("account-2", false),
      replaced: [await mint("account-3", false)],
    };
    db.rows.set(
      CONNECTION_KEY,
      JSON.stringify({
        active: active ? row.active : null,
        pending: waiting ? row.pending : null,
        replaced: listed ? row.replaced : [],
      }),
    );
    const connection = {
      accountName: "Name of account-1",
      vendorState: "approved",
      vendorNamespace: "@acme",
      connectedAt: "2027-01-01T10:00:00Z",
    };
    const whole = {
      ...(active ? { status: "connected", connection } : { status: waiting ? "activation_pending" : "not_connected" }),
      ...(listed ? { oldNotEnded: true } : {}),
      ...(waiting ? { activationPending: true } : {}),
    };
    expect(await read()).toEqual(whole);
    // The marketplace takes neither the activation nor the end: the row stays as it is.
    market.faults = { activate: ["lost-before"], end: ["lost-before"] };
    expect(await refresh()).toEqual(whole);
  });
});

describe("an answer that names another connection than the key's own", () => {
  it("does not activate: the old connection stays and the new key waits", async () => {
    await connect();
    const before = stored()!.active;
    market.account = "account-2";
    const reference = await start();
    market.viewId = randomUUID();
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(stored()!.active).toEqual(before);
    expect(stored()!.pending).not.toBeNull();
    expect(market.count("end")).toBe(0);
  });

  it("is not taken by a refresh either", async () => {
    await connect();
    const before = stored();
    market.viewId = randomUUID();
    market.account = "account-2";
    expect(await refresh()).toMatchObject({ status: "unreachable", connection: { accountName: "Name of account-1" } });
    expect(stored()).toEqual(before);
  });
});

describe("a refusal or an end that names another connection", () => {
  const ENDED: Fault = { status: 401, code: "cinatra.connection_ended" };

  it("does not clear the key a refresh asked with, and one that names its own does", async () => {
    await connect();
    const before = stored();
    market.viewId = randomUUID();
    market.faults.show = [ENDED];
    expect((await refresh()).status).toBe("unreachable");
    expect(stored()).toEqual(before);
    market.viewId = stored()!.active!.connectionId;
    market.faults.show = [ENDED];
    expect((await refresh()).status).toBe("not_connected");
  });

  it("does not drop a waiting key", async () => {
    await connect();
    market.account = "account-2";
    const reference = await start();
    market.viewId = randomUUID();
    market.faults.activate = [ENDED];
    expect((await arrive(reference)).outcome).toBe("activation_pending");
    expect(stored()!.pending).not.toBeNull();
  });

  it.each<[string, Fault[]]>([
    ["an end", []],
    ["a refusal of the end", [ENDED]],
  ])("%s does not count as the end of this connection", async (_name, faults) => {
    await connect();
    market.viewId = randomUUID();
    market.faults.end = [...faults];
    expect(await disconnect()).toEqual({ ended: true, endedOnMarketplace: false });
  });
});

describe("an answer that is not in the form of its route", () => {
  it.each(["short", "a".repeat(42) + "&", "a".repeat(44)])("a reference %s gives no address", async (reference) => {
    market.reference = reference;
    const { connect: route } = await routes();
    const response = await route.POST(request("POST", { origin: OWN }));
    expect([response.status, await response.json()]).toEqual([409, { reason: "unreachable" }]);
    expect(db.rows.get(REQUEST_KEY) ?? "null").toBe("null");
  });

  it("an exchange that names another connection than its key stores nothing", async () => {
    market.tokenId = randomUUID();
    expect((await connect()).outcome).toBe("unreachable");
    expect(holdsNoKey()).toBe(true);
  });

  it("a view that names no connection is not taken", async () => {
    await connect();
    const before = stored();
    market.viewUnnamed = true;
    market.vendorState = "suspended";
    expect((await refresh()).status).toBe("unreachable");
    expect(stored()).toEqual(before);
  });

  it("the instance's name is sent without control characters and cut to 190 characters", async () => {
    const identity = readInstanceIdentity()!;
    writeInstanceIdentity({ ...identity, instanceDisplayName: "A\u0000c\u2028m\u2029e\u200B" + "\u{1F600}".repeat(200) });
    await start();
    const [sent] = [...market.requests.values()] as unknown as { instance_name: string }[];
    expect(sent.instance_name).toBe("Acme" + "\u{1F600}".repeat(186));
  });

  it("a session without an id neither starts nor finishes a connection", async () => {
    const reference = await start();
    const started = db.rows.get(REQUEST_KEY);
    const calls = market.calls.length;
    auth.current = { user: ADMIN.user } as unknown as typeof ADMIN;
    const { connect: route } = await routes();
    const response = await route.POST(request("POST", { origin: OWN }));
    expect([response.status, await response.json()]).toEqual([409, { reason: "failed" }]);
    expect((await arrive(reference)).outcome).toBe("other_session");
    expect(db.rows.get(REQUEST_KEY)).toBe(started);
    expect(market.count("token")).toBe(0);
    expect(market.calls.length).toBe(calls);
  });
});

describe("an answer that arrives after the lease is lost", () => {
  const take = () => {
    db.rows.set("marketplace_connection_lease", JSON.stringify({ token: "another", until: Date.now() + 60_000 }));
  };
  const onCallOf = (route: Route) => {
    market.onCall = () => {
      if (market.calls.at(-1)!.route === route) take();
    };
  };

  it.each<[string, Route, () => Promise<() => Promise<unknown>>]>([
    ["the exchange", "token", async () => {
      const reference = await start();
      return () => arrive(reference);
    }],
    ["the activation", "activate", async () => {
      const reference = await start();
      return () => arrive(reference);
    }],
    ["the reading", "show", async () => {
      await connect();
      market.vendorState = "suspended";
      return refresh;
    }],
  ])("writes nothing with the answer of %s", async (_name, route, prepare) => {
    const run = await prepare();
    let before: string | undefined;
    onCallOf(route);
    const seen = market.onCall!;
    market.onCall = () => {
      if (market.calls.at(-1)!.route === route) before = db.rows.get(CONNECTION_KEY);
      seen();
    };
    await run();
    expect(market.count(route)).toBe(1);
    expect(db.rows.get(CONNECTION_KEY)).toBe(before);
  });
});

describe("the two old links that now reach these routes", () => {
  type Handler = (request: Request) => Promise<unknown>;

  /** Where the redirect that is thrown goes; anything else that happens is told as it is. */
  const thrown = (run: () => Promise<unknown>) =>
    run().then(
      () => "answered",
      (error: { digest?: string; message: string }) => error.digest ?? error.message,
    );

  /** What main answers for /configuration/marketplace/connect/<name>: the retired detail page. */
  async function asBefore() {
    const path = "@/app/configuration/marketplace/[scope]/[name]/page";
    const { default: page } = (await import(/* @vite-ignore */ path)) as { default: () => Promise<unknown> };
    return thrown(page);
  }

  const links: [string, () => Promise<Handler>, string][] = [
    ["refresh", async () => (await refreshRoute() as unknown as { GET: Handler }).GET, ""],
    ["callback", async () => (await routes()).callback.GET as Handler, "?utm=1"],
  ];

  it.each(links)("%s answers a GET as before", async (name, handler, query) => {
    const GET = await handler();
    const request = new Request(`${OWN}/configuration/marketplace/connect/${name}${query}`);
    const expected = await asBefore();
    expect(expected).toContain(";/configuration/marketplace;");
    expect(await thrown(() => GET(request))).toBe(expected);
    auth.current = null;
    expect(await thrown(() => GET(request))).toBe(await asBefore());
    expect(market.calls).toEqual([]);
  });
});

describe("refreshing a connection", () => {
  it.each<[string, Fault]>([
    ["cannot be reached", "lost-before"],
    ["answers 429", { status: 429, code: "cinatra.rate_limited" }],
    ["answers 503", { status: 503, code: "cinatra.temporarily_unavailable" }],
    ["sends a 401 that is not its own", { status: 401, html: true }],
  ])("keeps the key when the marketplace %s", async (_name, fault) => {
    await connect();
    market.faults.show = [fault];
    expect((await refresh()).status).toBe("unreachable");
    expect(stored()?.active).not.toBeNull();
  });

  it("keeps the key of an account that became staff", async () => {
    await connect();
    market.staff = true;
    expect((await refresh()).status).toBe("staff_account");
    expect(stored()?.active).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ["has ended", () => void ([...market.connections.values()][0].status = "ended")],
    ["is unknown", () => market.connections.clear()],
    ["has an ended account", () => void (market.accountEnded = true)],
  ])("removes the key of a connection that %s", async (_name, arrange) => {
    await connect();
    arrange();
    expect(await refresh()).toEqual({ status: "not_connected" });
    expect(holdsNoKey()).toBe(true);
  });
});

describe("who may call the routes", () => {
  const USER = { user: { id: "user-1", role: "user" }, session: { id: "session-1" } };
  const answered = async (response: Response) => [response.status, await response.json()];
  const sentTo = (response: Response) => [response.status, response.headers.get("location")];
  const thrown = (run: () => Promise<unknown>) =>
    run().then(
      () => "answered",
      (error: { digest?: string; message: string }) => error.digest ?? error.message,
    );
  const jsonRefusals = { nobody: [401, { error: "Unauthorized" }], user: [403, { error: "Forbidden" }] };
  // The gate of a page throws by itself, before the redirect of the old link (which carries a digest).
  const pageRefusals = { nobody: "NEXT_REDIRECT", user: "NEXT_REDIRECT" };
  const CALLBACK = `${OWN}/configuration/marketplace/connect/callback`;
  const back = async (url: string) => (await routes()).callback.GET(new Request(url));

  const handlers: [string, () => Promise<unknown>, { nobody: unknown; user: unknown }][] = [
    ["GET connect", async () => answered(await (await routes()).connect.GET()), jsonRefusals],
    ["POST connect", async () => answered(await (await routes()).connect.POST(request("POST", { origin: OWN }))), jsonRefusals],
    ["DELETE connect", async () => answered(await (await routes()).connect.DELETE(request("DELETE", { origin: OWN }))), jsonRefusals],
    ["POST refresh", () => refreshAnswer(), jsonRefusals],
    ["GET refresh", () => thrown(async () => (await refreshRoute()).GET()), pageRefusals],
    [
      "GET callback from the marketplace",
      async () => sentTo(await back(`${CALLBACK}?state=s&code=c`)),
      {
        nobody: [303, `${OWN}${buildSignInPath("/configuration/environment")}`],
        user: [303, `${OWN}/not-authorized`],
      },
    ],
    ["GET callback as the old link", () => thrown(() => back(CALLBACK)), pageRefusals],
  ];

  it.each(handlers)("%s refuses nobody and a person who is no administrator", async (_name, call, refusals) => {
    await connect();
    await start();
    const calls = market.calls.length;
    const rows = new Map(db.rows);
    const read: string[] = [];
    db.afterRead = (key) => void read.push(key);
    auth.current = null;
    expect(await call()).toEqual(refusals.nobody);
    auth.current = USER;
    expect(await call()).toEqual(refusals.user);
    expect(market.calls.length).toBe(calls);
    expect(db.rows).toEqual(rows);
    expect(read).toEqual([]);
  });

  it.each(["POST", "DELETE"] as const)("%s refuses a request from another site", async (method) => {
    vi.stubEnv("NODE_ENV", "production");
    await connect();
    const calls = market.calls.length;
    const rows = new Map(db.rows);
    const { connect: route } = await routes();
    const response = await route[method](request(method, { origin: "https://other.example" }));
    expect(response.status).toBe(403);
    const { POST } = await refreshRoute();
    expect((await POST(request("POST", { origin: "https://other.example" }))).status).toBe(403);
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
    expect(ignored("/configuration/marketplace/connect/callback")).toBe(true);
    expect(ignored("/configuration/marketplace/connect")).toBe(false);
    expect(ignored("/configuration/marketplace/connect/callbacks")).toBe(false);
    expect(ignored("/configuration/marketplace/connect/callback/more")).toBe(false);
  });
});

describe("the login of a submit and of the list of submissions", () => {
  const OTHER = "the other login";

  async function login(): Promise<{ answer: unknown; asked: number }> {
    const { submissionLogin } = await import("@/lib/marketplace-connection");
    expect(typeof submissionLogin, "the one reader that decides the login").toBe("function");
    let asked = 0;
    const answer = submissionLogin(() => {
      asked += 1;
      return OTHER;
    });
    return { answer, asked };
  }

  /** The refusal, with proof that the other login was never asked for. */
  async function refusal(): Promise<[unknown, number]> {
    const { submissionLogin } = await import("@/lib/marketplace-connection");
    expect(typeof submissionLogin, "the one reader that decides the login").toBe("function");
    let asked = 0;
    try {
      submissionLogin(() => {
        asked += 1;
        return OTHER;
      });
    } catch (error) {
      return [(error as Error).name, asked];
    }
    return ["no refusal", asked];
  }

  const theKey = () => [...market.connections.values()].find((c) => c.status === "active")!.key;

  async function connect() {
    await arrive(await start());
    expect((await read()).status).toBe("connected");
  }

  it("is the other login while nothing is connected, and again after the connection ended", async () => {
    expect(await login()).toEqual({ answer: OTHER, asked: 1 });
    await connect();
    await disconnect();
    expect(await login()).toEqual({ answer: OTHER, asked: 1 });
  });

  it("is the key of the connection, without asking for the other login", async () => {
    await connect();
    expect(await login()).toEqual({ answer: theKey(), asked: 0 });
  });

  it("is the key also when the marketplace takes it no longer: the call fails there", async () => {
    await connect();
    const key = theKey();
    market.staff = true;
    await refresh();
    expect(await login()).toEqual({ answer: key, asked: 0 });
  });

  it("is refused while the connection is not activated", async () => {
    market.faults.activate = ["lost-before"];
    await arrive(await start());
    expect((await read()).status).toBe("activation_pending");
    expect(await refusal()).toEqual(["MarketplaceConnectionUnusableError", 0]);
  });

  it("is refused when the key was issued by a marketplace at another address", async () => {
    await connect();
    vi.stubEnv("MARKETPLACE_BASE_URL", "https://elsewhere.invalid");
    expect(await refusal()).toEqual(["MarketplaceConnectionUnusableError", 0]);
  });

  it("is refused when the stored connection cannot be read", async () => {
    db.rows.set(CONNECTION_KEY, "{not json");
    expect(await refusal()).toEqual(["MarketplaceConnectionUnusableError", 0]);
  });
});
