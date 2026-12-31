import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Heavy host deps the binder pulls in at module load — stubbed so the boot-time
// auto-run (registerBlogProviders()) completes in a unit context.
vi.mock("@/lib/blog-project-store", () => ({
  createBlogProjectStore: () => ({}),
}));

// Transport-registration cutover: the capability → facade bridge is realized by the blog facade's OWN
// serverEntry activation (`register(ctx)` → configureBlogSystem with the lazy
// ctx.capabilities resolver), not by a host import of the facade package. This
// test exercises the REAL bridge end-to-end: host blog-routing service →
// extension register(ctx) → capability registry → facade visibility →
// teardown → structural guard.
import "@/lib/register-blog-providers";
import { listInstalledBlogConnectors } from "@cinatra-ai/blog-connector";
import { register as registerBlogExtension } from "@cinatra-ai/blog-connector/register";
import {
  registerCapabilityProvider,
  resolveCapabilityProviders,
  invalidateProvidersForPackage,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import { registerBlogConnectorViaProvider } from "@cinatra-ai/sdk-extensions";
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
  // The host boot import published blog-routing once, but each test resets the
  // registry — re-publish the narrow routing service the facade requires.
  registerCapabilityProvider("@cinatra-ai/host:blog-routing", {
    packageName: "@cinatra-ai/host",
    impl: { projectStore: {} },
  });
  registerBlogExtension(fakeActivationCtx());
}

// Nothing has reset the registry yet, so it holds exactly what the host binding
// published when this file imported it.
describe("what the host binding publishes by itself (cinatra#4864)", () => {
  it("publishes the routing service the pinned facade needs to activate, with no project store", () => {
    const published = resolveCapabilityProviders("@cinatra-ai/host:blog-routing");
    expect(published.map((p) => p.impl)).toStrictEqual([{ projectStore: undefined }]);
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

  it("activation fails loud when the host blog-routing service is absent", () => {
    __resetCapabilityRegistry();
    expect(() => registerBlogExtension(fakeActivationCtx())).toThrow(/blog-routing/);
  });

  it("the facade at the pinned commit lists a connector registered under `blog-provider` only", () => {
    registerCapabilityProvider("blog-provider", {
      packageName: "blog-provider-slot:site-n",
      impl: fakeBlogConnector("site-n"),
    });
    expect(listInstalledBlogConnectors().map((c) => c.definition.connectorId)).toContain("site-n");
  });

  it("the facade at the pinned commit lists a slot connector once, and on one id under both keys the `blog-provider` one wins", () => {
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
