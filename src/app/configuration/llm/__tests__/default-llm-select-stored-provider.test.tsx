// @vitest-environment jsdom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DefaultProvidersCard } from "../_default-llm-select";

vi.mock("@/app/campaigns/actions", () => ({
  setDefaultProvidersAction: vi.fn(),
  setDefaultLlmProviderAction: vi.fn(),
}));

it("shows an unlisted stored provider without preselecting a replacement", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    React.act(() => {
      root.render(
        <DefaultProvidersCard
          defaultLlmProvider="made-up-offline"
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
    expect(select?.textContent).toContain("made-up-offline");
    expect(change?.disabled).toBe(true);
  } finally {
    React.act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
