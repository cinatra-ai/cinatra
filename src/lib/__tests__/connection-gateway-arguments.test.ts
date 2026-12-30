// Every member of the connection gateway that changes a connection asks first who owns the
// connection's key, and waits for the answer. What is then called is what was asked about,
// whatever the caller does with its own objects meanwhile. The gateway is a double that notes
// what it is called with; the owner is read from a stand-in for the install records.
import { beforeEach, describe, expect, it } from "vitest";
import type { NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  resolveCapabilityProviders,
  setConnectionOwnershipReaders,
} from "@/lib/extension-capabilities-registry";

type Saved = { connectionId: string; providerConfigKey: string; scope?: "app" | "user"; userId?: string };
let saved: Saved[];
/** What the caller does while the owner is read. */
let meanwhile: () => void;
/** The questions and the calls, in their order: whose connection was asked for, and what the gateway was called with. */
let log: unknown[][];

const asked = (key: string, ...ids: string[]) => ids.map((id) => ["asked", key, id]);

/** What the gateway reads of an argument: of a request its headers and its body. */
const read = async (argument: unknown) => {
  if (!(argument instanceof Request)) return structuredClone(argument);
  const headers = Object.fromEntries(argument.headers);
  return { headers, body: await argument.text() };
};
const notes = (member: string) => async (...args: unknown[]) => {
  const entry: unknown[] = [member];
  log.push(entry);
  entry.push(...await Promise.all(args.map(read)));
  return { body: {} };
};

const CHANGING = ["saveNangoConnectionRecord", "removeNangoConnectionRecord", "clearNangoConnectionRecords", "importNangoConnection", "createNangoConnectSession",
  "handleNangoConnectSessionRequest", "handleNangoConnectionSaveRequest", "handleNangoWebhookRequest", "deleteNangoConnection", "deleteNangoConnectionStrict"];
const OTHERS = ["listNangoConnectionAddresses", "readNangoOAuthClientConfigurationPresence", "isNangoConfigured", "getNangoStatus", "getNangoFrontendConfig", "getNangoSettings",
  "getNangoSettingsEnvManaged", "getNangoOAuthCallbackUrl", "getPrimarySavedNangoConnection", "getPrimarySavedNangoConnections", "getNangoConnection", "getNangoCredentials",
  "getNangoOAuth2IntegrationCredentials", "buildBearerAuthHeaderFromNango", "saveNangoConnectionAction", "ensureNangoIntegration", "ensureNangoConnectorIntegration"];

beforeEach(() => {
  saved = [];
  log = [];
  meanwhile = () => {};
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => {
      await Promise.resolve();
      meanwhile();
      return [{ packageName: "@example-org/made-up-chat", kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: ["chat", "mail", "single"] } }];
    },
    readConnectionIdentity: async (key, id) => {
      log.push(["asked", key, id]);
      return null;
    },
  });
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@example-org/made-up-gateway",
    impl: {
      providerConfigKeys: { chat: "made-up-chat", mail: "made-up-mail", single: "made-up-single" },
      connectorDefinitions: { chat: { key: "chat", multiple: true }, single: { key: "single" } },
      listSavedNangoConnections: (_key: string, options?: { scope?: string; userId?: string }) =>
        saved.filter((c) => !options?.scope || (c.scope === options.scope && c.userId === options.userId)),
      ...Object.fromEntries(CHANGING.map((member) => [member, notes(member)])),
      ...Object.fromEntries(OTHERS.map((member) => [member, (...args: unknown[]) => { log.push([member, ...args]); }])),
    },
  });
});

const gateway = () => resolveCapabilityProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as NangoSystemSurface;
const call = (member: string, args: unknown[]) => (gateway() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[member](...args);

const RECORD = {
  connectionId: "c-1", providerConfigKey: "made-up-chat", connectedAt: "2026-01-02T03:04:05.678Z", scope: "user", userId: "me",
  displayName: "Me", email: "me@example.test", authMode: "API_KEY", metadata: { site: "a", more: [{ deep: "b" }] },
} as const;
const OWN = { scope: "user", userId: "me" } as const;
const OPTIONS = { ...OWN, multiple: true } as const;
const IMPORT = {
  connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId: "c-1", credentials: { type: "API_KEY", apiKey: "k" },
  metadata: { site: "a", more: [{ deep: "b" }] }, connectionConfig: { region: "b" }, endUser: { id: "me" }, tags: { t: "1" },
};
const SESSION = { connectorKey: "chat", reconnectConnectionId: "c-4", scope: "user", userId: "me", userEmail: "me@example.test", userDisplayName: "Me" } as const;
const PERSON = { userId: "me", userEmail: "me@example.test", userDisplayName: "Me" };
/** The body of a page's request. The two connections differ: a login is started for the one, the other is saved. */
const PAGE = { connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId: "c-1", reconnectConnectionId: "c-4", scope: "user" };
const page = (fields: object = {}) =>
  new Request("http://localhost/api", { method: "POST", headers: { "x-page": "one" }, body: JSON.stringify({ ...PAGE, ...fields }) });
const PAGE_READ = { headers: { "content-type": "text/plain;charset=UTF-8", "x-page": "one" }, body: JSON.stringify(PAGE) };

/** Each member that changes a connection and takes an object: a fresh set of arguments, what the gateway has to read of them, and who is asked for. */
const MEMBERS: { member: string; args: () => unknown[]; gets?: unknown[]; asks: string }[] = [
  { member: "saveNangoConnectionRecord", args: () => ["chat", structuredClone(RECORD), { ...OPTIONS }], asks: "c-1" },
  { member: "removeNangoConnectionRecord", args: () => ["chat", "c-1", { ...OWN }], asks: "c-1" },
  { member: "clearNangoConnectionRecords", args: () => ["chat", { ...OWN }], asks: "c-2" },
  { member: "importNangoConnection", args: () => [structuredClone(IMPORT)], asks: "c-1" },
  { member: "createNangoConnectSession", args: () => [{ ...SESSION }], asks: "c-4" },
  { member: "handleNangoConnectSessionRequest", args: () => [page(), { ...PERSON }], gets: [PAGE_READ, PERSON], asks: "c-4" },
  { member: "handleNangoConnectionSaveRequest", args: () => [page(), { userId: "me" }], gets: [PAGE_READ, { userId: "me" }], asks: "c-1" },
];

/** Changes everything the caller still has: each field, each header, and what stands inside a field. */
function changeAll(value: unknown): void {
  if (value instanceof Request) for (const name of [...value.headers.keys()]) value.headers.set(name, "changed");
  else if ((typeof value === "object" && value !== null) || typeof value === "function") {
    for (const [name, inside] of Object.entries(value)) {
      changeAll(inside);
      (value as Record<string, unknown>)[name] = "changed";
    }
  }
}

describe.each(MEMBERS)("$member", ({ member, args, gets = args(), asks }) => {
  const objects = () => args().map((arg) => (arg instanceof Request ? {} : arg)).filter((arg) => typeof arg === "object") as Record<string, unknown>[];
  beforeEach(() => {
    if (member === "clearNangoConnectionRecords") saved = [{ ...OWN, providerConfigKey: "made-up-chat", connectionId: "c-2" }];
  });

  it.each(["right after the call", "while the owner is read"])("is called with what was asked about where the caller changes everything %s", async (moment) => {
    const own = args();
    const change = () => own.forEach(changeAll);
    if (moment === "while the owner is read") meanwhile = change;
    const called = call(member, own);
    if (moment === "right after the call") change();
    await called;
    expect(log).toStrictEqual([...asked("chat", asks), [member, ...gets]]);
  });

  it("is called with what was asked about, also where the fields are static ones of a class", async () => {
    const own = args().map((arg) => (typeof arg === "object" && !(arg instanceof Request) ? Object.assign(class {}, arg) : arg));
    const called = call(member, own);
    own.forEach(changeAll);
    await called;
    expect(log).toStrictEqual([...asked("chat", asks), [member, ...gets]]);
  });

  it("gets a field that a class computes, and each is read once", async () => {
    const reads: string[] = [];
    const own = args().map((arg) => (typeof arg !== "object" || arg === null || arg instanceof Request ? arg
      : Object.create(Object.defineProperties({}, Object.fromEntries(Object.entries(arg).map(([name, value]) => [name, { get: () => { reads.push(name); return value; } }]))))));
    await call(member, own);
    expect(log).toStrictEqual([...asked("chat", asks), [member, ...gets]]);
    expect(reads.sort()).toEqual(objects().flatMap((object) => Object.keys(object)).sort());
  });
});

// red-first-pin: every member gets the fields in the order of the caller
it("every member gets the fields in the order of the caller", async () => {
  const reversed = (value: unknown): unknown => (typeof value === "object" && value !== null && !(value instanceof Request) && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse().map(([name, inside]) => [name, reversed(inside)])) : value);
  for (const { member, args, gets = args() } of MEMBERS) {
    log = [];
    await call(member, args().map(reversed));
    expect(JSON.stringify(log.at(-1))).toBe(JSON.stringify([member, ...gets.map((get) => (get === PAGE_READ ? get : reversed(get)))]));
  }
});

it("the body of a page is the one that was asked about, also of a request that answers anew each time", async () => {
  for (const [member, asks] of [["handleNangoConnectSessionRequest", "c-4"], ["handleNangoConnectionSaveRequest", "c-1"]]) {
    log = [];
    let reads = 0;
    class Changing extends Request {
      text = async () => JSON.stringify(reads++ ? { ...PAGE, connectionId: "c-8", reconnectConnectionId: "c-8" } : PAGE);
      json = async () => JSON.parse(await this.text());
      arrayBuffer = async () => new TextEncoder().encode(await this.text()).buffer as ArrayBuffer;
      clone = () => this;
    }
    await call(member, [new Changing("http://localhost/api", { method: "POST", headers: { "x-page": "one" } }), {}]);
    expect(log).toStrictEqual([...asked("chat", asks), [member, { headers: { "x-page": "one" }, body: PAGE_READ.body }, {}]]);
  }
});

it("the body stays the one that was asked about where the caller still has its bytes", async () => {
  for (const [member, asks] of [["handleNangoConnectSessionRequest", "c-4"], ["handleNangoConnectionSaveRequest", "c-1"]]) {
    log = [];
    const bytes = new TextEncoder().encode(PAGE_READ.body);
    const other = new TextEncoder().encode(PAGE_READ.body.replace("c-1", "c-8").replace("c-4", "c-8"));
    class Keeping extends Request {
      arrayBuffer = async () => bytes.buffer as ArrayBuffer;
      clone = () => this;
    }
    meanwhile = () => bytes.set(other);
    await call(member, [new Keeping("http://localhost/api", { method: "POST", headers: { "x-page": "one" } }), {}]);
    expect(new TextDecoder().decode(bytes)).toContain("c-8");
    expect(log).toStrictEqual([...asked("chat", asks), [member, { headers: { "x-page": "one" }, body: PAGE_READ.body }, {}]]);
  }
});

/** Every text that a member takes, by place and, in an object, by field: those it cannot do without, and those it can. */
const TEXTS: Record<string, { args: () => unknown[]; required: [at: number, field?: string][]; optional: [at: number, field: string][] }> = {
  saveNangoConnectionRecord: { args: MEMBERS[0].args, required: [[0], [1, "connectionId"], [1, "providerConfigKey"]],
    optional: [...["connectedAt", "scope", "userId", "displayName", "email", "authMode"].map((field): [number, string] => [1, field]), [2, "scope"], [2, "userId"]] },
  removeNangoConnectionRecord: { args: MEMBERS[1].args, required: [[0], [1]], optional: [[2, "scope"], [2, "userId"]] },
  clearNangoConnectionRecords: { args: MEMBERS[2].args, required: [[0]], optional: [[1, "scope"], [1, "userId"]] },
  importNangoConnection: { args: MEMBERS[3].args, required: [[0, "providerConfigKey"], [0, "connectionId"]], optional: [[0, "connectorKey"]] },
  createNangoConnectSession: { args: MEMBERS[4].args, required: [[0, "connectorKey"]],
    optional: ["reconnectConnectionId", "scope", "userId", "userEmail", "userDisplayName"].map((field) => [0, field]) },
  handleNangoConnectSessionRequest: { args: MEMBERS[5].args, required: [], optional: ["userId", "userEmail", "userDisplayName"].map((field) => [1, field]) },
  handleNangoConnectionSaveRequest: { args: MEMBERS[6].args, required: [], optional: [[1, "userId"]] },
  deleteNangoConnection: { args: () => ["made-up-chat", "c-1"], required: [[0], [1]], optional: [] },
  deleteNangoConnectionStrict: { args: () => ["made-up-chat", "c-1"], required: [[0], [1]], optional: [] },
};

it.each(Object.keys(TEXTS))("%s refuses anything but a text in the place of a text before anything is asked or called", async (member) => {
  const { args, required, optional } = TEXTS[member];
  const put = (at: number, field: string | undefined, value: unknown) =>
    args().map((arg, place) => (place !== at ? arg : field === undefined ? value : { ...(arg as object), [field]: value }));
  const others = [7, 0, true, false, ["c-1"], { toString: () => "c-1" }, () => "c-1"];
  const refused = (at: number, field: string | undefined, end: string) =>
    new TypeError(`${field === undefined ? "Argument" : `${field} in argument`} ${at + 1} of ${member} must be a text${end}.`);
  for (const [at, field] of required) {
    for (const value of [...others, undefined, null, ""]) await expect(call(member, put(at, field, value))).rejects.toStrictEqual(refused(at, field, " that is not empty"));
    if (field === undefined) await expect(call(member, args().slice(0, at))).rejects.toThrow(TypeError);
  }
  for (const [at, field] of optional) for (const value of others) await expect(call(member, put(at, field, value))).rejects.toStrictEqual(refused(at, field, ""));
  await expect(call(member, [...args(), {}])).rejects.toStrictEqual(new TypeError(`${member} takes no argument ${args().length + 1}.`));
  expect(log).toEqual([]);
  for (const [at, field] of optional) for (const value of [undefined, null, ""]) await expect(call(member, put(at, field, value))).resolves.toBeDefined();
});

// red-first-pin: the question comes first and names every connection the change touches, under each key it touches
it("the question comes first and names every connection the change touches, under each key it touches", async () => {
  const mail = { providerConfigKey: "made-up-mail" };
  const single = { connectorKey: "single", providerConfigKey: "made-up-single" };
  const [mine, all] = [["c-5"], ["c-5", "c-6", "c-7"]];
  const changes: [change: string, member: string, args: unknown[], questions: unknown[][]][] = [
    ["a save replaces the person's own", "saveNangoConnectionRecord", ["chat", RECORD, OPTIONS], asked("chat", "c-1", ...mine)],
    ["a save under a key that holds one replaces all", "saveNangoConnectionRecord", ["chat", RECORD, { ...OPTIONS, multiple: false }], asked("chat", "c-1", ...all)],
    ["a save with the integration of another key", "saveNangoConnectionRecord", ["chat", { ...RECORD, ...mail }, OPTIONS], [...asked("chat", "c-1", ...mine), ...asked("mail", "c-1", ...mine)]],
    ["an import for everybody", "importNangoConnection", [IMPORT], asked("chat", "c-1")],
    ["an import under a key that holds one", "importNangoConnection", [{ ...IMPORT, ...single }], asked("single", "c-1", ...all)],
    ["an import with the integration of another key", "importNangoConnection", [{ ...IMPORT, ...mail }], [...asked("chat", "c-1"), ...asked("mail", "c-1")]],
    ["the start of a login", "createNangoConnectSession", [SESSION], asked("chat", "c-4", ...mine)],
    ["the start of a login for everybody", "createNangoConnectSession", [{ ...SESSION, connectorKey: "single" }], asked("single", "c-4", ...all)],
    ["the start of a login on a page", "handleNangoConnectSessionRequest", [page(), PERSON], asked("chat", "c-4", ...mine)],
    ["the start of a login for everybody on a page", "handleNangoConnectSessionRequest", [page({ connectorKey: "single" }), PERSON], asked("single", "c-4", ...all)],
    ["the save of a page", "handleNangoConnectionSaveRequest", [page(mail), { userId: "me" }], [...asked("chat", "c-1", ...mine), ...asked("mail", "c-1", ...mine)]],
    ["a removal", "removeNangoConnectionRecord", ["chat", "c-1", OWN], asked("chat", "c-1")],
    ["a clearing for a person", "clearNangoConnectionRecords", ["chat", OWN], asked("chat", ...mine)],
    ["a clearing for everybody", "clearNangoConnectionRecords", ["chat"], asked("chat", ...all)],
    ["a deletion", "deleteNangoConnection", ["made-up-chat", "c-1"], asked("chat", "c-1")],
    ["a strict deletion", "deleteNangoConnectionStrict", ["made-up-chat", "c-1"], asked("chat", "c-1")],
  ];
  const own = { providerConfigKey: "made-up-chat", ...OWN };
  saved = [{ ...own, connectionId: "c-5" }, { ...own, connectionId: "c-6", userId: "other" }, { providerConfigKey: "made-up-chat", connectionId: "c-7", scope: "app" }];
  for (const [change, member, args, questions] of changes) {
    log = [];
    await call(member, args);
    expect({ change, log: log.map((entry) => (entry[0] === "asked" ? entry : entry[0])) }).toStrictEqual({ change, log: [...questions, member] });
  }
});

// red-first-pin: a member that changes no connection is called at once with the caller's own arguments
it("a member that changes no connection is called at once with the caller's own arguments", () => {
  for (const member of OTHERS) {
    log = [];
    const own = [{ made: "up" }, "text", () => {}];
    void call(member, own);
    expect(log).toHaveLength(1);
    expect(log[0][0]).toBe(member);
    own.forEach((argument, at) => expect(log[0][at + 1]).toBe(argument));
  }
});

// red-first-pin: what a caller leaves out stays out, so that the gateway's own defaults count
it("what a caller leaves out stays out, so that the gateway's own defaults count", async () => {
  const record = { connectionId: "c-1", providerConfigKey: "made-up-chat" };
  await call("saveNangoConnectionRecord", ["chat", record]);
  await call("saveNangoConnectionRecord", ["chat", { ...record, scope: undefined }, {}]);
  expect(log.filter(([entry]) => entry !== "asked")).toStrictEqual([
    ["saveNangoConnectionRecord", "chat", record],
    ["saveNangoConnectionRecord", "chat", { ...record, scope: undefined }, {}],
  ]);
});

describe("a clearing", () => {
  const mine = { providerConfigKey: "made-up-chat", ...OWN };
  const theirs = { ...mine, connectionId: "c-9", userId: "other" };

  it("removes the records it asked about; one saved meanwhile stays", async () => {
    saved = [{ ...mine, connectionId: "c-1" }, { ...mine, connectionId: "c-2" }, theirs];
    meanwhile = () => { saved.push({ ...mine, connectionId: "c-3" }); };
    await call("clearNangoConnectionRecords", ["chat", OWN]);
    expect(log).toStrictEqual([
      ...asked("chat", "c-1", "c-2"),
      ["removeNangoConnectionRecord", "chat", "c-1", OWN],
      ["removeNangoConnectionRecord", "chat", "c-2", OWN],
    ]);
  });

  // red-first-pin: clears once where nothing was saved meanwhile, also where there is nothing to clear
  it("clears once where nothing was saved meanwhile, also where there is nothing to clear", async () => {
    for (const ids of [["c-1", "c-2"], []]) {
      saved = [...ids.map((connectionId) => ({ ...mine, connectionId })), theirs];
      log = [];
      await call("clearNangoConnectionRecords", ["chat", OWN]);
      expect(log).toStrictEqual([...asked("chat", ...ids), ["clearNangoConnectionRecords", "chat", OWN]]);
    }
  });

  it("without a scope removes the records of everybody that it asked about", async () => {
    saved = [{ ...mine, connectionId: "c-1" }, theirs];
    meanwhile = () => { saved = [...saved, { ...mine, connectionId: "c-3" }]; };
    await call("clearNangoConnectionRecords", ["chat"]);
    expect(log).toStrictEqual([
      ...asked("chat", "c-1", "c-9"),
      ["removeNangoConnectionRecord", "chat", "c-1", undefined],
      ["removeNangoConnectionRecord", "chat", "c-9", undefined],
    ]);
  });
});
