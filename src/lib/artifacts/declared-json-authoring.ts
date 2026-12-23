// THE DECLARED JSON DOCUMENT FORMS AN AGENT OR A CHAT MAY AUTHOR (cinatra#6285).
//
// The text-authoring paths (`artifact_authoring_emit` and the
// `artifact_materialize` tool) take UTF-8 text for the closed set
// `TEXT_AUTHORING_COMPATIBLE_MIMES`. An artifact extension that stores JSON
// declares its own structured-suffix type (RFC 6839, `application/<x>+json`)
// in `accepts.file.mimeTypes`. Such a type is authored as UTF-8 JSON text too,
// on one rule:
//
//   * the mime is an `application/<x>+json` JSON document form (the rule of
//     `isJsonDocumentMime`, shared with the content channel and the agents'
//     text read), written exactly, without parameters;
//   * the INSTALLED artifact type being written declares that exact mime in its
//     accepts (read from the type, by data: core names no extension);
//   * the content parses as JSON.
//
// No other form is admitted: a wildcard, a binary form or markup such as `+xml`
// stays refused. The pure grammar of `@cinatra-ai/agents/artifact-binding`
// admits the same mime FORM for an `artifact_materialize` node; the
// installed-type and JSON checks are made here, at the write.

import { baseMime, isJsonDocumentMime } from "./artifact-content-channel";

/**
 * Whether `mime` is a JSON document form that the target type declares.
 * `acceptedMimes` is the target type's `accepts.file.mimeTypes`.
 */
export function isDeclaredJsonAuthoringMime(
  mime: string,
  acceptedMimes: readonly string[],
): boolean {
  return mime === baseMime(mime) && isJsonDocumentMime(mime) && acceptedMimes.includes(mime);
}

/** `null` when `content` parses as JSON; otherwise the sentence that says why not. */
export function declaredJsonContentRefusal(mime: string, content: string): string | null {
  try {
    JSON.parse(content);
    return null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return `content declared as "${mime}" is not JSON: ${detail}`;
  }
}
