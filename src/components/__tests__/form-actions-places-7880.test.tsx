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
  triggerPriceListSyncAction: vi.fn(),
  saveLegacyCost: vi.fn(),
  updateLegacyCostAction: vi.fn(),
  deleteLegacyCostAction: vi.fn(),
}));

import { PermissionsPanel } from "@cinatra-ai/sdk-ui/permissions-panel";
import { DevelopmentLoggingSettingsPanel } from "@/components/development-logging-settings-panel";
import { DialogFooter } from "@/components/ui/dialog";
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

const PRICE = { id: "p1", provider: "openai", modelName: "m", inputCostPerMillion: "1", outputCostPerMillion: "2", cacheReadPerMillion: null, source: "manual", updatedAt: new Date(0) };
const FIXED_COST = { id: "c1", provider: "openai", costType: "subscription", description: "d", costUsd: "5", frequency: "monthly", startDate: null, endDate: null };

/** The shared row that holds the button. */
const rowElement = (name: string) => screen.getByRole("button", { name }).closest('[data-slot="form-actions"]')!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The MCP settings page with one connected AI provider and, if given, one client. */
const dashboard = (configured: boolean, clients: (typeof CLIENT)[] = []) => (
  <McpClientsDashboard
    authBasePath="/api/auth"
    clients={clients}
    detailBasePath="/configuration/mcp/clients"
    defaultScope="openid"
    connectedProviders={["openai"]}
    llmAccessStatus={{ openai: { configured } }}
    llmAccessPath="/configuration/mcp/llm-access"
  />
);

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
    render(<ModelPricingTable rows={[PRICE as never]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(rowOf("Save")).toEqual(["Cancel", "Save"]);
    // The row stands in a wrapping line of fields: the margin takes it to the right end.
    expect(rowElement("Save").classList.contains("ml-auto")).toBe(true);
  });

  it("a fixed cost", () => {
    render(<LegacyCostList legacyCosts={[FIXED_COST as never]} connectedProviders={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(rowOf("Save")).toEqual(["Cancel", "Save"]);
    expect(rowElement("Save").classList.contains("ml-auto")).toBe(true);
  });

  it("a new fixed cost", () => {
    render(<LegacyCostList legacyCosts={[]} connectedProviders={[]} />);
    expect(rowOf("Add")).toEqual(["Add"]);
    expect(rowElement("Add").classList.contains("ml-auto")).toBe(true);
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

describe("on a phone", () => {
  it("the row is stacked as the footer of a dialog is", () => {
    const { container } = render(<DialogFooter />);
    const footer = [...container.querySelector('[data-slot="dialog-footer"]')!.classList];
    cleanup();
    expect(footer).toContain("flex-col-reverse");
    render(<McpConsentScreen authBasePath="/api/auth" fallbackHref="/" queryString="scope=openid" client={CLIENT} />);
    const row = [...rowElement("Authorize access").classList];
    for (const name of footer) expect(row, name).toContain(name);
  });
});

describe("the Cancel of a fixed cost", () => {
  const variantOfCancel = () => {
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const variant = screen.getByRole("button", { name: "Cancel" }).dataset.variant;
    cleanup();
    return variant;
  };

  it("is drawn as the Cancel of a model price is", () => {
    render(<ModelPricingTable rows={[PRICE as never]} />);
    const price = variantOfCancel();
    render(<LegacyCostList legacyCosts={[FIXED_COST as never]} connectedProviders={[]} />);
    expect(variantOfCancel()).toBe(price);
    expect(price).toBe("ghost");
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

  it("Save is the default button of the settings form, and it saves", async () => {
    const { action, clearAction } = draw();
    rowOf("Save logging administration");
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save logging administration" });
    const submits = [...document.querySelectorAll("button")].filter((button) => button.type === "submit" && button.form === save.form);
    expect(submits).toEqual([save]);
    // The default button of a form is its first submit button.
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

describe("the access of an AI provider", () => {
  it("Grant access stands in the shared row, which stays one line from sm", () => {
    render(dashboard(false));
    expect(rowOf("Grant access")).toEqual(["Grant access"]);
    expect(rowElement("Grant access").classList.contains("sm:flex-nowrap")).toBe(true);
  });

  it("Test, Rotate secret and Revoke stand in it once access exists", () => {
    render(dashboard(true));
    expect(rowOf("Revoke")).toEqual(["Test", "Rotate secret", "Revoke"]);
    expect(rowElement("Revoke").classList.contains("sm:flex-nowrap")).toBe(true);
  });

  it("a phone stacks them as they are read, Revoke at the bottom", () => {
    render(dashboard(true));
    const row = rowElement("Revoke").classList;
    expect([row.contains("flex-col"), row.contains("flex-col-reverse")]).toEqual([true, false]);
    // From sm on it is the one line it always was.
    expect(row.contains("sm:flex-row")).toBe(true);
  });

  it("Grant access does not turn into Revoke under the keyboard focus", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ clientId: "x", clientSecret: "y" }), { status: 200 })));
    render(dashboard(false));
    const grant = screen.getByRole("button", { name: "Grant access" });
    grant.focus();
    fireEvent.click(grant);
    const revoke = await screen.findByRole("button", { name: "Revoke" });
    expect(rowOf("Revoke")).toEqual(["Test", "Rotate secret", "Revoke"]);
    expect(revoke).not.toBe(grant);
    expect(document.activeElement).not.toBe(revoke);
  });
});

describe("the card of an existing MCP client", () => {
  it("is one control, and on a phone its Open is drawn as a full-width outline button", () => {
    render(dashboard(false, [CLIENT]));
    const card = screen.getByRole("link", { name: /Example/ });
    expect(card.querySelectorAll("a, button, input, [tabindex], [role=button]")).toHaveLength(0);
    const opens = [...card.querySelectorAll<HTMLElement>("*")].filter((el) => el.childElementCount === 0 && el.textContent === "Open");
    const phone = opens.find((el) => el.classList.contains("sm:hidden"));
    expect(phone, "no Open for a phone").toBeDefined();
    expect([phone!.tagName, phone!.dataset.slot, phone!.dataset.variant]).toEqual(["SPAN", "button", "outline"]);
    expect(phone!.classList.contains("w-full")).toBe(true);
    // From sm on the card shows the grey text it always showed.
    expect(opens.filter((el) => el !== phone).map((el) => el.className)).toEqual(["text-sm text-muted-foreground max-sm:hidden"]);
  });
});
