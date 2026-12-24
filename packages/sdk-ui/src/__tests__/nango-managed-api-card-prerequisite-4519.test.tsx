// @vitest-environment jsdom
//
// cinatra#4519. The "Setup required" dialog of the managed-API card named one
// connector and linked to its address. The caller now passes what must be set up
// first and where; the card holds no connector's name or address.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@nangohq/frontend", () => ({ default: class {} }));

import { NangoManagedApiCard } from "../nango-managed-api-card";

afterEach(cleanup);

function openDialog(prerequisite?: { title: string; href: string; linkLabel: string }) {
  render(
    <NangoManagedApiCard
      connectorKey="some-connector"
      title="Some API"
      usesConnectUI
      connectionServiceReady
      prerequisiteErrorMessage="Save the shared client first."
      prerequisite={prerequisite}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(screen.getByText("Save the shared client first.")).toBeTruthy();
}

describe("NangoManagedApiCard: the setup-required dialog", () => {
  // red-first-expect: Unable to find an element with the text: Set up the shared client
  it("shows the title and the link the caller passes", () => {
    openDialog({ title: "Set up the shared client", href: "/connectors/acme/shared/setup", linkLabel: "Open setup" });
    expect(screen.getByText("Set up the shared client")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open setup" }).getAttribute("href")).toBe("/connectors/acme/shared/setup");
  });

  // red-first-expect: Finish the setup first
  it("shows no link when the caller passes none", () => {
    openDialog();
    expect(screen.getByText("Finish the setup first")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  // red-first-expect: the card holds a configuration address
  it("holds no configuration address", () => {
    const source = readFileSync(resolve(__dirname, "../nango-managed-api-card.tsx"), "utf8");
    expect(source.includes("/configuration/"), "the card holds a configuration address").toBe(false);
  });
});
