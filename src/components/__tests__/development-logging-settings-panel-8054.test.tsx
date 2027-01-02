// @vitest-environment jsdom
// The panel alone: the form says of each box how it was drawn, and after a reset of the form, a box that somebody changed takes the
// setting that the panel is given. What resets the form and what gives the panel new settings is not tested here.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DevelopmentLoggingSettingsPanel, type DevelopmentLoggingRow } from "@/components/development-logging-settings-panel";
import { shownLogsField } from "@/lib/development-logging-field";

// The browser has it, the test page does not; the box measures itself with it.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const row = (id: string, enabled: boolean): DevelopmentLoggingRow => ({ id, label: id, description: "", enabled, directory: `/logs/${id}` });
const panel = (providers: DevelopmentLoggingRow[]) => <DevelopmentLoggingSettingsPanel providers={providers} action={vi.fn()} clearAction={vi.fn()} />;
const ticked = () => screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-checked") === "true");

afterEach(cleanup);

describe("the logging panel (#8054)", () => {
  it("posts for each box whether it was drawn ticked or empty, also after the box was changed", () => {
    const { container } = render(panel([row("a", false), row("b", true), row("c", false)]));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    const posted = new FormData(container.querySelector("form")!);
    expect(posted.getAll(shownLogsField(false))).toEqual(["a", "c"]);
    expect(posted.getAll(shownLogsField(true))).toEqual(["b"]);
  });

  it("shows the settings it is given after a reset of the form, in boxes that were changed before", () => {
    const { container, rerender } = render(panel([row("a", false), row("b", false), row("c", true), row("d", true)]));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    expect(ticked()).toEqual([true, true, false, false]);

    container.querySelector("form")!.reset();
    rerender(panel([row("a", true), row("b", false), row("c", true), row("d", false)]));

    expect(ticked()).toEqual([true, false, true, false]);
  });
});
