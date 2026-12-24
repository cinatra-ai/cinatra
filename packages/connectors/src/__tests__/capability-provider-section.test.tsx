// @vitest-environment jsdom
/**
 * cinatra#5122: an admin sets and clears the provider of a capability on the
 * connectors page. The registry, the chooser and its store helpers are the
 * real ones; only the settings store, the session and Next's navigation are
 * doubles. Provider names are made up: the section must work for any name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  admin: true,
}));

vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) =>
    state.store.has(key) ? state.store.get(key) : fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    state.store.set(key, value);
  },
  deleteConnectorConfig: (key: string) => {
    state.store.delete(key);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => {
    if (!state.admin) throw new Error("REDIRECT /not-authorized");
    return {};
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (href: string) => {
    throw new Error(`REDIRECT ${href}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));

import {
  BLOG_SYSTEM_CAPABILITY,
  CRM_LIST_READER_CAPABILITY_ID,
  CRM_PROVIDER_CAPABILITY,
  LLM_PROVIDER_SURFACE_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { Select, SelectTrigger } from "@/components/ui/select";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import { resolveBlogSystem } from "@/lib/blog-system-provider";
import { resolveCrmListReader } from "@/lib/crm-integration-providers";
import { chosenCapabilityProviderId } from "@/lib/pm-work-store-selection";
import { setCapabilityProviderAction } from "../capability-provider-actions";
import { listCapabilityProviderChoices } from "../capability-provider-choices";
import { CapabilityProviderSection } from "../capability-provider-section";

const ACME = "@acme/journal";
const ZETA = "@zeta/gazette";
const GONE = "@gone/removed";
const NAMES: Record<string, string> = { [ACME]: "Acme Journal", [ZETA]: "Zeta Gazette" };
const nameOf = (packageName: string) => NAMES[packageName] ?? packageName;
const KEY = `capability_provider_choice:${BLOG_SYSTEM_CAPABILITY}`;

// What a real provider of each capability registers: the method core calls.
const IMPLS: Record<string, () => object> = {
  [BLOG_SYSTEM_CAPABILITY]: () => ({ buildDraftPayload: async () => ({}) }),
  [CRM_LIST_READER_CAPABILITY_ID]: () => ({ searchLists: async () => [] }),
};

function provide(capability: string, ...packageNames: string[]) {
  for (const packageName of packageNames) {
    registerCapabilityProvider(capability, { packageName, impl: IMPLS[capability]?.() ?? {} });
  }
}

/** A connector that registers, but without the method core calls. */
function provideUnusable(capability: string, packageName: string) {
  registerCapabilityProvider(capability, {
    packageName,
    impl: { listConnections: async () => [] },
  });
}

function draw() {
  render(<CapabilityProviderSection choices={listCapabilityProviderChoices(nameOf)} />);
  return screen.queryByTestId("capability-providers");
}

/** The options the form can post, read from the select's native twin. */
function nativeSelect(section: HTMLElement): HTMLSelectElement {
  return section.querySelector<HTMLSelectElement>('select[name="packageName"]')!;
}

async function submit(capability: string, packageName: string): Promise<string> {
  const form = new FormData();
  form.set("capability", capability);
  form.set("packageName", packageName);
  return setCapabilityProviderAction(form).then(
    () => "returned",
    (error: Error) => error.message,
  );
}

beforeEach(() => {
  __resetCapabilityRegistry();
  state.store.clear();
  state.admin = true;
});
afterEach(cleanup);

describe("which capabilities the section lists", () => {
  it("lists a capability with two providers and leaves out one with a single provider", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ZETA, ACME);
    provide(CRM_PROVIDER_CAPABILITY, ACME);
    expect(listCapabilityProviderChoices(nameOf)).toEqual([
      {
        capability: BLOG_SYSTEM_CAPABILITY,
        label: "Blog",
        automatic: "Automatic uses none while more than one can be used.",
        stored: "",
        options: [
          { value: ACME, label: "Acme Journal" },
          { value: ZETA, label: "Zeta Gazette" },
        ],
      },
    ]);
  });

  it("leaves out a capability with several providers whose stored choice nothing reads", () => {
    provide(LLM_PROVIDER_SURFACE_CAPABILITY, ACME, ZETA);
    expect(listCapabilityProviderChoices(nameOf)).toEqual([]);
  });

  it("draws no section when no capability has several providers", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME);
    state.store.set(KEY, GONE);
    expect(draw()).toBeNull();
  });
});

describe("what the section draws", () => {
  it("offers each provider by display name and Automatic, which is shown without a stored choice", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA);
    const section = draw()!;
    expect(within(section).getByText("Blog")).toBeTruthy();
    expect(within(section).getByRole("combobox").textContent).toBe("Automatic");
    expect([...nativeSelect(section).options].map((o) => [o.value, o.text])).toEqual([
      ["", "Automatic"],
      [ACME, "Acme Journal"],
      [ZETA, "Zeta Gazette"],
    ]);
  });

  it("shows the stored choice", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA);
    state.store.set(KEY, ZETA);
    const section = draw()!;
    expect(within(section).getByRole("combobox").textContent).toBe("Zeta Gazette");
    expect(nativeSelect(section).value).toBe(ZETA);
  });

  it("shows a stored choice whose connector is gone as not installed", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA);
    state.store.set(KEY, GONE);
    expect(within(draw()!).getByRole("combobox").textContent).toBe(`${GONE} (not installed)`);
  });
});

describe("the select and its row", () => {
  beforeEach(() => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA);
    state.store.set(KEY, ZETA);
  });

  it("draws the design system's select trigger with a width class and no style of its own", () => {
    const trigger = within(draw()!).getByRole("combobox");
    cleanup();
    render(
      <Select>
        <SelectTrigger className="w-full" />
      </Select>,
    );
    expect(trigger.className).toBe(screen.getByRole("combobox").className);
  });

  it("lets the row and the shown value shrink, so a long name cannot overflow", () => {
    const section = draw()!;
    const form = section.querySelector("form")!;
    expect([...form.classList]).toEqual(
      expect.arrayContaining(["grid-cols-[minmax(0,1fr)]", "sm:grid-cols-[minmax(0,1fr)_auto]"]),
    );
    const column = form.querySelector('[data-slot="field"]')!.parentElement!;
    expect([...column.classList]).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
    const shown = within(within(section).getByRole("combobox")).getByText("Zeta Gazette");
    expect([...shown.classList]).toContain("truncate");
  });
});

describe("saving", () => {
  beforeEach(() => provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA));

  it("sets the choice, and the chooser then uses that provider", async () => {
    expect(chosenCapabilityProviderId(BLOG_SYSTEM_CAPABILITY)).toEqual({ kind: "ambiguous" });
    expect(await submit(BLOG_SYSTEM_CAPABILITY, ZETA)).toBe("REDIRECT /connectors?saved=provider");
    expect(state.store.get(KEY)).toBe(ZETA);
    expect(chosenCapabilityProviderId(BLOG_SYSTEM_CAPABILITY)).toEqual({
      kind: "chosen",
      providerId: ZETA,
    });
  });

  it("clears the choice with Automatic, also one whose connector is gone", async () => {
    for (const stored of [ACME, GONE]) {
      state.store.set(KEY, stored);
      expect(await submit(BLOG_SYSTEM_CAPABILITY, "")).toBe("REDIRECT /connectors?saved=provider");
      expect(state.store.has(KEY)).toBe(false);
    }
  });

  it("refuses a provider that is not installed and keeps the stored choice", async () => {
    state.store.set(KEY, ACME);
    expect(await submit(BLOG_SYSTEM_CAPABILITY, GONE)).toBe(
      "REDIRECT /connectors?error=provider-not-installed",
    );
    expect(state.store.get(KEY)).toBe(ACME);
  });

  it("refuses a capability whose stored choice nothing reads", async () => {
    provide(LLM_PROVIDER_SURFACE_CAPABILITY, ACME, ZETA);
    expect(await submit(LLM_PROVIDER_SURFACE_CAPABILITY, ACME)).toBe(
      "REDIRECT /connectors?error=unknown-capability",
    );
    expect(state.store.size).toBe(0);
  });

  it("refuses a person who is not an admin, for a set and for a clear", async () => {
    state.admin = false;
    state.store.set(KEY, ACME);
    expect(await submit(BLOG_SYSTEM_CAPABILITY, ZETA)).toBe("REDIRECT /not-authorized");
    expect(await submit(BLOG_SYSTEM_CAPABILITY, "")).toBe("REDIRECT /not-authorized");
    expect(state.store.get(KEY)).toBe(ACME);
  });
});

const FACADES: { capability: string; label: string; resolve: () => unknown }[] = [
  { capability: BLOG_SYSTEM_CAPABILITY, label: "Blog", resolve: resolveBlogSystem },
  { capability: CRM_LIST_READER_CAPABILITY_ID, label: "CRM lists", resolve: resolveCrmListReader },
];

describe.each(FACADES)("a connector core cannot use for $capability", ({ capability, label, resolve }) => {
  const key = `capability_provider_choice:${capability}`;

  it("is not offered beside usable ones, and does not count as a second provider", () => {
    provide(capability, ACME);
    provideUnusable(capability, GONE);
    expect(resolve()).not.toBeNull();
    expect(draw()).toBeNull();

    provide(capability, ZETA);
    expect([...nativeSelect(draw()!).options].map((o) => o.value)).toEqual(["", ACME, ZETA]);
  });

  it("is refused on save, and the usable one stays in use", async () => {
    provide(capability, ACME);
    provideUnusable(capability, ZETA);
    const inUse = resolve();
    expect(await submit(capability, ZETA)).toBe("REDIRECT /connectors?error=provider-not-usable");
    expect(state.store.size).toBe(0);
    expect(resolve()).toBe(inUse);
  });

  it("is shown as not usable when stored, says what Automatic uses, and can be cleared", async () => {
    provide(capability, ACME);
    provideUnusable(capability, ZETA);
    state.store.set(key, ZETA);
    expect(resolve()).not.toBeNull();
    const section = draw()!;
    expect(within(section).getByText(label)).toBeTruthy();
    expect(within(section).getByRole("combobox").textContent).toBe("Zeta Gazette (not usable)");
    expect(
      within(section).getByText("Automatic uses Acme Journal, the only one that can be used."),
    ).toBeTruthy();
    expect(await submit(capability, "")).toBe("REDIRECT /connectors?saved=provider");
    expect(state.store.has(key)).toBe(false);
  });

  it("is said to leave none when no installed connector can be used", () => {
    provideUnusable(capability, ACME);
    provideUnusable(capability, ZETA);
    state.store.set(key, ZETA);
    expect(resolve()).toBeNull();
    expect(
      within(draw()!).getByText("None of the installed connectors can be used."),
    ).toBeTruthy();
  });
});
