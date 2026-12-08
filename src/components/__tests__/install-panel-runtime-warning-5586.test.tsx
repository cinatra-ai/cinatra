// @vitest-environment jsdom
//
// cinatra#5586 — an agent installed from the registry that the flow runtime
// could not mount is reported on the Marketplace screen.
//
// The install action answers `{ ok: true, warnings }` instead of redirecting
// when the install succeeded but the runtime has not loaded an agent it
// installed (packages/extensions/src/actions.ts). This file drives the REAL
// install panel with real clicks and measures what the person sees: the
// success toast, one warning toast per warning carrying the runtime's reason,
// and the card back on its idle face. No failure toast is shown.
//
//   pnpm exec vitest run src/components/__tests__/install-panel-runtime-warning-5586.test.tsx

import "./access-picker-jsdom-shims";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const toastError = vi.fn();
const toastSuccess = vi.fn();
const toastWarning = vi.fn();
vi.mock("@/lib/cinatra-toast", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    success: (...args: unknown[]) => toastSuccess(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
  },
}));

import {
  CardFaceSwitcher,
  InstallPanelCloseButton,
  InstallPanelOpenButton,
} from "@cinatra-ai/extensions/screens/card-face-switcher";
import {
  ExtensionInstallScopePanel,
  InstallPanelScopeProvider,
} from "@cinatra-ai/extensions/screens/extension-install-scope-panel";
import type { InstallPanelScopeContextValue } from "@cinatra-ai/extensions/screens/extension-install-scope-panel";
import type { InstallPanelAvailability } from "@cinatra-ai/extensions/screens/install-panel-availability";

const ORG_ID = "org-example";

const TARGETS = [
  {
    value: "workspace",
    label: "Whole Workspace",
    level: "workspace" as const,
    id: ORG_ID,
    disabled: false,
  },
];

const WARNING =
  "The agent is installed, but the flow runtime has not loaded it (the runtime refused to mount example-org/demo-agent: ValueError: unknown component type 'NoSuchNode'), so it may not run until the runtime reloads or restarts.";

function Card({ installAction }: { installAction: InstallPanelScopeContextValue["installAction"] }) {
  const availability = {
    state: "ready",
    defaultValue: "workspace",
  } as InstallPanelAvailability;
  return (
    <CardFaceSwitcher
      idleFace={
        <div data-testid="idle-face">
          <span>Demo Agent</span>
          <InstallPanelOpenButton>Install now</InstallPanelOpenButton>
        </div>
      }
      installFace={
        <div data-testid="extension-install-panel">
          <span>Demo Agent</span>
          <InstallPanelCloseButton />
          <InstallPanelScopeProvider
            value={{
              installTargets: TARGETS,
              ownerEntityNames: {},
              activeOrgId: ORG_ID,
              availability,
              installAction,
            }}
          >
            <ExtensionInstallScopePanel
              packageName="@example-org/demo-agent"
              packageVersion="0.1.0"
              displayName="Demo Agent"
            />
          </InstallPanelScopeProvider>
        </div>
      }
    />
  );
}

afterEach(() => {
  cleanup();
  toastError.mockReset();
  toastSuccess.mockReset();
  toastWarning.mockReset();
});

afterAll(() => {
  vi.doUnmock("@/lib/cinatra-toast");
  vi.resetModules();
});

describe("Marketplace install of an agent the flow runtime could not mount (cinatra#5586)", () => {
  it("shows the success toast, a warning toast with the runtime's reason, and returns the card to idle", async () => {
    const installAction = vi.fn(async () => ({ ok: true as const, warnings: [WARNING] }));
    render(<Card installAction={installAction} />);
    fireEvent.click(screen.getAllByTestId("extension-install-panel-open")[0]);
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));

    await waitFor(() => {
      expect(toastWarning).toHaveBeenCalledTimes(1);
    });
    expect(installAction).toHaveBeenCalledTimes(1);
    expect(toastWarning).toHaveBeenCalledWith(WARNING);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("idle-face")).toHaveLength(1);
    expect(screen.queryByTestId("extension-install-panel")).toBeNull();
  });
});
