// @vitest-environment jsdom
// The "Standard" list of /configuration/llm holds the providers whose connector is
// active and declares that it may be the default, and no other (cinatra#5115).
// The connectors are made up and are activated on the live capability port as
// connectors whose code is in the image: no other may register a model provider.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LLM_PROVIDERS, LLM_PROVIDER_ABI_VERSION } from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { invalidateProvidersForPackage } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import APIsPage from "../apis-page";

const stored = vi.hoisted(() => ({ provider: "", agentCreationActive: false, agentCreationProvider: "" }));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readDefaultLlmProviderFromDatabase: () => stored.provider,
  readDefaultImageProviderFromDatabase: () => null,
  readAgentCreationLlmProviderFromDatabase: () => stored.agentCreationProvider,
  readAgentCreationModelFromDatabase: () => null,
  isAgentCreationPinActive: () => stored.agentCreationActive,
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

// What the real select needs from a browser to open its list.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const [FIRST, SECOND, THIRD] = LLM_PROVIDERS;
const packageOf = (provider: string) => `@example/${provider}-list-connector`;
const modelsOf = (provider: string) => ["large", "small", "tiny"].map((size) => `${provider}-${size}`);

function activate(provider: string, defaultCapable = true) {
  const packageName = packageOf(provider);
  createExtensionHostContext(packageName, ["capabilities"], {}, {
    imageCode: true,
    llmProviderDeclaration: {
      abiVersion: LLM_PROVIDER_ABI_VERSION,
      provider,
      capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: modelsOf(provider)[0], allowed: modelsOf(provider) },
      defaultCapable,
      wizardEligible: false,
    },
  }).capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
    packageName,
    impl: { abiVersion: 1, providerId: provider, createAdapter: async () => null },
  });
}

const roots: Root[] = [];

const press = (target: Element, key: string) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
const entries = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const idOf = (entry: HTMLElement) => LLM_PROVIDERS.find((id) => entry.textContent!.toLowerCase().includes(id));

/** Opens the list of a select and presses the entry of a provider. */
async function choose(trigger: Element, provider: string) {
  await press(trigger, "ArrowDown");
  await press(entries().find((entry) => idOf(entry) === provider)!, "Enter");
}

/** The page, with the text of its default provider field, the open list, and the button that sends a change. */
async function open() {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  // A refresh draws the page again under the same root, so the card keeps its state.
  const refresh = async () => {
    const page = await APIsPage({});
    await act(async () => root.render(page));
  };
  await refresh();
  const trigger = () => container.querySelector<HTMLButtonElement>('[data-testid="default-llm-provider-select"]')!;
  const change = () => container.querySelector<HTMLButtonElement>('[data-testid="default-llm-provider-change"]')!;
  return {
    refresh,
    disabled: () => trigger().disabled,
    opens: async () => {
      await press(trigger(), "ArrowDown");
      return document.querySelector('[role="listbox"]') !== null;
    },
    read: async () => {
      const field = trigger().textContent;
      await press(trigger(), "ArrowDown");
      const options = entries().map(idOf);
      const checked = entries().filter((entry) => entry.dataset.state === "checked").map(idOf);
      await press(document.body, "Escape");
      return { field, options, checked, canChange: !change().disabled };
    },
    choose: (provider: string) => choose(trigger(), provider),
    send: async () => act(async () => change().click()),
  };
}

beforeEach(() => {
  for (const provider of LLM_PROVIDERS) invalidateProvidersForPackage(packageOf(provider));
  stored.provider = FIRST;
  stored.agentCreationActive = false;
  sent.mockClear();
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
});

it("a provider is in the list from the moment its connector is active until it stops", async () => {
  activate(FIRST);
  activate(SECOND);
  const page = await open();
  expect((await page.read()).options).toEqual([FIRST, SECOND]);
  activate(THIRD);
  await page.refresh();
  expect((await page.read()).options).toEqual([FIRST, SECOND, THIRD]);
  invalidateProvidersForPackage(packageOf(SECOND));
  await page.refresh();
  expect((await page.read()).options).toEqual([FIRST, THIRD]);
});

it("an active connector that does not offer its provider as the default is not in the list", async () => {
  activate(FIRST);
  activate(SECOND, false);
  expect((await (await open()).read()).options).toEqual([FIRST]);
});

it("without an active connector the field names the stored default, is disabled and does not open, and nothing can be sent", async () => {
  const page = await open();
  expect(page.disabled()).toBe(true);
  expect(await page.opens()).toBe(false);
  expect(await page.read()).toEqual({ field: "OpenAI", options: [], checked: [], canChange: false });
  activate(FIRST);
  await page.refresh();
  expect(page.disabled()).toBe(false);
  expect(await page.opens()).toBe(true);
});

it("the field names a stored default whose connector is not active, and the list does not offer it", async () => {
  stored.provider = THIRD;
  activate(FIRST);
  activate(SECOND);
  const page = await open();
  expect(await page.read()).toEqual({ field: "Gemini", options: [FIRST, SECOND], checked: [], canChange: false });
  await page.choose(FIRST);
  expect(await page.read()).toEqual({ field: "OpenAI", options: [FIRST, SECOND], checked: [FIRST], canChange: true });
  await page.choose(SECOND);
  await page.send();
  expect(sent.mock.calls).toEqual([[SECOND]]);
});

it("the stored default is the checked entry when it is offered", async () => {
  activate(FIRST);
  activate(THIRD);
  stored.provider = THIRD;
  const page = await open();
  expect(await page.read()).toEqual({ field: "Gemini", options: [FIRST, THIRD], checked: [THIRD], canChange: false });
});

it("a chosen provider cannot be sent once its connector has stopped", async () => {
  activate(FIRST);
  activate(THIRD);
  const page = await open();
  await page.choose(THIRD);
  expect((await page.read()).canChange).toBe(true);
  invalidateProvidersForPackage(packageOf(THIRD));
  await page.refresh();
  expect(await page.read()).toEqual({ field: "Gemini", options: [FIRST], checked: [], canChange: false });
  await page.send();
  expect(sent).not.toHaveBeenCalled();
});

it.each([
  { provider: FIRST, defaultCapable: true },
  { provider: FIRST, defaultCapable: false },
  { provider: SECOND, defaultCapable: true },
  { provider: SECOND, defaultCapable: false },
])("the agent creation row offers every model $provider declares and no other (default-capable: $defaultCapable)", async ({ provider, defaultCapable }) => {
  stored.agentCreationActive = true;
  stored.agentCreationProvider = provider;
  for (const each of LLM_PROVIDERS) activate(each, each === provider ? defaultCapable : true);
  await open();
  const model = [...document.querySelectorAll('[role="combobox"]')].at(-1)!;
  expect(model.textContent).toBe(modelsOf(provider)[0]);
  await press(model, "ArrowDown");
  expect(entries().map((entry) => entry.textContent)).toEqual(modelsOf(provider));
});
