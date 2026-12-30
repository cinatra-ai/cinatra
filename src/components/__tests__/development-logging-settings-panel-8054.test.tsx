// @vitest-environment jsdom
// The panel alone: a box that somebody changed takes the setting that the panel is given next. What resets the form
// and what gives the panel new settings is not tested here.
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

describe("the logging panel (#8054)", () => {
  it("shows the settings it is given after a reset of the form, also in boxes that were changed before", () => {
    const { container, rerender } = render(panel([row("first", false), row("second", false)]));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    expect(ticked()).toEqual([true, true]);

    container.querySelector("form")!.reset();
    rerender(panel([row("first", true), row("second", false)]));

    expect(ticked()).toEqual([true, false]);
  });
});
