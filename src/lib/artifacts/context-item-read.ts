import "server-only";

import { createHash } from "node:crypto";

import { readAgentRunById, readAgentTemplateById } from "@cinatra-ai/agents";
import { logAuditEventStrict } from "@/lib/authz/audit";
import { getObjectById } from "@/lib/objects-store";
import { baseMime } from "./artifact-content-channel";
import { artifactKindLabelFor } from "./artifact-kind-label";
import { resolveArtifactVersionForServe } from "./artifact-read";
import { isExtensionArtifactTextMime } from "./artifact-representation-text";
import { deriveContextActorForRun } from "./context-route-io";
import { createLocalDiskBlobStore } from "./local-disk-blob-store";
import { readRunContextAnswers } from "./run-context-selections-store";

// ---------------------------------------------------------------------------
// THE ONE READER OF A PICKED CONTEXT ITEM (cinatra#7745, epic #5949).
//
// A person picks context for a run; the run's agent reads it by the item's
// short name. What was picked, and in which version, is the run's own recorded
// answer (`run_context_answers`). An agent that is part of another agent's flow
// works in the same run, so it reads the items of the outer one by the same
// names. A child started as a run of its own has its own answers, and only those.
//
// At every reading: the item is one the run picked, the person the run works
// for may still see it, and the reading is recorded before anything is given.
// ---------------------------------------------------------------------------

/** The length of one part of a text, in characters. */
const CONTEXT_ITEM_PART_CHARS = 40_000;

/** How far before the found word a part starts. */
const FIND_LEAD_CHARS = 200;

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
  | (ItemFacts & { status: "file"; bytes: Uint8Array })
  | {
      /** Nothing was given. `message` is the sentence for the agent. */
      status: "unavailable";
      item: string;
      reason:
        | "not-picked"
        | "not-allowed"
        | "deleted"
        | "version-gone"
        | "damaged"
        | "empty"
        | "past-end"
        | "word-not-found"
        | "bad-position"
        | "not-recorded";
      message: string;
    };

type UnavailableReason = Extract<ContextItemReading, { status: "unavailable" }>["reason"];

/**
 * The items a run picked, by their short names. A name is the item's place
 * among everything the run ever picked, so it stays the same when a slot is
 * answered again; an item that is no longer in the latest answer of any slot
 * is left out. One item in one version has one name, also in two slots.
 */
export function listPickedContextItems(input: {
  orgId: string;
  runId: string;
}): PickedContextItem[] {
  const answers = readRunContextAnswers({ orgId: input.orgId, parentRunId: input.runId });
  const keyOf = (ref: { artifactId: string; representationRevisionId: string }) =>
    JSON.stringify([ref.artifactId, ref.representationRevisionId]);

  const latest = new Map<string, (typeof answers)[number]>();
  for (const answer of answers) {
    const known = latest.get(answer.slotId);
    if (!known || answer.answerSeq > known.answerSeq) latest.set(answer.slotId, answer);
  }
  const current = new Set([...latest.values()].flatMap((answer) => (answer.refs ?? []).map(keyOf)));

  const named = new Map<string, PickedContextItem>();
  for (const ref of answers.flatMap((answer) => answer.refs ?? [])) {
    const key = keyOf(ref);
    if (named.has(key)) continue;
    named.set(key, {
      item: `c${named.size + 1}`,
      artifactId: ref.artifactId,
      representationRevisionId: ref.representationRevisionId,
      extension: ref.extension,
    });
  }
  return [...named].filter(([key]) => current.has(key)).map(([, picked]) => picked);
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
  return typeof title === "string" && title.trim() !== "" ? title : null;
}

/** The title inside a captured record. The row's present title was not captured. */
function capturedTitleOf(bytes: Buffer): string | null {
  try {
    return titleOf(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
}

/**
 * Read one picked item of a run: a part of its text, or its file.
 *
 * `runId` comes from a verified source; this function judges the run's rights,
 * it does not prove that the call belongs to the run. `at` is a start position
 * in characters or a word to find; without it the text starts at its beginning.
 * For a file it has no meaning. The stored file is loaded whole at each reading.
 */
export async function readPickedContextItem(input: {
  runId: string;
  item: string;
  at?: { start: number } | { find: string };
}): Promise<ContextItemReading> {
  const { runId, item } = input;
  const unavailable = (reason: UnavailableReason, message: string): ContextItemReading => ({
    status: "unavailable",
    item,
    reason,
    message,
  });
  const notAllowed = () =>
    unavailable("not-allowed", "The person this run works for can no longer open this item.");

  const run = await readAgentRunById(runId);
  if (!run?.orgId) return unavailable("not-picked", "This item was not picked for this run.");
  const { orgId } = run;
  const picked = listPickedContextItems({ orgId, runId }).find((entry) => entry.item === item);
  if (!picked) return unavailable("not-picked", "This item was not picked for this run.");
  const { artifactId, representationRevisionId } = picked;

  const actor = await deriveContextActorForRun(run, await readAgentTemplateById(run.templateId));
  if (!actor) return notAllowed();
  // May this person still see the item: the ownership filter, with the run's
  // scope limit in it. What else the choosing looks at (the project and the types
  // of the slot) was decided when the item was picked, and is not asked again.
  // A deleted row is read to say that it is deleted.
  const row = getObjectById(artifactId, { orgId }, actor, { allowDeleted: true });
  if (!row) return notAllowed();
  if (row.deletedAt) return unavailable("deleted", "This item was deleted.");

  const version = resolveArtifactVersionForServe({
    orgId,
    artifactId,
    representationRevisionId,
    liveOnly: true,
  });
  const bytes = version && (await readStoredBytes(orgId, version.storageKey));
  if (!version || !bytes) {
    return unavailable("version-gone", "The version of this item that was picked is no longer stored.");
  }
  if (version.sha256 && createHash("sha256").update(bytes).digest("hex") !== version.sha256) {
    return unavailable("damaged", "The stored file of this item is damaged and cannot be read.");
  }
  if (bytes.length === 0) return unavailable("empty", "This item is empty.");

  const type = artifactKindLabelFor(picked.extension);
  const facts: ItemFacts = {
    item,
    title: (version.contentSnapshot ? capturedTitleOf(bytes) : titleOf(row.data)) ?? type,
    type,
    mime: baseMime(version.mime),
  };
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
      return unavailable("not-recorded", "The reading could not be recorded, so nothing was given.");
    }
    return reading;
  };

  if (!isExtensionArtifactTextMime(facts.mime)) {
    return given(
      { ...facts, status: "file", bytes: new Uint8Array(bytes) },
      { sizeBytes: bytes.length },
    );
  }

  const text = new TextDecoder("utf-8").decode(bytes);
  const total = text.length;
  if (text.trim() === "") return unavailable("empty", "This item is empty.");

  const at = input.at ?? { start: 0 };
  let start: number;
  if ("find" in at) {
    const word = at.find.trim();
    if (word === "") return unavailable("bad-position", "Name a word to find.");
    // Case does not matter. The word is taken as it is, never as a pattern.
    const found = text.search(new RegExp(word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"), "iu"));
    if (found < 0) {
      return given(
        unavailable("word-not-found", `The text of this item does not contain "${word}".`),
        { found: false, total },
      );
    }
    start = Math.max(0, found - FIND_LEAD_CHARS);
  } else {
    start = at.start;
    if (!Number.isInteger(start) || start < 0) {
      return unavailable("bad-position", "The start position is a whole number from 0 on.");
    }
    if (start >= total) {
      return given(
        unavailable("past-end", `The text of this item ends at position ${total}.`),
        { start, total },
      );
    }
  }
  start = wholeCharacter(text, start);
  const end = wholeCharacter(text, Math.min(total, start + CONTEXT_ITEM_PART_CHARS));
  return given(
    {
      ...facts,
      status: "text",
      text: text.slice(start, end),
      start,
      end,
      total,
      next: end < total ? end : null,
    },
    { start, end, total },
  );
}
