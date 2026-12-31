// Lazy/guarded host-access cutover — the Content cluster's
// capability resolution surfaces (social-media-system, email-system). The host
// names no connector package; the social media surface resolves the connector
// facade through the capability registry at call time and DEGRADES per feature
// when no provider is registered. The blog-system family has no reader in core
// (cinatra#4864).

import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

// In-memory stand-in for the instance-level connector-config store (the same
// store the email purpose routing uses) — holds the configured provider choice.
// `staleReads.snapshot`, when set, is what this process's (cached) reads see,
// while writes go to the store: the per-process read cache of the real store.
// `failingReads.on` makes every read throw (a store outage).
const configStore = vi.hoisted(() => new Map<string, unknown>());
const staleReads = vi.hoisted(() => ({ snapshot: null as Map<string, unknown> | null }));
const failingReads = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => {
    if (failingReads.on) throw new Error("store unavailable");
    const view = staleReads.snapshot ?? configStore;
    return view.has(key) ? structuredClone(view.get(key)) : fallback;
  },
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    configStore.set(key, structuredClone(value));
  },
  deleteConnectorConfig: (key: string) => {
    configStore.delete(key);
  },
}));

import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import {
  resolveSocialMediaSystem,
  requireSocialMediaSystem,
} from "@/lib/social-media-system-provider";
import {
  getCapabilityProviderChoice,
  setCapabilityProviderChoice,
} from "../pm-work-store-selection";

beforeEach(() => {
  __resetCapabilityRegistry();
  configStore.clear();
  staleReads.snapshot = null;
  failingReads.on = false;
  vi.clearAllMocks();
});

describe("blog-system resolution (cinatra#4864)", () => {
  it("has no reader of its own in core: the provider module and the blog store went", () => {
    expect(existsSync(path.resolve(__dirname, "../blog-system-provider.ts"))).toBe(false);
    expect(existsSync(path.resolve(__dirname, "../blog-project-store.ts"))).toBe(false);
    expect(existsSync(path.resolve(__dirname, "../blog"))).toBe(false);
  });
});

describe("social-media-system resolution", () => {
  it("degrades to null with an empty registry; require* throws the descriptive degraded error", () => {
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireSocialMediaSystem()).toThrow(/Social-media system unavailable/);
  });

  it("publishes through the registered facade", async () => {
    const publishPost = vi.fn(async () => ({
      providerId: "linkedin",
      providerPostId: "p-1",
      publishedAt: "2026-06-11T00:00:00Z",
    }));
    registerCapabilityProvider("social-media-system", {
      packageName: "@v/social-media-connector",
      impl: { publishPost },
    });
    const receipt = await requireSocialMediaSystem().publishPost(
      {
        accountId: "a-1",
        destinationType: "member",
        destinationId: "m-1",
        content: "hello",
      },
      { connectorId: "linkedin", userId: "u-1" },
    );
    expect(receipt.providerPostId).toBe("p-1");
    expect(publishPost).toHaveBeenCalledTimes(1);
  });
});

// cinatra#4850: a configured provider choice for a single-provider family. The
// owner's rule, the same as the platform mail chooser: a choice that names a
// registered provider wins; otherwise the only registered provider; otherwise
// (none, or several and no valid choice) null, the existing "no provider"
// result. The first registered provider never wins by order. Made-up provider
// names: the choice must work for a provider of ANY name.
function socialImpl(tag: string) {
  return {
    publishPost: vi.fn(async () => ({
      providerId: tag,
      providerPostId: tag,
      publishedAt: "2026-11-29T00:00:00Z",
    })),
  };
}

describe("capability provider choice (social-media-system)", () => {
  it("with two social media providers and a configured choice, the chosen one is used", async () => {
    const first = socialImpl("first");
    const second = socialImpl("second");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: first });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: second });
    setCapabilityProviderChoice("social-media-system", "@zeta/murmur");
    expect(resolveSocialMediaSystem()).toBe(second);
    const receipt = await requireSocialMediaSystem().publishPost(
      { accountId: "a", destinationType: "member", destinationId: "m", content: "x" },
      { connectorId: "any", userId: "u" },
    );
    expect(receipt.providerPostId).toBe("second");
    expect(first.publishPost).not.toHaveBeenCalled();
  });

  it("with one provider and no choice, that provider is used", () => {
    const social = socialImpl("only");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: social });
    expect(resolveSocialMediaSystem()).toBe(social);
  });

  it("with two providers and no choice, the lookup is null (no provider wins by order)", () => {
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("first") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireSocialMediaSystem()).toThrow(/Social-media system unavailable/);
  });

  it("a configured provider that is not registered, with two providers registered, is null", () => {
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("first") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    setCapabilityProviderChoice("social-media-system", "@gone/removed-social");
    expect(resolveSocialMediaSystem()).toBeNull();
  });

  it("a configured provider that is not registered, with one provider registered, uses that provider", () => {
    const social = socialImpl("only");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: social });
    setCapabilityProviderChoice("social-media-system", "@gone/removed-social");
    expect(resolveSocialMediaSystem()).toBe(social);
  });

  it("with nothing registered the lookup is null, also with a configured choice", () => {
    setCapabilityProviderChoice("social-media-system", "@acme/chirp");
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireSocialMediaSystem()).toThrow(/Social-media system unavailable/);
  });

  it("setting one capability's choice keeps another's, even from a stale snapshot", () => {
    const olderSnapshot = new Map(configStore);
    // Another process chooses the social media provider ...
    setCapabilityProviderChoice("social-media-system", "@zeta/murmur");
    // ... while this process still reads its older cached snapshot.
    staleReads.snapshot = olderSnapshot;
    setCapabilityProviderChoice("made-up-system", "@acme/quill");
    staleReads.snapshot = null;
    expect(getCapabilityProviderChoice("social-media-system")).toBe("@zeta/murmur");
    expect(getCapabilityProviderChoice("made-up-system")).toBe("@acme/quill");
  });

  it("clearing a choice with two providers leaves no provider chosen", () => {
    const first = socialImpl("first");
    const second = socialImpl("second");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: first });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: second });
    setCapabilityProviderChoice("social-media-system", "@zeta/murmur");
    expect(resolveSocialMediaSystem()).toBe(second);
    setCapabilityProviderChoice("social-media-system", null);
    expect(getCapabilityProviderChoice("social-media-system")).toBeNull();
    expect(resolveSocialMediaSystem()).toBeNull();
  });

  it("a failed choice read with two providers counts as no choice: null, never a throw", () => {
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("first") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    failingReads.on = true;
    expect(resolveSocialMediaSystem()).toBeNull();
  });
});

describe("email-system resolution (cinatra#4860)", () => {
  it("has no reader of its own in core: the transport provider module went with the campaign send", () => {
    expect(existsSync(path.resolve(__dirname, "../email-transport-provider.ts"))).toBe(false);
  });
});
