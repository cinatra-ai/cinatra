// Every member of the connection gateway that changes a connection asks first who owns the
// connection's key, and waits for the answer. What is then called is what was asked about,
// whatever the caller does with its own object meanwhile. The gateway is a double that notes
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
let calls: unknown[][];
let saved: Saved[];
/** The connections whose owner was asked for. */
let asked: string[][];
/** What the caller does while the owner is read. */
let meanwhile: () => void;
/** What happened, in its order: a question about a connection, or a call of the gateway. */
let order: ("asked" | "called")[];

/** What the gateway reads of the requests it is called with: a header and the body. */
let bodies: [string | null, string][] = [];

const notes = (member: string) => async (...args: unknown[]) => {
  // Read here, as the gateway does: afterwards the caller may change its object.
  order.push("called");
  calls.push([member, ...args.map((arg) => (arg instanceof Request ? "the request" : structuredClone(arg)))]);
  for (const arg of args) if (arg instanceof Request) bodies.push([arg.headers.get("x-signature"), await arg.text()]);
  return { body: {} };
};

beforeEach(() => {
  calls = [];
  saved = [];
  asked = [];
  order = [];
  meanwhile = () => {};
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => {
      await Promise.resolve();
      meanwhile();
      return [{ packageName: "@example-org/made-up-chat", kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: ["chat", "mail", "single"] } }];
    },
    readConnectionIdentity: async (key, id) => {
      asked.push([key, id]);
      order.push("asked");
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
      ...Object.fromEntries(
        ["saveNangoConnectionRecord", "removeNangoConnectionRecord", "clearNangoConnectionRecords", "importNangoConnection",
          "createNangoConnectSession", "handleNangoConnectSessionRequest", "handleNangoConnectionSaveRequest", "handleNangoWebhookRequest"].map((member) => [member, notes(member)]),
      ),
    },
  });
});

const gateway = () => resolveCapabilityProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as NangoSystemSurface;
const request = () => new Request("http://localhost/api", { method: "POST", body: JSON.stringify({ connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId: "c-1", reconnectConnectionId: "c-1", scope: "user" }) });

const RECORD = {
  connectionId: "c-1", providerConfigKey: "made-up-chat", connectedAt: "2026-01-02T03:04:05.678Z", scope: "user", userId: "me",
  displayName: "Me", email: "me@example.test", authMode: "API_KEY", metadata: { site: "a" },
} as const;
const OPTIONS = { scope: "user", userId: "me", multiple: true } as const;
const IMPORT = {
  connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId: "c-1", credentials: { type: "API_KEY", apiKey: "k" },
  metadata: { site: "a" }, connectionConfig: { region: "b" }, endUser: { id: "me" }, tags: { t: "1" },
};
const SESSION = { connectorKey: "chat", reconnectConnectionId: "c-1", scope: "user", userId: "me", userEmail: "me@example.test", userDisplayName: "Me" } as const;
const PERSON = { userId: "me", userEmail: "me@example.test", userDisplayName: "Me" };

const OWN = { scope: "user", userId: "me" } as const;
/** Each member that changes a connection and takes an object of fields: the objects, how it is called, and what the gateway has to get. */
const MEMBERS: { member: string; objects: object[]; call: (objects: never[]) => Promise<unknown>; gets: unknown[] }[] = [
  { member: "saveNangoConnectionRecord", objects: [RECORD, OPTIONS], gets: ["chat", RECORD, OPTIONS],
    call: ([record, options]) => gateway().saveNangoConnectionRecord("chat", record, options) },
  { member: "removeNangoConnectionRecord", objects: [OWN], gets: ["chat", "c-1", OWN],
    call: ([options]) => gateway().removeNangoConnectionRecord("chat", "c-1", options) },
  { member: "importNangoConnection", objects: [IMPORT], gets: [IMPORT], call: ([input]) => gateway().importNangoConnection(input) },
  { member: "createNangoConnectSession", objects: [SESSION], gets: [SESSION], call: ([input]) => gateway().createNangoConnectSession(input) },
  { member: "handleNangoConnectSessionRequest", objects: [PERSON], gets: ["the request", PERSON],
    call: ([options]) => gateway().handleNangoConnectSessionRequest(request(), options) },
  { member: "handleNangoConnectionSaveRequest", objects: [{ userId: "me" }], gets: ["the request", { userId: "me" }],
    call: ([options]) => gateway().handleNangoConnectionSaveRequest(request(), options) },
];

describe.each(MEMBERS)("$member", ({ member, objects, call, gets }) => {
  it.each(["right after the call", "while the owner is read"])("is called with what was asked about, whatever the caller changes %s", async (moment) => {
    const own = objects.map((object) => ({ ...object })) as Record<string, unknown>[];
    const change = () => own.forEach((object) => Object.keys(object).forEach((name) => { object[name] = "changed"; }));
    if (moment === "while the owner is read") meanwhile = change;
    const called = call(own as never[]);
    if (moment === "right after the call") change();
    await called;
    expect(calls).toEqual([[member, ...gets]]);
    expect(asked).toEqual([["chat", "c-1"]]);
    expect(order).toEqual(["asked", "called"]);
  });

  it("is called with what was asked about, also where the fields are static ones of a class", async () => {
    const own = objects.map((object) => Object.assign(class {}, object)) as unknown as Record<string, unknown>[];
    meanwhile = () => own.forEach((object) => Object.keys(object).forEach((name) => { object[name] = "changed"; }));
    await call(own as never[]);
    expect(calls).toEqual([[member, ...gets]]);
    expect(asked).toEqual([["chat", "c-1"]]);
  });

  it("gets a field that a class computes, and each is read once", async () => {
    const reads: string[] = [];
    const own = objects.map((object) => Object.create(Object.defineProperties({}, Object.fromEntries(
      Object.entries(object).map(([name, value]) => [name, { get: () => { reads.push(name); return value; } }]),
    ))));
    await call(own as never[]);
    expect(calls).toEqual([[member, ...gets]]);
    expect(asked).toEqual([["chat", "c-1"]]);
    expect(reads.sort()).toEqual(objects.flatMap((object) => Object.keys(object)).sort());
  });
});

// red-first-pin: every member gets the fields in the order of the caller
it("every member gets the fields in the order of the caller", async () => {
  for (const { member, objects, call, gets } of MEMBERS) {
    calls = [];
    const own = objects.map((object) => Object.fromEntries(Object.entries(object).reverse()));
    await call(own as never[]);
    expect(JSON.stringify(calls)).toBe(JSON.stringify([[member, ...gets.map((given) => own[objects.indexOf(given as object)] ?? given)]]));
  }
});

it("the gateway reads the body that was asked about, also of a request that answers anew each time", async () => {
  const body = (connectionId: string) => JSON.stringify({ connectorKey: "chat", providerConfigKey: "made-up-chat", connectionId, reconnectConnectionId: connectionId });
  const members = ["handleNangoConnectSessionRequest", "handleNangoConnectionSaveRequest", "handleNangoWebhookRequest"] as const;
  for (const [member, asObject] of members.flatMap((member) => [[member, false], [member, true]] as const)) {
    saved = [{ connectionId: "c-1", providerConfigKey: "made-up-chat" }];
    calls = [];
    asked = [];
    bodies = [];
    let reads = 0;
    class Changing extends Request {
      // With `asObject` the text itself is an object that says another text each time.
      text = async () => {
        const next = () => body(reads++ ? "c-2" : "c-1");
        return asObject ? ({ toString: next } as unknown as string) : next();
      };
      json = async () => JSON.parse(await this.text());
      clone = () => this;
    }
    const changing = new Changing("http://localhost/api", { method: "POST", headers: { "x-signature": "signed" } });
    await (gateway()[member] as (request: Request, options?: object) => Promise<unknown>)(changing, {});
    expect({ member, asObject, asked, bodies }).toEqual({ member, asObject, asked: [["chat", "c-1"]], bodies: [["signed", body("c-1")]] });
  }
});

// red-first-pin: the question names every connection the change touches, under each key it touches
it("the question names every connection the change touches, under each key it touches", async () => {
  const mail = { providerConfigKey: "made-up-mail" };
  const single = { connectorKey: "single", providerConfigKey: "made-up-single" };
  const page = (fields: object) => new Request("http://localhost/api", { method: "POST", body: JSON.stringify({ connectorKey: "chat", connectionId: "c-1", reconnectConnectionId: "c-1", ...fields }) });
  const of = (key: string, ...ids: string[]) => ids.map((id) => [key, id]);
  const [mine, all] = [["c-1", "c-5"], ["c-1", "c-5", "c-6", "c-7"]];
  const changes: [string, () => Promise<unknown>, string[][]][] = [
    ["a save replaces the person's own", () => gateway().saveNangoConnectionRecord("chat", RECORD, OPTIONS), of("chat", ...mine)],
    ["a save under a key that holds one replaces all", () => gateway().saveNangoConnectionRecord("chat", RECORD, { ...OPTIONS, multiple: false }), of("chat", ...all)],
    ["a save with the integration of another key", () => gateway().saveNangoConnectionRecord("chat", { ...RECORD, ...mail }, OPTIONS), [...of("chat", ...mine), ...of("mail", ...mine)]],
    ["an import for everybody", () => gateway().importNangoConnection(IMPORT), of("chat", "c-1")],
    ["an import under a key that holds one", () => gateway().importNangoConnection({ ...IMPORT, ...single }), of("single", ...all)],
    ["an import with the integration of another key", () => gateway().importNangoConnection({ ...IMPORT, ...mail }), [...of("chat", "c-1"), ...of("mail", "c-1")]],
    ["the start of a login", () => gateway().createNangoConnectSession(SESSION), of("chat", ...mine)],
    ["the start of a login on a page", () => gateway().handleNangoConnectSessionRequest(page({ scope: "user" }), PERSON), of("chat", ...mine)],
    ["the start of a login for everybody", () => gateway().handleNangoConnectSessionRequest(page({ connectorKey: "single" }), PERSON), of("single", ...all)],
    ["the save of a page", () => gateway().handleNangoConnectionSaveRequest(page({ scope: "user", ...mail }), { userId: "me" }), [...of("chat", ...mine), ...of("mail", ...mine)]],
    ["a removal touches one", () => gateway().removeNangoConnectionRecord("chat", "c-1", OWN), of("chat", "c-1")],
  ];
  const own = { providerConfigKey: "made-up-chat", ...OWN };
  saved = [{ ...own, connectionId: "c-5" }, { ...own, connectionId: "c-6", userId: "other" }, { providerConfigKey: "made-up-chat", connectionId: "c-7", scope: "app" }];
  for (const [change, call, touched] of changes) {
    asked = [];
    order = [];
    await call();
    expect({ change, asked, order }).toEqual({ change, asked: touched, order: [...touched.map(() => "asked"), "called"] });
  }
});

describe("what a caller leaves out", () => {
  // red-first-pin: stays out, so that the gateway's own defaults count
  it("stays out, so that the gateway's own defaults count", async () => {
    const record = { connectionId: "c-1", providerConfigKey: "made-up-chat" };
    await gateway().saveNangoConnectionRecord("chat", record);
    await gateway().saveNangoConnectionRecord("chat", record, {});
    expect(calls).toStrictEqual([
      ["saveNangoConnectionRecord", "chat", record],
      ["saveNangoConnectionRecord", "chat", record, {}],
    ]);
  });
});

describe("clearNangoConnectionRecords", () => {
  const mine = { providerConfigKey: "made-up-chat", scope: "user", userId: "me" } as const;
  const theirs = { ...mine, connectionId: "c-9", userId: "other" };

  it("removes the records it asked about; one saved meanwhile stays", async () => {
    saved = [{ ...mine, connectionId: "c-1" }, { ...mine, connectionId: "c-2" }, theirs];
    const options: { scope: "app" | "user"; userId?: string } = { scope: "user", userId: "me" };
    meanwhile = () => {
      saved.push({ ...mine, connectionId: "c-3" });
      Object.assign(options, { scope: "app", userId: "other" });
    };
    await gateway().clearNangoConnectionRecords("chat", options);
    expect(calls).toEqual([
      ["removeNangoConnectionRecord", "chat", "c-1", { scope: "user", userId: "me" }],
      ["removeNangoConnectionRecord", "chat", "c-2", { scope: "user", userId: "me" }],
    ]);
    expect(asked).toEqual([["chat", "c-1"], ["chat", "c-2"]]);
  });

  // red-first-pin: clears once where nothing was saved meanwhile, also where there is nothing to clear
  it("clears once where nothing was saved meanwhile, also where there is nothing to clear", async () => {
    for (const records of [[{ ...mine, connectionId: "c-1" }, { ...mine, connectionId: "c-2" }, theirs], [theirs], []]) {
      saved = records;
      calls = [];
      await gateway().clearNangoConnectionRecords("chat", { scope: "user", userId: "me" });
      expect(calls).toEqual([["clearNangoConnectionRecords", "chat", { scope: "user", userId: "me" }]]);
    }
  });

  it("without a scope it removes the records of everybody that it asked about", async () => {
    saved = [{ ...mine, connectionId: "c-1" }, theirs];
    meanwhile = () => { saved = [...saved, { ...mine, connectionId: "c-3" }]; };
    await gateway().clearNangoConnectionRecords("chat");
    expect(calls).toEqual([
      ["removeNangoConnectionRecord", "chat", "c-1", undefined],
      ["removeNangoConnectionRecord", "chat", "c-9", undefined],
    ]);
    expect(asked).toEqual([["chat", "c-1"], ["chat", "c-9"]]);
  });
});
