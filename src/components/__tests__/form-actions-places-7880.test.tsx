// @vitest-environment jsdom
/**
 * The pages whose form or decision ends in the shared row of buttons
 * (cinatra#7880): the row is the shared one, and the main button is the last.
 *
 *   pnpm exec vitest run src/components/__tests__/form-actions-places-7880.test.tsx
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("../../../packages/metric-cost-api/src/actions", () => ({
  upsertModelPricingAction: vi.fn(),
  triggerLiteLlmSyncAction: vi.fn(),
  saveLegacyCost: vi.fn(),
  updateLegacyCostAction: vi.fn(),
  deleteLegacyCostAction: vi.fn(),
}));

import { PermissionsPanel } from "@cinatra-ai/sdk-ui/permissions-panel";
import { DevelopmentLoggingSettingsPanel } from "@/components/development-logging-settings-panel";
import { McpClientDetailManager, McpClientsDashboard } from "../../../packages/mcp-server/src/components/mcp-client-manager";
import { McpConsentScreen } from "../../../packages/mcp-server/src/components/mcp-consent-screen";
import { LegacyCostList } from "../../../packages/metric-cost-api/src/components/legacy-cost-list";
import { ModelPricingTable } from "../../../packages/metric-cost-api/src/components/model-pricing-table";

/** The labels of the shared row that holds the button, in the order of the document. */
function rowOf(name: string): (string | null)[] {
  const row = screen.getByRole("button", { name }).closest('[data-slot="form-actions"]');
  expect(row, `"${name}" does not stand in the shared row`).not.toBeNull();
  return [...row!.querySelectorAll("button")].map((button) => button.textContent);
}

const CLIENT = { client_id: "cid-1", client_name: "Example", redirect_uris: ["https://app.example.test/cb"] };

afterEach(cleanup);

describe("the main button is the last one of the shared row", () => {
  it("access for an MCP client", () => {
    render(<McpConsentScreen authBasePath="/api/auth" fallbackHref="/" queryString="scope=openid" client={CLIENT} />);
    expect(rowOf("Authorize access")).toEqual(["Cancel", "Deny access", "Authorize access"]);
  });

  it("a new MCP client", () => {
    render(
      <McpClientsDashboard
        authBasePath="/api/auth"
        clients={[]}
        detailBasePath="/configuration/mcp/clients"
        defaultScope="openid"
        connectedProviders={[]}
        llmAccessStatus={{}}
        llmAccessPath="/configuration/mcp/llm-access"
      />,
    );
    expect(rowOf("Create OAuth client")).toEqual(["Create OAuth client"]);
  });

  it("the settings of an MCP client, with and without a secret", () => {
    const { rerender } = render(<McpClientDetailManager authBasePath="/api/auth" client={CLIENT} listHref="/configuration/mcp/clients" />);
    expect(rowOf("Save changes")).toEqual(["Delete client", "Rotate client secret", "Save changes"]);
    rerender(<McpClientDetailManager key="public" authBasePath="/api/auth" client={{ ...CLIENT, public: true }} listHref="/configuration/mcp/clients" />);
    expect(rowOf("Save changes")).toEqual(["Delete client", "Save changes"]);
  });

  it("the price of a model", () => {
    const row = { id: "p1", provider: "openai", modelName: "m", inputCostPerMillion: "1", outputCostPerMillion: "2", cacheReadPerMillion: null, source: "manual", updatedAt: new Date(0) };
    render(<ModelPricingTable rows={[row as never]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(rowOf("Save")).toEqual(["Cancel", "Save"]);
  });

  it("a fixed cost", () => {
    const entry = { id: "c1", provider: "openai", costType: "subscription", description: "d", costUsd: "5", frequency: "monthly", startDate: null, endDate: null };
    render(<LegacyCostList legacyCosts={[entry as never]} connectedProviders={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(rowOf("Save")).toEqual(["Cancel", "Save"]);
  });

  it("the permissions panel", () => {
    const done = async () => ({ ok: true }) as const;
    render(
      <PermissionsPanel
        canEdit
        initialPolicy={{ runListVisibility: ["owner"], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: true }}
        owner={{ userId: "u1", name: "Example Person", email: "person@app.example.test", image: null }}
        coOwners={[]}
        availableScopes={{ orgs: [], projects: [], canGrantWorkspace: true }}
        currentUserId="u1"
        allowSharing
        selfRemoveRedirect="/"
        actions={{ savePolicy: done, addCoOwner: done, removeCoOwner: done, searchCandidates: async () => ({ ok: true, results: [], hasMore: false }) }}
      />,
    );
    expect(rowOf("Save changes")).toEqual(["Save changes"]);
  });
});

describe("the logging settings", () => {
  const draw = () => {
    const action = vi.fn();
    const clearAction = vi.fn();
    render(<DevelopmentLoggingSettingsPanel providers={[]} action={action} clearAction={clearAction} />);
    return { action, clearAction };
  };

  it("end in Delete, then Save", () => {
    draw();
    expect(rowOf("Save logging administration")).toEqual(["Delete all log entries", "Save logging administration"]);
  });

  it("the Enter key saves: Save is the first submit button of its form", async () => {
    const { action, clearAction } = draw();
    rowOf("Save logging administration");
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save logging administration" });
    const submits = [...document.querySelectorAll("button")].filter((button) => button.type === "submit" && button.form === save.form);
    expect(submits).toEqual([save]);
    // What a browser does on Enter: the first submit button submits the form.
    fireEvent.click(submits[0]!);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(clearAction).not.toHaveBeenCalled();
  });

  it("Delete deletes and does not save", async () => {
    const { action, clearAction } = draw();
    rowOf("Save logging administration");
    fireEvent.click(screen.getByRole("button", { name: "Delete all log entries" }));
    await waitFor(() => expect(clearAction).toHaveBeenCalledTimes(1));
    expect(action).not.toHaveBeenCalled();
  });
});
