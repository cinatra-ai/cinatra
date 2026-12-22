// cinatra#6316 — `instanceLocalRegistry()`, the reader the install pipeline asks
// about the instance's own local registry (review r1, notes b and c): every
// fail-closed arm returns null, the vendor segment wins over the namespace, and
// "published by this instance" is the exact match of the recorded integrity.
// Also the publish record itself (review r2): written once per version, a
// sha512 SRI only, read back by name and version.
// Before cinatra#6316 none of these functions exist, so every test fails on
// calling them:
// red-first-expect: is not a function
// cinatra#6362: `admitLocalRegistryPackage`, the direct installer's admission,
// is new there too, so its tests fail the same way before it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  deploymentThrows: false,
  publicRegistryUrl: "https://registry.cinatra.ai",
  privateUrl: null as string | null,
  // The address stored with the destination's credential; undefined = the deployment's.
  storedUrl: undefined as string | null | undefined,
  storedThrows: false,
  localUrl: "http://verdaccio.local:4873",
  localThrows: false,
  localError: null as Error | null,
  identity: { instanceNamespace: "acme-instance" } as Record<string, string> | null,
  recorded: null as string | null,
  metadata: new Map<string, unknown>(),
  recordFromMetadata: false,
  recordStoreDown: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => {
    if (state.deploymentThrows) throw new Error("deployment config unreadable");
    return {
      publicRegistryUrl: state.publicRegistryUrl,
      privateDestinationConfigured: state.privateUrl !== null,
      privateRegistryUrl: state.privateUrl,
      privateDestinationId: state.privateUrl !== null ? "dest-acme" : null,
    };
  },
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: async () => {
    if (state.localError) throw state.localError;
    if (state.localThrows) throw new Error("no registry identity");
    return { registryUrl: state.localUrl, token: null, packageScope: "@ignored" };
  },
}));
vi.mock("@/lib/extension-destinations-store", () => ({
  readDestinationCredential: async (id: string) => {
    if (state.storedThrows) throw new Error("destination store unreadable");
    const url = state.storedUrl === undefined ? state.privateUrl : state.storedUrl;
    return id === "dest-acme" && url ? { id, registryUrl: url } : null;
  },
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => state.identity }));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (key: string, fallback: unknown) => {
    if (state.recordStoreDown) throw new Error("connect ECONNREFUSED");
    if (!state.recordFromMetadata) return state.recorded === null ? fallback : { integrity: state.recorded };
    return state.metadata.has(key) ? state.metadata.get(key) : fallback;
  },
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (!state.metadata.has(key)) state.metadata.set(key, value);
  },
}));

import {
  admitLocalRegistryPackage,
  instanceLocalRegistry,
  isApprovedVersionsRegistry,
  readInstanceLocalPublishIntegrity,
  recordInstanceLocalPublish,
} from "@/lib/extension-trust-config";

const PROBE = { packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-aaa" };

beforeEach(() => {
  state.deploymentThrows = false;
  state.publicRegistryUrl = "https://registry.cinatra.ai";
  state.privateUrl = null;
  state.storedUrl = undefined;
  state.storedThrows = false;
  state.localUrl = "http://verdaccio.local:4873";
  state.localError = null;
  state.localThrows = false;
  state.identity = { instanceNamespace: "acme-instance" };
  state.recorded = "sha512-aaa";
  state.metadata.clear();
  state.recordFromMetadata = false;
  state.recordStoreDown = false;
});

describe("instanceLocalRegistry()", () => {
  it("names the local host and the instance scope, and matches the recorded publish", async () => {
    expect(await instanceLocalRegistry(PROBE)).toEqual({
      host: "verdaccio.local:4873",
      scope: "@acme-instance",
      publishedByThisInstance: true,
    });
  });

  it("reports bytes this instance did not record as not its own", async () => {
    state.recorded = "sha512-other";
    expect((await instanceLocalRegistry(PROBE))?.publishedByThisInstance).toBe(false);
    state.recorded = null;
    expect((await instanceLocalRegistry(PROBE))?.publishedByThisInstance).toBe(false);
  });

  it("prefers the vendor name over the namespace", async () => {
    state.identity = { vendorName: "acme-vendor", instanceNamespace: "acme-instance" };
    expect((await instanceLocalRegistry(PROBE))?.scope).toBe("@acme-vendor");
  });

  it("fails closed when the record store cannot be read", async () => {
    state.recordStoreDown = true;
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
  });

  it("fails closed when the deployment config cannot be read (note b)", async () => {
    state.deploymentThrows = true;
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
  });

  it("fails closed when the local registry is the marketplace host", async () => {
    state.localUrl = "https://registry.cinatra.ai";
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
  });

  it("fails closed without an identity, for the first-party scope, and on a throw", async () => {
    state.identity = null;
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
    state.identity = { instanceNamespace: "cinatra-ai" };
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
    state.identity = { instanceNamespace: "acme-instance" };
    state.localThrows = true;
    expect(await instanceLocalRegistry(PROBE)).toBeNull();
  });
});

describe("the publish record (recordInstanceLocalPublish / readInstanceLocalPublishIntegrity)", () => {
  beforeEach(() => {
    state.recordFromMetadata = true;
  });

  it("reads back the integrity recorded for exactly that name and version", async () => {
    await recordInstanceLocalPublish({ packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-aaa" });
    expect(await readInstanceLocalPublishIntegrity("@acme-instance/writer", "0.1.0")).toBe("sha512-aaa");
    expect(await readInstanceLocalPublishIntegrity("@acme-instance/writer", "0.2.0")).toBeNull();
    expect(await readInstanceLocalPublishIntegrity("@acme-instance/other", "0.1.0")).toBeNull();
  });

  it("writes once per version: a second record never replaces the first", async () => {
    await recordInstanceLocalPublish({ packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-aaa" });
    await recordInstanceLocalPublish({ packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-bbb" });
    expect(await readInstanceLocalPublishIntegrity("@acme-instance/writer", "0.1.0")).toBe("sha512-aaa");
  });

  it("refuses anything but a sha512 SRI and records nothing", async () => {
    await expect(
      recordInstanceLocalPublish({ packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha1-xyz" }),
    ).rejects.toThrow(/not a sha512 SRI/);
    expect(await readInstanceLocalPublishIntegrity("@acme-instance/writer", "0.1.0")).toBeNull();
  });

  it("the reader admits only what the record holds", async () => {
    await recordInstanceLocalPublish({ packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-aaa" });
    expect((await instanceLocalRegistry(PROBE))?.publishedByThisInstance).toBe(true);
    expect((await instanceLocalRegistry({ ...PROBE, integrity: "sha512-zzz" }))?.publishedByThisInstance).toBe(false);
  });
});

// cinatra#6362 — the admission of a package the direct agent installer takes by
// registry extract: the module itself, with the loader and the record store
// stubbed at their own seams.
describe("admitLocalRegistryPackage()", () => {
  const admit = (integrity: () => Promise<string> = async () => "sha512-aaa") =>
    admitLocalRegistryPackage({
      registryUrl: "http://verdaccio.local:4873",
      packageName: "@acme-instance/writer",
      version: "0.1.0",
      resolveIntegrity: integrity,
    });
  const codeError = (code: string) => Object.assign(new Error(code), { code });

  it("returns the checked sha512 for a recorded own-scope package of the instance's registry", async () => {
    expect(await admit()).toEqual({ checkedIntegrity: "sha512-aaa" });
  });

  it("refuses an own-scope package this instance did not record publishing", async () => {
    state.recorded = null;
    expect(await admit()).toMatchObject({ refusal: expect.stringMatching(/is refused: only a package of the instance's own scope/) });
  });

  it("refuses when the registry configuration read fails with any other error", async () => {
    state.localError = new Error("The stored registry credential cannot be decrypted");
    expect(await admit()).toMatchObject({ refusal: expect.stringMatching(/registry configuration could not be read/) });
  });

  it("checks nothing when the instance has no registry of its own (INSTANCE_NAMESPACE_NOT_CONFIGURED)", async () => {
    state.localError = codeError("INSTANCE_NAMESPACE_NOT_CONFIGURED");
    expect(await admit()).toEqual({ checkedIntegrity: null });
  });

  it("checks nothing when the identity has no credential (VENDOR_CREDENTIALS_MISSING)", async () => {
    state.localError = codeError("VENDOR_CREDENTIALS_MISSING");
    expect(await admit()).toEqual({ checkedIntegrity: null });
  });

  it("refuses when the integrity cannot be read", async () => {
    expect(
      await admit(async () => {
        throw new Error("ETIMEDOUT reading the packument");
      }),
    ).toMatchObject({ refusal: expect.stringMatching(/admission could not be checked/) });
  });
});

// cinatra#6400 — the one answer the listing rule and both installers read:
// whether the approved-versions rule covers a registry.
describe("isApprovedVersionsRegistry()", () => {
  const codeError = (code: string) => Object.assign(new Error(code), { code });
  const PRIVATE = "https://private.acme-registry.test";

  it("covers the own registry and a configured private destination, never the marketplace's host", async () => {
    expect(await isApprovedVersionsRegistry("http://verdaccio.local:4873")).toBe(true);
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(false);
    state.privateUrl = PRIVATE;
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(true);
    expect(await isApprovedVersionsRegistry("https://registry.cinatra.ai")).toBe(false);
    expect(await isApprovedVersionsRegistry("https://elsewhere.test")).toBe(false);
    expect(await isApprovedVersionsRegistry(null)).toBe(false);
    state.privateUrl = "https://registry.cinatra.ai";
    expect(await isApprovedVersionsRegistry("https://registry.cinatra.ai")).toBe(false);
  });

  it("the private destination's address is the one stored with its credential, as publish and install use it", async () => {
    state.privateUrl = PRIVATE;
    state.storedUrl = "https://stored.acme-registry.test";
    expect(await isApprovedVersionsRegistry("https://stored.acme-registry.test")).toBe(true);
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(false);
    state.storedUrl = null;
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(false);
    state.storedThrows = true;
    await expect(isApprovedVersionsRegistry(PRIVATE)).rejects.toThrow(/destination store unreadable/);
  });

  it("an instance without a registry of its own still covers its private destination", async () => {
    state.localError = codeError("INSTANCE_NAMESPACE_NOT_CONFIGURED");
    state.privateUrl = PRIVATE;
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(true);
    expect(await isApprovedVersionsRegistry("http://verdaccio.local:4873")).toBe(false);
  });

  it("throws when it cannot be told: an unreadable own registry setting, or an unreadable deployment setting for the own registry", async () => {
    state.localError = new Error("The stored registry credential cannot be decrypted");
    await expect(isApprovedVersionsRegistry(PRIVATE)).rejects.toThrow(/cannot be decrypted/);
    state.localError = null;
    state.deploymentThrows = true;
    await expect(isApprovedVersionsRegistry("http://verdaccio.local:4873")).rejects.toThrow(/unreadable/);
    // Without the deployment setting no private destination is resolved for a publish or an install.
    expect(await isApprovedVersionsRegistry(PRIVATE)).toBe(false);
  });

  it("the pipeline's trust input names the private destination's host for a package resolved from there", async () => {
    state.privateUrl = PRIVATE;
    expect(await instanceLocalRegistry({ ...PROBE, registryUrl: PRIVATE })).toEqual({
      host: "private.acme-registry.test",
      scope: "@acme-instance",
      publishedByThisInstance: true,
    });
    expect(await instanceLocalRegistry({ ...PROBE, registryUrl: "https://elsewhere.test" })).toBeNull();
    expect(await instanceLocalRegistry({ ...PROBE, registryUrl: "https://registry.cinatra.ai" })).toBeNull();
  });
});
