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
const configStore = vi.hoisted(() => new Map<string, unknown>());
const staleReads = vi.hoisted(() => ({ snapshot: null as Map<string, unknown> | null }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => {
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

// The WordPress draft job's blog module: stands for every outward write of the
// publish road (content conversion, featured-image upload, draft create).
const blogRoad = vi.hoisted(() => ({ runWordPressDraftCreationJob: vi.fn(async () => undefined) }));
vi.mock("@/lib/blog", () => blogRoad);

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

// Made-up provider names: the choice must work for a provider of ANY name.
function blogImpl(tag: string) {
  return {
    buildDraftPayload: vi.fn(async () => ({ createPayload: { title: tag } })),
    materializeBlogImage: vi.fn(async () => ({
      artifactId: tag,
      representationRevisionId: "rev",
    })),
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

// The first case below covers today's behaviour (a single provider): it passes
// before this change and with it, so it is declared for the red-first check.
// Its title is used by the blog case and by the social media case.
// red-first-pin: with one provider and no choice, that provider is used (unchanged behaviour)
describe("blog-system provider choice", () => {
  it("with one provider and no choice, that provider is used (unchanged behaviour)", () => {
    const only = blogImpl("only");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: only });
    expect(resolveBlogSystem()).toBe(only);
    expect(requireBlogSystem()).toBe(only);
  });

  // red-first-expect: is not a function
  it("with two providers and a configured choice, the chosen one is used", () => {
    const first = blogImpl("first");
    const second = blogImpl("second");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: first });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: second });
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    expect(resolveBlogSystem()).toBe(second);
    expect(requireBlogSystem()).toBe(second);
  });

  it("with two providers and no choice, the call is refused with a reason naming both", () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("a") });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    expect(() => resolveBlogSystem()).toThrow(/several[\s\S]*@acme\/quill-blog[\s\S]*@zeta\/inkwell/);
    expect(() => requireBlogSystem()).toThrow(/none is chosen/);
  });

  // red-first-expect: is not a function
  it("a configured choice that is not registered is refused, never replaced by another provider", () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("a") });
    setCapabilityProviderChoice("blog-system", "@gone/removed-blog");
    expect(() => resolveBlogSystem()).toThrow(/@gone\/removed-blog[\s\S]*not registered[\s\S]*@acme\/quill-blog/);
  });

  // red-first-expect: is not a function
  it("a configured choice is refused even when no provider at all is registered", () => {
    setCapabilityProviderChoice("blog-system", "@acme/quill-blog");
    expect(() => resolveBlogSystem()).toThrow(/@acme\/quill-blog[\s\S]*not registered/);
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

  // cinatra#4850: the WordPress draft job is the one entry of the publish road.
  // Its first step refuses an ambiguous or stale choice, so nothing of the blog
  // module (content conversion, featured-image upload, draft create) runs.
  it("the WordPress draft job refuses an ambiguous choice before any outward write", async () => {
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: blogImpl("a") });
    registerCapabilityProvider("blog-system", { packageName: "@zeta/inkwell", impl: blogImpl("b") });
    const { BACKGROUND_JOB_REGISTRY } = await import("@/lib/background-jobs-registry");
    const { BACKGROUND_JOB_NAMES } = await import("@/lib/background-jobs-names");
    const entry = BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.BLOG_POST_WORDPRESS_DRAFT_CREATION];
    const job = { data: { projectId: "p", postId: "q", wordpressInstanceId: "w" } };
    await expect(entry.handle(job as never, "job-1")).rejects.toThrow(/none is chosen/);
    expect(blogRoad.runWordPressDraftCreationJob).not.toHaveBeenCalled();

    // With a valid choice the same entry reaches the blog module.
    setCapabilityProviderChoice("blog-system", "@zeta/inkwell");
    await entry.handle(job as never, "job-2");
    expect(blogRoad.runWordPressDraftCreationJob).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: is not a function
  it("clearing the choice restores the single-provider default", () => {
    const only = blogImpl("only");
    registerCapabilityProvider("blog-system", { packageName: "@acme/quill-blog", impl: only });
    setCapabilityProviderChoice("blog-system", "@gone/removed-blog");
    setCapabilityProviderChoice("blog-system", null);
    expect(resolveBlogSystem()).toBe(only);
  });
});

describe("social-media-system provider choice", () => {
  it("with one provider and no choice, that provider is used (unchanged behaviour)", () => {
    const only = socialImpl("only");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: only });
    expect(requireSocialMediaSystem()).toBe(only);
  });

  // red-first-expect: is not a function
  it("with two providers and a configured choice, the chosen one is used", async () => {
    const first = socialImpl("first");
    const second = socialImpl("second");
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: first });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: second });
    setCapabilityProviderChoice("social-media-system", "@zeta/murmur");
    const receipt = await requireSocialMediaSystem().publishPost(
      { accountId: "a", destinationType: "member", destinationId: "m", content: "x" },
      { connectorId: "any", userId: "u" },
    );
    expect(receipt.providerPostId).toBe("second");
    expect(first.publishPost).not.toHaveBeenCalled();
  });

  it("with two providers and no choice, the call is refused with a reason naming both", () => {
    registerCapabilityProvider("social-media-system", { packageName: "@acme/chirp", impl: socialImpl("a") });
    registerCapabilityProvider("social-media-system", { packageName: "@zeta/murmur", impl: socialImpl("b") });
    expect(() => resolveSocialMediaSystem()).toThrow(/several[\s\S]*@acme\/chirp[\s\S]*@zeta\/murmur/);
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
