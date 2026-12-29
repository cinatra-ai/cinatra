// @vitest-environment jsdom
//
// cinatra#4519. The "Setup required" dialog of the managed-API card named one
// connector and linked to its address. The caller now passes what must be set up
// first and where; the card holds no connector's name or address.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@nangohq/frontend", () => ({ default: class {} }));

// Held in a variable so that the file also loads where the module is not there,
// and each test then fails on the assertion that names it.
const MODULE = "../managed-api-card";

function moduleFile(): string {
  const file = resolve(__dirname, `${MODULE}.tsx`);
  expect(existsSync(file), "the managed card has its own file").toBe(true);
  return file;
}

afterEach(cleanup);

async function openDialog(prerequisite?: { title: string; href: string; linkLabel: string }) {
  moduleFile();
  const { ManagedApiCard } = (await import(/* @vite-ignore */ MODULE)) as typeof import("../managed-api-card");
  render(
    <ManagedApiCard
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

describe("ManagedApiCard: the setup-required dialog", () => {
  it("shows the title and the link the caller passes", async () => {
    await openDialog({ title: "Set up the shared client", href: "/connectors/acme/shared/setup", linkLabel: "Open setup" });
    expect(screen.getByText("Set up the shared client")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open setup" }).getAttribute("href")).toBe("/connectors/acme/shared/setup");
  });

  it("shows no link when the caller passes none", async () => {
    await openDialog();
    expect(screen.getByText("Finish the setup first")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("holds no configuration address", () => {
    const source = readFileSync(moduleFile(), "utf8");
    expect(source.includes("/configuration/"), "the card holds a configuration address").toBe(false);
  });
});
