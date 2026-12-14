// THE THEME BUILDER'S SCREEN DATA (cinatra#4731). Pure mappings, so the screen
// component stays thin and the mapping is tested without a browser:
//
//   - the custom properties a preview panel sets so it renders a candidate set
//     in one mode, whatever mode the page is in;
//   - the measurements of both modes as one row per pair, as the drawing shows
//     them ("6.3:1 light · 7.8:1 dark");
//   - which brand input a token belongs to, so a refusal or an adjustment is
//     shown at its field;
//   - how a derived diff lands in the operator layer's draft.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import {
  ACCENT_TOKENS,
  NEUTRAL_GROUND_TOKENS,
  NEUTRAL_INK_TOKENS,
  RADIUS_TOKENS,
  SIDEBAR_SELECTION_TOKENS,
  STATUS_FAMILIES,
  type Adjustment,
  type BrandField,
  type BrandInputs,
  type DerivedPalette,
  type InputProblem,
} from "./derive-palette";
import type { OperatorThemeSet } from "./operator-theme";
import { packValues, resolveTokenValue } from "./theme-pack-values";
import type { Measurement, Refusal } from "./validate-overrides";

/** What the preview route answers: a derived or a checked candidate, never stored. */
export type PreviewResponse = {
  ok: boolean;
  set: OperatorThemeSet | null;
  measurements: Measurement[];
  refusals: Refusal[];
  adjustments?: Adjustment[];
  problems?: InputProblem[];
  inputs?: BrandInputs;
};

/** The tokens the preview strip reads; every one is set on the panel so the pack's other mode cannot leak in. */
export const PREVIEW_TOKENS: readonly string[] = [
  "--background",
  "--foreground",
  "--card",
  "--popover",
  "--surface",
  "--surface-strong",
  "--surface-muted",
  "--muted",
  "--secondary",
  "--muted-foreground",
  "--border",
  "--line",
  "--line-strong",
  "--line-control",
  "--input",
  "--accent",
  "--accent-soft",
  "--primary",
  "--primary-foreground",
  "--ring",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-border",
  "--success",
  "--success-foreground",
  "--warning",
  "--warning-foreground",
  "--destructive",
  "--destructive-foreground",
  "--info",
  "--info-foreground",
  "--cinatra-red",
  "--radius",
  "--r-card",
  "--r-control",
  "--r-chip",
  "--r-panel",
];

/**
 * The custom properties a panel sets to render `set` in `mode`: the pack's
 * value for the mode with the diff on top, aliases followed to the literal.
 */
export function previewVariables(set: OperatorThemeSet, mode: Mode): Record<string, string> {
  const values = { ...packValues(set.pack, mode), ...set.overrides.shared, ...set.overrides[mode] };
  const out: Record<string, string> = {};
  for (const token of PREVIEW_TOKENS) {
    const value = resolveTokenValue(values, token);
    if (value !== null) out[token] = value;
  }
  return out;
}

export type PairReading = { measured: number; ok: boolean; affected: boolean };

export type PairRow = {
  key: string;
  rule: Measurement["rule"];
  label: string;
  token: string;
  against: string;
  floor: number;
  light?: PairReading;
  dark?: PairReading;
  /** Both modes pass. */
  ok: boolean;
  /** The candidate touches the pair in at least one mode. */
  affected: boolean;
};

const RULE_ORDER: Measurement["rule"][] = ["text-contrast", "non-text-contrast", "focus-ring", "status-separation"];

export function ruleLabel(rule: Measurement["rule"]): string {
  switch (rule) {
    case "text-contrast":
      return "text";
    case "non-text-contrast":
      return "boundary";
    case "focus-ring":
      return "focus ring";
    case "status-separation":
      return "apart";
  }
}

/** `6.30:1` for a contrast, `42.8` for a CIEDE2000 distance; `no reading` when a mode has none. */
export function formatReading(reading: PairReading | undefined, rule: Measurement["rule"]): string {
  if (!reading) return "no reading";
  return rule === "status-separation" ? reading.measured.toFixed(1) : `${reading.measured.toFixed(2)}:1`;
}

export function formatFloor(row: Pick<PairRow, "rule" | "floor">): string {
  return row.rule === "status-separation" ? `${row.floor}` : `${row.floor}:1`;
}

/** One row per pair, both modes side by side; rule groups in the contract's order, tokens sorted within. */
export function pairRows(measurements: readonly Measurement[]): PairRow[] {
  const rows = new Map<string, PairRow>();
  for (const m of measurements) {
    const key = `${m.rule}|${m.token}|${m.against}`;
    const row = rows.get(key) ?? {
      key,
      rule: m.rule,
      label: ruleLabel(m.rule),
      token: m.token,
      against: m.against,
      floor: m.floor,
      ok: true,
      affected: false,
    };
    row[m.mode] = { measured: m.measured, ok: m.ok, affected: m.affected };
    row.ok = row.ok && m.ok;
    row.affected = row.affected || m.affected;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => {
    const rule = RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule);
    if (rule !== 0) return rule;
    return a.token.localeCompare(b.token) || a.against.localeCompare(b.against);
  });
}

/** The count line of the drawing: "All 74 checks pass in light and dark." or "3 of 74 checks fail." */
export function checksSummary(measurements: readonly Measurement[]): string {
  const total = measurements.length;
  const failing = measurements.filter((m) => !m.ok).length;
  if (total === 0) return "No check has run yet.";
  if (failing === 0) return `All ${total} checks pass in light and dark.`;
  return `${failing} of ${total} checks fail.`;
}

/** The brand input a token belongs to; `pack` for a token no input drives. */
export function fieldForToken(token: string, inputs?: Pick<BrandInputs, "secondaryAccent" | "neutralTint">): BrandField | "pack" {
  if (ACCENT_TOKENS.includes(token)) return "accent";
  if (SIDEBAR_SELECTION_TOKENS.includes(token)) return inputs?.secondaryAccent ? "secondaryAccent" : "accent";
  if (NEUTRAL_GROUND_TOKENS.includes(token) || NEUTRAL_INK_TOKENS.includes(token)) return "neutralTint";
  if (RADIUS_TOKENS.includes(token)) return "radiusStep";
  const status = token.replace(/-foreground$/, "");
  if (status in STATUS_FAMILIES) return "accent";
  return "pack";
}

export type FieldNotes = Record<BrandField, { adjustments: Adjustment[]; problems: InputProblem[]; refusals: Refusal[] }>;

/** Everything the screen says at each field: what moved, what is not a colour, what the validator refused. */
export function fieldNotes(
  preview: Pick<PreviewResponse, "adjustments" | "problems" | "refusals" | "inputs"> | null,
): FieldNotes {
  const notes: FieldNotes = {
    accent: { adjustments: [], problems: [], refusals: [] },
    secondaryAccent: { adjustments: [], problems: [], refusals: [] },
    neutralTint: { adjustments: [], problems: [], refusals: [] },
    radiusStep: { adjustments: [], problems: [], refusals: [] },
  };
  if (!preview) return notes;
  for (const adjustment of preview.adjustments ?? []) notes[adjustment.field].adjustments.push(adjustment);
  for (const problem of preview.problems ?? []) notes[problem.field].problems.push(problem);
  for (const refusal of preview.refusals) {
    const field = fieldForToken(refusal.token, preview.inputs);
    if (field === "pack") {
      notes.accent.refusals.push(refusal);
      continue;
    }
    notes[field].refusals.push(refusal);
  }
  return notes;
}

/** Plain words for one adjustment, as the field shows it. */
export function describeAdjustment(adjustment: Adjustment): string {
  return `${adjustment.token} in ${adjustment.mode}: ${adjustment.reason} (${adjustment.from} to ${adjustment.to}).`;
}

/**
 * The derived diff becomes the draft's diff; the branding slot and nothing
 * else is kept. A second apply replaces the first, so no stale accent lingers.
 */
export function applyDerivedToDraft(draft: OperatorThemeSet, derived: Pick<DerivedPalette, "set">): OperatorThemeSet {
  return {
    pack: derived.set.pack,
    overrides: {
      shared: { ...derived.set.overrides.shared },
      light: { ...derived.set.overrides.light },
      dark: { ...derived.set.overrides.dark },
    },
    branding: { ...draft.branding },
  };
}
