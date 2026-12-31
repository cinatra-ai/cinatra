// red-first-expect: proposalTestInstallAdmits is not a function
import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6310 — the private test install of an agent proposal (maintainer
// decision of 2026-12-18): the proposal's published version is installed
// through the shared install road for its creator and the administrators only.
//
//   - the install takes exactly the recorded bytes, admitted for that one call;
//     outside it the version stays out of every listing and every install, and
//     nothing is written to the publish record;
//   - it is personal to the creator (row and template), a draft template with the
//     owner-only access of the agent kind, and its record admits a platform
//     administrator to a run of exactly that template;
//   - an edit updates the same install to the new version; a rejection or an
//     approval removes it (the full removal, as the deciding administrator).
//
// Real here: the admission, the record and the trust reading
// (`@/lib/extension-trust-config`) and the install and removal steps
// (`@/lib/extension-install-batch`). Stood in: the metadata table (in memory),
// the instance's registry settings and identity, and the entries of the
// install road the steps call (the pipeline batch, the canonical rows, the
// template store, the access contract and the dispatcher's removal), each a spy.

const metadata = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: vi.fn((k: string, d: unknown) => (metadata.has(k) ? metadata.get(k) : d)),
  writeMetadataValueToDatabase: vi.fn((k: string, v: unknown) => {
    metadata.set(k, v);
  }),
}));

// The instance: the marketplace and its own local registry on two hosts, and
// its own scope. The version carries no publish record (the metadata table above).
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({ publicRegistryUrl: "https://marketplace.fixture.test" }),
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: async () => ({ registryUrl: "http://registry.local:4873" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => ({ instanceNamespace: "fixture-ns" }),
}));
// The run and template reads `runIsProposalTestInstall` makes.
const runs = vi.hoisted(() => ({
  templateOfRun: new Map<string, string>(),
  templates: new Map<string, { id: string; packageName: string | null }>(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readRunScopeRef: async (runId: string) =>
    runs.templateOfRun.has(runId) ? { id: runId, templateId: runs.templateOfRun.get(runId), orgId: "org-lantern", runBy: "user-admin" } : null,
  readAgentTemplateById: async (id: string) => runs.templates.get(id) ?? null,
}));

import {
  instanceLocalRegistryWithProposalTest,
  proposalTestInstallAdmits,
  proposalTestInstallAdmitsAdministrators,
  readProposalTestInstall,
  runIsProposalTestInstall,
  withProposalTestInstallAdmission,
  withProposalTestInstallTrust,
  withProposalTestInstallVersion,
} from "@/lib/extension-trust-config";
import {
  installProposalTestCopy, proposalTestCopyHoldsName, readProposalTestInstallInPlace, removeProposalTestCopy,
} from "@/lib/extension-install-batch";

const PKG = "@fixture-ns/lantern-notes-agent";
const SRI = "sha512-bGFudGVybi1ub3Rlcy0wLjEuMA==";
const OTHER_SRI = "sha512-c29tZS1vdGhlci1ieXRlcw==";
const INPUT = {
  requestId: "req-1",
  orgId: "org-lantern",
  creatorId: "user-quill",
  packageName: PKG,
  packageVersion: "0.1.0",
  integrity: SRI,
};

type Row = { status: string; ownerLevel?: string | null; ownerId?: string | null; organizationId?: string | null; version?: string };

function fakeRoad() {
  const rows: Row[] = [];
  const templates = new Map<string, { id: string; orgId: string | null }>();
  const seen: {
    admittedDuringInstall: boolean[]; installs: Array<Record<string, unknown>>; locked: number; lockedDuringInstall: number[];
  } = {
    admittedDuringInstall: [],
    installs: [],
    locked: 0,
    lockedDuringInstall: [],
  };
  const deps = {
    install: vi.fn(async (input: Record<string, unknown>) => {
      seen.installs.push(input);
      seen.lockedDuringInstall.push(seen.locked);
      // What the registry admission and the pipeline's trust reading answer DURING the install.
      seen.admittedDuringInstall.push(
        await proposalTestInstallAdmits({ packageName: PKG, version: String(input.version), integrity: SRI }),
      );
      const own = input.rowOwnership as { ownerLevel: string; ownerId: string; organizationId: string };
      rows.splice(0, rows.length, {
        status: "active", ownerLevel: own.ownerLevel, ownerId: own.ownerId, organizationId: own.organizationId,
        version: String(input.version),
      });
      templates.set(PKG, { id: "tmpl-test", orgId: "org-lantern" });
    }),
    liveRows: vi.fn(async () => rows),
    readTemplate: vi.fn(async (name: string) => templates.get(name) ?? null),
    markDraft: vi.fn(async () => undefined),
    setOwnerAccess: vi.fn(async () => undefined),
    forceDelete: vi.fn(async (_name: string, _version: string, _actor: Record<string, unknown>, _reason?: string) => {
      rows.splice(0, rows.length);
      templates.delete(PKG);
    }),
    lock: async <T,>(_name: string, fn: () => Promise<T>): Promise<T> => {
      seen.locked += 1;
      try {
        return await fn();
      } finally {
        seen.locked -= 1;
      }
    },
  };
  return { deps, rows, templates, seen };
}

beforeEach(() => {
  metadata.clear();
});

describe("the admission of one test install (cinatra#6310)", () => {
  it("admits exactly the recorded name, version and bytes, and only inside the install", async () => {
    const probe = { packageName: PKG, version: "0.1.0", integrity: SRI };
    expect(await proposalTestInstallAdmits({ ...probe })).toBe(false);
    await withProposalTestInstallAdmission(probe, async () => {
      expect(await proposalTestInstallAdmits({ ...probe })).toBe(true);
      expect(await proposalTestInstallAdmits({ ...probe, integrity: OTHER_SRI })).toBe(false);
      expect(await proposalTestInstallAdmits({ ...probe, version: "0.2.0" })).toBe(false);
      expect(await proposalTestInstallAdmits({ ...probe, packageName: "@fixture-ns/other-agent" })).toBe(false);
      expect(await proposalTestInstallAdmits({ ...probe, integrity: null })).toBe(false);
    });
    expect(await proposalTestInstallAdmits({ ...probe })).toBe(false);
  });

  it("the listing admission adds the one version inside the install and is unchanged outside", async () => {
    const base = vi.fn(async () => false);
    expect(withProposalTestInstallVersion(base)).toBe(base);
    expect(withProposalTestInstallVersion(null)).toBeNull();
    await withProposalTestInstallAdmission({ packageName: PKG, version: "0.1.0", integrity: SRI }, async () => {
      const admits = withProposalTestInstallVersion(base)!;
      expect(await admits({ packageName: PKG, version: "0.1.0", integrity: SRI })).toBe(true);
      expect(await admits({ packageName: PKG, version: "0.0.9", integrity: SRI })).toBe(false);
      // A registry with no admission of its own stays unfiltered.
      expect(withProposalTestInstallVersion(null)).toBeNull();
    });
  });

  it("the pipeline's trust reading reads the one version as published by this instance, inside the install only", async () => {
    const local = { host: "registry.local", scope: "@fixture-ns", publishedByThisInstance: false };
    const probe = { packageName: PKG, version: "0.1.0", integrity: SRI };
    expect(await withProposalTestInstallTrust(local, probe)).toEqual(local);
    await withProposalTestInstallAdmission(probe, async () => {
      expect(await withProposalTestInstallTrust(local, probe)).toEqual({ ...local, publishedByThisInstance: true });
      expect(await withProposalTestInstallTrust(local, { ...probe, integrity: OTHER_SRI })).toEqual(local);
      expect(await withProposalTestInstallTrust({ ...local, scope: "@another" }, probe)).toEqual({ ...local, scope: "@another" });
      expect(await withProposalTestInstallTrust(null, probe)).toBeNull();
    });
  });
});

describe("the install pipeline's trust reading (cinatra#6310)", () => {
  it("reads the test install's version as published by this instance inside the install, and as not published outside", async () => {
    const probe = { packageName: PKG, version: "0.1.0", integrity: SRI };
    expect(await instanceLocalRegistryWithProposalTest(probe)).toMatchObject({ publishedByThisInstance: false });
    await withProposalTestInstallAdmission(probe, async () => {
      expect(await instanceLocalRegistryWithProposalTest(probe)).toMatchObject({ publishedByThisInstance: true });
      expect(await instanceLocalRegistryWithProposalTest({ ...probe, integrity: OTHER_SRI })).toMatchObject({
        publishedByThisInstance: false,
      });
    });
  });
});

describe("the private test install (cinatra#6310)", () => {
  it("installs the published version through the install road, personal to the creator, a draft with owner-only access", async () => {
    const road = fakeRoad();
    const result = await installProposalTestCopy(INPUT, road.deps);
    expect(result).toEqual({ ok: true, templateId: "tmpl-test", packageVersion: "0.1.0" });
    expect(road.deps.install).toHaveBeenCalledWith({
      packageName: PKG,
      version: "0.1.0",
      actor: { actorType: "human", source: "ui", userId: "user-quill", orgId: "org-lantern" },
      rowOwnership: { ownerLevel: "user", ownerId: "user-quill", organizationId: "org-lantern" },
      allowedRootKinds: ["agent"],
      agentDependencies: "refuse",
    });
    // The pipeline admitted the bytes during the install, and only then.
    expect(road.seen.admittedDuringInstall).toEqual([true]);
    expect(await proposalTestInstallAdmits({ packageName: PKG, version: "0.1.0", integrity: SRI })).toBe(false);
    expect(road.deps.markDraft).toHaveBeenCalledWith("tmpl-test", "user-quill", "org-lantern");
    expect(road.deps.setOwnerAccess).toHaveBeenCalledWith("tmpl-test", "user-quill");
    expect(await readProposalTestInstall(PKG)).toMatchObject({
      requestId: "req-1", orgId: "org-lantern", creatorId: "user-quill", packageVersion: "0.1.0", templateId: "tmpl-test",
    });
    // Nothing is written to the instance's publish record (the general admission).
    expect([...metadata.keys()].filter((k) => k.startsWith("instance_local_publish:"))).toEqual([]);
  });

  it("runs the whole test install under the package's install lock", async () => {
    const road = fakeRoad();
    await installProposalTestCopy({ ...INPUT, stillPending: () => true, keepOnProposal: () => true }, road.deps);
    expect(road.seen.lockedDuringInstall).toEqual([1]);
  });

  it("installs nothing for a proposal decided before its test install", async () => {
    const road = fakeRoad();
    const result = await installProposalTestCopy({ ...INPUT, stillPending: () => false }, road.deps);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/decided before/) });
    expect(road.deps.install).not.toHaveBeenCalled();
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("removes the install again, before releasing the lock, when the proposal was decided while it was made", async () => {
    const road = fakeRoad();
    let lockedAtRemoval = 0;
    road.deps.forceDelete.mockImplementation(async () => {
      lockedAtRemoval = road.seen.locked;
      road.rows.splice(0, road.rows.length);
      road.templates.delete(PKG);
    });
    const result = await installProposalTestCopy({ ...INPUT, stillPending: () => true, keepOnProposal: () => false }, road.deps);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/decided while/) });
    expect(road.deps.forceDelete).toHaveBeenCalledWith(
      PKG, "0.1.0", expect.objectContaining({ userId: "user-quill" }), expect.stringMatching(/removed by the platform for the creator/),
    );
    expect(lockedAtRemoval).toBeGreaterThanOrEqual(1);
    expect(road.rows).toEqual([]);
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("an edited proposal's new version updates the same install", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    const result = await installProposalTestCopy({ ...INPUT, packageVersion: "0.2.0" }, road.deps);
    expect(result).toEqual({ ok: true, templateId: "tmpl-test", packageVersion: "0.2.0" });
    expect(road.seen.installs[1]).toMatchObject({ packageName: PKG, version: "0.2.0", rootAction: "update" });
    expect((await readProposalTestInstall(PKG))?.packageVersion).toBe("0.2.0");
  });

  it("is refused when the package name is installed otherwise, or held by another proposal's test install", async () => {
    const road = fakeRoad();
    road.rows.push({ status: "active", ownerLevel: "organization", ownerId: "org-lantern" });
    expect(await installProposalTestCopy(INPUT, road.deps)).toMatchObject({ ok: false });
    expect(road.deps.install).not.toHaveBeenCalled();

    const other = fakeRoad();
    await installProposalTestCopy({ ...INPUT, requestId: "req-other" }, other.deps);
    const refused = await installProposalTestCopy(INPUT, other.deps);
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/another proposal/) });
  });

  it("an install the road refuses is answered, not thrown, and leaves no record", async () => {
    const road = fakeRoad();
    road.deps.install.mockRejectedValueOnce(new Error("the install gate refused the package"));
    const result = await installProposalTestCopy(INPUT, road.deps);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/install gate refused/) });
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("an install whose access cannot be set stays recorded, so the decision still removes it", async () => {
    const road = fakeRoad();
    road.deps.setOwnerAccess.mockRejectedValueOnce(new Error("the access write failed"));
    const result = await installProposalTestCopy(INPUT, road.deps);
    expect(result).toMatchObject({ ok: false, recorded: true, error: expect.stringMatching(/access could not be set/) });
    expect(await readProposalTestInstall(PKG)).toMatchObject({ requestId: "req-1", templateId: "tmpl-test" });
    expect(await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps))
      .toEqual({ ok: true, removed: true });
  });

  it("a rejection removes it fully, as the deciding administrator, and clears its record", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    const removed = await removeProposalTestCopy(
      { requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" },
      road.deps,
    );
    expect(removed).toEqual({ ok: true, removed: true });
    expect(road.deps.forceDelete).toHaveBeenCalledWith(PKG, "0.1.0", {
      actorType: "human", source: "ui", userId: "user-admin", orgId: "org-lantern", platformRole: "platform_admin",
    }, undefined);
    expect(road.rows).toEqual([]);
    expect(road.templates.has(PKG)).toBe(false);
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  // The record stays while the test install's agent stays: its runs keep their limits, and a later
  // decision or edit still finds it. Clearing it would leave the agent installed without them.
  it("removes nothing when the package is installed otherwise than as this test install, under the package lock, says why, and keeps the record", async () => {
    for (const other of [
      { status: "active", ownerLevel: "organization", ownerId: "org-lantern", organizationId: "org-lantern", version: "0.1.0" },
      { status: "active", ownerLevel: "user", ownerId: "user-quill", organizationId: "org-lantern", version: "0.9.0" },
      { status: "active", ownerLevel: "user", ownerId: "user-other", organizationId: "org-lantern", version: "0.1.0" },
    ]) {
      metadata.clear();
      const road = fakeRoad();
      await installProposalTestCopy(INPUT, road.deps);
      road.rows.push(other);
      let lockedDuringCheck = 0;
      road.deps.liveRows.mockImplementation(async () => {
        lockedDuringCheck = road.seen.locked;
        return road.rows;
      });
      const result = await removeProposalTestCopy(
        { requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" },
        road.deps,
      );
      expect(result).toEqual({ ok: false, error: expect.stringMatching(/nothing was removed/) });
      expect(lockedDuringCheck).toBe(1);
      expect(road.deps.forceDelete).not.toHaveBeenCalled();
      expect(road.rows).toHaveLength(2);
      expect(await readProposalTestInstall(PKG)).toMatchObject({ requestId: "req-1", templateId: "tmpl-test" });
      runs.templates.set("tmpl-test", { id: "tmpl-test", packageName: PKG });
      runs.templateOfRun.set("run-test", "tmpl-test");
      expect(await runIsProposalTestInstall("run-test")).toBe(true);
    }
  });

  it("keeps the record when the removal fails or leaves something in place, and removes it on the next try", async () => {
    const input = { requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" };
    for (const removal of [
      async () => { throw new Error("the removal stopped"); },
      async () => undefined,
    ]) {
      metadata.clear();
      const road = fakeRoad();
      await installProposalTestCopy(INPUT, road.deps);
      road.deps.forceDelete.mockImplementationOnce(removal);
      expect(await removeProposalTestCopy(input, road.deps)).toEqual({ ok: false, error: expect.stringMatching(/could not be removed/) });
      expect(await readProposalTestInstall(PKG)).toMatchObject({ requestId: "req-1", templateId: "tmpl-test" });
      expect(await removeProposalTestCopy(input, road.deps)).toEqual({ ok: true, removed: true });
      expect(await readProposalTestInstall(PKG)).toBeNull();
    }
  });

  it("removes an agent whose install row was never written, before it clears the record", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    road.rows.splice(0, road.rows.length);
    expect(await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps))
      .toEqual({ ok: true, removed: true });
    expect(road.deps.forceDelete).toHaveBeenCalledTimes(1);
    expect(road.templates.has(PKG)).toBe(false);
  });

  it("a late removal for a decided version leaves a newer version of the same request in place", async () => {
    const decided = { packageVersion: "0.1.0", integrity: SRI };
    const input = { requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin", decided };
    const next = { ...INPUT, packageVersion: "0.2.0", integrity: OTHER_SRI };
    // The new version is in place before the removal starts, or is installed while the removal waits for the lock.
    for (const whileWaiting of [false, true]) {
      metadata.clear();
      const road = fakeRoad();
      await installProposalTestCopy(INPUT, road.deps);
      if (!whileWaiting) await installProposalTestCopy(next, road.deps);
      const lock = road.deps.lock;
      let waited = !whileWaiting;
      const deps = {
        ...road.deps,
        lock: async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
          if (!waited) {
            waited = true;
            await installProposalTestCopy(next, road.deps);
          }
          return lock(name, fn);
        },
      };
      expect(await removeProposalTestCopy(input, deps)).toMatchObject({ ok: true, removed: false });
      expect(road.deps.forceDelete).not.toHaveBeenCalled();
      expect(road.rows).toHaveLength(1);
      expect(await readProposalTestInstall(PKG)).toMatchObject({ packageVersion: "0.2.0", integrity: OTHER_SRI });
    }
    // The decided version itself is removed; the same version with other bytes is not.
    metadata.clear();
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    expect(await removeProposalTestCopy({ ...input, decided: { ...decided, integrity: OTHER_SRI } }, road.deps)).toMatchObject({ removed: false });
    expect(await removeProposalTestCopy(input, road.deps)).toEqual({ ok: true, removed: true });
  });

  it("removes nothing when another agent template holds the name, and clears the record of the agent that is gone", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    road.templates.set(PKG, { id: "tmpl-other", orgId: "org-lantern" });
    const result = await removeProposalTestCopy(
      { requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" },
      road.deps,
    );
    expect(result).toMatchObject({ ok: true, removed: false });
    expect(road.deps.forceDelete).not.toHaveBeenCalled();
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("an install whose agent cannot be read afterwards is removed again by its creator, and leaves no record", async () => {
    const road = fakeRoad();
    road.deps.readTemplate.mockRejectedValueOnce(new Error("the template read failed"));
    const result = await installProposalTestCopy(INPUT, road.deps);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/could not be read/) });
    expect(road.deps.forceDelete).toHaveBeenCalledWith(
      PKG, "0.1.0", expect.objectContaining({ userId: "user-quill" }), expect.stringMatching(/could not be read/),
    );
    expect(road.rows).toEqual([]);
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("an install whose final record cannot be written stays described by the record written before it", async () => {
    const road = fakeRoad();
    const { writeMetadataValueToDatabase } = await import("@/lib/database");
    let writes = 0;
    vi.mocked(writeMetadataValueToDatabase).mockImplementation((k: string, v: unknown) => {
      writes += 1;
      if (writes === 2) throw new Error("the metadata write failed");
      metadata.set(k, v);
    });
    const result = await installProposalTestCopy(INPUT, road.deps);
    vi.mocked(writeMetadataValueToDatabase).mockImplementation((k: string, v: unknown) => {
      metadata.set(k, v);
    });
    expect(result).toMatchObject({ ok: false, recorded: true });
    expect(await readProposalTestInstall(PKG)).toMatchObject({ requestId: "req-1", packageVersion: "0.1.0", templateId: "" });
    // The decision still finds and removes exactly this install.
    expect(await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps))
      .toEqual({ ok: true, removed: true });
    expect(road.rows).toEqual([]);
  });

  it("a crash after the install (the record written before it, nothing after) is found and removed by the record", async () => {
    const road = fakeRoad();
    road.deps.readTemplate.mockImplementationOnce(async () => {
      throw new Error("the process stopped here");
    });
    // The process stops right after the install: neither the compensation nor the final record runs.
    road.deps.forceDelete.mockRejectedValueOnce(new Error("the process stopped here"));
    await installProposalTestCopy({ ...INPUT, stillPending: () => true, keepOnProposal: () => true }, road.deps);
    expect(road.rows).toHaveLength(1);
    expect(await readProposalTestInstall(PKG)).toMatchObject({ requestId: "req-1", templateId: "" });
    // After the restart, the decision finds it by the stored record and removes exactly it.
    expect(await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps))
      .toEqual({ ok: true, removed: true });
    expect(road.rows).toEqual([]);
    expect(await readProposalTestInstall(PKG)).toBeNull();
  });

  it("removes nothing for another request, another organization, or no test install", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    for (const input of [
      { requestId: "req-other", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" },
      { requestId: "req-1", packageName: PKG, orgId: "org-other", adminUserId: "user-admin" },
      { requestId: "req-1", packageName: "@fixture-ns/other-agent", orgId: "org-lantern", adminUserId: "user-admin" },
    ]) {
      expect(await removeProposalTestCopy(input, road.deps)).toEqual({ ok: true, removed: false });
    }
    expect(road.deps.forceDelete).not.toHaveBeenCalled();
    expect(road.rows).toHaveLength(1);
  });
});

describe("the approval and the name its test install holds (cinatra#6310)", () => {
  it("the name is held by this request's own test install only", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    expect(await proposalTestCopyHoldsName({ requestId: "req-1", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(true);
    expect(await proposalTestCopyHoldsName({ requestId: "req-other", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(false);
    // A row of the package that is not personal to the creator: the name is taken otherwise.
    road.rows.push({ status: "active", ownerLevel: "organization", ownerId: "org-lantern", organizationId: "org-lantern", version: "0.1.0" });
    expect(await proposalTestCopyHoldsName({ requestId: "req-1", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(false);
  });

  it("no test install, no holding", async () => {
    const road = fakeRoad();
    expect(await proposalTestCopyHoldsName({ requestId: "req-1", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(false);
  });
});

describe("whether the test install is in place (cinatra#6310)", () => {
  it("is in place after the install, not while it is only recorded, not at another version, and not without its row or its agent", async () => {
    const road = fakeRoad();
    expect(await readProposalTestInstallInPlace(PKG, road.deps)).toBeNull();
    let duringInstall: unknown = "not read";
    const install = road.deps.install.getMockImplementation()!;
    road.deps.install.mockImplementationOnce(async (input: Record<string, unknown>) => {
      expect(await readProposalTestInstall(PKG)).toMatchObject({ templateId: "" });
      duringInstall = await readProposalTestInstallInPlace(PKG, road.deps);
      await install(input);
    });
    await installProposalTestCopy(INPUT, road.deps);
    expect(duringInstall).toBeNull();
    expect(await readProposalTestInstallInPlace(PKG, road.deps)).toMatchObject({ requestId: "req-1", packageVersion: "0.1.0" });
    // While an update runs, the record names the new version and the old one is still installed.
    road.rows[0]!.version = "0.0.9";
    expect(await readProposalTestInstallInPlace(PKG, road.deps)).toBeNull();
    road.rows[0]!.version = "0.1.0";
    road.templates.delete(PKG);
    expect(await readProposalTestInstallInPlace(PKG, road.deps)).toBeNull();
    road.templates.set(PKG, { id: "tmpl-test", orgId: "org-lantern" });
    road.rows.splice(0, road.rows.length);
    expect(await readProposalTestInstallInPlace(PKG, road.deps)).toBeNull();
  });
});

describe("which run is a run of a test install (cinatra#6310)", () => {
  it("is a run whose template the record of a test install names, and no other", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    runs.templates.set("tmpl-test", { id: "tmpl-test", packageName: PKG });
    runs.templates.set("tmpl-approved", { id: "tmpl-approved", packageName: "@fixture-ns/other-agent" });
    runs.templateOfRun.set("run-test", "tmpl-test");
    runs.templateOfRun.set("run-other", "tmpl-approved");
    expect(await runIsProposalTestInstall("run-test")).toBe(true);
    expect(await runIsProposalTestInstall("run-other")).toBe(false);
    // An unknown run, and a run whose agent is gone, may be one of a test install: no answer, and every caller refuses then.
    runs.templateOfRun.set("run-without-agent", "tmpl-gone");
    await expect(runIsProposalTestInstall("run-missing")).rejects.toThrow(/could not be read/);
    await expect(runIsProposalTestInstall("run-without-agent")).rejects.toThrow(/could not be read/);
    // An agent without a package is no test install.
    runs.templates.set("tmpl-local", { id: "tmpl-local", packageName: null });
    runs.templateOfRun.set("run-local", "tmpl-local");
    expect(await runIsProposalTestInstall("run-local")).toBe(false);
    await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps);
    expect(await runIsProposalTestInstall("run-test")).toBe(false);
  });
});

describe("who may run the test install (cinatra#6310)", () => {
  const template = { id: "tmpl-test", packageName: PKG, orgId: "org-lantern", ownerLevel: "user", ownerId: "user-quill" };

  it("its record admits the administrators to a run of exactly that template", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    expect(await proposalTestInstallAdmitsAdministrators(template)).toBe(true);
    // Another template, another organization, another owner, or a wider scope: no.
    expect(await proposalTestInstallAdmitsAdministrators({ ...template, id: "tmpl-other" })).toBe(false);
    expect(await proposalTestInstallAdmitsAdministrators({ ...template, orgId: "org-other" })).toBe(false);
    expect(await proposalTestInstallAdmitsAdministrators({ ...template, ownerId: "user-other" })).toBe(false);
    expect(await proposalTestInstallAdmitsAdministrators({ ...template, ownerLevel: "organization", ownerId: "org-lantern" })).toBe(false);
  });

  it("a personal agent with no test install record admits no administrator", async () => {
    expect(await proposalTestInstallAdmitsAdministrators(template)).toBe(false);
  });

  it("after the removal its record admits nobody", async () => {
    const road = fakeRoad();
    await installProposalTestCopy(INPUT, road.deps);
    await removeProposalTestCopy({ requestId: "req-1", packageName: PKG, orgId: "org-lantern", adminUserId: "user-admin" }, road.deps);
    expect(await proposalTestInstallAdmitsAdministrators(template)).toBe(false);
  });
});
