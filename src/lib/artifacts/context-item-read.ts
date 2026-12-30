import "server-only";

import { readAgentRunById } from "@cinatra-ai/agents";
import { TERMINAL_RUN_STATUSES } from "@cinatra-ai/agents/run-status";
import { logAuditEventStrict } from "@/lib/authz/audit";
import { getObjectById } from "@/lib/objects-store";
import { baseMime } from "./artifact-content-channel";
import { artifactKindLabelFor } from "./artifact-kind-label";
import { resolveArtifactVersionForServe } from "./artifact-read";
import { exactUtf8Text, isExtensionArtifactTextMime, isWholeAsRecorded } from "./artifact-representation-text";
import { deriveContextPersonForRun } from "./context-route-io";
import { createLocalDiskBlobStore } from "./local-disk-blob-store";
import { readRunContextAnswers } from "./run-context-selections-store";

// ---------------------------------------------------------------------------
// THE ONE READER OF A PICKED CONTEXT ITEM (cinatra#7745, epic #5949). It reads
// the items that are a text; a file of another form is named and not given.
//
// A person picks context for a run; the run's agent reads it by the item's
// short name. What was picked, and in which version, is the run's own recorded
// answer (`run_context_answers`). An agent that is part of another agent's flow
// works in the same run, so it reads the items of the outer one by the same
// names. A child started as a run of its own has its own answers, and only those.
//
// At every reading: the run has not ended, the item is one the run picked, the
// person the run works for may still see it, it lies inside the scope ceiling
// saved with the run, and the reading is recorded before anything is given. No
// ceiling, no read.
// ---------------------------------------------------------------------------

/** The longest title that is given, in characters. */
const CONTEXT_ITEM_TITLE_CHARS = 200;

/** The length of one part of a text, in characters. */
const CONTEXT_ITEM_PART_CHARS = 40_000;

/** The `audit_events.operation` of one reading. */
const CONTEXT_ITEM_READ_OPERATION = "context_item_read";

export type PickedContextItem = {
  /** The item's short name in this run: `c1`, `c2`, ... */
  item: string;
  artifactId: string;
  representationRevisionId: string;
  extension: string;
};

type ItemFacts = { item: string; title: string; type: string; mime: string };

export type ContextItemReading =
  | (ItemFacts & {
      status: "text";
      text: string;
      /** The part is `[start, end)` of `total` characters; `next` is where to
       *  go on, null at the end of the text. */
      start: number;
      end: number;
      total: number;
      next: number | null;
    })
  | {
      /** Nothing was given. `message` is the sentence for the agent. */
      status: "unavailable";
      item: string;
      reason:
        | "not-picked"
        | "run-ended"
        | "no-scope"
        | "not-allowed"
        | "deleted"
        | "version-gone"
        | "damaged"
        | "not-text"
        | "empty"
        | "past-end"
        | "bad-position"
        | "not-recorded";
      message: string;
    };

type Unavailable = Extract<ContextItemReading, { status: "unavailable" }>;

const unavailable = (item: string, reason: Unavailable["reason"], message: string): Unavailable => ({
  status: "unavailable",
  item,
  reason,
  message,
});

/**
 * The items a run picked, by their short names. The run's whole history gives
 * the NAME: it is the item's place among everything the run ever picked, so it
 * stays the same when a slot is answered again. The latest answers of the slots
 * give the rest: which items are picked, and as which type. One item in one
 * version has one name, also in two slots; the newest answer then names its type.
 */
export function listPickedContextItems(input: {
  orgId: string;
  runId: string;
}): PickedContextItem[] {
  // In the order in which they were committed, so a later one replaces an earlier one.
  const answers = readRunContextAnswers({ orgId: input.orgId, parentRunId: input.runId });
  const keyOf = (ref: { artifactId: string; representationRevisionId: string }) =>
    JSON.stringify([ref.artifactId, ref.representationRevisionId]);

  const names = new Map<string, string>();
  const latest = new Map<string, (typeof answers)[number]>();
  for (const answer of answers) {
    latest.set(answer.slotId, answer);
    for (const ref of answer.refs ?? []) {
      const key = keyOf(ref);
      if (!names.has(key)) names.set(key, `c${names.size + 1}`);
    }
  }
  const current = new Map(
    answers
      .filter((answer) => latest.get(answer.slotId) === answer)
      .flatMap((answer) => (answer.refs ?? []).map((ref) => [keyOf(ref), ref] as const)),
  );
  return [...names].flatMap(([key, item]) => {
    const ref = current.get(key);
    return ref
      ? [{
          item,
          artifactId: ref.artifactId,
          representationRevisionId: ref.representationRevisionId,
          extension: ref.extension,
        }]
      : [];
  });
}

/** The bytes of a stored file, or null when they are not there any more. */
async function readStoredBytes(orgId: string, storageKey: string): Promise<Buffer | null> {
  try {
    const { stream } = await createLocalDiskBlobStore().openByStorageKey({ orgId, storageKey });
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** The position, or the one before it when it would cut a character in two. */
function wholeCharacter(text: string, position: number): number {
  const cuts =
    position > 0 &&
    /[\uD800-\uDBFF]/.test(text.charAt(position - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(position));
  return cuts ? position - 1 : position;
}

function titleOf(data: unknown): string | null {
  const title = (data as { title?: unknown } | null)?.title;
  return typeof title === "string" && title.trim() !== "" ? title.slice(0, wholeCharacter(title, CONTEXT_ITEM_TITLE_CHARS)) : null;
}

/** The title inside a captured record. The row's present title was not captured. */
function capturedTitleOf(bytes: Buffer): string | null {
  try {
    return titleOf(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
}

/** For whom a run reads now and what it picked, or why it reads nothing. */
async function readerOfRun(runId: string, item: string) {
  const nothingPicked = unavailable(item, "not-picked", "This item was not picked for this run.");
  const run = await readAgentRunById(runId);
  if (!run?.orgId) return nothingPicked;
  if ((TERMINAL_RUN_STATUSES as ReadonlySet<string>).has(run.status)) {
    return unavailable(item, "run-ended", "This run has ended, so nothing can be read.");
  }
  // Most runs pick nothing. The person is asked for only when there is something to read.
  const picks = listPickedContextItems({ orgId: run.orgId, runId });
  if (picks.length === 0) return nothingPicked;
  // The ceiling is the one that was saved with the run. It is never derived here.
  if (!run.oboCeiling?.length) {
    return unavailable(item, "no-scope", "The scope of this run is not known, so nothing can be read.");
  }
  const person = await deriveContextPersonForRun(run);
  if (!person) return notAllowed(item);
  return { run, orgId: run.orgId, picks, actor: { ...person, oboCeiling: run.oboCeiling } };
}

const notAllowed = (item: string) =>
  unavailable(item, "not-allowed", "The person this run works for can no longer open this item.");
const versionGone = (item: string) =>
  unavailable(item, "version-gone", "The version of this item that was picked is no longer stored.");

/** The picked version of an item as this reader may open it now, or why not. */
async function openPickedItem(
  { orgId, actor }: Exclude<Awaited<ReturnType<typeof readerOfRun>>, Unavailable>,
  { item, artifactId, representationRevisionId, extension }: PickedContextItem,
) {
  // May this person still see the item, inside the ceiling: the ownership filter
  // decides both. What else the choosing looks at (the project and the types of
  // the slot) was decided when the item was picked, and is not asked again.
  // A deleted row is read to say that it is deleted.
  const row = getObjectById(artifactId, { orgId }, actor, { allowDeleted: true });
  if (!row) return notAllowed(item);
  if (row.deletedAt) return unavailable(item, "deleted", "This item was deleted.");

  const version = resolveArtifactVersionForServe({
    orgId,
    artifactId,
    representationRevisionId,
    liveOnly: true,
  });
  if (!version) return versionGone(item);
  // A captured record keeps the title it was captured with, inside its file.
  const bytes = version.contentSnapshot ? await readStoredBytes(orgId, version.storageKey) : undefined;
  if (bytes === null) return versionGone(item);
  const type = artifactKindLabelFor(extension);
  const title = (bytes ? capturedTitleOf(bytes) : titleOf(row.data)) ?? type;
  return { version, bytes, facts: { item, title, type, mime: baseMime(version.mime) } satisfies ItemFacts };
}

/**
 * What a run's agent is told of its picked items: name, title, type and file
 * form, and nothing of the content. An item that cannot be opened now is named
 * with the reason only, so its title is not given either.
 */
export async function describePickedContextItems(runId: string): Promise<(ItemFacts | Unavailable)[]> {
  const reader = await readerOfRun(runId, "");
  if ("status" in reader) return [];
  return Promise.all(
    reader.picks.map(async (picked) => {
      const opened = await openPickedItem(reader, picked);
      return "status" in opened ? opened : opened.facts;
    }),
  );
}

/**
 * Read a part of the text of one picked item of a run.
 *
 * `runId` comes from a verified source; this function judges the run's rights,
 * it does not prove that the call belongs to the run. `start` is a position in
 * characters; without it the text starts at its beginning. The stored file is
 * loaded whole at each reading. `maxJsonChars` is the longest answer, as JSON,
 * that the caller can hand on: the part is then as long as that allows, and
 * `next` says where it goes on.
 */
export async function readPickedContextItem(input: {
  runId: string;
  item: string;
  start?: number;
  maxJsonChars?: number;
}): Promise<ContextItemReading> {
  const { runId, item, maxJsonChars = Number.POSITIVE_INFINITY } = input;
  const reader = await readerOfRun(runId, item);
  if ("status" in reader) return reader;
  const { run, orgId, picks } = reader;
  const picked = picks.find((entry) => entry.item === item);
  if (!picked) return unavailable(item, "not-picked", "This item was not picked for this run.");
  const { artifactId, representationRevisionId } = picked;
  const opened = await openPickedItem(reader, picked);
  if ("status" in opened) return opened;
  const { version, facts } = opened;
  if (!isExtensionArtifactTextMime(facts.mime)) {
    return unavailable(item, "not-text", `This item is a file of the form ${facts.mime}. Only a text can be read.`);
  }
  const bytes = opened.bytes ?? (await readStoredBytes(orgId, version.storageKey));
  if (!bytes) return versionGone(item);
  const text = isWholeAsRecorded(bytes, version) ? exactUtf8Text(bytes) : null;
  if (text === null) {
    return unavailable(item, "damaged", "The stored file of this item is damaged and cannot be read.");
  }
  if (text.trim() === "") return unavailable(item, "empty", "This item is empty.");

  /** Gives the reading only when its record was written. */
  const given = async (
    reading: ContextItemReading,
    part: Record<string, unknown>,
  ): Promise<ContextItemReading> => {
    try {
      await logAuditEventStrict({
        organizationId: orgId,
        actorPrincipalId: run.runBy ?? undefined,
        actorPrincipalType: "a2a",
        authSource: "agent",
        resourceType: "artifact",
        resourceId: artifactId,
        operation: CONTEXT_ITEM_READ_OPERATION,
        decision: "allowed",
        runId,
        metadata: { item, representationRevisionId, mime: facts.mime, ...part },
      });
    } catch (err) {
      console.error(`[context-item-read] a reading in run ${runId} could not be recorded`, err);
      return unavailable(item, "not-recorded", "The reading could not be recorded, so nothing was given.");
    }
    return reading;
  };

  const total = text.length;
  const asked = input.start ?? 0;
  if (!Number.isInteger(asked) || asked < 0) {
    return unavailable(item, "bad-position", "The start position is a whole number from 0 on.");
  }
  if (asked >= total) {
    return given(
      unavailable(item, "past-end", `The text of this item ends at position ${total}.`),
      { start: asked, total },
    );
  }
  const start = wholeCharacter(text, asked);
  const partOf = (length: number) => {
    const end = wholeCharacter(text, Math.min(total, start + length));
    return {
      ...facts,
      status: "text" as const,
      text: text.slice(start, end),
      start,
      end,
      total,
      next: end < total ? end : null,
    };
  };
  let part = partOf(CONTEXT_ITEM_PART_CHARS);
  // A quote or a line break takes more room as JSON, so the length is measured and not counted.
  for (let over = JSON.stringify(part).length - maxJsonChars; over > 0; over = JSON.stringify(part).length - maxJsonChars) {
    const length = part.end - start;
    // Two units always hold one whole character.
    if (length <= 2) break;
    part = partOf(Math.max(2, length - Math.ceil(over / 6)));
  }
  return given(part, { start: part.start, end: part.end, total });
}
