"use client";
/**
 * The files a person attached on a run screen and that wait for the answer to
 * the question on it (cinatra#7570). One rule for every screen that keeps them:
 * a file leaves the list only with an accepted answer that carries it, or with
 * its question. A question read again after Try again is the same question.
 */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { GateFilesTooManyError } from "./hitl-gate-submit";
import { CHOICE_RETRY_RECORD_KEY } from "./orchestrator-gate-predicate";
import { MAX_ATTACHMENTS, tryParseWrappedUserResponse } from "./wayflow-user-response-envelope";

export const FILES_NOT_ADDED_TEXT = `No more than ${MAX_ATTACHMENTS} files can go with one answer. The new files were not added to it.`;

function filesOfAnswer(payload: unknown): LlmAttachmentRef[] {
  const text = (payload as { userResponse?: unknown } | null | undefined)?.userResponse;
  return typeof text === "string" ? (tryParseWrappedUserResponse(text)?.attachments ?? []) : [];
}

/** The waiting files this answer does not carry. */
export function filesStillWaiting(files: LlmAttachmentRef[], payload: unknown): LlmAttachmentRef[] {
  const carried = filesOfAnswer(payload);
  return files.filter(
    (f) => !carried.some((c) => c.artifactId === f.artifactId && c.representationRevisionId === f.representationRevisionId),
  );
}

/** Throws before the send when the answer is full and a waiting file would be left out of it. */
export function requireRoomForFiles(files: LlmAttachmentRef[], payload: unknown): void {
  if (filesOfAnswer(payload).length >= MAX_ATTACHMENTS && filesStillWaiting(files, payload).length > 0) {
    throw new GateFilesTooManyError();
  }
}

/** Adds files to the list, all of them or, past the limit of one answer, none. */
export function addWaitingFiles(list: RefObject<LlmAttachmentRef[]>, files: readonly LlmAttachmentRef[]): boolean {
  if (list.current.length + files.length > MAX_ATTACHMENTS) return false;
  list.current = [...list.current, ...files];
  return true;
}

/**
 * The list, and what a screen calls with each payload before it sends it. A
 * question that is off the screen for a moment keeps its files.
 */
export function useWaitingFiles(question: { reviewTaskId: string; xRenderer: string } | null) {
  const files = useRef<LlmAttachmentRef[]>([]);
  const shown = useRef<{ reviewTaskId: string; xRenderer: string } | null>(null);
  const readAgain = useRef<string | null>(null);
  const reviewTaskId = question?.reviewTaskId ?? null;
  const xRenderer = question?.xRenderer ?? "";
  useEffect(() => {
    if (reviewTaskId === null) return;
    const before = shown.current;
    shown.current = { reviewTaskId, xRenderer };
    if (before?.reviewTaskId === reviewTaskId) return;
    const isReadAgain = before !== null && readAgain.current === before.reviewTaskId && before.xRenderer === xRenderer;
    if (!isReadAgain) files.current = [];
  }, [reviewTaskId, xRenderer]);
  const noteSend = useCallback((id: string, payload: unknown) => {
    const isAgain = payload !== null && typeof payload === "object" && Object.hasOwn(payload, CHOICE_RETRY_RECORD_KEY);
    readAgain.current = isAgain ? id : null;
  }, []);
  return [files, noteSend] as const;
}
