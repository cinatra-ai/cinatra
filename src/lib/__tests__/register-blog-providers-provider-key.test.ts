import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/blog-project-store", () => ({
  createBlogProjectStore: () => ({}),
}));

// The REAL host binding: importing the module binds the SDK blog provider slot
// at load. A site connector then registers the way a site connector does, via
// `registerBlogConnectorViaProvider`, and the test reads where the host put it.
import "@/lib/register-blog-providers";
import { registerBlogConnectorViaProvider } from "@cinatra-ai/sdk-extensions";
import { BLOG_PROVIDER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  resolveCapabilityProviders,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";

function fakeBlogConnector(id: string) {
  return {
    definition: { connectorId: id, name: id, slug: id, description: "", settingsHref: "", supportsElementor: false },
    buildDraftPayload: async () => ({
      createPayload: { title: "", excerpt: "", status: "draft", content: "" },
    }),
  };
}

describe("register-blog-providers — the slot registers under the blog-provider capability", () => {
  beforeEach(() => {
    __resetCapabilityRegistry();
  });

  it("the capability id is `blog-provider`", () => {
    expect(BLOG_PROVIDER_CAPABILITY).toBe("blog-provider");
  });

  it("a connector registered through the SDK slot lands under `blog-provider` (and, for the released facade, under the older key)", () => {
    registerBlogConnectorViaProvider(fakeBlogConnector("site-a") as never);
    const ids = (capability: string) =>
      resolveCapabilityProviders(capability).map(
        (p) => (p.impl as ReturnType<typeof fakeBlogConnector>).definition.connectorId,
      );
    expect(ids("blog-provider")).toEqual(["site-a"]);
    expect(ids("blog-connector")).toEqual(["site-a"]);
  });
});
