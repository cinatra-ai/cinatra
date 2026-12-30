// lifecycle-primitive unit tests.
//
// Tests the in-memory transition matrix + locked-rejects-destructive rule.
// DB roundtrips are mocked at the canonical-store boundary so the test
// runs without a Postgres connection.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_OWNER_SENTINEL } from "../canonical-types";
import type { InstalledExtension } from "../canonical-types";

vi.mock("server-only", () => ({}));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionById: vi.fn(),
  _internalInsertInstalledExtension: vi.fn(async (row) => ({
    ...row,
    createdAt: new Date("2026-05-21T00:00:00Z"),
    updatedAt: new Date("2026-05-21T00:00:00Z"),
  })),
  _internalUpdateInstalledExtensionStatus: vi.fn(async (id, status) => ({
    id,
    status,
    packageName: "pkg",
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    kind: "agent",
    source: { type: "verdaccio", registryUrl: "x", packageName: "pkg", version: "1.0.0", integrity: "sha" },
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    createdAt: new Date("2026-05-21T00:00:00Z"),
    updatedAt: new Date("2026-05-21T00:00:00Z"),
  })),
  _internalUpdateInstalledExtensionSource: vi.fn(async (id, source) => ({
    id,
    status: "active",
    packageName: "pkg",
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    kind: "agent",
    source,
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })),
  _internalDeleteInstalledExtension: vi.fn(async () => undefined),
}));

import * as store from "../canonical-store";
import {
  LifecycleTransitionError,
  deleteNonFinalizedCanonicalRow,
  installExtensionManifest,
  sourceSwitchExtension,
  transitionExtensionLifecycle,
} from "../lifecycle-primitive";
import { setExtensionInstallOpPhaseReader } from "../install-op-phase-hook";

const lockedRow: InstalledExtension = {
  id: "ext-1",
  packageName: "@example/flow-safety-check-agent",
  ownerLevel: "platform",
  ownerId: null,
  organizationId: null,
  kind: "agent",
  status: "locked",
  source: {
    type: "verdaccio",
    registryUrl: "http://localhost:4873",
    packageName: "@example/flow-safety-check-agent",
    version: "1.0.0",
    integrity: "sha512-x",
  },
  requiredInProd: true,
  dependencies: [],
  manifestHash: "abc",
  createdAt: new Date(),
  updatedAt: new Date(),
};

const activeRow: InstalledExtension = { ...lockedRow, id: "ext-2", status: "active", requiredInProd: false };
const archivedRow: InstalledExtension = { ...lockedRow, id: "ext-3", status: "archived", requiredInProd: false };

beforeEach(() => {
  vi.mocked(store.readInstalledExtensionById).mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

const OPTS = { actor: { source: "test" }, reason: "unit-test" };

describe("transitionExtensionLifecycle", () => {
  it("active → archived via archive", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    const out = await transitionExtensionLifecycle("ext-2", "archive", OPTS);
    expect(out?.status).toBe("archived");
  });

  it("archived → active via activate", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(archivedRow);
    const out = await transitionExtensionLifecycle("ext-3", "activate", OPTS);
    expect(out?.status).toBe("active");
  });

  it("locked rejects archive", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    await expect(transitionExtensionLifecycle("ext-1", "archive", OPTS)).rejects.toMatchObject({
      code: "LOCKED_REJECTS_OP",
    });
  });

  it("locked rejects uninstall", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    await expect(transitionExtensionLifecycle("ext-1", "uninstall", OPTS)).rejects.toMatchObject({
      code: "LOCKED_REJECTS_OP",
    });
  });

  it("locked rejects force_delete / purge / registry_remove", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    for (const op of ["force_delete", "purge", "registry_remove"] as const) {
      await expect(transitionExtensionLifecycle("ext-1", op, OPTS)).rejects.toBeInstanceOf(
        LifecycleTransitionError,
      );
    }
  });

  it("locked allows update (status preserved)", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    const out = await transitionExtensionLifecycle("ext-1", "update", OPTS);
    expect(out?.status).toBe("locked");
  });

  it("activate PRESERVES a locked row (locked stays locked, NOT active) but still re-surfaces an archived row to active", async () => {
    // A package-wide restore fires `activate` across every same-package row. The
    // matrix must NOT silently demote a locked (e.g. required-in-prod) row to
    // active — only the admin-gated `unlock` op may do that. An archived row, by
    // contrast, is correctly re-surfaced to active by the same op.
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    const lockedOut = await transitionExtensionLifecycle("ext-1", "activate", OPTS);
    expect(lockedOut?.status).toBe("locked");
    // A no-op status transition returns the row unchanged (status preserved) and
    // never writes through the status updater.
    expect(store._internalUpdateInstalledExtensionStatus).not.toHaveBeenCalledWith(
      "ext-1",
      "active",
    );

    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(archivedRow);
    const archivedOut = await transitionExtensionLifecycle("ext-3", "activate", OPTS);
    expect(archivedOut?.status).toBe("active");
  });

  it("uninstall on non-used active row removes the manifest row (returns null)", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    const out = await transitionExtensionLifecycle("ext-2", "uninstall", OPTS);
    expect(out).toBeNull();
    expect(store._internalDeleteInstalledExtension).toHaveBeenCalledWith("ext-2");
  });

  it("primitive never imports Verdaccio yank/delete clients", async () => {
    // The primitive must only delete the local manifest row. Verdaccio
    // yank/delete is not a lifecycle op and is owned elsewhere.
    // Drift in this direction would be caught here: this test asserts no
    // import of a Verdaccio client / unpublish helper from inside the
    // primitive.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "..", "lifecycle-primitive.ts"),
      "utf8",
    );
    // Only IMPORT lines or fetch() calls trip the gate; the body's free-text
    // explanation of the rule is allowed.
    const imports = src
      .split("\n")
      .filter((line) => /^import\b|require\(/.test(line.trim()));
    for (const line of imports) {
      expect(line).not.toMatch(/verdaccio/i);
    }
    expect(src).not.toMatch(/await\s+(?:unpublish|yank)PackageVersion/);
    expect(src).not.toMatch(/registryUrl.*\.(unpublish|delete|yank)/);
  });

  it("EXT_NOT_FOUND when extension id is unknown", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(null);
    await expect(transitionExtensionLifecycle("missing", "archive", OPTS)).rejects.toMatchObject({
      code: "EXT_NOT_FOUND",
    });
  });
});

describe("installExtensionManifest", () => {
  it("creates a new manifest row at active by default", async () => {
    const out = await installExtensionManifest(
      {
        id: "ext-new",
        packageName: "@cinatra-ai/new-agent",
        ownerLevel: "platform",
        ownerId: null,
        organizationId: null,
        kind: "agent",
        source: {
          type: "verdaccio",
          registryUrl: "http://localhost:4873",
          packageName: "@cinatra-ai/new-agent",
          version: "0.1.0",
          integrity: "sha512-x",
        },
        requiredInProd: false,
        dependencies: [],
        manifestHash: null,
      },
      OPTS,
    );
    expect(out.status).toBe("active");
  });

  it("requires id and packageName", async () => {
    await expect(
      installExtensionManifest({} as never, OPTS),
    ).rejects.toBeInstanceOf(LifecycleTransitionError);
  });

  // Connector org-anchor invariant guard (cinatra#1125): connector installs
  // must be organization-anchored (owner_level='organization', owner_id =
  // organization_id) or a platform/workspace bundle anchor. Every other
  // connector anchor is resolver-invisible and is rejected at this chokepoint.
  describe("connector org-anchor invariant guard (#1125)", () => {
    const connectorRow = (over: Record<string, unknown>) => ({
      id: "ext-conn",
      packageName: "@cinatra-ai/some-connector",
      ownerLevel: "organization" as const,
      ownerId: "org_1",
      organizationId: "org_1",
      kind: "connector" as const,
      source: {
        type: "local" as const,
        path: "connector:some",
        resolvedCommitOrTreeHash: "h",
      },
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
      ...over,
    });

    it("rejects a user-owned connector", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({ ownerLevel: "user", ownerId: "user_1", organizationId: "org_1" }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("rejects a team-owned connector", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({ ownerLevel: "team", ownerId: "team_1", organizationId: "org_1" }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("rejects an organization connector whose owner_id != organization_id", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({ ownerLevel: "organization", ownerId: "user_1", organizationId: "org_1" }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("rejects an organization connector with a null organization_id", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({ ownerLevel: "organization", ownerId: "org_1", organizationId: null }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("accepts a valid organization-anchored connector", async () => {
      await expect(
        installExtensionManifest(connectorRow({}) as never, OPTS),
      ).resolves.toBeDefined();
    });

    const bundledSource = {
      type: "bundled" as const,
      packageName: "@cinatra-ai/some-connector",
      version: "0.1.0",
    };

    it("accepts a platform static-bundle-anchor connector (bundled provenance)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "platform",
            ownerId: null,
            organizationId: null,
            source: bundledSource,
          }) as never,
          OPTS,
        ),
      ).resolves.toBeDefined();
    });

    it("accepts a workspace static-bundle-anchor connector (bundled provenance)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "workspace",
            ownerId: null,
            organizationId: null,
            source: bundledSource,
          }) as never,
          OPTS,
        ),
      ).resolves.toBeDefined();
    });

    it("rejects a platform connector WITHOUT static-bundle provenance (e.g. verdaccio)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "platform",
            ownerId: null,
            organizationId: null,
            source: {
              type: "verdaccio",
              registryUrl: "http://localhost:4873",
              packageName: "@cinatra-ai/some-connector",
              version: "0.1.0",
              integrity: "sha512-x",
            },
          }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("does not touch non-connector kinds (user-owned agent still installs)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            kind: "agent",
            ownerLevel: "user",
            ownerId: "user_1",
            organizationId: null,
            packageName: "@cinatra-ai/some-agent",
          }) as never,
          OPTS,
        ),
      ).resolves.toBeDefined();
    });

    // cinatra#2694 / S3 #2697 — THE RELAXATION. The #1125 refusal existed
    // because a non-org connector row was resolver-INVISIBLE. S3 makes all
    // three connector-resolution seams org-first-with-workspace-fallback, so
    // the PRODUCT-INSTALL workspace anchor (the exact S1 contract tuple) is
    // visible and is admitted here — while every other non-org anchor, and
    // every workspace shape that is NOT the contract tuple, still is not.
    const verdaccioSource = {
      type: "verdaccio" as const,
      registryUrl: "http://localhost:4873",
      packageName: "@cinatra-ai/some-connector",
      version: "0.1.0",
      integrity: "sha512-x",
    };

    it("ACCEPTS the product-install WORKSPACE anchor with a verdaccio source (#2697)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "workspace",
            ownerId: PLATFORM_OWNER_SENTINEL,
            organizationId: null,
            source: verdaccioSource,
          }) as never,
          OPTS,
        ),
      ).resolves.toBeDefined();
    });

    it("ACCEPTS the workspace anchor spelled with a null owner_id (the store platformizes it)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "workspace",
            ownerId: null,
            organizationId: null,
            source: verdaccioSource,
          }) as never,
          OPTS,
        ),
      ).resolves.toBeDefined();
    });

    it("REJECTS a workspace connector carrying an owning organization (not the contract tuple)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "workspace",
            ownerId: PLATFORM_OWNER_SENTINEL,
            organizationId: "org_1",
            source: verdaccioSource,
          }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("REJECTS a workspace connector whose owner_id is not the platform sentinel", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "workspace",
            ownerId: "org_1",
            organizationId: null,
            source: verdaccioSource,
          }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });

    it("REJECTS a non-bundled PLATFORM connector still (bundled/system tier unchanged)", async () => {
      await expect(
        installExtensionManifest(
          connectorRow({
            ownerLevel: "platform",
            ownerId: null,
            organizationId: null,
            source: verdaccioSource,
          }) as never,
          OPTS,
        ),
      ).rejects.toBeInstanceOf(LifecycleTransitionError);
    });
  });

  // required-in-prod → locked at the lowest write point.
  const requiredInProdRow = {
    id: "ext-req",
    packageName: "@example/flow-safety-check-agent",
    ownerLevel: "platform" as const,
    ownerId: null,
    organizationId: null,
    kind: "agent" as const,
    source: {
      type: "verdaccio" as const,
      registryUrl: "http://localhost:4873",
      packageName: "@example/flow-safety-check-agent",
      version: "1.0.0",
      integrity: "sha512-x",
    },
    requiredInProd: true,
    dependencies: [],
    manifestHash: null,
  };

  describe("required-in-prod coercion", () => {
    const prevMode = process.env.CINATRA_RUNTIME_MODE;
    afterEach(() => {
      if (prevMode === undefined) delete process.env.CINATRA_RUNTIME_MODE;
      else process.env.CINATRA_RUNTIME_MODE = prevMode;
    });

    it("coerces an active required-in-prod install to locked in non-dev (prod) mode", async () => {
      delete process.env.CINATRA_RUNTIME_MODE; // not "development" → prod
      const out = await installExtensionManifest({ ...requiredInProdRow }, OPTS);
      expect(out.status).toBe("locked");
    });

    it("leaves an active required-in-prod install active in dev mode + logs an advisory", async () => {
      process.env.CINATRA_RUNTIME_MODE = "development";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const out = await installExtensionManifest({ ...requiredInProdRow }, OPTS);
      expect(out.status).toBe("active");
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "ADVISORY: required-in-prod package @example/flow-safety-check-agent installed unlocked in dev mode",
        ),
      );
      warn.mockRestore();
    });

    it("does NOT advisory-log when a required-in-prod install is already locked in dev mode", async () => {
      process.env.CINATRA_RUNTIME_MODE = "development";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const out = await installExtensionManifest({ ...requiredInProdRow, status: "locked" }, OPTS);
      expect(out.status).toBe("locked");
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("does NOT coerce a non-required install in prod mode", async () => {
      delete process.env.CINATRA_RUNTIME_MODE;
      const out = await installExtensionManifest(
        { ...requiredInProdRow, requiredInProd: false },
        OPTS,
      );
      expect(out.status).toBe("active");
    });
  });
});

// red-first-expect: unknown source type 'git'
describe("sourceSwitchExtension", () => {
  it("preserves status when switching source type", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue({
      ...activeRow,
      status: "archived",
    });
    const out = await sourceSwitchExtension(
      "ext-3",
      { type: "git", host: "git.example.test", repo: "owner/repo", ref: "v1", resolvedSha: "abc123" },
      OPTS,
    );
    expect(out.source.type).toBe("git");
  });

  it("rejects a git source-switch that names no host, and the retired github kind (cinatra#5070)", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    for (const source of [
      { type: "git", repo: "owner/repo", ref: "v1", resolvedSha: "abc123" },
      { type: "github", repo: "owner/repo", ref: "v1", resolvedSha: "abc123" },
    ]) {
      await expect(sourceSwitchExtension("ext-2", source as never, OPTS)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  });

  // red-first-expect: promise resolved
  it("refuses dependencies that name the package itself, and writes nothing", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    vi.mocked(store._internalUpdateInstalledExtensionSource).mockClear();
    const self = {
      packageName: activeRow.packageName,
      edgeType: "runtime" as const,
      versionConstraint: { kind: "semver-range" as const, range: "*" },
      requirement: "required" as const,
    };
    await expect(
      sourceSwitchExtension(
        "ext-2",
        { type: "git", host: "git.example.test", repo: "owner/repo", ref: "v1", resolvedSha: "abc123" },
        { ...OPTS, dependencies: [self] },
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(store._internalUpdateInstalledExtensionSource).not.toHaveBeenCalled();
  });

  it("rejects a source-switch with incomplete provenance", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    await expect(
      sourceSwitchExtension(
        "ext-2",
        { type: "git", host: "git.example.test", repo: "owner/repo", ref: "", resolvedSha: "" } as never,
        OPTS,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  // Connector org-anchor invariant on SOURCE-SWITCH (cinatra#1125). A source-
  // switch preserves the row's anchor but replaces its provenance, so it must
  // enforce the SAME invariant the install chokepoint does — otherwise a
  // bundled platform/workspace connector could be rewritten to verdaccio/local,
  // recreating a resolver-invisible non-bundled connector after install.
  describe("connector org-anchor invariant guard on source-switch (#1125)", () => {
    const connSource = {
      bundled: {
        type: "bundled" as const,
        packageName: "@cinatra-ai/some-connector",
        version: "0.2.0",
      },
      verdaccio: {
        type: "verdaccio" as const,
        registryUrl: "http://localhost:4873",
        packageName: "@cinatra-ai/some-connector",
        version: "1.0.0",
        integrity: "sha512-x",
      },
      local: {
        type: "local" as const,
        path: "connector:some",
        resolvedCommitOrTreeHash: "h",
      },
    };
    const connectorRow = (over: Partial<InstalledExtension>): InstalledExtension => ({
      id: "ext-conn",
      packageName: "@cinatra-ai/some-connector",
      ownerLevel: "organization",
      ownerId: "org_1",
      organizationId: "org_1",
      kind: "connector",
      status: "active",
      source: connSource.verdaccio,
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...over,
    });

    it("REJECTS rewriting a bundled platform connector to verdaccio (the resolver-invisibility break)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ ownerLevel: "platform", ownerId: null, organizationId: null, source: connSource.bundled }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.verdaccio, OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(store._internalUpdateInstalledExtensionSource).not.toHaveBeenCalled();
    });

    it("REJECTS rewriting a bundled platform connector to a local dev source", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ ownerLevel: "platform", ownerId: null, organizationId: null, source: connSource.bundled }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.local, OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(store._internalUpdateInstalledExtensionSource).not.toHaveBeenCalled();
    });

    it("REJECTS rewriting a bundled workspace connector to verdaccio", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ ownerLevel: "workspace", ownerId: null, organizationId: null, source: connSource.bundled }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.verdaccio, OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });

    it("ACCEPTS refreshing a platform bundle-anchor connector to another bundled source (seeder digest/version refresh)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ ownerLevel: "platform", ownerId: null, organizationId: null, source: connSource.bundled }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", { ...connSource.bundled, version: "0.3.0" }, OPTS),
      ).resolves.toBeDefined();
    });

    it("ACCEPTS switching an org-anchored connector's provenance to verdaccio (recordProvenance path)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(connectorRow({}));
      await expect(
        sourceSwitchExtension("ext-conn", connSource.verdaccio, OPTS),
      ).resolves.toBeDefined();
    });

    it("ACCEPTS switching an org-anchored connector's provenance to a local dev source (dev recompile of an org connector)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(connectorRow({}));
      await expect(
        sourceSwitchExtension("ext-conn", connSource.local, OPTS),
      ).resolves.toBeDefined();
    });

    // cinatra#2694 / S3 #2697 — the source-switch half of the relaxation. A
    // product workspace row and a BUNDLED workspace anchor share the same
    // tuple, so the discriminator is the row's EXISTING provenance.
    it("ACCEPTS re-recording provenance on a PRODUCT workspace connector (#2697 recordProvenance path)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({
          ownerLevel: "workspace",
          ownerId: PLATFORM_OWNER_SENTINEL,
          organizationId: null,
          source: connSource.verdaccio,
        }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", { ...connSource.verdaccio, version: "1.1.0" }, OPTS),
      ).resolves.toBeDefined();
    });

    it("still REJECTS rewriting a BUNDLED workspace connector to local (bundled tier unchanged)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({
          ownerLevel: "workspace",
          ownerId: PLATFORM_OWNER_SENTINEL,
          organizationId: null,
          source: connSource.bundled,
        }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.local, OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(store._internalUpdateInstalledExtensionSource).not.toHaveBeenCalled();
    });

    it("REJECTS an organization connector whose owner_id != organization_id switching provenance", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ ownerLevel: "organization", ownerId: "user_1", organizationId: "org_1" }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.verdaccio, OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });

    it("does NOT gate non-connector kinds (a platform agent may switch to a local dev source)", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(
        connectorRow({ kind: "agent", ownerLevel: "platform", ownerId: null, organizationId: null, source: connSource.bundled }),
      );
      await expect(
        sourceSwitchExtension("ext-conn", connSource.local, OPTS),
      ).resolves.toBeDefined();
    });
  });

  // The DEVELOPMENT-RECORD defence (cinatra#3788), a second layer under the
  // guard the dev-version record itself applies. The development record exists
  // for in-tree edits, so it may never rewrite an uploaded or a
  // registry-installed row to a digest-less checkout shape. The refusal reads
  // the ACTOR, so the install pipeline's own provenance write (actor
  // `runtime-installer`) keeps its road exactly.
  describe("development-record provenance defence (cinatra#3788)", () => {
    const DIGEST = "b".repeat(64);
    const uploadedRow = {
      ...activeRow,
      id: "ext-upload",
      kind: "agent" as const,
      source: {
        type: "local" as const,
        path: "/srv/extensions/foo-agent",
        resolvedCommitOrTreeHash: "deadbee",
        contentDigest: DIGEST,
      },
    };
    const checkoutSource = {
      type: "local" as const,
      path: "/repo/extensions/foo-agent",
      resolvedCommitOrTreeHash: "abc1234",
    };
    const DEV_OPTS = { actor: { source: "dev-watcher" }, reason: "dev recompile" };

    it("REFUSES a dev-watcher switch of an uploaded row to a digest-less checkout", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(uploadedRow);
      await expect(
        sourceSwitchExtension("ext-upload", checkoutSource, DEV_OPTS),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(store._internalUpdateInstalledExtensionSource).not.toHaveBeenCalled();
    });

    it("REFUSES a dev-compile switch of a registry row to a digest-less checkout", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
      await expect(
        sourceSwitchExtension("ext-2", checkoutSource, {
          actor: { source: "dev-compile" },
          reason: "dev recompile",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });

    it("names the rule in the refusal message", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(uploadedRow);
      await expect(
        sourceSwitchExtension("ext-upload", checkoutSource, DEV_OPTS),
      ).rejects.toThrow(/development version record/i);
    });

    it("ALLOWS the dev actor to switch a digest-less checkout row", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue({
        ...activeRow,
        id: "ext-tree",
        source: { ...checkoutSource, resolvedCommitOrTreeHash: "0ldsha0" },
      });
      await expect(
        sourceSwitchExtension("ext-tree", checkoutSource, DEV_OPTS),
      ).resolves.toBeDefined();
    });

    it("does NOT refuse the install pipeline's provenance record over the same row", async () => {
      vi.mocked(store.readInstalledExtensionById).mockResolvedValue(uploadedRow);
      await expect(
        sourceSwitchExtension("ext-upload", checkoutSource, {
          actor: { source: "runtime-installer" },
          reason: "runtime install provenance @ 1.0.0",
        }),
      ).resolves.toBeDefined();
    });
  });
});

describe("unlock policy gate", () => {
  it("rejects unlock without allowUnlock + platform_admin", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    await expect(transitionExtensionLifecycle("ext-1", "unlock", OPTS)).rejects.toMatchObject({
      code: "LOCKED_REJECTS_OP",
    });
  });

  it("rejects unlock with allowUnlock but non-admin actor", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    await expect(
      transitionExtensionLifecycle("ext-1", "unlock", {
        actor: { source: "test", roles: ["member"] },
        reason: "x",
        allowUnlock: true,
      }),
    ).rejects.toMatchObject({ code: "LOCKED_REJECTS_OP" });
  });

  it("permits unlock with allowUnlock + platform_admin", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    const out = await transitionExtensionLifecycle("ext-1", "unlock", {
      actor: { source: "test", roles: ["platform_admin"] },
      reason: "x",
      allowUnlock: true,
    });
    expect(out?.status).toBe("active");
  });
});

describe("install provenance validation", () => {
  it("rejects install with incomplete verdaccio provenance", async () => {
    await expect(
      installExtensionManifest(
        {
          id: "ext-bad",
          packageName: "@cinatra-ai/bad",
          ownerLevel: "platform",
          ownerId: null,
          organizationId: null,
          kind: "agent",
          source: { type: "verdaccio", registryUrl: "x", packageName: "y", version: "", integrity: "" } as never,
          requiredInProd: false,
          dependencies: [],
          manifestHash: null,
        },
        OPTS,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

// A live (active) row the install pipeline never finalized — placeholder
// integrity. This is the ONLY shape deleteNonFinalizedCanonicalRow may drop.
const placeholderRow: InstalledExtension = {
  ...activeRow,
  id: "ext-placeholder",
  source: {
    type: "verdaccio",
    registryUrl: "http://localhost:4873",
    packageName: "@example/flow-safety-check-agent",
    version: "1.0.0",
    integrity: "dispatcher-install",
  },
};

describe("deleteNonFinalizedCanonicalRow (rollback-only canonical delete)", () => {
  afterEach(() => {
    // The journal-aware check reads a globalThis-anchored reader slot — clear it
    // so no reader leaks between tests (default: no reader → integrity fallback).
    setExtensionInstallOpPhaseReader(null);
  });

  it("deletes a NON-finalized (placeholder-integrity) active row", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(placeholderRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-placeholder")).resolves.toBeUndefined();
    expect(store._internalDeleteInstalledExtension).toHaveBeenCalledWith("ext-placeholder");
  });

  it("is a no-op for a missing row (idempotent — never throws, never deletes)", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(null);
    await expect(deleteNonFinalizedCanonicalRow("ext-gone")).resolves.toBeUndefined();
    expect(store._internalDeleteInstalledExtension).not.toHaveBeenCalled();
  });

  it("REFUSES to delete a FINALIZED healthy locked row (ILLEGAL_TRANSITION) and never writes", async () => {
    // lockedRow carries a REAL sha512 integrity = a genuine admin/required-in-prod
    // lock the pipeline finalized. The journal-aware signal classes it as healthy,
    // so the rollback-only delete refuses it (route a healthy-row removal through
    // transitionExtensionLifecycle, which applies the lock guard).
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-1")).rejects.toMatchObject({
      code: "ILLEGAL_TRANSITION",
    });
    expect(store._internalDeleteInstalledExtension).not.toHaveBeenCalled();
  });

  it("DELETES a NON-finalized (placeholder-integrity) LOCKED placeholder — the dispatcher creates these for required-in-prod new installs", async () => {
    // syncCanonicalManifestInstall creates a required-in-prod new install at status
    // 'locked' while it still carries placeholder integrity (dispatcher-install).
    // A failed prod install must be rollbackable: status 'locked' is NOT a standalone
    // discriminator — only the journal-aware signal can tell this placeholder apart
    // from a finalized admin-lock. This is byte-equivalent to the pre-primitive caller,
    // which deleted any row the signal classed as non-finalized (locked included).
    const lockedPlaceholderRow: InstalledExtension = {
      ...placeholderRow,
      id: "ext-locked-placeholder",
      status: "locked",
      requiredInProd: true,
    };
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(lockedPlaceholderRow);
    await expect(
      deleteNonFinalizedCanonicalRow("ext-locked-placeholder"),
    ).resolves.toBeUndefined();
    expect(store._internalDeleteInstalledExtension).toHaveBeenCalledWith("ext-locked-placeholder");
  });

  it("REFUSES to delete a FINALIZED healthy active row (ILLEGAL_TRANSITION) and never writes", async () => {
    // activeRow carries a REAL sha512 integrity = finalized; the unguarded helper
    // would have hard-deleted it, stranding a real install. The self-guard refuses.
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-2")).rejects.toMatchObject({
      code: "ILLEGAL_TRANSITION",
    });
    expect(store._internalDeleteInstalledExtension).not.toHaveBeenCalled();
  });

  it("REFUSES to delete an archived row (ILLEGAL_TRANSITION) and never writes", async () => {
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(archivedRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-3")).rejects.toMatchObject({
      code: "ILLEGAL_TRANSITION",
    });
    expect(store._internalDeleteInstalledExtension).not.toHaveBeenCalled();
  });

  it("JOURNAL-AWARE: REFUSES a real-integrity row whose journal phase is 'finalized'", async () => {
    setExtensionInstallOpPhaseReader(() => "finalized");
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-2")).rejects.toMatchObject({
      code: "ILLEGAL_TRANSITION",
    });
    expect(store._internalDeleteInstalledExtension).not.toHaveBeenCalled();
  });

  it("JOURNAL-AWARE: DELETES a real-integrity row whose journal phase is NOT 'finalized' (provenance-before-finalize window)", async () => {
    // Real integrity (passes the integrity check as 'healthy') BUT the journal says
    // the install op never finalized → the journal-aware signal classes it
    // non-finalized, so the rollback-only delete is permitted.
    setExtensionInstallOpPhaseReader(() => "provenance");
    vi.mocked(store.readInstalledExtensionById).mockResolvedValue(activeRow);
    await expect(deleteNonFinalizedCanonicalRow("ext-2")).resolves.toBeUndefined();
    expect(store._internalDeleteInstalledExtension).toHaveBeenCalledWith("ext-2");
  });

});
