// Lazy/guarded host-access cutover — the Content cluster's
// capability resolution surfaces (blog-system, social-media-system,
// email-system). The host names no connector package; the blog/email surfaces
// resolve the connector facades through the capability registry at call time
// and DEGRADE per feature when no provider is registered.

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
import { resolveBlogSystem, requireBlogSystem } from "@/lib/blog-system-provider";
import {
  resolveSocialMediaSystem,
  requireSocialMediaSystem,
} from "@/lib/social-media-system-provider";
import {
  getCapabilityProviderChoice,
  setCapabilityProviderChoice,
} from "../pm-work-store-selection";
import {
  resolveEmailSystemFacade,
  requireEmailSystemFacade,
} from "@/lib/email-transport-provider";

const BLOG_IMPL = {
  buildDraftPayload: vi.fn(async () => ({ createPayload: { title: "t" } })),
  materializeBlogImage: vi.fn(async () => ({
    artifactId: "art-1",
    representationRevisionId: "rev-1",
  })),
  getWordPressContentConverter: vi.fn(() => null),
};

beforeEach(() => {
  __resetCapabilityRegistry();
  configStore.clear();
  staleReads.snapshot = null;
  failingReads.on = false;
  vi.clearAllMocks();
});

describe("blog-system resolution", () => {
  it("degrades to null with an empty registry; require* throws the descriptive degraded error", () => {
    expect(resolveBlogSystem()).toBeNull();
    expect(() => requireBlogSystem()).toThrow(/Blog system unavailable/);
  });

  it("resolves the structurally-valid registered facade and skips invalid impls", async () => {
    registerCapabilityProvider("blog-system", {
      packageName: "@v/not-a-blog-system",
      impl: { buildDraftPayload: "nope" },
    });
    registerCapabilityProvider("blog-system", {
      packageName: "@v/blog-connector",
      impl: BLOG_IMPL,
    });
    const system = requireBlogSystem();
    const result = await system.materializeBlogImage({
      imageBase64: "aGk=",
      imageMimeType: "image/png",
      title: "t",
    });
    expect(result).toEqual({ artifactId: "art-1", representationRevisionId: "rev-1" });
    expect(BLOG_IMPL.materializeBlogImage).toHaveBeenCalledTimes(1);
  });

  it("converter lookup degrades like 'no converter registered' (the WP convert primitive's passthrough)", () => {
    // Absent provider → optional-chained lookup yields undefined → the
    // handler's existing `if (!converter)` passthrough branch fires.
    const converter = resolveBlogSystem()?.getWordPressContentConverter("wp-1");
    expect(converter).toBeUndefined();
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

// cinatra#4850: a configured provider choice for the blog and social media
// families. A choice that names a registered provider wins; otherwise the
// lookup behaves exactly as before (first registered provider, or null) and
// never throws for a new reason. Made-up provider names: the choice must work
// for a provider of ANY name.
function blogImpl(tag: string) {
  return {
    buildDraftPayload: vi.fn(async () => ({ createPayload: { title: tag } })),
    materializeBlogImage: vi.fn(async () => ({ artifactId: tag, representationRevisionId: "rev" })),
    getWordPressContentConverter: vi.fn(() => null),
  };
}
function socialImpl(tag: string) {
  return {
    publishPost: vi.fn(async () => ({
      providerId: tag,
      providerPostId: tag,
      publishedAt: "2026-11-29T00:00:00Z",
    })),
  };
}

// Two cases below cover today's behaviour; they pass before this change and
// with it, so they are declared for the red-first check.
// red-first-pin: with two providers and no choice, the first registered is used (today's behaviour)
// red-first-pin: a failed choice read falls back to the first registered provider
describe("capability provider choice (blog-system, social-media-system)", () => {
  // red-first-expect: is not a function
  it("with two blog providers and a configured choice, the chosen one is used", () => {
    const first = blogImpl("first");
    const second = blogImpl("second");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: second });
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    expect(resolveBlogSystem()).toBe(second);
    expect(requireBlogSystem()).toBe(second);
  });

  // red-first-expect: is not a function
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

  it("with two providers and no choice, the first registered is used (today's behaviour)", () => {
    const blogFirst = blogImpl("first");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogFirst });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    const socialFirst = socialImpl("first");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialFirst });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    expect(resolveBlogSystem()).toBe(blogFirst);
    expect(requireBlogSystem()).toBe(blogFirst);
    expect(resolveSocialMediaSystem()).toBe(socialFirst);
    expect(requireSocialMediaSystem()).toBe(socialFirst);
  });

  // red-first-expect: is not a function
  it("a configured provider that is not registered falls back to the first registered", () => {
    const blogFirst = blogImpl("first");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogFirst });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    setCapabilityProviderChoice("blog-system", "@gone/removed-blog");
    const socialFirst = socialImpl("first");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialFirst });
    setCapabilityProviderChoice("social-media-system", "@gone/removed-social");
    expect(resolveBlogSystem()).toBe(blogFirst);
    expect(resolveSocialMediaSystem()).toBe(socialFirst);
  });

  // red-first-expect: is not a function
  it("with nothing registered the lookup is null, also with a configured choice", () => {
    setCapabilityProviderChoice("blog-system", "@acme/quill-blog");
    setCapabilityProviderChoice("social-media-system", "@acme/chirp");
    expect(resolveBlogSystem()).toBeNull();
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireBlogSystem()).toThrow(/Blog system unavailable/);
  });

  // red-first-expect: is not a function
  it("setting one capability's choice keeps another's, even from a stale snapshot", () => {
    const olderSnapshot = new Map(configStore);
    // Another process chooses the social media provider ...
    setCapabilityProviderChoice("social-media-system", "@zeta/murmur");
    // ... while this process still reads its older cached snapshot.
    staleReads.snapshot = olderSnapshot;
    setCapabilityProviderChoice("blog-system", "@acme/quill-blog");
    staleReads.snapshot = null;
    expect(getCapabilityProviderChoice("social-media-system")).toBe("@zeta/murmur");
    expect(getCapabilityProviderChoice("blog-system")).toBe("@acme/quill-blog");
  });

  // red-first-expect: is not a function
  it("clearing a choice restores today's behaviour", () => {
    const first = blogImpl("first");
    const second = blogImpl("second");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: second });
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    expect(resolveBlogSystem()).toBe(second);
    setCapabilityProviderChoice("blog-system", null);
    expect(getCapabilityProviderChoice("blog-system")).toBeNull();
    expect(resolveBlogSystem()).toBe(first);
  });

  it("a failed choice read falls back to the first registered provider", () => {
    const first = blogImpl("first");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    failingReads.on = true;
    expect(resolveBlogSystem()).toBe(first);
  });
});

describe("email-system resolution", () => {
  it("degrades to null with an empty registry; require* throws the descriptive degraded error", () => {
    expect(resolveEmailSystemFacade()).toBeNull();
    expect(() => requireEmailSystemFacade()).toThrow(/Email system unavailable/);
  });

  it("sends through the registered facade (the trigger default-deps path)", async () => {
    const sendEmail = vi.fn(async () => ({ providerId: "gmail", providerMessageId: "m-1" }));
    registerCapabilityProvider("email-system", {
      packageName: "@v/email-connector",
      impl: { sendEmail },
    });
    const facade = requireEmailSystemFacade();
    await facade.sendEmail(
      { to: ["x@example.com"], subject: "s", textBody: "b" },
      { userId: "u-1", orgId: "o-1" },
    );
    expect(sendEmail).toHaveBeenCalledWith(
      { to: ["x@example.com"], subject: "s", textBody: "b" },
      { userId: "u-1", orgId: "o-1" },
    );
  });
});
