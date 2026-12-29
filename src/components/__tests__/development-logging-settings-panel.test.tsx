// @vitest-environment jsdom
// The boxes of the logging form while the page stays open. A save that fails for one log leaves the person on the
// page, and the server sends the stored settings again.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DevelopmentLoggingSettingsPanel, type DevelopmentLoggingRow } from "@/components/development-logging-settings-panel";

// The browser has it, the test page does not; the box measures itself with it.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const row = (id: string, enabled: boolean): DevelopmentLoggingRow => ({ id, label: id, description: "", enabled, directory: `/logs/${id}` });
const panel = (providers: DevelopmentLoggingRow[]) => <DevelopmentLoggingSettingsPanel providers={providers} action={vi.fn()} clearAction={vi.fn()} />;
const ticked = () => screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-checked") === "true");

afterEach(cleanup);

describe("the logging boxes while the page stays open", () => {
  it("show the stored settings after a save that failed for one log", () => {
    const { container, rerender } = render(panel([row("first", false), row("second", false)]));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    expect(ticked()).toEqual([true, true]);

    // Only the first was saved. React resets the form after its action, then the new settings arrive.
    container.querySelector("form")!.reset();
    rerender(panel([row("first", true), row("second", false)]));

    expect(ticked()).toEqual([true, false]);
  });
});
