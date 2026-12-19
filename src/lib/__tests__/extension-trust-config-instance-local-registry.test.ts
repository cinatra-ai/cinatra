// cinatra#6316 — `instanceLocalRegistry()`, the reader the install pipeline asks
// about the instance's own local registry (review r1, notes b and c): every
// fail-closed arm returns null, the vendor segment wins over the namespace, and
// "published by this instance" is the exact match of the recorded integrity.
// Also the publish record itself (review r2): written once per version, a
// sha512 SRI only, read back by name and version.
// Before cinatra#6316 none of these functions exist, so every test fails on
// calling them:
// red-first-expect: is not a function
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  deploymentThrows: false,
  publicRegistryUrl: "https://registry.cinatra.ai",
  localUrl: "http://verdaccio.local:4873",
  localThrows: false,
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
    return { publicRegistryUrl: state.publicRegistryUrl };
  },
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: async () => {
    if (state.localThrows) throw new Error("no registry identity");
    return { registryUrl: state.localUrl, token: null, packageScope: "@ignored" };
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
  instanceLocalRegistry,
  readInstanceLocalPublishIntegrity,
  recordInstanceLocalPublish,
} from "@/lib/extension-trust-config";

const PROBE = { packageName: "@acme-instance/writer", version: "0.1.0", integrity: "sha512-aaa" };

beforeEach(() => {
  state.deploymentThrows = false;
  state.publicRegistryUrl = "https://registry.cinatra.ai";
  state.localUrl = "http://verdaccio.local:4873";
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
