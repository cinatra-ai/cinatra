// cinatra#5118: the CRM list reader and the CRM pointer writer choose by assignment, else the only eligible provider, else
// none (the chooser of cinatra#5125). Made-up provider names: the choice must
// work for a provider of ANY name.

import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

// In-memory stand-in for the instance-level connector-config store, which
// holds the configured provider choice.
const configStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) =>
    configStore.has(key) ? structuredClone(configStore.get(key)) : fallback,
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
import { setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";
import {
  resolveCrmListReader,
  resolveCrmPointerWriter,
} from "@/lib/crm-integration-providers";

beforeEach(() => {
  __resetCapabilityRegistry();
  configStore.clear();
});

const FAMILIES = [
  {
    name: "CRM list reader",
    capability: "crm-list-reader",
    make: () => ({ searchLists: vi.fn(async () => []) }),
    resolve: () => resolveCrmListReader(),
  },
  {
    name: "CRM pointer writer",
    capability: "crm-pointer-writer",
    make: () => ({ writePointer: vi.fn(async () => {}) }),
    resolve: () => resolveCrmPointerWriter(),
  },
] as const;

describe.each(FAMILIES)("$name", ({ capability, make, resolve }) => {
  it("with one provider and no choice, that provider is used", () => {
    const only = make();
    registerCapabilityProvider(capability, { packageName: "@acme/postbox", impl: only });
    expect(resolve()).toBe(only);
  });

  it("with two providers and no choice, the lookup is null (no provider wins by order)", () => {
    registerCapabilityProvider(capability, { packageName: "@acme/postbox", impl: make() });
    registerCapabilityProvider(capability, { packageName: "@zeta/courier", impl: make() });
    expect(resolve()).toBeNull();
  });

  it("with two providers and a configured choice, the chosen one is used", () => {
    const first = make();
    const second = make();
    registerCapabilityProvider(capability, { packageName: "@acme/postbox", impl: first });
    registerCapabilityProvider(capability, { packageName: "@zeta/courier", impl: second });
    setCapabilityProviderChoice(capability, "@zeta/courier");
    expect(resolve()).toBe(second);
  });

  it("a choice that names a provider that is not registered, with two registered, is null", () => {
    registerCapabilityProvider(capability, { packageName: "@acme/postbox", impl: make() });
    registerCapabilityProvider(capability, { packageName: "@zeta/courier", impl: make() });
    setCapabilityProviderChoice(capability, "@gone/removed");
    expect(resolve()).toBeNull();
  });

  it("a choice that names a provider that is not registered, with one registered, uses that one", () => {
    const only = make();
    registerCapabilityProvider(capability, { packageName: "@acme/postbox", impl: only });
    setCapabilityProviderChoice(capability, "@gone/removed");
    expect(resolve()).toBe(only);
  });

  it("an impl of the wrong shape is not eligible", () => {
    registerCapabilityProvider(capability, { packageName: "@acme/broken", impl: { nope: true } });
    expect(resolve()).toBeNull();
    const good = make();
    registerCapabilityProvider(capability, { packageName: "@zeta/courier", impl: good });
    expect(resolve()).toBe(good);
  });
});

describe("the email-system family (cinatra#4860)", () => {
  it("has no facade in core any more, so this file covers the CRM ones alone", () => {
    expect(existsSync(path.resolve(__dirname, "../email-transport-provider.ts"))).toBe(false);
  });
});
