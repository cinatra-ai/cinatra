// @vitest-environment jsdom
// The "Standard" list of /configuration/llm holds the providers whose connector is
// active and declares that it may be the default, and no other (cinatra#5115).
// The connectors are made up and are activated on the live capability port, as a
// connector installed at run time is.
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LLM_PROVIDERS, LLM_PROVIDER_ABI_VERSION } from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { invalidateProvidersForPackage } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import APIsPage from "../apis-page";

const stored = vi.hoisted(() => ({ provider: "" }));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readDefaultLlmProviderFromDatabase: () => stored.provider,
  readDefaultImageProviderFromDatabase: () => null,
  readAgentCreationLlmProviderFromDatabase: () => null,
  readAgentCreationModelFromDatabase: () => null,
  isAgentCreationPinActive: () => false,
}));
const sent = vi.hoisted(() => vi.fn());
vi.mock("@/app/campaigns/actions", () => ({
  setDefaultLlmProviderAction: async (form: FormData) => sent(form.get("provider")),
}));
vi.mock("@/lib/connector-modules.server", () => ({ loadConnectorModule: async () => null }));
vi.mock("@/lib/connectors-registry.server", () => ({}));
vi.mock("@/lib/connector-setup-pages", () => ({}));
vi.mock("@/components/connector-settings-dialog", () => ({ ConnectorSettingsDialog: () => null }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));
vi.mock("@/components/page-header", () => ({ PageHeader: () => null }));
// The real select draws its options only when it is open.
vi.mock("@/components/ui/select", () => {
  const Choice = React.createContext<((value: string) => void) | undefined>(undefined);
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange?: (value: string) => void; children: React.ReactNode }) => (
      <Choice.Provider value={onValueChange}>
        <div data-chosen={value}>{children}</div>
      </Choice.Provider>
    ),
    SelectTrigger: (props: { "data-testid"?: string }) => <i data-testid={props["data-testid"]} />,
    SelectValue: () => null,
    SelectItem: ({ value }: { value: string }) => {
      const choose = React.useContext(Choice);
      return <i data-option={value} onClick={() => choose?.(value)} />;
    },
  };
});
vi.mock("@/components/bounded-overlays", () => ({
  BoundedSelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const [FIRST, SECOND, THIRD] = LLM_PROVIDERS;
const packageOf = (provider: string) => `@example/${provider}-list-connector`;

function activate(provider: string, defaultCapable = true) {
  const packageName = packageOf(provider);
  createExtensionHostContext(packageName, ["capabilities"], {}, {
    imageCode: true,
    llmProviderDeclaration: {
      abiVersion: LLM_PROVIDER_ABI_VERSION,
      provider,
      capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "vellith-model", allowed: ["vellith-model"] },
      defaultCapable,
      wizardEligible: false,
    },
  }).capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
    packageName,
    impl: { abiVersion: 1, providerId: provider, createAdapter: async () => null },
  });
}

const roots: Root[] = [];

/** The list as the page draws it: its options, the chosen one, and the button that sends a change. */
async function list() {
  const container = document.createElement("div");
  const root = createRoot(container);
  roots.push(root);
  const page = await APIsPage({});
  await act(async () => root.render(page));
  const select = container.querySelector('[data-testid="default-llm-provider-select"]')!.parentElement!;
  const change = container.querySelector<HTMLButtonElement>('[data-testid="default-llm-provider-change"]')!;
  const options = [...select.querySelectorAll<HTMLElement>("[data-option]")];
  return {
    options: options.map((option) => option.dataset.option),
    chosen: select.dataset.chosen,
    canChange: !change.disabled,
    choose: async (provider: string) => act(async () => options.find((o) => o.dataset.option === provider)!.click()),
    send: async () => act(async () => change.click()),
  };
}

beforeEach(() => {
  for (const provider of LLM_PROVIDERS) invalidateProvidersForPackage(packageOf(provider));
  stored.provider = FIRST;
  sent.mockClear();
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
});

it("a provider is in the list from the moment its connector is active until it stops", async () => {
  activate(FIRST);
  activate(SECOND);
  expect((await list()).options).toEqual([FIRST, SECOND]);
  activate(THIRD);
  expect((await list()).options).toEqual([FIRST, SECOND, THIRD]);
  invalidateProvidersForPackage(packageOf(SECOND));
  expect((await list()).options).toEqual([FIRST, THIRD]);
});

it("an active connector that does not offer its provider as the default is not in the list", async () => {
  activate(FIRST);
  activate(SECOND, false);
  expect((await list()).options).toEqual([FIRST]);
});

it("without an active connector the list is empty and nothing can be sent", async () => {
  expect(await list()).toMatchObject({ options: [], chosen: "", canChange: false });
});

it("a stored default whose connector is not active is not replaced by another provider", async () => {
  stored.provider = THIRD;
  activate(FIRST);
  const shown = await list();
  expect(shown).toMatchObject({ options: [FIRST], chosen: "", canChange: false });
  await shown.choose(FIRST);
  await shown.send();
  expect(sent.mock.calls).toEqual([[FIRST]]);
});

it("shows the stored default as the chosen one", async () => {
  activate(FIRST);
  activate(SECOND);
  stored.provider = SECOND;
  expect(await list()).toMatchObject({ options: [FIRST, SECOND], chosen: SECOND, canChange: false });
});
