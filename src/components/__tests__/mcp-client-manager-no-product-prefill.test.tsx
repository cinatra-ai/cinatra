// @vitest-environment jsdom
/**
 * cinatra#5068 - the admin form "Create OAuth client" names no product.
 *
 * The form once carried a ghost button "Pre-fill for Claude" that wrote one chat
 * product's name and callback address into the empty fields. The owner decided
 * (wiki entry 1364, answer "1364 A") that the button is removed and no declared
 * preset road is built. What is pinned here:
 *
 *   - the rendered form has no control named "Pre-fill for Claude";
 *   - the component's source names no product callback address;
 *   - the form still sends exactly what the admin typed (client name and
 *     redirect address), unchanged.
 *
 *   pnpm exec vitest run src/components/__tests__/mcp-client-manager-no-product-prefill.test.tsx
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

import { McpClientsDashboard } from "../../../packages/mcp-server/src/components/mcp-client-manager";

const COMPONENT_SOURCE = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "packages",
  "mcp-server",
  "src",
  "components",
  "mcp-client-manager.tsx",
);

function renderDashboard() {
  return render(
    React.createElement(McpClientsDashboard, {
      authBasePath: "/api/auth",
      clients: [],
      detailBasePath: "/configuration/mcp/clients",
      defaultScope: "openid",
      connectedProviders: [],
      llmAccessStatus: {},
      llmAccessPath: "/configuration/mcp/llm-access",
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("mcp-client-manager create form (cinatra#5068)", () => {
  it("the Create OAuth client form has no control named Pre-fill for Claude", () => {
    const view = renderDashboard();
    const names = view
      .getAllByRole("button")
      .map((button) => (button.textContent ?? "").trim());
    expect(names.filter((name) => /pre-fill/i.test(name))).toEqual([]);
    expect(view.queryByText(/pre-fill for claude/i)).toBeNull();
    // The form itself is still drawn.
    expect(view.getByRole("button", { name: "Create OAuth client" })).toBeTruthy();
  });

  it("the component source names no product callback address", () => {
    const source = readFileSync(COMPONENT_SOURCE, "utf8");
    // Compare the matched text (not the file) so a failure prints one line.
    const found = (re: RegExp) => source.match(re)?.[0] ?? null;
    expect(found(/https?:\/\/[^\s"'`]*claude\.ai[^\s"'`]*/i)).toBeNull();
    expect(found(/[\w/.-]*auth_callback/i)).toBeNull();
    expect(found(/prefillFor\w*/i)).toBeNull();
  });

  // red-first-pin: the form sends the client name and redirect address as typed
  it("the form sends the client name and redirect address as typed", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        client_id: "cid-1",
        client_name: "My typed app",
        redirect_uris: ["https://app.example.test/oauth/callback"],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const view = renderDashboard();
    fireEvent.change(view.getByPlaceholderText("My MCP app"), {
      target: { value: "My typed app" },
    });
    const redirectBox = view.container.querySelector("textarea");
    expect(redirectBox).not.toBeNull();
    fireEvent.change(redirectBox as HTMLTextAreaElement, {
      target: { value: "https://app.example.test/oauth/callback" },
    });
    fireEvent.click(view.getByRole("button", { name: "Create OAuth client" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const call = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(call[0]).toBe("/api/auth/oauth2/create-client");
    const body = JSON.parse(call[1].body) as {
      client_name?: string;
      redirect_uris?: string[];
    };
    expect(body.client_name).toBe("My typed app");
    expect(body.redirect_uris).toEqual(["https://app.example.test/oauth/callback"]);
  });
});
