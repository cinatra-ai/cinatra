import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Transport-registration cutover: the capability → facade bridge is realized by the blog facade's OWN
// serverEntry activation (`register(ctx)` → configureBlogSystem with the lazy
// ctx.capabilities resolver), not by a host import of the facade package. This
// test exercises the REAL bridge end-to-end: extension register(ctx) →
// capability registry → facade visibility → teardown → structural guard. The
// host publishes no service for the facade (cinatra#4864). The file keeps the
// name it had when the host bound a registration slot.
import { listInstalledBlogConnectors } from "@cinatra-ai/blog-connector";
import { register as registerBlogExtension } from "@cinatra-ai/blog-connector/register";
import {
  registerCapabilityProvider,
  resolveCapabilityProviders,
  invalidateProvidersForPackage,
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

// Minimal activation ctx: a capabilities port over the REAL host registry plus
// an inert mcp sink for the tool registration the blog serverEntry performs.
function fakeActivationCtx(): ExtensionHostContext {
  return {
    capabilities: {
      registerProvider: (capability: string, provider: { packageName: string; impl: unknown }) =>
        registerCapabilityProvider(capability, provider),
      resolveProviders: (capability: string) => resolveCapabilityProviders(capability),
    },
    mcp: { registerTool: () => {} },
  } as unknown as ExtensionHostContext;
}

function activateBlogFacade() {
  registerBlogExtension(fakeActivationCtx());
}

describe("the blog facade on a host that publishes no blog service (cinatra#4864)", () => {
  it("the register(ctx) of the facade does not throw on an empty capability registry", () => {
    __resetCapabilityRegistry();
    expect(() => registerBlogExtension(fakeActivationCtx())).not.toThrow();
  });
});

describe("blog facade serverEntry — capability → blog facade bridge", () => {
  beforeEach(() => {
    __resetCapabilityRegistry();
    activateBlogFacade();
  });

  it("a connector self-registered under the 'blog-connector' capability becomes visible via the facade", () => {
    registerCapabilityProvider("blog-connector", {
      packageName: "@v/x-connector",
      impl: fakeBlogConnector("x"),
    });
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).toContain("x");
  });

  it("teardown (invalidateProvidersForPackage) removes it from the facade immediately", () => {
    registerCapabilityProvider("blog-connector", {
      packageName: "@v/x-connector",
      impl: fakeBlogConnector("x"),
    });
    invalidateProvidersForPackage("@v/x-connector");
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).not.toContain("x");
  });

  it("a malformed impl registered under 'blog-connector' is filtered out by the structural guard (list unchanged)", () => {
    const before = listInstalledBlogConnectors()
      .map((c) => c.definition.connectorId)
      .sort();
    registerCapabilityProvider("blog-connector", {
      packageName: "@v/bad-connector",
      impl: { not: "a blog connector" },
    });
    const after = listInstalledBlogConnectors()
      .map((c) => c.definition.connectorId)
      .sort();
    expect(after).toEqual(before);
  });

  it("the facade registers the generic `default` connector at activation", () => {
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).toContain("default");
  });

  it("the facade at the pinned commit lists a connector registered under `blog-provider` only", () => {
    registerCapabilityProvider("blog-provider", {
      packageName: "blog-provider-slot:site-n",
      impl: fakeBlogConnector("site-n"),
    });
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).toContain("site-n");
  });

  it("on one connector id under both keys the `blog-provider` registration wins", () => {
    const current = { ...fakeBlogConnector("site-d"), definition: { ...fakeBlogConnector("site-d").definition, name: "current" } };
    const older = { ...fakeBlogConnector("site-d"), definition: { ...fakeBlogConnector("site-d").definition, name: "older" } };
    registerCapabilityProvider("blog-connector", { packageName: "@v/older-site-d", impl: older });
    registerCapabilityProvider("blog-provider", { packageName: "@v/current-site-d", impl: current });
    const listed = listInstalledBlogConnectors().filter((c) => c.definition.connectorId === "site-d");
    expect(listed.map((c) => c.definition.name)).toEqual(["current"]);
  });
});
