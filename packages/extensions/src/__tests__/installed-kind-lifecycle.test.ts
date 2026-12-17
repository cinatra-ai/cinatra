// An uploaded extension is in no registry (cinatra#5567). It is archived,
// restored and removed as the kind its own installation records, and never as
// the kind a registry that does not know the package falls back to.
//
// The kind resolver under test is the real one; the registry, the marketplace
// and the installation rows are stubs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";

vi.mock("server-only", () => ({}));
vi.mock("../handler-bootstrap", () => ({}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" }, session: {} })),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: vi.fn(async () => ({})) }));

const seam = vi.hoisted(() => ({
  gatekept: false,
  publishedKind: null as string | null,
  rows: [] as { kind: string }[],
}));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: vi.fn(async () => {
    throw new Error("no such package");
  }),
  getPublishedExtensionKind: vi.fn(async () => seam.publishedKind),
  getPublishedExtensionSummary: vi.fn(async () => null),
  comparePluginVersions: vi.fn(() => "current"),
  listAgentPackages: vi.fn(async () => []),
  ensureConfig: vi.fn((config: unknown) => config),
}));
vi.mock("@/lib/gatekept-install", () => ({
  isGatekeptInstallEnabled: () => seam.gatekept,
  resolveGatekeptInstallConfig: vi.fn(async () => {
    throw new Error("the marketplace does not list this package");
  }),
}));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => seam.rows),
}));
vi.mock("../lifecycle-primitive", () => ({ transitionExtensionLifecycle: vi.fn(async () => null) }));
vi.mock("../required-in-prod", () => ({ readRequiredInProdPackages: vi.fn(() => []) }));

const registry = vi.hoisted(() => {
  const dispatch = () => vi.fn<(typeId: string, ...rest: unknown[]) => Promise<void>>(async () => {});
  return {
    uninstall: dispatch(),
    archive: dispatch(),
    restore: dispatch(),
    forceDelete: vi.fn<(typeId: string, ...rest: unknown[]) => Promise<{ danglingReferences: object }>>(
      async () => ({ danglingReferences: {} }),
    ),
  };
});
vi.mock("../index", () => ({ extensionRegistry: registry }));

import {
  archiveExtensionPackage,
  forceDeleteExtensionPackage,
  restoreExtensionPackage,
  uninstallExtensionPackage,
} from "../actions";

const PACKAGE = "@quorvane/fennimore-thing";
const actor: Actor = { actorType: "human", userId: "admin-1", source: "ui" };
const OPERATIONS = [
  ["archive", () => archiveExtensionPackage(PACKAGE, "1.0.0", actor)],
  ["restore", () => restoreExtensionPackage(PACKAGE, actor)],
  ["uninstall", () => uninstallExtensionPackage(PACKAGE, "1.0.0", actor)],
  ["forceDelete", () => forceDeleteExtensionPackage(PACKAGE, "1.0.0", actor)],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  seam.gatekept = false;
  seam.publishedKind = null;
  seam.rows = [];
});

/** What was dispatched, and under which kind. */
const dispatched = () =>
  Object.entries(registry).flatMap(([operation, call]) =>
    call.mock.calls.map(([typeId]) => `${operation} as ${typeId}`),
  );

describe("an uploaded extension that no registry knows", () => {
  for (const kind of ["artifact", "connector", "skill"]) {
    for (const [operation, run] of OPERATIONS) {
      // red-first-expect: to deeply equal
      it(`${operation}: a ${kind} is handled as a ${kind}`, async () => {
        seam.rows = [{ kind }];
        await run();
        expect(dispatched()).toEqual([`${operation} as ${kind}`]);
      });
    }
  }

  // red-first-expect: to deeply equal
  it("is archived where the marketplace answers for kinds and does not list it", async () => {
    seam.gatekept = true;
    seam.rows = [{ kind: "artifact" }];
    await archiveExtensionPackage(PACKAGE, "1.0.0", actor);
    expect(dispatched()).toEqual(["archive as artifact"]);
  });
});

describe("the registry still answers where the installation does not", () => {
  // red-first-pin: a package with no installation row is looked up as before
  it("asks the registry when there is no installation row", async () => {
    seam.publishedKind = "skill";
    await archiveExtensionPackage(PACKAGE, "1.0.0", actor);
    expect(dispatched()).toEqual(["archive as skill"]);
  });

  // red-first-pin: rows of different kinds settle nothing
  it("asks the registry when the rows disagree", async () => {
    seam.publishedKind = "skill";
    seam.rows = [{ kind: "artifact" }, { kind: "connector" }];
    await archiveExtensionPackage(PACKAGE, "1.0.0", actor);
    expect(dispatched()).toEqual(["archive as skill"]);
  });
});
