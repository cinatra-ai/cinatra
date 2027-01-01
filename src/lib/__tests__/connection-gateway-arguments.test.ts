// Every member of the connection gateway that changes a connection asks first who owns the
// connection's key, and waits for the answer. What is then called is what was asked about,
// whatever the caller does with its own objects meanwhile. The gateway is a double that notes
// what it is called with; the owner is read from a stand-in for the install records.
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";
import type { NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  resolveCapabilityProviders,
  setConnectionOwnershipReaders,
} from "@/lib/extension-capabilities-registry";

/** A saved connection, of the key "chat" where it names none. */
type Saved = { key?: string; connectionId: string; providerConfigKey: string; scope?: "app" | "user"; userId?: string };
let saved: Saved[];
/** What the caller does while the owner is read. */
let meanwhile: () => void;
/** What happens once a record is removed. */
let afterRemoval: () => void;
/** The questions and the calls, in their order: whose connection was asked for, and what the gateway was called with. */
let log: unknown[][];
/** How often the owner of a key, or the saved connections, were looked up. */
let lookUps: number;

const asked = (key: string, ...ids: string[]) => ids.map((id) => ["asked", key, id]);

/** What the gateway can read of an argument, and all of a request. */
const read = async (argument: unknown) => {
  if (!(argument instanceof Request)) return structuredClone(argument);
  const headers = Object.fromEntries(argument.headers);
  return { method: argument.method, url: argument.url, headers, body: await argument.text() };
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
  lookUps = 0;
  meanwhile = () => {};
  afterRemoval = () => {};
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => {
      lookUps++;
      await Promise.resolve();
      meanwhile();
      return [{ packageName: "@example-org/made-up-chat", kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: ["chat", "mail", "single", "stated"] } }];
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
      // One key is stated to hold one connection for all, so nothing else is asked about the others.
      connectorDefinitions: { chat: { key: "chat", multiple: true }, single: { key: "single" }, stated: { key: "stated", oneForInstallation: true } },
      listSavedNangoConnections: (key: string, options?: { scope?: string; userId?: string }) => {
        lookUps++;
        return saved.filter((c) => (c.key ?? "chat") === key && (!options?.scope || (c.scope === options.scope && c.userId === options.userId)));
      },
      ...Object.fromEntries(CHANGING.map((member) => [member, notes(member)])),
      removeNangoConnectionRecord: (...args: unknown[]) => {
        const noted = notes("removeNangoConnectionRecord")(...args);
        afterRemoval();
        return noted;
      },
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
const PAGE_READ = { method: "POST", url: "http://localhost/api", headers: { "content-type": "text/plain;charset=UTF-8", "x-page": "one" }, body: JSON.stringify(PAGE) };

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
  else if (typeof value === "object" && value !== null) {
    for (const [name, inside] of Object.entries(value)) {
      changeAll(inside);
      (value as Record<string, unknown>)[name] = "changed";
    }
  }
}

it("the connection for all stays as it is where nothing can tell who a manager is", async () => {
  const answer = await call("removeNangoConnectionRecord", ["stated", "c-1"]).then(() => "changed", (error: Error) => error.message);
  expect([answer, log]).toEqual(['The "stated" connection serves the whole installation, so only an admin can change it.', []]);
});

describe.each(MEMBERS)("$member", ({ member, args, gets = args(), asks }) => {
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

  it("is called without a field that the contract does not name, at each depth", async () => {
    const more = (value: unknown): unknown => (typeof value !== "object" || value === null || value instanceof Request ? value : { ...value, ...("endUser" in value && { endUser: more(value.endUser) }), madeUp: "field" });
    await call(member, args().map(more));
    expect(log).toStrictEqual([...asked("chat", asks), [member, ...gets]]);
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
    expect(log).toStrictEqual([...asked("chat", asks), [member, { ...PAGE_READ, headers: { "x-page": "one" } }, {}]]);
    expect(reads).toBe(1);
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
    expect(log).toStrictEqual([...asked("chat", asks), [member, { ...PAGE_READ, headers: { "x-page": "one" } }, {}]]);
  }
});

/** A call with every argument and every field that the contract names: one that it gains does not compile until it stands here. */
type Whole<T> = T extends Request | string | boolean ? T : string extends keyof T ? T : { [K in keyof T]-?: Whole<NonNullable<T[K]>> };
type WholeCall<M extends keyof NangoSystemSurface> = Whole<Parameters<Extract<NangoSystemSurface[M], (...args: never[]) => unknown>>>;
const WHOLE: { [M in "saveNangoConnectionRecord" | "removeNangoConnectionRecord" | "clearNangoConnectionRecords" | "importNangoConnection" | "createNangoConnectSession"
  | "handleNangoConnectSessionRequest" | "handleNangoConnectionSaveRequest" | "deleteNangoConnection"]: () => WholeCall<M> } & { deleteNangoConnectionStrict: () => [string, string] } = {
  saveNangoConnectionRecord: () => ["chat", structuredClone(RECORD), { ...OPTIONS }],
  removeNangoConnectionRecord: () => ["chat", "c-1", { ...OWN }],
  clearNangoConnectionRecords: () => ["chat", { ...OWN }],
  importNangoConnection: () => [{ ...structuredClone(IMPORT), endUser: { id: "me", email: "me@example.test", display_name: "Me" } }],
  createNangoConnectSession: () => [{ ...SESSION }],
  handleNangoConnectSessionRequest: () => [page(), { ...PERSON }],
  handleNangoConnectionSaveRequest: () => [page(), { userId: "me" }],
  deleteNangoConnection: () => ["made-up-chat", "c-1"],
  deleteNangoConnectionStrict: () => ["made-up-chat", "c-1"],
};
/** The places that a call cannot do without, "0" the first argument and "0.id" its field "id". Every other place can be left out. */
const NEEDED: Record<string, string[]> = {
  saveNangoConnectionRecord: ["0", "1", "1.connectionId", "1.providerConfigKey"],
  removeNangoConnectionRecord: ["0", "1"],
  clearNangoConnectionRecords: ["0"],
  importNangoConnection: ["0", "0.providerConfigKey", "0.connectionId", "0.credentials", "0.endUser.id"],
  createNangoConnectSession: ["0", "0.connectorKey"],
  handleNangoConnectSessionRequest: ["0"],
  handleNangoConnectionSaveRequest: ["0"],
  deleteNangoConnection: ["0", "1"],
  deleteNangoConnectionStrict: ["0", "1"],
};
/** What stands in these is the caller's own, and is handed on as JSON. */
const JSON_FIELDS = ["credentials", "metadata", "connectionConfig"];
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !(value instanceof Request);

/** Every place of a call with the value that stands there. */
const placesOf = (value: Record<string, unknown> | unknown[], path: string[] = []): [path: string[], value: unknown][] =>
  Object.entries(value).flatMap(([name, inside]): [string[], unknown][] => [[[...path, name], inside],
    ...(isPlainObject(inside) && !JSON_FIELDS.includes(name) ? placesOf(inside, [...path, name]) : [])]);
/** The call with another value at one place, or with nothing there. */
const withValue = (args: unknown[], path: string[], ...value: [unknown?]): unknown[] => {
  const last = path.at(-1) as string;
  const holder = path.slice(0, -1).reduce((at: Record<string, unknown>, name) => at[name] as Record<string, unknown>, args as unknown as Record<string, unknown>);
  if (value.length) holder[last] = value[0];
  else if (path.length === 1) args.length = Number(last);
  else delete holder[last];
  return args;
};

/** What is refused at a place where `value` is right, and what the refusal says. */
function wrongAt(name: string, value: unknown): [wrong: unknown[], mustBe: string] {
  const [list, object, text, call] = [["c-1"], { id: "c-1" }, "c-1", () => "c-1"];
  if (name === "scope") return [[7, true, list, object, call, "", "other"], '"app" or "user"'];
  if (typeof value === "string") return [[7, 0, true, false, list, object, call], "a text"];
  if (typeof value === "boolean") return [[7, 0, text, "", list, object, call], "true or false"];
  if (value instanceof Request) return [[7, true, text, list, object, call], "a request"];
  const others = [new Map([["id", "c-1"]]), Object.create(object), Object.create(Object.assign(Object.create(null), object)), new (class { id = "c-1"; })(),
    Object.create({ ...object, isPrototypeOf: call }), runInNewContext("({ id: 'c-1' })"), class { static id = "c-1"; },
    // A field that is hidden, computed, or named by no text.
    Object.defineProperty({}, "id", { value: "c-1" }), { get id() { return "c-1"; } }, { ...object, [Symbol("id")]: "c-1" }];
  return [[7, 0, true, false, text, "", list, call, ...others], "a plain object"];
}

it.each(Object.entries(WHOLE))("%s refuses what the contract does not allow at any place before anything is asked or called", async (member, whole) => {
  const needed = NEEDED[member];
  const places = placesOf(whole());
  expect(places.map(([path]) => path.join("."))).toEqual(expect.arrayContaining(needed));
  const left: unknown[][] = [];
  for (const [path, value] of places) {
    const what = path.reduce((outer, name) => (outer ? `${name} in ${outer[0].toLowerCase()}${outer.slice(1)}` : `Argument ${Number(name) + 1} of ${member}`), "");
    const refuses = async (mustBe: string, ...given: [unknown?]) =>
      await expect(call(member, withValue(whole(), path, ...given)), `${path} ${typeof given[0]}`).rejects.toStrictEqual(new TypeError(`${what} must be ${mustBe}.`));
    const [wrong, mustBe] = wrongAt(path.at(-1) as string, value);
    for (const one of wrong) await refuses(mustBe, one);
    if (JSON_FIELDS.includes(path.at(-1) as string)) await refuses(mustBe, { toJSON: () => "c-1" });
    if (!needed.includes(path.join("."))) {
      left.push(withValue(whole(), path), withValue(whole(), path, undefined));
      if (path.at(-2) === "tags") await refuses(mustBe, null);
      else left.push(withValue(whole(), path, null));
      continue;
    }
    await refuses(mustBe, undefined);
    await refuses(mustBe, null);
    await refuses(mustBe);
    if (typeof value === "string") await refuses("a text that is not empty", "");
  }
  await expect(call(member, [...whole(), undefined])).rejects.toStrictEqual(new TypeError(`${member} takes no argument ${whole().length + 1}.`));
  expect({ log, lookUps }).toEqual({ log: [], lookUps: 0 });
  for (const args of [whole(), ...left]) await expect(call(member, args)).resolves.toBeDefined();
  expect(lookUps).toBeGreaterThan(0);
});

it("the question comes first and names every connection the change touches, under each key it touches", async () => {
  const mail = { providerConfigKey: "made-up-mail" };
  const single = { connectorKey: "single", providerConfigKey: "made-up-single" };
  const mine = (key: string) => [`${key}-5`];
  const all = (key: string) => [5, 6, 7, 8].map((id) => `${key}-${id}`);
  const { connectionId, providerConfigKey } = RECORD;
  const bare = { connectionId, providerConfigKey };
  const changes: [change: string, member: string, args: unknown[], questions: unknown[][]][] = [
    ["a save replaces the person's own", "saveNangoConnectionRecord", ["chat", RECORD, OPTIONS], asked("chat", "c-1", ...mine("chat"))],
    ["a save under a key that holds one replaces all", "saveNangoConnectionRecord", ["chat", RECORD, { ...OPTIONS, multiple: false }], asked("chat", "c-1", ...all("chat"))],
    ["a save for a person with options for everybody", "saveNangoConnectionRecord", ["chat", RECORD, { scope: "app", userId: "other", multiple: true }], asked("chat", "c-1", ...mine("chat"))],
    ["a save for a person with options for another", "saveNangoConnectionRecord", ["chat", RECORD, { ...OPTIONS, userId: "other" }], asked("chat", "c-1", ...mine("chat"))],
    ["a save for everybody with options for a person", "saveNangoConnectionRecord", ["chat", { ...bare, scope: "app" }, OPTIONS], asked("chat", "c-1")],
    ["a save for the person of the options", "saveNangoConnectionRecord", ["chat", bare, OPTIONS], asked("chat", "c-1", ...mine("chat"))],
    ["a save for a person that only the options of another scope name", "saveNangoConnectionRecord", ["chat", { ...bare, scope: "user" }, { userId: "me", multiple: true }], asked("chat", "c-1", "chat-8")],
    ["a save under a key that holds one, with options for several", "saveNangoConnectionRecord", ["single", { ...bare, ...single }, { multiple: true }], asked("single", "c-1", ...all("single"))],
    ["a save with the integration of another key", "saveNangoConnectionRecord", ["chat", { ...RECORD, ...mail }, OPTIONS], [...asked("chat", "c-1", ...mine("chat")), ...asked("mail", "c-1", ...mine("mail"))]],
    ["an import for everybody", "importNangoConnection", [IMPORT], asked("chat", "c-1")],
    ["an import under a key that holds one", "importNangoConnection", [{ ...IMPORT, ...single }], asked("single", "c-1", ...all("single"))],
    ["an import with the integration of another key", "importNangoConnection", [{ ...IMPORT, ...mail }], [...asked("chat", "c-1"), ...asked("mail", "c-1")]],
    ["the start of a login", "createNangoConnectSession", [SESSION], asked("chat", "c-4", ...mine("chat"))],
    ["the start of a login for everybody", "createNangoConnectSession", [{ ...SESSION, connectorKey: "single" }], asked("single", "c-4", ...all("single"))],
    ["the start of a login on a page", "handleNangoConnectSessionRequest", [page(), PERSON], asked("chat", "c-4", ...mine("chat"))],
    ["the start of a login for everybody on a page", "handleNangoConnectSessionRequest", [page({ connectorKey: "single" }), PERSON], asked("single", "c-4", ...all("single"))],
    ["the save of a page", "handleNangoConnectionSaveRequest", [page(mail), { userId: "me" }], [...asked("chat", "c-1", ...mine("chat")), ...asked("mail", "c-1", ...mine("mail"))]],
    ["a removal", "removeNangoConnectionRecord", ["chat", "c-1", OWN], asked("chat", "c-1")],
    ["a clearing for a person", "clearNangoConnectionRecords", ["chat", OWN], asked("chat", ...mine("chat"))],
    ["a clearing for everybody", "clearNangoConnectionRecords", ["chat"], asked("chat", ...all("chat"))],
    ["a deletion", "deleteNangoConnection", ["made-up-chat", "c-1"], asked("chat", "c-1")],
    ["a strict deletion", "deleteNangoConnectionStrict", ["made-up-chat", "c-1"], asked("chat", "c-1")],
  ];
  saved = ["chat", "mail", "single"].flatMap((key): Saved[] => {
    const own = { key, providerConfigKey: `made-up-${key}` };
    return [{ ...own, ...OWN, connectionId: `${key}-5` }, { ...own, ...OWN, connectionId: `${key}-6`, userId: "other" }, { ...own, connectionId: `${key}-7`, scope: "app" },
      { ...own, connectionId: `${key}-8`, scope: "user" }];
  });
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
  await call("saveNangoConnectionRecord", ["chat", record, {}]);
  expect(log.filter(([entry]) => entry !== "asked")).toStrictEqual([
    ["saveNangoConnectionRecord", "chat", record],
    ["saveNangoConnectionRecord", "chat", record, {}],
  ]);
});

it("a field without a value is left out: the gateway would take it before the scope of the options", async () => {
  const record = { connectionId: "c-1", providerConfigKey: "made-up-chat" };
  for (const nothing of [undefined, null]) {
    log = [];
    await call("saveNangoConnectionRecord", ["chat", { ...record, scope: nothing, userId: nothing, metadata: nothing }, { ...OWN, multiple: nothing }]);
    await call("importNangoConnection", [{ ...IMPORT, endUser: { id: "me", email: nothing }, tags: nothing }]);
    await call("clearNangoConnectionRecords", ["chat", nothing]);
    const input = Object.fromEntries(Object.entries(IMPORT).filter(([name]) => name !== "tags"));
    expect(log.filter(([entry]) => entry !== "asked")).toStrictEqual([
      ["saveNangoConnectionRecord", "chat", record, OWN],
      ["importNangoConnection", input],
      ["clearNangoConnectionRecords", "chat", undefined],
    ]);
  }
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

  it("removes the records it asked about, also where as many are saved as before", async () => {
    saved = [{ ...mine, connectionId: "c-1" }, { ...mine, connectionId: "c-2" }];
    meanwhile = () => { saved = [{ ...mine, connectionId: "c-2" }, { ...mine, connectionId: "c-3" }]; };
    await call("clearNangoConnectionRecords", ["chat", OWN]);
    expect(log).toStrictEqual([...asked("chat", "c-1", "c-2"), ["removeNangoConnectionRecord", "chat", "c-2", OWN]]);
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
      ["removeNangoConnectionRecord", "chat", "c-1", OWN],
      ["removeNangoConnectionRecord", "chat", "c-9", { scope: "user", userId: "other" }],
    ]);
  });

  it("leaves a connection that was replaced under the same id: for another person, for everybody, or during the removals", async () => {
    const forAll = { providerConfigKey: "made-up-chat", connectionId: "c-1", scope: "app" as const };
    const own = { ...mine, connectionId: "c-1" };
    for (const [before, after] of [[own, { ...theirs, connectionId: "c-1" }], [own, forAll], [forAll, own], [{ ...own, userId: undefined }, forAll]]) {
      saved = [before, { ...mine, connectionId: "c-2" }];
      meanwhile = () => { saved = [after, { ...mine, connectionId: "c-2" }]; };
      log = [];
      await call("clearNangoConnectionRecords", ["chat"]);
      expect(log).toStrictEqual([...asked("chat", "c-1", "c-2"), ["removeNangoConnectionRecord", "chat", "c-2", OWN]]);
    }
    saved = [own, { ...mine, connectionId: "c-2" }];
    meanwhile = () => { saved = [own, { ...mine, connectionId: "c-2" }, theirs]; };
    afterRemoval = () => { saved = [{ ...theirs, connectionId: "c-2" }]; };
    log = [];
    await call("clearNangoConnectionRecords", ["chat"]);
    expect(log).toStrictEqual([...asked("chat", "c-1", "c-2"), ["removeNangoConnectionRecord", "chat", "c-1", OWN]]);
  });
});
