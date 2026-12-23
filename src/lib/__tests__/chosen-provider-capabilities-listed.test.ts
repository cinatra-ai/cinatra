// red-first-expect: listCapabilityProviderStates is not a function
// cinatra#5122: CHOSEN_PROVIDER_CAPABILITIES holds the one check of a provider's
// implementation that core's facades and the connectors page both read. The
// facades and the registry here are the real ones.
//
// That the list is complete is a matter of types: `chooseCapabilityProvider`
// takes only a capability listed with a check, wherever and however a facade
// calls it, so `pnpm typecheck` fails for one that is missing. Limits: a cast
// gets past it, and it does not see a capability an extension asks for itself
// with `ctx.capabilities.resolveChosenProvider`.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => store.get(key) ?? fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => void store.set(key, value),
  deleteConnectorConfig: (key: string) => void store.delete(key),
}));

import {
  BLOG_SYSTEM_CAPABILITY,
  CHOSEN_PROVIDER_CAPABILITIES,
  CRM_LIST_READER_CAPABILITY_ID,
  CRM_POINTER_WRITER_CAPABILITY,
  EMAIL_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  type HostChosenCapabilityId,
} from "@cinatra-ai/sdk-extensions/internal";
import { resolveBlogSystem } from "@/lib/blog-system-provider";
import { resolveCrmListReader, resolveCrmPointerWriter } from "@/lib/crm-integration-providers";
import { resolveEmailSystemFacade } from "@/lib/email-transport-provider";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import {
  chooseCapabilityProvider,
  listCapabilityProviderStates,
  setCapabilityProviderChoice,
} from "@/lib/pm-work-store-selection";
import { resolveSocialMediaSystem } from "@/lib/social-media-system-provider";

// The `Record` makes a listed capability without a facade here a type error.
const FACADES: Record<HostChosenCapabilityId, { method: string; resolve: () => unknown }> = {
  [BLOG_SYSTEM_CAPABILITY]: { method: "buildDraftPayload", resolve: resolveBlogSystem },
  [CRM_LIST_READER_CAPABILITY_ID]: { method: "searchLists", resolve: resolveCrmListReader },
  [CRM_POINTER_WRITER_CAPABILITY]: { method: "writePointer", resolve: resolveCrmPointerWriter },
  [EMAIL_SYSTEM_CAPABILITY]: { method: "sendEmail", resolve: resolveEmailSystemFacade },
  [SOCIAL_MEDIA_SYSTEM_CAPABILITY]: { method: "publishPost", resolve: resolveSocialMediaSystem },
};

/** Never called: `pnpm typecheck` reads it. */
export function anUnlistedCapabilityDoesNotCompile(): void {
  // @ts-expect-error a capability that is not listed
  const unlisted = chooseCapabilityProvider("made-up-capability");
  // @ts-expect-error a listed capability without a check
  const unchecked = chooseCapabilityProvider("crm-provider");
  void [unlisted, unchecked];
}

beforeEach(() => {
  __resetCapabilityRegistry();
  store.clear();
});

describe("CHOSEN_PROVIDER_CAPABILITIES", () => {
  it("lists each capability once, and each one with a check has its facade below", () => {
    const listed = CHOSEN_PROVIDER_CAPABILITIES.map((entry) => entry.capability);
    expect(new Set(listed).size).toBe(listed.length);
    const checked = CHOSEN_PROVIDER_CAPABILITIES.filter((entry) => entry.accepts !== null);
    expect(checked.map((entry) => entry.capability).sort()).toEqual(Object.keys(FACADES).sort());
  });

  it.each(Object.entries(FACADES))(
    "for %s the facade and the page agree which provider can be used",
    (capability, { method, resolve }) => {
      const usable = { [method]: async () => ({}) };
      registerCapabilityProvider(capability, { packageName: "@acme/whole", impl: usable });
      registerCapabilityProvider(capability, { packageName: "@zeta/partial", impl: { [method]: "" } });
      setCapabilityProviderChoice(capability, "@zeta/partial");
      expect(resolve()).toBe(usable);
      expect(listCapabilityProviderStates(capability)).toEqual([
        { packageName: "@acme/whole", usable: true },
        { packageName: "@zeta/partial", usable: false },
      ]);
    },
  );
});
