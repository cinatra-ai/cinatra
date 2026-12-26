// THE APPEARANCE SCREEN'S DATA (cinatra#4730): the override diff as a table.
//
// One row per token the diff names: the token, the pack's value per mode, the
// override per scope, the worst measured contrast the token takes part in, and
// a state. Pure data mapping, so the screen component stays thin and the
// mapping is tested without a browser.

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import {
  OVERRIDE_SCOPES,
  overriddenTokens,
  type OperatorThemeSet,
  type OverrideScope,
} from "./operator-theme";
import { packValues, resolveTokenValue, tokenKind, type TokenKind } from "./theme-pack-values";
import type { Measurement, MeasurementLevel, Refusal } from "./validate-overrides";

/** `warning`: a reading under what the shadcn default reaches. It is stored; it never refuses. */
export type RowState = "ok" | "warning" | "refused" | "unchecked";

export type MeasuredCell = {
  mode: Mode;
  against: string;
  rule: Measurement["rule"];
  measured: number;
  /** The floor a refusal is decided on; for a role that never refuses, the warning floor of the mode. */
  floor: number;
  /** The warning floor of the mode: what the shadcn default reaches. */
  warningFloor: number;
  level: MeasurementLevel;
  /** False only under an error floor. */
  ok: boolean;
};

export type AppearanceRow = {
  token: string;
  kind: TokenKind;
  /** The pack's declared value, resolved through its aliases, per mode. */
  pack: Record<Mode, string | null>;
  /** The operator's value per scope; undefined where the scope has none. */
  override: Partial<Record<OverrideScope, string>>;
  /** The worst reading the token takes part in, per mode, if any pair names it. */
  measured: Partial<Record<Mode, MeasuredCell>>;
  /** Refusals the last write produced for this token. */
  refusals: Refusal[];
  state: RowState;
};

/** `6.3:1`, `21.4`, or an em-dash-free fallback for a token no pair measures. */
export function formatMeasured(cell: MeasuredCell | undefined): string {
  if (!cell) return "no check";
  const apart = cell.rule === "status-separation";
  const reading = apart ? `${cell.measured.toFixed(1)} apart` : `${cell.measured.toFixed(2)}:1 on ${cell.against}`;
  if (cell.level === "warning") {
    return `${reading} (the shadcn default reaches ${cell.warningFloor}${apart ? "" : ":1"})`;
  }
  return `${reading} (floor ${cell.floor}${apart ? "" : ":1"})`;
}

const LEVEL_ORDER: readonly MeasurementLevel[] = ["pass", "warning", "error"];

function worst(cells: MeasuredCell[]): MeasuredCell | undefined {
  return cells.reduce<MeasuredCell | undefined>((acc, cell) => {
    if (!acc) return cell;
    // The worse level wins; within one level the lowest margin wins.
    if (cell.level !== acc.level) return LEVEL_ORDER.indexOf(cell.level) > LEVEL_ORDER.indexOf(acc.level) ? cell : acc;
    const margin = (c: MeasuredCell) => c.measured / (c.level === "warning" ? c.warningFloor : c.floor);
    return margin(cell) < margin(acc) ? cell : acc;
  }, undefined);
}

/**
 * The rows of the diff table. `refusals` are the refusals of the LAST write
 * attempt (the stored diff never holds a refused value); a refused token that
 * is not stored still gets a row, so the person sees it at the field.
 */
export function appearanceRows(
  set: OperatorThemeSet,
  measurements: readonly Measurement[],
  refusals: readonly Refusal[] = [],
  attempted?: OperatorThemeSet,
): AppearanceRow[] {
  const source = attempted ?? set;
  const tokens = new Set<string>(overriddenTokens(source));
  for (const refusal of refusals) {
    if (refusal.token.startsWith("--")) tokens.add(refusal.token);
  }
  const packByMode: Record<Mode, Readonly<Record<string, string>>> = {
    light: packValues(set.pack, "light"),
    dark: packValues(set.pack, "dark"),
  };

  return [...tokens].sort().map((token) => {
    const override: Partial<Record<OverrideScope, string>> = {};
    for (const scope of OVERRIDE_SCOPES) {
      const value = source.overrides[scope][token];
      if (value !== undefined) override[scope] = value;
    }
    const measured: Partial<Record<Mode, MeasuredCell>> = {};
    for (const mode of ["light", "dark"] as const) {
      const cells = measurements
        .filter((m) => m.mode === mode && (m.token === token || m.against === token))
        .map<MeasuredCell>((m) => ({
          mode,
          against: m.token === token ? m.against : m.token,
          rule: m.rule,
          measured: m.measured,
          floor: m.floor,
          warningFloor: m.warningFloor,
          level: m.level,
          ok: m.ok,
        }));
      const cell = worst(cells);
      if (cell) measured[mode] = cell;
    }
    const own = refusals.filter((r) => r.token === token || r.against === token);
    const warned = Object.values(measured).some((cell) => cell?.level === "warning");
    const state: RowState =
      own.length > 0 ? "refused" : warned ? "warning" : Object.keys(measured).length > 0 ? "ok" : "unchecked";
    return {
      token,
      kind: tokenKind(token),
      pack: {
        light: resolveTokenValue(packByMode.light, token),
        dark: resolveTokenValue(packByMode.dark, token),
      },
      override,
      measured,
      refusals: own,
      state,
    };
  });
}

/** The count line of the drawing: "3 stored · 1 refused". */
export function appearanceSummary(rows: readonly AppearanceRow[], stored: OperatorThemeSet): string {
  const storedCount = overriddenTokens(stored).length;
  const refused = rows.filter((row) => row.state === "refused").length;
  const parts = [`${storedCount} stored`];
  if (refused > 0) parts.push(`${refused} refused`);
  return parts.join(", ");
}
