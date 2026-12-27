// @vitest-environment jsdom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DefaultProvidersCard } from "../_default-llm-select";

vi.mock("@/app/campaigns/actions", () => ({
  setDefaultProvidersAction: vi.fn(),
  setDefaultLlmProviderAction: vi.fn(),
}));

it.each([
  ["its connector's name", "Made-up Provider", "Made-up Provider"],
  ["its id when no name is known", undefined, "made-up-offline"],
])("shows an unlisted stored provider by %s and preselects no replacement", (_case, name, shown) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    React.act(() => {
      root.render(
        <DefaultProvidersCard
          defaultLlmProvider="made-up-offline"
          defaultLlmProviderName={name}
          defaultCapableProviders={["openai"]}
          defaultImageProvider="openai"
          openaiConnected
          anthropicConnected={false}
          geminiConnected={false}
          anthropicModels={[]}
          agentCreationOpenaiModels={[]}
          agentCreationProvider={null}
          agentCreationModel={null}
        />,
      );
    });
    const select = container.querySelector('[data-testid="default-llm-provider-select"]');
    const change = container.querySelector<HTMLButtonElement>('[data-testid="default-llm-provider-change"]');
    expect(select?.textContent).toBe(shown);
    // It is drawn as a choice, not as the grey text of an empty field.
    expect(select?.hasAttribute("data-placeholder")).toBe(false);
    expect(change?.disabled).toBe(true);
  } finally {
    React.act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
