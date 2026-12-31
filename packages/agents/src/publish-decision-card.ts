import type { LifecycleTargetHeader } from "@cinatra-ai/agent-ui-protocol/renderable-views";

// ---------------------------------------------------------------------------
// The publish card's STATE SHAPE (cinatra#4150 part 7a-1a): the card and its three settled readings, and the pending,
// loading, restricted and no longer open readings.
//
// What the authorized read (publish-decision-card-core.ts) answers for one reader. The parse a transport answer goes
// through is publish-decision-card-transport.ts. This module imports types only, so the compiler and the checks that
// load it alone reach no other package: only a server entry imports the core. Loading and no longer open are the
// card's own readings (a read in flight, a late answer refused), so they are not states of the read; restricted is a
// pending card whose reader may not decide.
// ---------------------------------------------------------------------------

/** One declared row of a publishing step (cinatra#4150 W4): a text row (the label over one surfaced value, the shape a
 * row without `kind` has always had), a list row (a table of up to four columns over a surfaced list of records), or an
 * artifacts row (C1b: the surfaced artifact revisions, drawn through the review-target island). The compiler writes
 * these; the card reads them. This module owns the shape so the card, the store and the compiler agree.
 * Every member is readonly (the compiler freezes its output), and a text member carries NO kind, so a value with any other
 * kind is no member of the union. */
export type PublishRowColumn = { readonly label: string; readonly field: string };
export type PublishTextRowDeclaration = { readonly label: string; readonly input: string; readonly kind?: never };
export type PublishListRowDeclaration = {
  readonly kind: "list";
  readonly label: string;
  readonly input: string;
  readonly columns: readonly PublishRowColumn[];
};
/** An artifacts row: the input holds a list of `{artifactId, representationRevisionId}` (the shape a review gate pins). */
export type PublishArtifactsRowDeclaration = { readonly kind: "artifacts"; readonly label: string; readonly input: string };
export type PublishRowDeclaration = PublishTextRowDeclaration | PublishListRowDeclaration | PublishArtifactsRowDeclaration;
/** The rows of every declared node, by node id: what the compiler writes and the store reads back. */
export type PublishRowsMap = Readonly<Record<string, readonly PublishRowDeclaration[]>>;

/** The most rows a step may declare, the most columns a list row may declare, and the most records a list row draws. */
export const PUBLISH_ROWS_MAX = 4;
export const PUBLISH_ROW_COLUMNS_MAX = 4;
export const PUBLISH_LIST_ROW_ITEMS_MAX = 50;
export const PUBLISH_ROW_LABEL_MAX = 60;
export const PUBLISH_ROW_FIELD_MAX = 64;
/** The longest input name a row may show: the publish decision store freezes no declaration past it, so the compiler
 *  refuses it too and a compiled row is always one the store keeps. */
export const PUBLISH_ROW_INPUT_MAX = 256;
/** The input name a row may show: 1 to PUBLISH_ROW_INPUT_MAX characters. One predicate for the compiler and the
 *  decision store, so a row the compiler accepts is always one the store freezes. */
export const isPublishRowInput = (input: unknown): input is string =>
  typeof input === "string" && input.length > 0 && input.length <= PUBLISH_ROW_INPUT_MAX;

/** The longest input an artifacts row may name: its island ref carries the name as one field, and the ref codec
 *  (src/lib/lifecycle/lifecycle-card-ref.ts, which holds the same bound) seals no field past 128 bytes. */
export const PUBLISH_DECISION_ISLAND_REF_FIELD_MAX = 128;

/** Can an artifacts row over this input ever be addressed (cinatra#4738)? True when the name is 1 to 128 characters
 *  and its sealed (JSON string) form takes at most 128 bytes, so a name of 128 non-ASCII characters is refused. */
export function publishDecisionIslandRefInputFits(input: unknown): boolean {
  if (typeof input !== "string" || input.length === 0 || input.length > PUBLISH_DECISION_ISLAND_REF_FIELD_MAX) return false;
  return new TextEncoder().encode(JSON.stringify(input)).length - 2 <= PUBLISH_DECISION_ISLAND_REF_FIELD_MAX;
}

const ONE_LINE = /[\p{Cc}\u2028\u2029]/u;
/** A row or column label: one line of 1 to 60 characters with no leading or trailing space. */
export const isPublishRowLabel = (label: unknown): label is string =>
  typeof label === "string" && label.trim() !== "" && label === label.trim() && label.length <= PUBLISH_ROW_LABEL_MAX &&
  !ONE_LINE.test(label);
/** A column field: one line of 1 to 64 characters with no leading or trailing space. */
export const isPublishRowField = (field: unknown): field is string =>
  typeof field === "string" && field.length >= 1 && field.length <= PUBLISH_ROW_FIELD_MAX && field === field.trim() &&
  !ONE_LINE.test(field);

/** One read-only row: the pack's own label over the value the stop surfaced. */
export type PublishDecisionCardTextRow = { label: string; value: string; kind?: never };
/** A list row: the column labels, the first records' cells (scalar cells only, one string per column), and how many
 * records the stop surfaced in all, so the card can say how many it does not draw. */
export type PublishDecisionCardListRow = { kind: "list"; label: string; columns: string[]; items: string[][]; total: number };
/** An artifacts row (C1b): the island ref that addresses this row (null when the surfaced value is not a target list or
 * the ref cannot be minted: the card then says the items could not be shown), and the server-minted island address for a
 * host that proves itself with its own credential (null on a cookie host). Neither carries a target id: the island
 * reads the targets from the decision itself. */
export type PublishDecisionCardArtifactsRow = {
  kind: "artifacts";
  label: string;
  ref: string | null;
  islandSrc: string | null;
  /** The items this reader may read, named above their previews as the review card names its target. */
  headers: LifecycleTargetHeader[] | null;
};
export type PublishDecisionCardRow = PublishDecisionCardTextRow | PublishDecisionCardListRow | PublishDecisionCardArtifactsRow;

export const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** The row's kind from its OWN property only (an inherited `kind` is not read): "text" for a row with no own kind, "list",
 * "artifacts", or null for any other value, which no reader draws. */
export function publishRowKind(row: object): "text" | "list" | "artifacts" | null {
  if (!own(row, "kind")) return "text";
  const kind = (row as { kind?: unknown }).kind;
  return kind === "list" || kind === "artifacts" ? kind : null;
}

/** Read compiled rows for an own node key. */
export function declaredPublishRowsFor(
  byNode: PublishRowsMap | null | undefined,
  nodeId: string,
): readonly PublishRowDeclaration[] {
  const map = byNode ?? {};
  return own(map, nodeId) ? (map[nodeId] ?? []) : [];
}

/** One stored row in a shape the compiler writes (oas-compiler.ts collectPublishRows): a text row (exactly a string label
 * and a string input, the reading it has always had), an artifacts row (exactly kind, label and input, under the label
 * rule) or a list row (exactly kind, label, input and 1 to 4 columns of a label and a field, no field shown twice). The
 * template column reader and the decision store read rows through this one check. */
export function isPublishRowDeclaration(row: unknown): row is PublishRowDeclaration {
  const isObject = (o: unknown): o is Record<string, unknown> => !!o && typeof o === "object" && !Array.isArray(o);
  const keysAre = (o: object, keys: string) => Object.keys(o).sort().join(",") === keys;
  const isColumns = (columns: unknown) =>
    Array.isArray(columns) && columns.length >= 1 && columns.length <= PUBLISH_ROW_COLUMNS_MAX &&
    columns.every((c: unknown) => isObject(c) && keysAre(c, "field,label") && isPublishRowLabel(c.label) && isPublishRowField(c.field)) &&
    new Set(columns.map((c: { field: string }) => c.field)).size === columns.length;
  if (!isObject(row) || typeof row.input !== "string" || typeof row.label !== "string") return false;
  if (keysAre(row, "input,label")) return true;
  if (keysAre(row, "input,kind,label")) return row.kind === "artifacts" && isPublishRowLabel(row.label);
  return keysAre(row, "columns,input,kind,label") && row.kind === "list" && isPublishRowLabel(row.label) && isColumns(row.columns);
}

/** How a server reader draws an artifacts row from its surfaced value, or null to drop it. */
export type DrawPublishArtifactsRow = (
  row: PublishArtifactsRowDeclaration,
  surfaced: unknown,
) => PublishDecisionCardArtifactsRow | null;

type PublishDecisionCardCommon = {
  runId: string;
  /** The agent's display name. */
  agentName: string;
  rows: PublishDecisionCardRow[];
};

export type PublishDecisionCardState =
  | { state: "none" }
  /** `decisionId`: the decision row this card shows. An answer names it, so it lands only on that row while it is still the
   *  run's open decision of its current attempt, never on a newer gate the card has not drawn. `resumeOnly`: the decision
   *  was already allowed, but its run did not go on and still waits at this gate; only Allow is offered, and it resumes
   *  the run without a second decision. */
  | (PublishDecisionCardCommon & { state: "pending"; decisionId: string; mayDecide: boolean; resumeOnly?: true })
  | (PublishDecisionCardCommon & { state: "approved"; deciderName: string | null; runEnded?: true })
  | (PublishDecisionCardCommon & { state: "declined"; deciderName: string | null; reason: string | null })
  | (PublishDecisionCardCommon & { state: "expired" });

/** The longest note a decline records: the decision store's own cap, which the card's note field and the widget's decide
 *  route also apply. */
export const PUBLISH_DECISION_MAX_NOTE_LENGTH = 2000;

/** The card's two answers (cinatra#4758): Allow and Do not allow. */
export type PublishDecisionCardAnswer = "approve" | "decline";

/** The answer landed, the request closed, the card must read again, or the send failed. */
export type PublishDecisionDecideOutcome = "decided" | "not_open" | "reread" | "failed";

/** Parse a transport's decide answer, or "failed" for anything else. */
export function parsePublishDecisionDecideOutcome(data: unknown): PublishDecisionDecideOutcome {
  const outcome = (data as { outcome?: unknown } | null)?.outcome;
  return outcome === "decided" || outcome === "not_open" || outcome === "reread" ? outcome : "failed";
}

/** Every refusal and every run with nothing to decide: the card draws no DOM at all. */
export const PUBLISH_DECISION_CARD_NONE: PublishDecisionCardState = Object.freeze({ state: "none" });

/** The text the card draws for one surfaced value (a text row's value, a list row's cell): a string as it is, a boolean or
 *  finite number as its string, null for every other value, which the card does not draw. A host that passes a drawn
 *  value on (cinatra#4860) reads it through this same function. */
export const drawnPublishText = (raw: unknown): string | null =>
  typeof raw === "string" ? raw : typeof raw === "boolean" || (typeof raw === "number" && Number.isFinite(raw)) ? String(raw) : null;
const scalarText = drawnPublishText;
/** A list row's entry the card draws: a record (an object that is not a list). */
export const isDrawnPublishRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isRecord = isDrawnPublishRecord;
/**
 * The declared rows over the surfaced values, in the declared order. A text row whose value is missing, empty or not a
 * plain value (an object, a list) is dropped: a row shows what a reader can judge, never a structure or an identifier.
 * A list row reads a surfaced list of records: each record gives one cell per column, the column's own field when it is
 * a plain value and an empty cell otherwise; an entry that is not a record is not drawn and not counted. A list with no
 * record is dropped. At most PUBLISH_LIST_ROW_ITEMS_MAX records are drawn; `total` counts them all. An artifacts row is
 * drawn only by the caller's `drawArtifacts` (the server reader, which mints the row's island ref); without one it is
 * dropped, never drawn as text.
 */
export function publishDecisionCardRows(
  declared: ReadonlyArray<PublishRowDeclaration>,
  surfaced: Record<string, unknown>,
  drawArtifacts?: DrawPublishArtifactsRow,
): PublishDecisionCardRow[] {
  const rows: PublishDecisionCardRow[] = [];
  for (const row of declared) {
    const kind = publishRowKind(row);
    // A kind this build cannot draw is never drawn as text (the stored reader refuses it first).
    if (kind === null) continue;
    const { label, input } = row;
    if (!own(surfaced, input)) continue;
    const raw = surfaced[input];
    if (kind === "artifacts") {
      const drawn = drawArtifacts ? drawArtifacts(row as PublishArtifactsRowDeclaration, raw) : null;
      if (drawn) rows.push(drawn);
      continue;
    }
    if (kind === "list") {
      const list = row as PublishListRowDeclaration;
      if (!Array.isArray(raw)) continue;
      const records = raw.filter(isRecord);
      if (records.length === 0) continue;
      const items = records
        .slice(0, PUBLISH_LIST_ROW_ITEMS_MAX)
        .map((record) => list.columns.map(({ field }) => (own(record, field) ? (scalarText(record[field]) ?? "") : "")));
      rows.push({ kind: "list", label, columns: list.columns.map((c) => c.label), items, total: records.length });
      continue;
    }
    const value = scalarText(raw);
    if (value !== null && value.trim().length > 0) rows.push({ label, value });
  }
  return rows;
}

/** cinatra#7468: the revision each moved item stands at, by the recorded revision id. An item not named stands at its
 *  recorded revision. */
export type PublishItemVersions = Readonly<Record<string, string>>;

/** The revision a recorded item stands at, and so the one its call sends: the corrected one the card names for it, else
 *  the recorded one. The call check, the list of used items and the card's own check all ask this function. */
export const publishRevisionAt = (recorded: string, versions: PublishItemVersions | null | undefined): string =>
  versions && own(versions, recorded) ? versions[recorded]! : recorded;

/** The targets as they stand: each item at its moved revision, or at its recorded one. */
export function publishTargetsAt<T extends { artifactId: string; representationRevisionId: string }>(
  targets: readonly T[],
  versions: PublishItemVersions,
): T[] {
  return targets.map((t) => own(versions, t.representationRevisionId)
    ? { ...t, representationRevisionId: publishRevisionAt(t.representationRevisionId, versions) } : t);
}
