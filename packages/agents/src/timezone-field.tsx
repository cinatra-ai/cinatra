"use client";

/**
 * THE TIMEZONE CONTROL, DRAWN IN ONE PLACE (cinatra#3142 §1).
 *
 * The schedule step draws this twice — once in the scheduled block, once in the
 * recurring one — and the run page is not the only surface that will ever ask
 * for a zone. It is a component rather than a closure inside the form for two
 * reasons: neither call site can then restate the drawing differently, and a
 * conformance fixture can mount THIS, so what the browser measures is the same
 * render the product ships rather than a copy of it.
 *
 * What it draws is decided by `resolveTimezoneField` (see `./trigger-timezone`),
 * which hands over a value that is a member of its own option list whenever it
 * is a time zone; one that is not is shown in the closed field and not offered:
 *
 *  - past the drawing's "~8" size rule for the select family, the type-to-filter
 *    Combobox, where "the current value carries an indigo check";
 *  - at or below it — which in practice means a zone list the platform refused
 *    to give us — the plain Select;
 *  - either way a placeholder, so a trigger has something to draw even in a
 *    state neither control is supposed to reach;
 *  - and, when the platform's list could not be read, the degrade is SAID
 *    beside the control instead of being swallowed.
 */

import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { type ComponentProps, type FocusEvent, useState } from "react";

import { BoundedSelectContent } from "@/components/bounded-overlays";
import {
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import {
  TIMEZONE_DEGRADED_NOTE,
  TIMEZONE_PLACEHOLDER,
  type TimezoneFieldResolution,
} from "./trigger-timezone";

export function TimezoneField({
  id,
  field,
  onValueChange,
  className = "w-56",
  disabled = false,
  dataField,
  label,
}: {
  /** The control's id, which its Label points at. */
  id: string;
  /** The one resolution: the value, its options, the degrade, the control. */
  field: TimezoneFieldResolution;
  onValueChange: (value: string) => void;
  className?: string;
  /** The reader may see the zone but not change it. */
  disabled?: boolean;
  /** The `data-field` the control is found by, on the schedule card. */
  dataField?: string;
  /** The control's name, where no Label points at its id. */
  label?: string;
}) {
  // The search text, which follows the zone whenever that changes.
  const [text, setText] = useState(field.value);
  const [textZone, setTextZone] = useState(field.value);
  if (textZone !== field.value) {
    setTextZone(field.value);
    setText(field.value);
  }

  // The text may not differ from the zone that is held once the reader has left
  // the field: a name of the list typed in full is taken, any other text goes back.
  const settleText = () => {
    if (text === field.value) return;
    const typed = text.trim();
    const zone =
      field.options.find((tz) => tz === typed) ??
      field.options.find((tz) => tz.toLowerCase() === typed.toLowerCase());
    setText(zone ?? field.value);
    if (zone !== undefined && zone !== field.value) onValueChange(zone);
  };
  const onBlur = (event: FocusEvent) => {
    // The reader changed to another window: the field keeps the focus, and the search.
    if (event.currentTarget === document.activeElement) return;
    if (!event.relatedTarget?.closest('[data-slot="combobox-content"]')) settleText();
  };

  const onKeyDown: ComponentProps<typeof ComboboxInput>["onKeyDown"] = (event) => {
    if (event.key !== "Enter" && event.keyCode !== 229) return;
    // An Enter that ends the input of a character belongs to the input method. Browsers mark
    // it in one of two ways, and the list knows only the second.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return event.preventBaseUIHandler();
    // Enter would send the form around the field. The list still picks a marked entry after this.
    if (text === field.value) return;
    event.preventDefault();
    settleText();
  };

  return (
    <>
      {field.control === "combobox" ? (
        <Combobox
          items={field.options}
          autoHighlight
          disabled={disabled}
          value={field.value === "" ? null : field.value}
          inputValue={text}
          onInputValueChange={setText}
          onValueChange={(next) => {
            // The field never goes empty: a cleared search keeps the zone.
            if (typeof next === "string" && next !== "") onValueChange(next);
          }}
        >
          <ComboboxInput
            id={id}
            data-field={dataField}
            aria-label={label}
            disabled={disabled}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            placeholder={TIMEZONE_PLACEHOLDER}
            className={className}
          />
          <ComboboxContent>
            <ComboboxEmpty>No time zone matches that search.</ComboboxEmpty>
            <ComboboxList>
              {(tz: string) => (
                <ComboboxItem key={tz} value={tz}>
                  {tz}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      ) : (
        <Select
          disabled={disabled}
          value={field.value}
          onValueChange={(next) => {
            // In a form the select reports an empty value for a zone that is not offered.
            if (next !== "") onValueChange(next);
          }}
        >
          <SelectTrigger id={id} data-field={dataField} aria-label={label} className={className}>
            {/* Its own text, so a value that is not offered is still shown, blanks around it too. */}
            <SelectValue placeholder={TIMEZONE_PLACEHOLDER}>
              <span className="whitespace-pre">{field.value}</span>
            </SelectValue>
          </SelectTrigger>
          <BoundedSelectContent>
            {field.options.map((tz) => (
              <SelectItem key={tz} value={tz}>{tz}</SelectItem>
            ))}
          </BoundedSelectContent>
        </Select>
      )}
      {field.degraded && (
        <p
          role="status"
          data-slot="timezone-degraded"
          className="text-xs text-muted-foreground"
        >
          {TIMEZONE_DEGRADED_NOTE}
        </p>
      )}
    </>
  );
}
