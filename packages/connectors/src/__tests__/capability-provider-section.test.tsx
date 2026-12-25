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
  /** What this process still has cached of a setting, apart from the store. */
  cached: new Map<string, unknown>(),
  /** Every write and delete of the settings store, also one that changes nothing. */
  writes: [] as string[],
  admin: true,
}));

vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => {
    if (state.cached.has(key)) return state.cached.get(key);
    return state.store.has(key) ? state.store.get(key) : fallback;
  },
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    state.writes.push(`write ${key}`);
    state.cached.delete(key);
    state.store.set(key, value);
  },
  deleteConnectorConfig: (key: string) => {
    state.writes.push(`delete ${key}`);
    state.cached.delete(key);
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
const BROKEN = "@nil/sheet";
const CRACKED = "@null/page";
const NAMES: Record<string, string> = {
  [ACME]: "Acme Journal",
  [ZETA]: "Zeta Gazette",
  [BROKEN]: "Broken Sheet",
  [CRACKED]: "Cracked Page",
};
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
  return post(form);
}

async function post(form: FormData): Promise<string> {
  return setCapabilityProviderAction(form).then(
    () => "returned",
    (error: Error) => error.message,
  );
}

beforeEach(() => {
  __resetCapabilityRegistry();
  state.store.clear();
  state.cached.clear();
  state.writes.length = 0;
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

  it("draws no section when no capability has several providers or a stored choice", () => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME);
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

const SEVERAL = "More than one installed connector offers each of these.";
const AUTOMATIC_NONE_WHILE_MANY = "Automatic uses none while more than one can be used.";
const AUTOMATIC_ACME = "Automatic uses Acme Journal, the only one that can be used.";
const AUTOMATIC_NO_ONE = "None of the installed connectors can be used.";

type Row = { shown: string; offered: string[]; automatic: string; several: boolean };

/** The registered connectors (usable, unusable) by the stored choice; null = no row. */
const COMBINATIONS: [string, string[], string[], string | null, Row | null][] = [
  ["no connector, nothing stored", [], [], null, null],
  ["no connector, a missing one stored", [], [], GONE,
    { shown: `${GONE} (not installed)`, offered: [GONE], automatic: AUTOMATIC_NO_ONE, several: false }],
  ["one usable, nothing stored", [ACME], [], null, null],
  ["one usable, it is stored", [ACME], [], ACME,
    { shown: "Acme Journal", offered: [ACME], automatic: AUTOMATIC_ACME, several: false }],
  ["one usable, a missing one stored", [ACME], [], GONE,
    { shown: `${GONE} (not installed)`, offered: [ACME, GONE], automatic: AUTOMATIC_ACME, several: false }],
  ["one unusable, nothing stored", [], [BROKEN], null, null],
  ["one unusable, it is stored", [], [BROKEN], BROKEN,
    { shown: "Broken Sheet (not usable)", offered: [BROKEN], automatic: AUTOMATIC_NO_ONE, several: false }],
  ["one unusable, a missing one stored", [], [BROKEN], GONE,
    { shown: `${GONE} (not installed)`, offered: [GONE], automatic: AUTOMATIC_NO_ONE, several: false }],
  ["two usable, nothing stored", [ACME, ZETA], [], null,
    { shown: "Automatic", offered: [ACME, ZETA], automatic: AUTOMATIC_NONE_WHILE_MANY, several: true }],
  ["two usable, one stored", [ACME, ZETA], [], ZETA,
    { shown: "Zeta Gazette", offered: [ACME, ZETA], automatic: AUTOMATIC_NONE_WHILE_MANY, several: true }],
  ["two usable, a missing one stored", [ACME, ZETA], [], GONE,
    { shown: `${GONE} (not installed)`, offered: [ACME, ZETA, GONE], automatic: AUTOMATIC_NONE_WHILE_MANY, several: true }],
  ["usable and unusable, nothing stored", [ACME], [BROKEN], null, null],
  ["usable and unusable, the usable one stored", [ACME], [BROKEN], ACME,
    { shown: "Acme Journal", offered: [ACME], automatic: AUTOMATIC_ACME, several: true }],
  ["usable and unusable, the unusable one stored", [ACME], [BROKEN], BROKEN,
    { shown: "Broken Sheet (not usable)", offered: [ACME, BROKEN], automatic: AUTOMATIC_ACME, several: true }],
  ["usable and unusable, a missing one stored", [ACME], [BROKEN], GONE,
    { shown: `${GONE} (not installed)`, offered: [ACME, GONE], automatic: AUTOMATIC_ACME, several: true }],
  ["two unusable, nothing stored", [], [BROKEN, CRACKED], null, null],
  ["two unusable, one stored", [], [BROKEN, CRACKED], BROKEN,
    { shown: "Broken Sheet (not usable)", offered: [BROKEN], automatic: AUTOMATIC_NO_ONE, several: true }],
  ["two unusable, a missing one stored", [], [BROKEN, CRACKED], GONE,
    { shown: `${GONE} (not installed)`, offered: [GONE], automatic: AUTOMATIC_NO_ONE, several: true }],
];

describe.each(COMBINATIONS)("registered and stored: %s", (_name, usable, unusable, stored, row) => {
  beforeEach(() => {
    provide(BLOG_SYSTEM_CAPABILITY, ...usable);
    for (const packageName of unusable) provideUnusable(BLOG_SYSTEM_CAPABILITY, packageName);
    if (stored) state.store.set(KEY, stored);
  });

  it("shows the row, or none", () => {
    const section = draw();
    if (!row) {
      expect(section).toBeNull();
      return;
    }
    expect(within(section!).getByRole("combobox").textContent).toBe(row.shown);
    expect([...nativeSelect(section!).options].map((o) => o.value)).toEqual(["", ...row.offered]);
    expect(within(section!).getByText(row.automatic)).toBeTruthy();
    expect(section!.textContent).toContain("Choose which one is used.");
    expect(section!.textContent!.includes(SEVERAL)).toBe(row.several);
  });

  it.runIf(row)("writes what the drawn form shows when it is saved unchanged, or refuses it", async () => {
    const form = new FormData(draw()!.querySelector("form")!);
    expect(form.getAll("packageName")).toEqual([stored ?? ""]);
    const answer = await post(form);
    if (!stored || usable.includes(stored)) {
      expect(answer).toBe("REDIRECT /connectors?saved=provider");
      expect(state.writes).toEqual([`${stored ? "write" : "delete"} ${KEY}`]);
    } else {
      const reason = unusable.includes(stored) ? "usable" : "installed";
      expect(answer).toBe(`REDIRECT /connectors?error=provider-not-${reason}`);
      expect(state.writes).toEqual([]);
    }
    expect(state.store.get(KEY)).toBe(stored ?? undefined);
  });

  it.runIf(row)("clears on Automatic, sets a usable one and refuses any other", async () => {
    for (const packageName of [...unusable, GONE]) {
      expect(await submit(BLOG_SYSTEM_CAPABILITY, packageName)).toMatch(
        /error=provider-not-(usable|installed)$/,
      );
    }
    expect(state.writes).toEqual([]);
    for (const packageName of [...usable, ""]) {
      expect(await submit(BLOG_SYSTEM_CAPABILITY, packageName)).toBe(
        "REDIRECT /connectors?saved=provider",
      );
      expect(state.store.get(KEY)).toBe(packageName || undefined);
    }
  });
});

describe("a save and this process's cached choice", () => {
  beforeEach(() => provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA));

  it("writes a save of the cached value, which another process has replaced in the store", async () => {
    state.cached.set(KEY, ACME);
    state.store.set(KEY, ZETA);
    expect(await submit(BLOG_SYSTEM_CAPABILITY, ACME)).toBe("REDIRECT /connectors?saved=provider");
    expect(state.store.get(KEY)).toBe(ACME);
  });
});

describe("a submission that is not one capability and one provider", () => {
  beforeEach(() => {
    provide(BLOG_SYSTEM_CAPABILITY, ACME, ZETA);
    state.store.set(KEY, ZETA);
  });

  const BLOG: [string, string] = ["capability", BLOG_SYSTEM_CAPABILITY];

  it.each<[string, [string, string | Blob][]]>([
    ["without the provider field", [BLOG]],
    ["with the provider field twice, both empty", [BLOG, ["packageName", ""], ["packageName", ""]]],
    ["with the provider field twice, two names", [BLOG, ["packageName", ACME], ["packageName", ZETA]]],
    ["with a file as the provider", [BLOG, ["packageName", new Blob([""])]]],
    ["without the capability field", [["packageName", ""]]],
    ["with the capability field twice", [BLOG, BLOG, ["packageName", ""]]],
  ])("is refused and writes nothing: %s", async (_name, fields) => {
    const form = new FormData();
    for (const [name, value] of fields) form.append(name, value);
    expect(await post(form)).toBe("REDIRECT /connectors?error=unknown-capability");
    expect(state.writes).toEqual([]);
    expect(state.store.get(KEY)).toBe(ZETA);
  });

  it("takes only the empty string as Automatic: blanks are a name nothing has", async () => {
    for (const packageName of [" ", ` ${ACME} `]) {
      expect(await submit(BLOG_SYSTEM_CAPABILITY, packageName)).toBe(
        "REDIRECT /connectors?error=provider-not-installed",
      );
    }
    expect(state.writes).toEqual([]);
  });

  it("refuses a name for a capability no connector is registered for", async () => {
    expect(await submit(CRM_LIST_READER_CAPABILITY_ID, ACME)).toBe(
      "REDIRECT /connectors?error=provider-not-installed",
    );
    expect(await submit("made-up-capability", "")).toBe(
      "REDIRECT /connectors?error=unknown-capability",
    );
    expect(state.writes).toEqual([]);
  });
});
