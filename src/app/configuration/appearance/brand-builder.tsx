"use client";

// THE THEME BUILDER (cinatra#4731): "Build from brand colours".
//
// A few brand inputs go to the preview road (POST /api/admin/appearance/preview)
// on every change; the server derives the diff over the pack with
// src/lib/theme/derive-palette.ts and measures it with the same validator the
// save road runs. This component holds no rule of its own: it shows what the
// server answered (the derived set in a preview strip for light and dark, every
// pair with its reading and its floor, what moved and why at the field) and
// hands the derived diff to the operator layer's draft on "Apply as draft".
// Saving stays with the appearance screen's existing PUT.
//
// Plain primitives on purpose: the drawing's final look is Phase 0 work in the
// design source and lands with the neutral pack (#4728).

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  checksSummary,
  describeAdjustment,
  fieldNotes,
  formatFloor,
  formatLevel,
  formatReading,
  pairRows,
  previewVariables,
  type FieldNotes,
  type PairRow,
  type PreviewResponse,
} from "@/lib/theme/builder-view-model";
import { DARK_ACCENT_LIGHTNESS, RADIUS_STEPS, RADIUS_STEP_LABELS, type BrandField } from "@/lib/theme/derive-palette";
import type { OperatorThemeSet } from "@/lib/theme/operator-theme";

export const PREVIEW_ROUTE = "/api/admin/appearance/preview";
const PREVIEW_DEBOUNCE_MS = 250;
const HEX_RE = /^#[0-9a-f]{6}$/i;

type Props = {
  /** The derived diff goes into the operator layer's draft; nothing is saved here. */
  onApply: (set: OperatorThemeSet) => void;
  /** The pack the draft runs: the diff is derived over it (cinatra#4728). */
  pack: OperatorThemeSet["pack"];
};

export function BrandBuilder({ onApply, pack }: Props) {
  const [accent, setAccent] = useState("");
  const [secondaryAccent, setSecondaryAccent] = useState("");
  const [neutralTint, setNeutralTint] = useState("");
  const [radiusStep, setRadiusStep] = useState("");
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Every change asks the server; the answer is the only source of readings.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (!accent.trim()) {
        setPreview(null);
        setFailure(null);
        return;
      }
      setBusy(true);
      try {
        const response = await fetch(PREVIEW_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            pack,
            brand: {
              accent: accent.trim(),
              secondaryAccent: secondaryAccent.trim() || undefined,
              neutralTint: neutralTint.trim() || undefined,
              radiusStep: radiusStep === "" ? undefined : Number(radiusStep),
            },
          }),
        });
        const json = (await response.json()) as PreviewResponse & { error?: string };
        if (!response.ok) {
          setFailure(json.error ?? "The preview could not be derived.");
          setPreview(null);
        } else {
          setFailure(null);
          setPreview(json);
        }
      } catch (error) {
        if ((error as Error).name !== "AbortError") {
          setFailure("The preview could not be derived.");
          setPreview(null);
        }
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [accent, secondaryAccent, neutralTint, radiusStep, pack]);

  const notes = useMemo(() => fieldNotes(preview), [preview]);
  const rows = useMemo(() => pairRows(preview?.measurements ?? []), [preview]);
  const canApply = Boolean(preview?.ok && preview.set);

  return (
    <Card data-testid="brand-builder">
      <CardHeader>
        <CardTitle>Build from brand colours</CardTitle>
        <CardDescription>
          Enter one brand colour; the builder derives the accent, the focus ring, the sidebar&apos;s selection and the soft
          tints for light and dark on top of the pack. Every pair is measured on the server with the checks a save runs. A
          colour that cannot pass is moved on its own hue to the nearest colour that does, and the field says so. In dark
          the accent is lifted to lightness {DARK_ACCENT_LIGHTNESS} so dark text reads on it.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <FieldGroup className="grid gap-4 md:grid-cols-4">
          <ColourField
            id="brand-accent"
            label="Accent"
            value={accent}
            onChange={setAccent}
            hint="Buttons, links, the focus ring, the running state."
            notes={notes.accent}
            placeholder="#rrggbb"
          />
          <ColourField
            id="brand-secondary"
            label="Second accent (optional)"
            value={secondaryAccent}
            onChange={setSecondaryAccent}
            hint="The sidebar's selection, when it differs from the accent."
            notes={notes.secondaryAccent}
            placeholder="leave empty to follow the accent"
          />
          <ColourField
            id="brand-tint"
            label="Neutral tint (optional)"
            value={neutralTint}
            onChange={setNeutralTint}
            hint="Its hue tints the greys; their lightness stays the pack's."
            notes={notes.neutralTint}
            placeholder="leave empty to keep the pack's greys"
          />
          <Field>
            <FieldLabel htmlFor="brand-radius">Corners</FieldLabel>
            <NativeSelect
              id="brand-radius"
              className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
              value={radiusStep}
              onChange={(event) => setRadiusStep(event.target.value)}
            >
              <option value="">Keep the pack&apos;s radii</option>
              {RADIUS_STEPS.map((step) => (
                <option key={step} value={String(step)}>
                  {RADIUS_STEP_LABELS[step]}
                </option>
              ))}
            </NativeSelect>
            <FieldDescription>Five steps from square to round, for both modes.</FieldDescription>
            <Notes field="radiusStep" notes={notes.radiusStep} />
          </Field>
        </FieldGroup>

        {failure ? (
          <p className="text-sm text-destructive" role="alert">
            {failure}
          </p>
        ) : null}

        {preview?.set ? (
          <div className="grid gap-3 md:grid-cols-2" data-testid="preview-strip">
            <PreviewPanel set={preview.set} mode="light" />
            <PreviewPanel set={preview.set} mode="dark" />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Enter an accent to see the main surfaces in light and dark.</p>
        )}

        {rows.length > 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm" data-testid="checks-summary">
              {checksSummary(preview?.measurements ?? [])}
              {busy ? " Measuring…" : ""}
            </p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Check</TableHead>
                  <TableHead>Ink</TableHead>
                  <TableHead>Ground</TableHead>
                  <TableHead>Light</TableHead>
                  <TableHead>Dark</TableHead>
                  <TableHead>Floor</TableHead>
                  <TableHead>State</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <PairRowView key={row.key} row={row} />
                ))}
              </TableBody>
            </Table>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={!canApply} onClick={() => preview?.set && onApply(preview.set)}>
            Apply as draft
          </Button>
          <span className="text-sm text-muted-foreground">
            Writes the derived diff into the overrides table below. Save there stores it through the same checks.
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

function ColourField({
  id,
  label,
  value,
  onChange,
  hint,
  notes,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint: string;
  notes: FieldNotes[BrandField];
  placeholder: string;
}) {
  const swatch = HEX_RE.test(value.trim()) ? value.trim().toLowerCase() : null;
  const invalid = notes.problems.length > 0 || notes.refusals.length > 0;
  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          value={value}
          placeholder={placeholder}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        <Input
          type="color"
          aria-label={`${label}, colour picker`}
          className="w-10 shrink-0 cursor-pointer p-0.5"
          value={swatch ?? "#000000"}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      <FieldDescription>{hint}</FieldDescription>
      <Notes field={id} notes={notes} />
    </Field>
  );
}

/** What the server said about this field: problems and refusals as errors, adjustments as plain notes. */
function Notes({ field, notes }: { field: string; notes: FieldNotes[BrandField] }) {
  const errors = [...notes.problems.map((p) => ({ message: p.message })), ...notes.refusals.map((r) => ({ message: r.message }))];
  return (
    <>
      <FieldError errors={errors} data-testid={`${field}-errors`} />
      {notes.adjustments.length > 0 ? (
        <ul className="list-disc pl-4 text-xs text-muted-foreground" data-testid={`${field}-adjustments`}>
          {notes.adjustments.map((adjustment) => (
            <li key={`${adjustment.token}-${adjustment.mode}`}>{describeAdjustment(adjustment)}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * The main surfaces rendered with the candidate in one mode. The panel sets
 * every token the strip reads, resolved for that mode, so the page's own mode
 * cannot leak in; the utilities inside read those tokens as they do anywhere.
 */
function PreviewPanel({ set, mode }: { set: OperatorThemeSet; mode: Mode }) {
  const variables = previewVariables(set, mode) as CSSProperties;
  return (
    <div
      data-testid={`preview-${mode}`}
      data-preview-mode={mode}
      style={variables}
      className="flex min-h-56 overflow-hidden rounded-panel border border-line bg-background text-foreground"
    >
      <div className="flex w-32 shrink-0 flex-col gap-1 border-r border-sidebar-border bg-sidebar p-3 text-xs text-sidebar-foreground">
        <span className="mb-1 font-medium">{mode === "light" ? "Light" : "Dark"}</span>
        <span className="rounded-chip px-2 py-1">Overview</span>
        <span className="rounded-chip px-2 py-1" style={{ background: "var(--sidebar-primary)", color: "var(--sidebar-primary-foreground)" }}>
          Agents
        </span>
        <span className="rounded-chip bg-sidebar-accent px-2 py-1 text-sidebar-accent-foreground">Connectors</span>
      </div>
      <div className="flex flex-1 flex-col gap-3 p-3">
        <div className="rounded-card border border-line bg-surface p-3">
          <p className="text-sm font-medium">Weekly digest</p>
          <p className="text-xs text-muted-foreground">Three runs finished, one is waiting for your review.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-control bg-primary px-3 py-1.5 font-medium text-primary-foreground">Approve</span>
          <span className="rounded-control border border-line-control px-3 py-1.5 font-medium">Review</span>
          <span className="rounded-control bg-destructive px-3 py-1.5 font-medium text-destructive-foreground">Delete</span>
          <span className="rounded-control px-3 py-1.5 font-medium" style={{ background: "var(--accent-soft)" }}>
            Running
          </span>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded-chip bg-success px-2 py-0.5 text-success-foreground">Done</span>
          <span className="rounded-chip bg-warning px-2 py-0.5 text-warning-foreground">Needs you</span>
          <span className="rounded-chip bg-destructive px-2 py-0.5 text-destructive-foreground">Failed</span>
          <span className="rounded-chip bg-info px-2 py-0.5 text-info-foreground">Info</span>
        </div>
        <div className="rounded-control border border-line-control bg-surface-strong px-2 py-1.5 text-xs text-muted-foreground ring-2 ring-ring ring-offset-2 ring-offset-background">
          Focused field
        </div>
        <p className="text-xs">
          Body text on the page ground. <span className="text-muted-foreground">Muted text beside it.</span>
        </p>
      </div>
    </div>
  );
}

function PairRowView({ row }: { row: PairRow }) {
  const readingClass = (reading: PairRow["light"]) =>
    reading?.level === "error" ? "text-destructive" : reading?.level === "warning" ? "text-mustard-ink" : "";
  const stateClass = row.level === "error" ? "text-destructive" : row.level === "warning" ? "text-mustard-ink" : "text-success";
  return (
    <TableRow
      data-state={row.level === "error" ? "fail" : row.level === "warning" ? "warning" : "ok"}
      data-affected={row.affected || undefined}
      className={row.affected ? "font-medium" : undefined}
    >
      <TableCell className="text-xs">{row.label}</TableCell>
      <TableCell className="font-mono text-xs">{row.token}</TableCell>
      <TableCell className="font-mono text-xs">{row.against}</TableCell>
      <TableCell className={`text-xs ${readingClass(row.light)}`}>{formatReading(row.light, row.rule)}</TableCell>
      <TableCell className={`text-xs ${readingClass(row.dark)}`}>{formatReading(row.dark, row.rule)}</TableCell>
      <TableCell className="text-xs">{formatFloor(row)}</TableCell>
      <TableCell className={`text-xs ${stateClass}`}>{formatLevel(row.level)}</TableCell>
    </TableRow>
  );
}
