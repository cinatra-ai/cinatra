// cinatra#4519. A connector's setup page has its own address under /connectors.
// The old addresses under /configuration/llm that stood for one connector each
// were removed. The real slug route runs here, with its answer read as a value.
import { isValidElement } from "react";
import { expect, it, vi } from "vitest";
import LlmSlugRoute from "@/app/configuration/llm/[apiSlug]/page";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({}),
  getActorContext: async () => null,
}));
vi.mock("@/lib/connector-policy", () => ({
  enforceConnectorPolicy: () => ({ allowed: true }),
}));
// Keep the former YouTube page available even without the optional extension.
vi.mock("@/lib/connector-setup-pages", () => ({
  getConnectorSetupPageLoader: () => null,
  getConnectorSettingsPageLoader: () => async () => ({ YouTubeSettingsPage: () => null }),
}));
vi.mock("@/lib/extension-host-context", () => ({ createExtensionHostContext: () => ({}) }));

const Navigation = vi.hoisted(() => class extends Error {});
vi.mock("next/navigation", () => ({
  redirect: (href: string) => {
    throw new Navigation(href);
  },
  notFound: () => {
    throw new Navigation("not found");
  },
}));

async function answer(apiSlug: string) {
  try {
    const page = await LlmSlugRoute({ params: Promise.resolve({ apiSlug }) });
    // The registry can return a component that redirects when rendered.
    if (isValidElement(page) && typeof page.type === "function") {
      await (page.type as (props: object) => unknown)(page.props as object);
    }
    return "page";
  } catch (error) {
    if (error instanceof Navigation) return error.message;
    throw error;
  }
}

it.each(["github", "youtube", "drupal", "gemini", "linkedin", "openai", "wordpress"])(
  "answers not found for the old %s address",
  async (slug) => {
    expect(await answer(slug)).toBe("not found");
  },
);

it("redirects initial-setup to the model step", async () => {
  expect(await answer("initial-setup")).toBe("/setup/model");
});

it.each(["gmail", "openai-skills"])("redirects %s to connector setup", async (slug) => {
  expect(await answer(slug)).toMatch(/^\/connectors\/[^/]+\/[^/]+\/setup$/);
});
