// cinatra#7014: the dispatcher answers an install and an update with what the extension check
// said, for a kind whose files are checked before its handler runs and for one after it, and
// says "not checked" where no check ran. The records, the lock and the pipeline are in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; packageName: string; status: string; organizationId: string | null; source: { type: string; version?: string; integrity?: string } };
const state = vi.hoisted(() => ({ rows: [] as unknown[], stored: {} as Record<string, string | undefined> }));
const rows = () => state.rows as Row[];

vi.mock("@cinatra-ai/agents", () => ({ withInstallLock: (_name: string, run: () => Promise<unknown>) => run() }));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (name: string) => rows().filter((row) => row.packageName === name),
  readInstalledExtensionById: async (id: string) => rows().find((row) => row.id === id) ?? null,
  listInstalledExtensions: async () => [],
  readEffectiveStatusByPackageNames: async () => new Map(),
}));
vi.mock("../lifecycle-primitive", () => ({
  installExtensionManifest: async (row: Row) => {
    state.rows.push({ ...row });
    return row;
  },
  transitionExtensionLifecycle: async () => null,
}));
vi.mock("../required-in-prod", () => ({ isPackageRequiredInProd: () => false, checkRequiredExtensionVersionPin: () => ({ ok: true }) }));
vi.mock("../swap-reconcile", () => ({ reconcileCanonicalVersionAfterNativeSwap: async () => ({ reconciled: true }) }));
const activate = vi.hoisted(() => vi.fn());
vi.mock("../activate-hook", () => ({ fireExtensionActivate: activate }));

import { extensionRegistry, type Actor } from "../index";
import { makeHandler as handlerOf, makeRef } from "./__mocks__/extension-handler";

const actor: Actor = { actorType: "system", userId: "u1", source: "worker", orgId: "org-1" };
const check = { state: "checked", total: 1, warnings: [{ rule: "manifest.license-missing", file: "package.json", sentence: "Set license in package.json to the package’s license and include its matching text in LICENSE." }], note: "a note" };
/** The package is installed at `version`, with its files in the store. */
const install = (packageName: string, version: string) => {
  state.rows = [{ id: "iext_ok", packageName, status: "active", organizationId: "org-1", source: { type: "verdaccio", version, integrity: "sha512-real" } } satisfies Row];
  state.stored[packageName] = version;
};
/** As the real handlers of an agent and of a skill do, theirs takes only the stored files of the very version. */
const makeHandler = (kind: string) => {
  const handler = handlerOf(kind);
  if (kind !== "agent" && kind !== "skill") return handler;
  const run = async (ref: { packageName: string; version?: string }) => {
    if (state.stored[ref.packageName] !== ref.version) throw new Error(`no stored files of ${ref.packageName}@${ref.version}`);
  };
  return { ...handler, install: vi.fn(run), update: vi.fn(run) };
};

beforeEach(() => {
  extensionRegistry._resetForTesting();
  state.rows = [];
  state.stored = {};
  activate.mockReset().mockImplementation(async (name: string, _org: string | null, version: string) => {
    state.stored[name] = version;
    // Only a connector has a module that is started.
    return { finalized: true, activated: name.endsWith("-connector"), checkWarnings: check };
  });
});

describe.each(["agent", "skill", "artifact", "connector"])("a package of the kind %s", (kind) => {
  const name = `@v/some-${kind}`;
  beforeEach(() => extensionRegistry.register(makeHandler(kind)));

  it("answers a first install with what the check said", async () => {
    expect(await extensionRegistry.install(kind, makeRef(name), actor)).toEqual(check);
    expect(rows().map((row) => row.packageName)).toEqual([name]);
  });

  it("answers an update with what the check said", async () => {
    install(name, "0.9.0");
    expect(await extensionRegistry.update(kind, makeRef(name), actor)).toEqual(check);
  });
});

it.each(["agent", "skill", "artifact"])("says that it was not checked where the same version was installed already: %s", async (kind) => {
  const handler = makeHandler(kind);
  extensionRegistry.register(handler);
  const ref = makeRef(`@v/some-${kind}`);
  install(ref.packageName, ref.version!);
  expect(await extensionRegistry.install(kind, ref, actor)).toEqual({ state: "not-checked", sentence: expect.stringContaining(ref.packageName) });
  expect(activate).not.toHaveBeenCalled();
  expect(handler.install).toHaveBeenCalledTimes(1);
});

it("answers with what the check said where the same version of a connector was installed already, which runs the check again", async () => {
  extensionRegistry.register(makeHandler("connector"));
  const ref = makeRef("@v/some-connector");
  install(ref.packageName, ref.version!);
  expect(await extensionRegistry.install("connector", ref, actor)).toEqual(check);
  expect(activate).toHaveBeenCalledTimes(1);
});
