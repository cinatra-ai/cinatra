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
const packages = [PAPER, CORE, INK];
let declared: Array<{ packageName: string; keys: string[]; status?: string }>;
/** Which handler was called, and with what. */
let called: unknown[];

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
async function ask(connectorKey: string) {
  const answers: unknown[] = [];
  for (const { packageName, impl } of providersForCaller(
    NANGO_CONNECTION_MATERIALIZER_CAPABILITY, resolveCapabilityProviders(NANGO_CONNECTION_MATERIALIZER_CAPABILITY), "@made-up/saving-connector")) {
    answers.push([packageName, (await (impl as NangoConnectionMaterializer).materialize(input(connectorKey))).handled]);
  }
  return answers;
}
const register = (packageName: string, handler = packageName) =>
  registerCapabilityProvider(NANGO_CONNECTION_MATERIALIZER_CAPABILITY, { packageName, impl: new Handler(handler) });
/** The lines of the log, one for each handler that was not asked. */
const logged = () => vi.mocked(console.info).mock.calls.map(([line, ...values]) => format(line, ...values));
const notAsked = (packageName: string, connectorKey: string, reason: string) =>
  `[connection-save] the save handler of ${packageName} was not asked for the connection key "${connectorKey}": ${reason}.`;

beforeEach(() => {
  called = [];
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  declared = [{ packageName: INK, keys: ["ink", "blot"] }, { packageName: PAPER, keys: ["paper"] }];
  setConnectionOwnershipReaders({
    listConnectorRecords: async () => declared.map(({ packageName, keys, status = "active" }) =>
      ({ packageName, kind: "connector", status, connectorConnectionDeclaration: { connectionKeys: keys } })),
    readConnectionIdentity: async () => null,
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

it("a handler that core registered under a connector's name gives way to the connector's own", async () => {
  invalidateProvidersForPackage(INK);
  register(INK, "core under a borrowed name");
  register(INK);
  expect(await ask("ink")).toEqual([[PAPER, false], [CORE, false], [INK, true]]);
  expect(called).toEqual([[INK, input("ink")]]);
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
