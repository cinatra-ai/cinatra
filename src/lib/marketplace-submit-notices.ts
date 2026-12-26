// The notices of a marketplace submission answer, as this instance passes them
// on (cinatra#7122). The answer comes from outside, so nothing of it is passed
// on unbounded.

/** A sentence of the marketplace about an accepted submission; it refuses nothing. */
export type SubmitNotice = { code: string; message: string };

// The marketplace sends at most a few short sentences.
const MAX_NOTICES = 16;
const MAX_NOTICE_CODE_LENGTH = 64;
const MAX_NOTICE_MESSAGE_LENGTH = 1000;

/**
 * Control and format characters written out, as the CLI prints them, and at most
 * `max` characters of that text. An escape is never cut in two.
 */
function printable(text: string, max: number): string {
  let out = "";
  for (const c of text) {
    const next = /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(c) ? `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}` : c;
    if (out.length + next.length > max) break;
    out += next;
  }
  return out;
}

/**
 * The notices of an answer: only entries with a string code and message, each
 * bounded, nothing else of the entry. `undefined` when there is none to pass on.
 */
export function projectSubmitNotices(raw: unknown): SubmitNotice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const notices: SubmitNotice[] = [];
  for (const entry of raw) {
    if (notices.length === MAX_NOTICES) break;
    const { code, message } = (entry ?? {}) as Record<string, unknown>;
    if (typeof code !== "string" || typeof message !== "string") continue;
    notices.push({
      code: printable(code, MAX_NOTICE_CODE_LENGTH),
      message: printable(message, MAX_NOTICE_MESSAGE_LENGTH),
    });
  }
  return notices.length > 0 ? notices : undefined;
}
