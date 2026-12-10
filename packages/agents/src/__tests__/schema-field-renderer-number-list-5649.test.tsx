// @vitest-environment jsdom
/**
 * cinatra#5649 - the default list field of a schema whose items are numbers.
 *
 * The box still takes one value per line. What the field hands to the run is
 * now numbers when the schema's `items.type` is `integer` or `number`, and a
 * line that is no number, or lies outside the declared range, is told under the
 * box in the number field's own line, with the Continue unavailable. A list of
 * strings and a single number field behave as they did.
 *
 * The schemas are made up; the field is chosen by its schema type only.
 *
 *   pnpm --filter @cinatra-ai/agents exec vitest run \
 *     src/__tests__/schema-field-renderer-number-list-5649.test.tsx
 */
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

vi.mock("lucide-react", () => ({
  ArrowRight: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "arrow-right", className }),
  ChevronDown: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "chevron-down", className }),
  ChevronUp: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "chevron-up", className }),
  Check: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "check", className }),
  X: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "x", className }),
  Loader2: ({ className }: { className?: string }) =>
    React.createElement("span", { "data-icon": "loader2", className }),
}));

import { SchemaFieldRenderer } from "../schema-field-renderer";

const BASE_CONTEXT = { connectedApps: [] as string[] };

const DAY_LIST = {
  type: "array",
  title: "Reminder days",
  items: { type: "integer", minimum: 1, maximum: 30 },
};

function drawList(
  schema: Record<string, unknown>,
  extra: Partial<React.ComponentProps<typeof SchemaFieldRenderer>> = {},
) {
  const onChange = vi.fn();
  render(
    <SchemaFieldRenderer
      fieldName="reminderDays"
      schema={schema}
      value={undefined}
      required={true}
      onChange={onChange}
      context={BASE_CONTEXT}
      {...extra}
    />,
  );
  const box = screen.getByLabelText(/Reminder days/i) as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.change(box, { target: { value: text } });
  const continueButton = () => screen.getByRole("button", { name: /Continue/i }) as HTMLButtonElement;
  return { onChange, box, type, continueButton };
}

describe("a list of numbers in the default field (cinatra#5649)", () => {
  afterEach(() => {
    cleanup();
  });

  it("hands integers on Continue, not the text of the lines", async () => {
    const { onChange, type, continueButton } = drawList(DAY_LIST);
    type("4\n11\n25");
    fireEvent.click(continueButton());
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const sent = onChange.mock.calls[0]![0] as unknown[];
    expect(sent).toEqual([4, 11, 25]);
    expect(sent.every((v) => typeof v === "number")).toBe(true);
  });

  it("hands numbers from the flush a grouped form or a gate asks for", async () => {
    const flushes: Array<() => Promise<void>> = [];
    const { onChange, type } = drawList(DAY_LIST, {
      hideSubmit: true,
      registerFlush: (fn) => {
        flushes.push(fn);
      },
    });
    type("4\n11\n25");
    await flushes[flushes.length - 1]!();
    expect(onChange).toHaveBeenLastCalledWith([4, 11, 25]);
  });

  it("hands the typed lines from the flush when a line is no number, so nothing typed is dropped", async () => {
    const flushes: Array<() => Promise<void>> = [];
    const { onChange, type } = drawList(DAY_LIST, {
      hideSubmit: true,
      registerFlush: (fn) => {
        flushes.push(fn);
      },
    });
    type("4\nx");
    await flushes[flushes.length - 1]!();
    expect(onChange).toHaveBeenLastCalledWith(["4", "x"]);
  });

  it("tells a line that is no number under the box and keeps Continue unavailable", () => {
    const { box, type, continueButton, onChange } = drawList(DAY_LIST);
    type("1\n3\nx");
    expect(screen.getByText('"x" is not a whole number. Enter one number on each line.')).not.toBeNull();
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(continueButton().disabled).toBe(true);
    fireEvent.click(continueButton());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("tells a value below and a value above the declared range", () => {
    const { type, continueButton } = drawList(DAY_LIST);
    type("0");
    expect(screen.getByText("0 is outside the allowed range 1 to 30.")).not.toBeNull();
    expect(continueButton().disabled).toBe(true);
    type("4\n45");
    expect(screen.getByText("45 is outside the allowed range 1 to 30.")).not.toBeNull();
    expect(continueButton().disabled).toBe(true);
  });

  it("clears the message and releases Continue once the box is right", () => {
    const { box, type, continueButton } = drawList(DAY_LIST);
    type("45");
    expect(continueButton().disabled).toBe(true);
    type("4\n11");
    expect(screen.queryByText(/outside the allowed range/)).toBeNull();
    expect(box.getAttribute("aria-invalid")).toBeNull();
    expect(continueButton().disabled).toBe(false);
  });

  it("says nothing about a blank box and keeps a required blank list unavailable, as before", () => {
    const { type, continueButton } = drawList(DAY_LIST);
    expect(continueButton().disabled).toBe(true);
    type("\n  \n");
    expect(continueButton().disabled).toBe(true);
    expect(document.body.textContent ?? "").not.toMatch(/is not a whole number|outside the allowed range/);
  });

  it("tells a list shorter than minItems and a repeat in a uniqueItems list", () => {
    const { type, continueButton } = drawList({
      type: "array",
      title: "Reminder days",
      items: { type: "integer" },
      minItems: 2,
      uniqueItems: true,
    });
    type("5");
    expect(screen.getByText("Enter at least 2 values.")).not.toBeNull();
    expect(continueButton().disabled).toBe(true);
    type("5\n5");
    expect(screen.getByText("5 is listed more than once.")).not.toBeNull();
  });

  it("shows the numbers of a value that is already there, one per line", () => {
    const { box } = drawList(DAY_LIST, { value: [4, 11, 25] });
    expect(box.value).toBe("4\n11\n25");
  });
});

describe("what stays as it was (cinatra#5649)", () => {
  afterEach(() => {
    cleanup();
  });

  it("a list of strings is handed over as the trimmed lines, whatever they say", async () => {
    const { onChange, type, continueButton } = drawList({
      type: "array",
      title: "Reminder days",
      items: { type: "string" },
    });
    type(" a \n\nx, y\n12\n");
    expect(document.body.textContent ?? "").not.toMatch(/is not a whole number|is not a number/);
    fireEvent.click(continueButton());
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0]).toEqual(["a", "x, y", "12"]);
  });

  it("a list of declared choices is handed over as the trimmed lines", async () => {
    const { onChange, type, continueButton } = drawList({
      type: "array",
      title: "Reminder days",
      items: { type: "string", enum: ["a", "b"] },
    });
    type("a\nb");
    fireEvent.click(continueButton());
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0]).toEqual(["a", "b"]);
  });

  it("a single integer field still hands one number on Continue", async () => {
    const onChange = vi.fn();
    render(
      <SchemaFieldRenderer
        fieldName="reminderDays"
        schema={{ type: "integer", title: "Reminder days" }}
        value={undefined}
        required={true}
        onChange={onChange}
        context={BASE_CONTEXT}
      />,
    );
    fireEvent.change(screen.getByLabelText(/Reminder days/i), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0]).toBe(7);
  });
});
