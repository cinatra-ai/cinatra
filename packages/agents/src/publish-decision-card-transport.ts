import { readWholeTargetHeaders } from "@cinatra-ai/agent-ui-protocol/renderable-views";

import {
  PUBLISH_DECISION_CARD_NONE,
  PUBLISH_LIST_ROW_ITEMS_MAX,
  PUBLISH_ROW_COLUMNS_MAX,
  PUBLISH_ROWS_MAX,
  isDrawnPublishRecord as isRecord,
  isPublishRowLabel,
  own,
  publishRowKind,
  type PublishDecisionCardRow,
  type PublishDecisionCardState,
} from "./publish-decision-card";

/** The publish card's transport: the parse of an answer. */

const isText = (value: unknown): value is string => typeof value === "string";
const isNameOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
/** An island ref on the transport: one base64url word inside the ref codec's 512-character bound. */
const ISLAND_REF = /^[A-Za-z0-9_-]{1,512}$/;
const PUBLISH_ARTIFACTS_ISLAND_SRC_MAX = 2048;

const ARTIFACTS_ROW_KEYS = ["headers", "islandSrc", "kind", "label", "ref"] as const;
/** True only when `o`'s own keys (string, symbol, enumerable or not) are exactly `keys`, each one own. */
const hasExactlyOwnKeys = (o: object, keys: readonly string[]): boolean =>
  Reflect.ownKeys(o).length === keys.length && keys.every((k) => own(o, k));

/** A text row (no `kind`), or a list or artifacts row this build can draw; any other kind is unreadable. */
function parseRow(row: unknown): PublishDecisionCardRow | null {
  if (!isRecord(row)) return null;
  const kind = publishRowKind(row);
  if (kind === null) return null;
  if (kind === "artifacts") {
    // Exactly the five own keys, as the compiler and the stored reader hold their shapes: an extra field (a target
    // list, a value, a symbol, a hidden one) or an inherited one is not an answer this build understands. Compared
    // key by key, never as joined text (a key may itself hold a comma), and each value is read as an own property.
    if (!hasExactlyOwnKeys(row, ARTIFACTS_ROW_KEYS)) return null;
    const label = row.label;
    const ref = row.ref;
    const islandSrc = row.islandSrc;
    if (!isPublishRowLabel(label)) return null;
    if (ref !== null && !(isText(ref) && ISLAND_REF.test(ref))) return null;
    if (islandSrc !== null && !(isText(islandSrc) && islandSrc.length > 0 && islandSrc.length <= PUBLISH_ARTIFACTS_ISLAND_SRC_MAX)) {
      return null;
    }
    // An address with no ref to bind it to is not an answer this build understands.
    if (ref === null && islandSrc !== null) return null;
    if (row.headers === null) return { kind: "artifacts", label, ref, islandSrc, headers: null };
    if (ref === null) return null;
    const reading = readWholeTargetHeaders(row.headers);
    if (!reading || reading.headers.length === 0) return null;
    return { kind: "artifacts", label, ref, islandSrc, headers: reading.headers };
  }
  if (own(row, "headers")) return null;
  if (kind === "list") {
    const { label, columns, items, total } = row;
    // The compiler's label rule holds on the transport too: a row label and each column label.
    if (!isPublishRowLabel(label) || !isTextList(columns) || columns.length < 1 || columns.length > PUBLISH_ROW_COLUMNS_MAX) return null;
    if (!columns.every(isPublishRowLabel)) return null;
    if (!Array.isArray(items) || items.length < 1 || items.length > PUBLISH_LIST_ROW_ITEMS_MAX) return null;
    if (!items.every((cells) => isTextList(cells) && cells.length === columns.length)) return null;
    if (typeof total !== "number" || !Number.isInteger(total) || total < items.length) return null;
    return { kind: "list", label, columns: [...columns], items: (items as string[][]).map((c) => [...c]), total };
  }
  const { label, value } = row;
  return isText(label) && isText(value) ? { label, value } : null;
}

/**
 * Parse a transport answer back into the state, or `null` for anything this build cannot read. `null` is a FAILURE,
 * never a state. Fields a state does not carry are dropped.
 */
export function parsePublishDecisionCardState(data: unknown): PublishDecisionCardState | null {
  if (data === null || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.state === "none") return PUBLISH_DECISION_CARD_NONE;
  if (!isText(d.runId) || d.runId.length === 0 || !isText(d.agentName) || !Array.isArray(d.rows)) return null;
  const rows: PublishDecisionCardRow[] = [];
  if (d.rows.length > PUBLISH_ROWS_MAX) return null;
  for (const row of d.rows as unknown[]) {
    const parsed = parseRow(row);
    if (parsed === null) return null;
    rows.push(parsed);
  }
  const common = { runId: d.runId, agentName: d.agentName, rows };
  switch (d.state) {
    case "pending":
      return typeof d.mayDecide === "boolean" && isText(d.decisionId) && d.decisionId.length > 0
        ? { state: "pending", ...common, decisionId: d.decisionId, mayDecide: d.mayDecide, ...(d.resumeOnly === true ? { resumeOnly: true as const } : {}) }
        : null;
    case "approved":
      return isNameOrNull(d.deciderName)
        ? { state: "approved", ...common, deciderName: d.deciderName, ...(d.runEnded === true ? { runEnded: true as const } : {}) }
        : null;
    case "declined":
      return isNameOrNull(d.deciderName) && isNameOrNull(d.reason)
        ? { state: "declined", ...common, deciderName: d.deciderName, reason: d.reason }
        : null;
    case "expired":
      return { state: "expired", ...common };
    default:
      return null;
  }
}
