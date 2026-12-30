// One save handler for each connection key (cinatra#7378): a connector that asks the registered handlers reaches
// only the one whose own package alone declares the key. The packages, the keys and the handlers are made up.
import { format } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NangoConnectionMaterializer } from "@cinatra-ai/sdk-extensions";
import { NANGO_CONNECTION_MATERIALIZER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

vi.mock("server-only", () => ({}));

import {
  invalidateProvidersForPackage,
  providersForCaller,
  registerCapabilityProvider,
  resolveCapabilityProviders,
  setConnectionOwnershipReaders,
} from "@/lib/extension-capabilities-registry";

const INK = "@made-up/ink-connector";
const PAPER = "@made-up/paper-connector";
const CORE = "@cinatra-ai/host";
const SAVING = "@made-up/saving-connector";
const packages = [PAPER, CORE, INK];
let declared: Array<{ packageName: string; keys: string[]; status?: string }>;
/** Which handler was called, and with what. */
let called: unknown[];
/** What happens while the packages that declare a key are looked up. */
let duringLookup: () => void;

/** A handler that takes every key. It cannot be changed, and it needs itself as `this`. */
class Handler {
  constructor(readonly name: string) {
    Object.freeze(this);
  }
  async materialize(input: unknown) {
    called.push([this.name, input]);
    return { handled: true };
  }
}

const input = (connectorKey: string) => ({ connectorKey, providerConfigKey: "made-up", connectionId: "one", scope: "user" as const, userId: "me" });
/** Asks every registered handler, as the connector that makes the save does. */
async function ask(connectorKey: string, given = input(connectorKey)) {
  const answers: unknown[] = [];
  for (const { packageName, impl } of providersForCaller(
    NANGO_CONNECTION_MATERIALIZER_CAPABILITY, resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY), SAVING)) {
    const handler = impl as NangoConnectionMaterializer;
    answers.push([packageName, typeof handler.materialize === "function" && (await handler.materialize(given)).handled]);
  }
  return answers;
}
const register = (packageName: string) =>
  registerCapabilityProvider(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, { packageName, impl: new Handler(packageName) });
/** The lines of the log, one for each handler that was not asked. */
const logged = () => vi.mocked(console.info).mock.calls.map(([line, ...values]) => format(line, ...values));
const notAsked = (packageName: string, connectorKey: string, reason: string) =>
  `[connection-save] the save handler of ${packageName} was not asked for the connection key "${connectorKey}": ${reason}.`;

beforeEach(() => {
  called = [];
  duringLookup = () => undefined;
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  declared = [{ packageName: INK, keys: ["ink", "blot"] }, { packageName: PAPER, keys: ["paper"] }];
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => {
      await Promise.resolve();
      duringLookup();
      return declared.map(({ packageName, keys, status = "active" }) =>
        ({ packageName, kind: "connector", status, connectorConnectionDeclaration: { connectionKeys: keys } }));
    },
    readConnectionIdentity: async () => null, mayManageConnector: async () => true,
  });
  for (const name of packages) register(name);
});
afterEach(() => {
  packages.forEach(invalidateProvidersForPackage);
  vi.restoreAllMocks();
});

it.each([["ink", INK], ["blot", INK], ["paper", PAPER]])("only the owner's handler takes part in the save of %s", async (key, owner) => {
  expect(await ask(key)).toEqual([[PAPER, owner === PAPER], [CORE, false], [INK, owner === INK]]);
  expect(called).toEqual([[owner, input(key)]]);
  expect(logged()).toEqual(packages.filter((name) => name !== owner).map((name) => notAsked(name, key, `it is declared by ${owner}`)));
});

it("a handler that has its function only at a later look is not asked for a foreign key, and its function is read once for its own", async () => {
  let looks = 0;
  const impl = {
    get materialize() {
      looks += 1;
      return looks % 2 === 0 ? new Handler(PAPER).materialize.bind(new Handler(PAPER)) : undefined;
    },
  };
  registerCapabilityProvider(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, { packageName: PAPER, impl });
  expect(await ask("ink")).toEqual([[PAPER, false], [CORE, false], [INK, true]]);
  expect([looks, called]).toEqual([0, [[INK, input("ink")]]]);
  called = [];
  // The first look finds nothing, the second one the function.
  expect(await ask("paper")).toEqual([[PAPER, false], [CORE, false], [INK, false]]);
  expect([looks, called]).toEqual([1, []]);
  expect(await ask("paper")).toEqual([[PAPER, true], [CORE, false], [INK, false]]);
  expect([looks, called]).toEqual([2, [[PAPER, input("paper")]]]);
});

it.each([
  ["the key", { connectorKey: "paper" }],
  ["the connection", { connectionId: "two" }],
  ["every field", { connectorKey: "paper", providerConfigKey: "other", connectionId: "two", siteUrl: "https://two.example", scope: "app" as const, userId: "you" }],
])("the owner's handler gets what was asked about when the caller changes %s during the lookup", async (_case, change) => {
  const given = { ...input("ink"), siteUrl: "https://one.example" };
  const before = { ...given };
  const lookup = vi.fn(() => { Object.assign(given, change); });
  duringLookup = lookup;
  const [provider] = providersForCaller(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, [{ packageName: INK, impl: new Handler(INK) }], SAVING);
  expect(await (provider!.impl as unknown as NangoConnectionMaterializer).materialize(given)).toEqual({ handled: true });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(called).toEqual([[INK, before]]);
});

it("an input whose fields are computed by its class reaches the owner's handler whole, and each field is read once", async () => {
  const fields = { ...input("ink"), siteUrl: "https://one.example" };
  const reads: string[] = [];
  class Given {}
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(Given.prototype, name, { get: () => { reads.push(name); return value; } });
  }
  const [provider] = providersForCaller(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, [{ packageName: INK, impl: new Handler(INK) }], SAVING);
  expect(await (provider!.impl as unknown as NangoConnectionMaterializer).materialize(new Given() as typeof fields)).toEqual({ handled: true });
  expect(called).toEqual([[INK, fields]]);
  expect(reads.sort()).toEqual(Object.keys(fields).sort());
});

it("a handler cannot change what the next one is asked about", async () => {
  const given = input("ink");
  registerCapabilityProvider(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, { packageName: PAPER, impl: { materialize: async (own: { connectorKey: string }) => {
    called.push([PAPER, { ...own }]);
    own.connectorKey = "ink";
    return { handled: true };
  } } });
  expect(await ask("ink", given)).toEqual([[PAPER, false], [CORE, false], [INK, true]]);
  await expect(ask("paper", Object.assign(given, { connectorKey: "paper" }))).rejects.toThrow(TypeError);
  expect(called).toEqual([[INK, input("ink")], [PAPER, input("paper")]]);
  expect(given).toEqual(input("paper"));
});

it.each([
  ["two packages declare", () => declared.push({ packageName: PAPER, keys: ["ink"] }), `it is declared by ${INK} and ${PAPER}`],
  ["no package declares", () => { declared = []; }, "no installed connector declares it"],
  ["only an archived package declares", () => { declared = [{ packageName: INK, keys: ["ink"], status: "archived" }]; }, "no installed connector declares it"],
])("no handler takes part in the save of a key that %s", async (_case, change, reason) => {
  change();
  expect(await ask("ink")).toEqual([[PAPER, false], [CORE, false], [INK, false]]);
  expect(called).toEqual([]);
  expect(logged()).toEqual(packages.map((name) => notAsked(name, "ink", reason)));
});
