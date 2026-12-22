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

import {
  instanceLocalRegistryWithProposalTest,
  proposalTestInstallAdmits,
  proposalTestInstallAdmitsAdministrators,
  readProposalTestInstall,
  withProposalTestInstallAdmission,
  withProposalTestInstallTrust,
  withProposalTestInstallVersion,
} from "@/lib/extension-trust-config";
import { installProposalTestCopy, proposalTestCopyHoldsName, removeProposalTestCopy } from "@/lib/extension-install-batch";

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

type Row = { status: string; ownerLevel?: string | null; ownerId?: string | null };

function fakeRoad() {
  const rows: Row[] = [];
  const templates = new Map<string, { id: string; orgId: string | null }>();
  const seen: { admittedDuringInstall: boolean[]; installs: Array<Record<string, unknown>> } = {
    admittedDuringInstall: [],
    installs: [],
  };
  const deps = {
    install: vi.fn(async (input: Record<string, unknown>) => {
      seen.installs.push(input);
      // What the registry admission and the pipeline's trust reading answer DURING the install.
      seen.admittedDuringInstall.push(
        await proposalTestInstallAdmits({ packageName: PKG, version: String(input.version), integrity: SRI }),
      );
      const own = input.rowOwnership as { ownerLevel: string; ownerId: string };
      rows.splice(0, rows.length, { status: "active", ownerLevel: own.ownerLevel, ownerId: own.ownerId });
      templates.set(PKG, { id: "tmpl-test", orgId: "org-lantern" });
    }),
    liveRows: vi.fn(async () => rows),
    readTemplate: vi.fn(async (name: string) => templates.get(name) ?? null),
    markDraft: vi.fn(async () => undefined),
    setOwnerAccess: vi.fn(async () => undefined),
    forceDelete: vi.fn(async () => {
      rows.splice(0, rows.length);
      templates.delete(PKG);
    }),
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
    });
    expect(road.rows).toEqual([]);
    expect(road.templates.has(PKG)).toBe(false);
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
    road.rows.push({ status: "active", ownerLevel: "organization", ownerId: "org-lantern" });
    expect(await proposalTestCopyHoldsName({ requestId: "req-1", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(false);
  });

  it("no test install, no holding", async () => {
    const road = fakeRoad();
    expect(await proposalTestCopyHoldsName({ requestId: "req-1", packageName: PKG, orgId: "org-lantern" }, road.deps)).toBe(false);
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
