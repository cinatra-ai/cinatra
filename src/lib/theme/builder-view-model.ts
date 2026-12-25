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
import type { Measurement, MeasurementLevel, Refusal, Warning } from "./validate-overrides";

/** What the preview route answers: a derived or a checked candidate, never stored. */
export type PreviewResponse = {
  ok: boolean;
  set: OperatorThemeSet | null;
  measurements: Measurement[];
  refusals: Refusal[];
  /** Readings under what the shadcn default reaches, on the pairs a checked candidate touches. Never a refusal. */
  warnings?: Warning[];
  adjustments?: Adjustment[];
  problems?: InputProblem[];
  inputs?: BrandInputs;
};

/** The tokens the preview strip reads; every one is set or unset on the panel, so neither the page's mode nor its pack can leak in. */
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
  "--status-tint-alpha",
  "--status-chip-success",
  "--status-chip-success-ink",
  "--status-chip-destructive",
  "--status-chip-destructive-ink",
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
 * A token that the pack does not set is `initial`: the panel would inherit the
 * page's value without it, and the page can run the other pack.
 */
export function previewVariables(set: OperatorThemeSet, mode: Mode): Record<string, string> {
  const values = { ...packValues(set.pack, mode), ...set.overrides.shared, ...set.overrides[mode] };
  const out: Record<string, string> = {};
  for (const token of PREVIEW_TOKENS) {
    out[token] = resolveTokenValue(values, token) ?? "initial";
  }
  return out;
}

export type PairReading = {
  measured: number;
  /** The floor a refusal is decided on; for a role that never refuses, the warning floor of the mode. */
  floor: number;
  /** The warning floor of the mode: what the shadcn default reaches. */
  warningFloor: number;
  level: MeasurementLevel;
  /** False only under an error floor. */
  ok: boolean;
  affected: boolean;
};

export type PairRow = {
  key: string;
  rule: Measurement["rule"];
  /** The role of the floors file. */
  role: string;
  label: string;
  token: string;
  against: string;
  light?: PairReading;
  dark?: PairReading;
  /** No mode is under an error floor. */
  ok: boolean;
  /** The worst level of the two modes. */
  level: MeasurementLevel;
  /** The candidate touches the pair in at least one mode. */
  affected: boolean;
};

const LEVEL_ORDER: readonly MeasurementLevel[] = ["pass", "warning", "error"];

const ROLE_LABELS: Readonly<Record<string, string>> = {
  text: "text",
  "muted-text": "muted text",
  "faint-text": "faint text",
  "status-ink": "ink on a fill",
  "status-text": "status text",
  "control-boundary": "boundary",
  "focus-ring": "focus ring",
  mark: "mark",
  hairline: "hairline",
  chart: "chart",
  "status-separation": "apart",
};

/** The short name of a role in the pair table; a role the file adds later shows its own name. */
export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

/** `6.30:1` for a contrast, `42.8` for a CIEDE2000 distance; `no reading` when a mode has none. */
export function formatReading(reading: PairReading | undefined, rule: Measurement["rule"]): string {
  if (!reading) return "no reading";
  return rule === "status-separation" ? reading.measured.toFixed(1) : `${reading.measured.toFixed(2)}:1`;
}

/** The floor of the row: one value when both modes share it, else the value of each mode. */
export function formatFloor(row: Pick<PairRow, "rule" | "light" | "dark">): string {
  const one = (floor: number) => (row.rule === "status-separation" ? `${floor}` : `${floor}:1`);
  const light = row.light?.floor;
  const dark = row.dark?.floor;
  if (light === undefined && dark === undefined) return "no floor";
  if (light === undefined || dark === undefined || light === dark) return one((light ?? dark) as number);
  return `${one(light)} light, ${one(dark)} dark`;
}

/** What the row says about its state. A warning never refuses a save. */
export function formatLevel(level: MeasurementLevel): string {
  if (level === "error") return "Under the floor";
  return level === "warning" ? "Under the shadcn default" : "Passes";
}

/** One row per pair, both modes side by side; the roles in the order of the floors file, tokens sorted within. */
export function pairRows(measurements: readonly Measurement[]): PairRow[] {
  const rows = new Map<string, PairRow>();
  const roleOrder: string[] = [];
  for (const m of measurements) {
    if (!roleOrder.includes(m.role)) roleOrder.push(m.role);
    const key = `${m.role}|${m.token}|${m.against}`;
    const row = rows.get(key) ?? {
      key,
      rule: m.rule,
      role: m.role,
      label: roleLabel(m.role),
      token: m.token,
      against: m.against,
      ok: true,
      level: "pass" as MeasurementLevel,
      affected: false,
    };
    row[m.mode] = { measured: m.measured, floor: m.floor, warningFloor: m.warningFloor, level: m.level, ok: m.ok, affected: m.affected };
    row.ok = row.ok && m.ok;
    if (LEVEL_ORDER.indexOf(m.level) > LEVEL_ORDER.indexOf(row.level)) row.level = m.level;
    row.affected = row.affected || m.affected;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => {
    const role = roleOrder.indexOf(a.role) - roleOrder.indexOf(b.role);
    if (role !== 0) return role;
    return a.token.localeCompare(b.token) || a.against.localeCompare(b.against);
  });
}

/** The count line of the drawing: "All 74 checks pass in light and dark." or "3 of 74 checks fail." */
export function checksSummary(measurements: readonly Measurement[]): string {
  const total = measurements.length;
  const failing = measurements.filter((m) => m.level === "error").length;
  const warned = measurements.filter((m) => m.level === "warning").length;
  if (total === 0) return "No check has run yet.";
  const warning = warned === 0 ? "" : ` ${warned} ${warned === 1 ? "is" : "are"} under the shadcn default; that does not stop a save.`;
  if (failing > 0) return `${failing} of ${total} checks fail.${warning}`;
  if (warned > 0) return `No check of ${total} fails.${warning}`;
  return `All ${total} checks pass in light and dark.`;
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
