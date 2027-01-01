// cinatra#7014: the dispatcher answers an install and an update with what the extension check
// said, for a kind whose files are checked before its handler runs and for one after it, and
// says "not checked" where no check ran. The records, the lock and the pipeline are in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; packageName: string; status: string; organizationId: string | null; source: { type: string; version?: string; integrity?: string } };
const state = vi.hoisted(() => ({ rows: [] as unknown[] }));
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
import { makeHandler, makeRef } from "./__mocks__/extension-handler";

const actor: Actor = { actorType: "system", userId: "u1", source: "worker", orgId: "org-1" };
const check = { state: "checked", total: 0, warnings: [] };
const installed = (packageName: string): Row => ({ id: "iext_ok", packageName, status: "active", organizationId: "org-1", source: { type: "verdaccio", version: "0.9.0", integrity: "sha512-real" } });

beforeEach(() => {
  extensionRegistry._resetForTesting();
  state.rows = [];
  activate.mockReset().mockResolvedValue({ finalized: true, activated: true, checkWarnings: check });
});

describe.each(["agent", "skill", "artifact", "connector"])("a package of the kind %s", (kind) => {
  const name = `@v/some-${kind}`;
  beforeEach(() => extensionRegistry.register(makeHandler(kind)));

  it("answers a first install with what the check said", async () => {
    expect(await extensionRegistry.install(kind, makeRef(name), actor)).toEqual(check);
    expect(rows().map((row) => row.packageName)).toEqual([name]);
  });

  it("answers an update with what the check said", async () => {
    state.rows = [installed(name)];
    expect(await extensionRegistry.update(kind, makeRef(name), actor)).toEqual(check);
  });
});

it("says that it was not checked where the package was installed already", async () => {
  extensionRegistry.register(makeHandler("agent"));
  state.rows = [installed("@v/some-agent")];
  expect(await extensionRegistry.install("agent", makeRef("@v/some-agent"), actor)).toMatchObject({ state: "not-checked", sentence: expect.stringContaining("@v/some-agent") });
  expect(activate).not.toHaveBeenCalled();
});
