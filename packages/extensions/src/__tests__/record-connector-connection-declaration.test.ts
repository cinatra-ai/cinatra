// cinatra#5317, step 1 — the install record carries a connector's DECLARED
// connection fields, written by the lifecycle primitive's
// recordExtensionConnectorConnectionDeclaration, and every store write of the
// primitive is followed by the install-record change signal. DB roundtrips are
// mocked at the canonical-store boundary; every package is made up.

import { describe, expect, it, vi, beforeEach } from "vitest";

import type { InstalledExtension } from "../canonical-types";

vi.mock("server-only", () => ({}));

const readInstalledExtensionById = vi.fn();
const _internalUpdateInstalledExtensionMetadata = vi.fn();
const _internalUpdateInstalledExtensionStatus = vi.fn();
vi.mock("../canonical-store", () => ({
  readInstalledExtensionById: (...a: unknown[]) => readInstalledExtensionById(...a),
  _internalInsertInstalledExtension: vi.fn(),
  _internalUpdateInstalledExtensionStatus: (...a: unknown[]) => _internalUpdateInstalledExtensionStatus(...a),
  _internalUpdateInstalledExtensionSource: vi.fn(),
  _internalUpdateInstalledExtensionMetadata: (...a: unknown[]) =>
    _internalUpdateInstalledExtensionMetadata(...a),
  _internalDeleteInstalledExtension: vi.fn(),
}));

import * as primitive from "../lifecycle-primitive";

const PKG = "@made-up/mail-connector";
const row: InstalledExtension = {
  id: "ext-1",
  packageName: PKG,
  ownerLevel: "platform",
  ownerId: null,
  organizationId: null,
  kind: "connector",
  status: "active",
  source: { type: "local", path: "connector:made-up", resolvedCommitOrTreeHash: "x" },
  requiredInProd: false,
  dependencies: [],
  manifestHash: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} as unknown as InstalledExtension;

const DECLARED = { mcpPrimitivePrefixes: ["mail_"], consumesConnectionFrom: "@other-vendor/account-connector" };
const opts = { actor: { source: "test" }, reason: "unit" };

type Recorder = (id: string, declaration: Record<string, unknown> | null, o: typeof opts) => Promise<InstalledExtension>;
function recorder(): Recorder {
  const fn = (primitive as Record<string, unknown>).recordExtensionConnectorConnectionDeclaration;
  expect(typeof fn, "the primitive has a writer of the declared connection fields").toBe("function");
  return fn as Recorder;
}

beforeEach(() => {
  vi.clearAllMocks();
  readInstalledExtensionById.mockResolvedValue(row);
  _internalUpdateInstalledExtensionMetadata.mockImplementation(async (id, patch) => ({ ...row, id, ...patch }));
  _internalUpdateInstalledExtensionStatus.mockImplementation(async (id, status) => ({ ...row, id, status }));
});

describe("recordExtensionConnectorConnectionDeclaration", () => {
  it("writes the declared fields of a connector on its row, as a copy", async () => {
    const declared = { ...DECLARED };
    await recorder()("ext-1", declared, opts);
    expect(_internalUpdateInstalledExtensionMetadata).toHaveBeenCalledWith("ext-1", {
      connectorConnectionDeclaration: DECLARED,
    }, opts);
    const written = _internalUpdateInstalledExtensionMetadata.mock.calls[0][1].connectorConnectionDeclaration;
    expect(written).not.toBe(declared);
  });

  // red-first-pin: stores sign-in methods in the declared order
  it("stores sign-in methods in the declared order", async () => {
    const declared = { ...DECLARED, signInMethods: ["probe", "example"] };
    await recorder()("ext-1", declared, opts);
    expect(_internalUpdateInstalledExtensionMetadata).toHaveBeenCalledWith("ext-1", {
      connectorConnectionDeclaration: declared,
    }, opts);
  });

  it("refuses malformed sign-in methods and writes nothing", async () => {
    for (const signInMethods of [[], new Array(1), ["example"].concat(new Array(1), "probe")]) {
      const outcome = await recorder()("ext-1", { signInMethods }, opts).then(
        () => ({ status: "fulfilled" }),
        (error: unknown) => ({ status: "rejected", error }),
      );
      expect(outcome).toMatchObject({ status: "rejected", error: { code: "INVALID_INPUT" } });
    }
    expect(_internalUpdateInstalledExtensionMetadata).not.toHaveBeenCalled();
  });

  it("writes null for a connector that declares none of the fields", async () => {
    await recorder()("ext-1", null, opts);
    expect(_internalUpdateInstalledExtensionMetadata).toHaveBeenCalledWith("ext-1", {
      connectorConnectionDeclaration: null,
    }, opts);
  });

  it("refuses a value the shared rule refuses, and writes nothing", async () => {
    await expect(recorder()("ext-1", { mcpPrimitivePrefixes: "mail_" }, opts)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(recorder()("ext-1", { consumesConnectionFrom: PKG }, opts)).rejects.toThrow(/names another connector|this package itself/);
    expect(_internalUpdateInstalledExtensionMetadata).not.toHaveBeenCalled();
  });

  it("refuses declared fields on a row of another kind", async () => {
    readInstalledExtensionById.mockResolvedValue({ ...row, kind: "agent" });
    await expect(recorder()("ext-1", DECLARED, opts)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(_internalUpdateInstalledExtensionMetadata).not.toHaveBeenCalled();
  });

  it("refuses an unknown row", async () => {
    readInstalledExtensionById.mockResolvedValue(null);
    await expect(recorder()("nope", DECLARED, opts)).rejects.toMatchObject({ code: "EXT_NOT_FOUND" });
  });
});

describe("the install-record change signal", () => {
  async function changes() {
    const mod = (await import("../lifecycle-primitive").catch(() => ({}))) as Record<string, unknown>;
    expect(typeof mod.onInstalledExtensionChanged, "the change signal exists").toBe("function");
    const seen: { packageName: string | null }[] = [];
    const stop = (mod.onInstalledExtensionChanged as (l: (c: { packageName: string | null }) => void) => () => void)(
      (c) => seen.push(c),
    );
    return { seen, stop };
  }

  it("follows a metadata write of the primitive, naming the package", async () => {
    const { seen, stop } = await changes();
    await recorder()("ext-1", DECLARED, opts);
    stop();
    expect(seen).toEqual([{ packageName: PKG }]);
  });

  it("follows an archive of the primitive, naming the package", async () => {
    const { seen, stop } = await changes();
    await primitive.transitionExtensionLifecycle("ext-1", "archive", opts);
    stop();
    expect(seen).toContainEqual({ packageName: PKG });
  });

  it("the listener set is shared by every copy of the module (it hangs on globalThis)", async () => {
    const seen: unknown[] = [];
    const set = (globalThis as Record<symbol, Set<(c: unknown) => void> | undefined>)[
      Symbol.for("cinatra.installed-extension-change-listeners")
    ];
    expect(set).toBeInstanceOf(Set);
    const foreign = (c: unknown) => seen.push(c);
    set!.add(foreign);
    await recorder()("ext-1", DECLARED, opts);
    set!.delete(foreign);
    expect(seen).toEqual([{ packageName: PKG }]);
  });

  it("a listener that throws never fails the write", async () => {
    const mod = await import("../lifecycle-primitive");
    const stop = mod.onInstalledExtensionChanged(() => {
      throw new Error("listener broke");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(recorder()("ext-1", DECLARED, opts)).resolves.toBeTruthy();
    stop();
    warn.mockRestore();
  });
});
