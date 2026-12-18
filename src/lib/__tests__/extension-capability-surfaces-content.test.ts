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

// The three cases below read the same on the code before the change and with it:
// the two edited ones only add an optional call, the third pins a refusal.
// red-first-pin: resolves the structurally-valid registered facade and skips invalid impls
// red-first-pin: converter lookup degrades like 'no converter registered' (the WP convert primitive's passthrough)
// red-first-pin: a provider without buildDraftPayload is not a blog system, whatever else it has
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
    const result = await system.materializeBlogImage?.({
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
    const converter = resolveBlogSystem()?.getWordPressContentConverter?.("wp-1");
    expect(converter).toBeUndefined();
  });
});

describe("blog-system resolution, optional members", () => {
  it("accepts a provider that has only buildDraftPayload (core calls nothing else)", async () => {
    const impl = { buildDraftPayload: vi.fn(async () => ({ createPayload: { title: "t" } })) };
    registerCapabilityProvider("blog-system", { packageName: "@v/draft-only-blog", impl });
    expect(resolveBlogSystem()).toBe(impl);
    const system = requireBlogSystem();
    expect(system.materializeBlogImage).toBeUndefined();
    expect(system.getWordPressContentConverter).toBeUndefined();
    await system.buildDraftPayload({} as never);
    expect(impl.buildDraftPayload).toHaveBeenCalledTimes(1);
  });

  it("a provider without buildDraftPayload is not a blog system, whatever else it has", () => {
    registerCapabilityProvider("blog-system", {
      packageName: "@v/image-only-blog",
      impl: {
        materializeBlogImage: vi.fn(async () => ({ artifactId: "a", representationRevisionId: "r" })),
        getWordPressContentConverter: vi.fn(() => null),
      },
    });
    expect(resolveBlogSystem()).toBeNull();
    expect(() => requireBlogSystem()).toThrow(/Blog system unavailable/);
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
// families. The owner's rule, the same as the platform mail chooser: a choice
// that names a registered provider wins; otherwise the only registered
// provider; otherwise (none, or several and no valid choice) null, the
// existing "no provider" result. The first registered provider never wins by
// order. Made-up provider names: the choice must work for a provider of ANY name.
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

// Two cases below pass before the "only eligible provider" change and with it,
// so they are declared for the red-first check.
// red-first-pin: with one provider and no choice, that provider is used
// red-first-pin: a configured provider that is not registered, with one provider registered, uses that provider
describe("capability provider choice (blog-system, social-media-system)", () => {
  it("with two blog providers and a configured choice, the chosen one is used", () => {
    const first = blogImpl("first");
    const second = blogImpl("second");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: second });
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    expect(resolveBlogSystem()).toBe(second);
    expect(requireBlogSystem()).toBe(second);
  });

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
    const blog = blogImpl("only");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blog });
    const social = socialImpl("only");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: social });
    expect(resolveBlogSystem()).toBe(blog);
    expect(resolveSocialMediaSystem()).toBe(social);
  });

  it("with two providers and no choice, the lookup is null (no provider wins by order)", () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("first") });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("first") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    expect(resolveBlogSystem()).toBeNull();
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireBlogSystem()).toThrow(/Blog system unavailable/);
    expect(() => requireSocialMediaSystem()).toThrow(/Social-media system unavailable/);
  });

  it("a configured provider that is not registered, with two providers registered, is null", () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("first") });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    setCapabilityProviderChoice("blog-system", "@gone/removed-blog");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("first") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    setCapabilityProviderChoice("social-media-system", "@gone/removed-social");
    expect(resolveBlogSystem()).toBeNull();
    expect(resolveSocialMediaSystem()).toBeNull();
  });

  it("a configured provider that is not registered, with one provider registered, uses that provider", () => {
    const blog = blogImpl("only");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blog });
    setCapabilityProviderChoice("blog-system", "@gone/removed-blog");
    const social = socialImpl("only");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: social });
    setCapabilityProviderChoice("social-media-system", "@gone/removed-social");
    expect(resolveBlogSystem()).toBe(blog);
    expect(resolveSocialMediaSystem()).toBe(social);
  });

  it("with nothing registered the lookup is null, also with a configured choice", () => {
    setCapabilityProviderChoice("blog-system", "@acme/quill-blog");
    setCapabilityProviderChoice("social-media-system", "@acme/chirp");
    expect(resolveBlogSystem()).toBeNull();
    expect(resolveSocialMediaSystem()).toBeNull();
    expect(() => requireBlogSystem()).toThrow(/Blog system unavailable/);
  });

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

  it("clearing a choice with two providers leaves no provider chosen", () => {
    const first = blogImpl("first");
    const second = blogImpl("second");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: second });
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    expect(resolveBlogSystem()).toBe(second);
    setCapabilityProviderChoice("blog-system", null);
    expect(getCapabilityProviderChoice("blog-system")).toBeNull();
    expect(resolveBlogSystem()).toBeNull();
  });

  it("a failed choice read with two providers counts as no choice: null, never a throw", () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("first") });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    failingReads.on = true;
    expect(resolveBlogSystem()).toBeNull();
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
