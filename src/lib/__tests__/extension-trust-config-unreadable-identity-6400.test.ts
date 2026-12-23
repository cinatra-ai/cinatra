// cinatra#6400 — what the listing rule holds back when the instance identity
// cannot be read.
//
// The registry setting is NOT mocked here: `@/lib/verdaccio-config` and the
// registry config loader behind it are the real ones, fed with a made-up
// environment and an identity reader that fails, so every state below is one
// the real loader produces:
//   - no registry address in the environment: the loader reads the identity, so
//     it fails as the identity read does;
//   - a registry address (or token) in the environment: the loader answers
//     without the identity, and its `packageScope` is the environment's scope or
//     the default scope, which describes the credential in the environment and
//     is NOT the instance's own scope.
// So the own scope cannot be named when the identity is unreadable, and the rule
// holds back the whole OWN registry (the address the environment names), not
// the scope the setting happens to carry. Another registry is not filtered; when
// no registry address is known either, nothing says which registry is the own
// one and every version of the registry asked about is held back, except on the
// marketplace's host: the deployment setting alone names it and the rule never
// covers it, so an unreadable identity does not hide it.
//
// Before: an unreadable identity held back every version of EVERY registry, the
// marketplace's included, when no registry address was known.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  identity: null as Record<string, unknown> | null,
  identityThrows: false,
  deploymentThrows: false,
  metadata: new Map<string, unknown>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => {
    if (state.deploymentThrows) throw new Error("the deployment registry setting cannot be read");
    return { publicRegistryUrl: "https://registry.cinatra.ai" };
  },
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => {
    if (state.identityThrows) throw new Error("the identity row cannot be read");
    return state.identity;
  },
}));
vi.mock("@/lib/instance-secrets", () => ({ decryptSecret: () => "decrypted-token" }));
vi.mock("@/lib/gatekept-install", () => ({ isGatekeptInstallEnabled: () => false }));
vi.mock("@/lib/marketplace-credentials", () => ({
  VendorCredentialsMissingError: class VendorCredentialsMissingError extends Error {
    constructor(message: string, readonly code = "VENDOR_CREDENTIALS_MISSING") {
      super(message);
    }
  },
}));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (key: string, fallback: unknown) => (state.metadata.has(key) ? state.metadata.get(key) : fallback),
  writeMetadataValueIfAbsentToDatabase: () => undefined,
}));

import { localRegistryVersionAdmission } from "@/lib/extension-trust-config";
import { loadVerdaccioConfigForServer } from "@/lib/verdaccio-config";

const ENV_URL = "http://verdaccio.test:4873";
const RECORD = `sha512-${"A".repeat(86)}==`;
const OWN = "@acme/foo";

const IDENTITY = {
  instanceNamespace: "acme",
  tokenCiphertext: "cipher",
  tokenIv: "iv",
  registryUrl: ENV_URL,
};

function env(vars: Record<string, string>) {
  for (const name of ["CINATRA_AGENT_REGISTRY_URL", "CINATRA_AGENT_REGISTRY_TOKEN", "CINATRA_AGENT_REGISTRY_SCOPE", "CINATRA_AGENT_REGISTRY_UI_URL"]) {
    vi.stubEnv(name, vars[name] ?? "");
  }
}

async function judge(registryUrl: string, packageName: string, version = "1.0.0", integrity: string | null = RECORD) {
  const rule = await localRegistryVersionAdmission(registryUrl);
  return rule === null ? "unfiltered" : (await rule({ packageName, version, integrity })) ? "listed" : "hidden";
}

beforeEach(() => {
  state.identity = IDENTITY;
  state.identityThrows = false;
  state.deploymentThrows = false;
  state.metadata.clear();
  vi.stubEnv("HOME", "/nonexistent-6400");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the identity cannot be read, the registry address is in the environment", () => {
  beforeEach(() => {
    state.identityThrows = true;
  });

  it("the reviewer's case: no scope variable, the setting carries the DEFAULT scope; an unrecorded own-scope version stays hidden", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL });
    // The real loader's answer in this state: readable, and its scope is not the instance's.
    expect((await loadVerdaccioConfigForServer()).packageScope).toBe("@cinatra-ai");
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
    // A version that carries its record is hidden too: the own scope is not known, so nothing is let through.
    state.metadata.set(`instance_local_publish:${OWN}@1.0.0`, { integrity: RECORD });
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
  });

  it("the whole own registry is held back, whatever the scope", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL });
    expect(await judge(ENV_URL, "@cinatra-ai/anything")).toBe("hidden");
    expect(await judge(ENV_URL, "@someone-else/bar")).toBe("hidden");
  });

  it("a scope variable of the environment is the credential's, not the instance's: the own registry is still held back, whole", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL, CINATRA_AGENT_REGISTRY_SCOPE: "@elsewhere" });
    expect((await loadVerdaccioConfigForServer()).packageScope).toBe("@elsewhere");
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
    expect(await judge(ENV_URL, "@elsewhere/baz")).toBe("hidden");
  });

  it("another registry is not filtered", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL });
    expect(await judge("https://registry.cinatra.ai", "@cinatra-ai/anything")).toBe("unfiltered");
    expect(await judge("http://other.test:4873", OWN)).toBe("unfiltered");
  });

  it("a token alone in the environment names the default address as the own registry", async () => {
    env({ CINATRA_AGENT_REGISTRY_TOKEN: "env-token" });
    expect((await loadVerdaccioConfigForServer()).registryUrl).toBe("http://127.0.0.1:4873");
    expect(await judge("http://127.0.0.1:4873", OWN)).toBe("hidden");
    expect(await judge(ENV_URL, OWN)).toBe("unfiltered");
  });
});

describe("the identity cannot be read, no registry address in the environment", () => {
  beforeEach(() => {
    state.identityThrows = true;
    env({});
  });

  it("the real loader fails too: no registry is known as the own one", async () => {
    await expect(loadVerdaccioConfigForServer()).rejects.toThrow(/identity row cannot be read/);
  });

  // red-first-pin: nothing says which registry is the own one: every version of the registry asked about is held back
  it("nothing says which registry is the own one: every version of the registry asked about is held back", async () => {
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
    expect(await judge(ENV_URL, "@someone-else/bar")).toBe("hidden");
    expect(await judge("http://other.test:4873", "@someone-else/bar")).toBe("hidden");
  });

  it("the marketplace's host is told apart by the deployment setting alone: its versions are not hidden, whatever the scope", async () => {
    expect(await judge("https://registry.cinatra.ai", "@cinatra-ai/anything")).toBe("unfiltered");
    expect(await judge("https://registry.cinatra.ai", OWN)).toBe("unfiltered");
    expect(await judge("https://REGISTRY.cinatra.ai/npm/", "@someone-else/bar")).toBe("unfiltered");
  });

  // red-first-pin: only the host is the marketplace's: the same host on another port is not told apart from the own registry
  it("only the host is the marketplace's: the same host on another port is not told apart from the own registry", async () => {
    expect(await judge("https://registry.cinatra.ai:4873", "@cinatra-ai/anything")).toBe("hidden");
  });

  // red-first-pin: the deployment setting cannot be read either: nothing is told apart, the marketplace's host is hidden too
  it("the deployment setting cannot be read either: nothing is told apart, the marketplace's host is hidden too", async () => {
    state.deploymentThrows = true;
    expect(await judge("https://registry.cinatra.ai", "@cinatra-ai/anything")).toBe("hidden");
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
  });
});

describe("the identity is readable (decides as before)", () => {
  it("environment address: an unrecorded own-scope version is hidden, a recorded one listed, another scope listed, another registry unfiltered", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL });
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
    state.metadata.set(`instance_local_publish:${OWN}@1.0.0`, { integrity: RECORD });
    expect(await judge(ENV_URL, OWN)).toBe("listed");
    expect(await judge(ENV_URL, "@someone-else/bar", "1.0.0", null)).toBe("listed");
    expect(await judge("https://registry.cinatra.ai", OWN)).toBe("unfiltered");
  });

  it("address stored with the identity: the same decisions", async () => {
    env({});
    expect((await loadVerdaccioConfigForServer()).registryUrl).toBe(ENV_URL);
    expect(await judge(ENV_URL, OWN)).toBe("hidden");
    state.metadata.set(`instance_local_publish:${OWN}@1.0.0`, { integrity: RECORD });
    expect(await judge(ENV_URL, OWN)).toBe("listed");
    expect(await judge(ENV_URL, "@someone-else/bar", "1.0.0", null)).toBe("listed");
    expect(await judge("https://registry.cinatra.ai", OWN)).toBe("unfiltered");
  });

  it("no identity row: nothing of this instance is published, nothing is filtered", async () => {
    env({ CINATRA_AGENT_REGISTRY_URL: ENV_URL });
    state.identity = null;
    expect(await judge(ENV_URL, OWN)).toBe("unfiltered");
  });
});
