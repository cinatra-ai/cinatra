// THE THEME FILE (cinatra#4731): import and export of the operator layer as JSON.
//
// Export writes the draft in the shape the store writes it: the pack, the
// override diff per scope, the branding slot and the version of the token
// names (`writeOperatorTheme` in operator-theme-store.ts). The file is a diff
// on the pack, not a full pack.
//
// Import reads a file back. This module only parses it and moves an older
// file to the current token names. It holds no rule of the validator: the
// screen sends the candidate to the preview road, which runs the save road's
// validator, and the save road checks it again before it stores anything. So
// an import never skips a floor.
//
// Plain TypeScript with no React and no server import, so the screen and the
// tests share it.

import type { PreviewResponse } from "./builder-view-model";
import {
  OVERRIDE_SCOPES,
  TOKEN_NAMES_VERSION,
  withCurrentTokenNames,
  type OperatorThemeOverrides,
  type OperatorThemeSet,
} from "./operator-theme";

/** The name of the downloaded file. */
export const THEME_FILE_NAME = "appearance-overrides.json";

/** The MIME type of the download and the types the file picker offers. */
export const THEME_FILE_TYPE = "application/json";
export const THEME_FILE_ACCEPT = "application/json,.json";

/** A file larger than this is refused before it is read. The largest real diff is a few kilobytes. */
export const THEME_FILE_MAX_BYTES = 256 * 1024;

/** What the file holds: the stored record's shape. */
export type ThemeFile = OperatorThemeSet & { tokenNames: number };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A clean copy of `set` with the token-names version, keys of each scope sorted, so two exports of one set are equal. */
export function themeFileOf(set: OperatorThemeSet): ThemeFile {
  const overrides = {} as Record<keyof OperatorThemeOverrides, Record<string, string>>;
  for (const scope of OVERRIDE_SCOPES) {
    const values = set.overrides[scope];
    overrides[scope] = Object.fromEntries(Object.keys(values).sort().map((token) => [token, values[token]]));
  }
  const branding: OperatorThemeSet["branding"] = {};
  if (set.branding.name) branding.name = set.branding.name;
  if (set.branding.markUrl) branding.markUrl = set.branding.markUrl;
  if (set.branding.wordmarkUrl) branding.wordmarkUrl = set.branding.wordmarkUrl;
  return { pack: set.pack, overrides, branding, tokenNames: TOKEN_NAMES_VERSION };
}

/** The text of the downloaded file: indented JSON with a final newline. */
export function serializeThemeFile(set: OperatorThemeSet): string {
  return `${JSON.stringify(themeFileOf(set), null, 2)}\n`;
}

export type ParsedThemeFile = { ok: true; candidate: Record<string, unknown> } | { ok: false; message: string };

/**
 * Read the text of a file into a candidate for the validator. A file that
 * names an older token-names version is moved to the current names, as the
 * store moves an older record. A file with no version is read in the current
 * names: a file is written by an export or by hand, never by an older store.
 * The candidate is not checked here; the preview road checks it.
 */
export function parseThemeFile(text: string): ParsedThemeFile {
  if (text.length > THEME_FILE_MAX_BYTES) {
    return { ok: false, message: `The file is larger than ${THEME_FILE_MAX_BYTES / 1024} KB.` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: "The file is not valid JSON." };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "The file must hold one JSON object with pack, overrides and branding." };
  }
  let migrated: unknown = raw;
  if (raw.tokenNames !== undefined) {
    const version = raw.tokenNames;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
      return { ok: false, message: "tokenNames must be a whole number of 1 or more." };
    }
    if (version > TOKEN_NAMES_VERSION) {
      return {
        ok: false,
        message: `The file uses token names version ${version}; this instance knows version ${TOKEN_NAMES_VERSION}. Update the instance first.`,
      };
    }
    migrated = withCurrentTokenNames(raw);
  }
  const candidate: Record<string, unknown> = { ...(migrated as Record<string, unknown>) };
  delete candidate.tokenNames;
  return { ok: true, candidate };
}

export type ImportOutcome = { ok: true; set: OperatorThemeSet } | { ok: false; messages: string[] };

/**
 * What the screen does with the preview road's answer to an imported file:
 * the checked set goes into the draft, or every refusal is shown and the
 * draft stays as it is.
 */
export function importOutcome(response: Pick<PreviewResponse, "ok" | "set" | "refusals">): ImportOutcome {
  if (response.ok && response.set) return { ok: true, set: response.set };
  const messages = response.refusals.map((refusal) => refusal.message);
  return { ok: false, messages: messages.length > 0 ? messages : ["The file did not pass the checks."] };
}
