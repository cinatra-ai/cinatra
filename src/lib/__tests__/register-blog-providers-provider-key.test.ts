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
import { listInstalledBlogConnectors } from "@cinatra-ai/blog-connector";
import { register as registerBlogExtension } from "@cinatra-ai/blog-connector/register";
import {
  registerCapabilityProvider,
  resolveCapabilityProviders,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

function fakeBlogConnector(id: string) {
  return {
    definition: { connectorId: id, name: id, slug: id, description: "", settingsHref: "", supportsElementor: false },
    buildDraftPayload: async () => ({
      createPayload: { title: "", excerpt: "", status: "draft", content: "" },
    }),
  };
}

function activateBlogFacade() {
  registerCapabilityProvider("@cinatra-ai/host:blog-routing", {
    packageName: "@cinatra-ai/host",
    impl: { projectStore: {} },
  });
  registerBlogExtension({
    capabilities: {
      registerProvider: (capability: string, provider: { packageName: string; impl: unknown }) =>
        registerCapabilityProvider(capability, provider),
      resolveProviders: (capability: string) => resolveCapabilityProviders(capability),
    },
    mcp: { registerTool: () => {} },
  } as unknown as ExtensionHostContext);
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

  it("the facade at the pinned commit lists a connector registered under `blog-provider` only", () => {
    activateBlogFacade();
    registerCapabilityProvider("blog-provider", {
      packageName: "blog-provider-slot:site-n",
      impl: fakeBlogConnector("site-n"),
    });
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).toContain("site-n");
  });

  it("the facade at the pinned commit lists a slot connector once, and on one id under both keys the `blog-provider` one wins", () => {
    activateBlogFacade();
    registerBlogConnectorViaProvider(fakeBlogConnector("site-c") as never);
    expect(listInstalledBlogConnectors().filter((c) => c.definition.connectorId === "site-c")).toHaveLength(1);

    const current = { ...fakeBlogConnector("site-d"), definition: { ...fakeBlogConnector("site-d").definition, name: "current" } };
    const older = { ...fakeBlogConnector("site-d"), definition: { ...fakeBlogConnector("site-d").definition, name: "older" } };
    registerCapabilityProvider("blog-connector", { packageName: "@v/older-site-d", impl: older });
    registerCapabilityProvider("blog-provider", { packageName: "@v/current-site-d", impl: current });
    const listed = listInstalledBlogConnectors().filter((c) => c.definition.connectorId === "site-d");
    expect(listed.map((c) => c.definition.name)).toEqual(["current"]);
  });
});
