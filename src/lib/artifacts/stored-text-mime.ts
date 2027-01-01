/**
 * THE DECLARED TYPES THAT STAY WHEN A STORED FILE IS A TEXT (cinatra#7745).
 *
 * One rule for both sides: the blob store keeps such a type for a file whose
 * bytes are text and calls every other text `text/plain`
 * (`./local-disk-blob-store`), and the text readers read what the store keeps
 * (`./artifact-representation-text`). The store keeps a declared
 * `application/<x>+json` by a rule of its own, because it also looks at the
 * bytes. The type matches whole: `application/csv+cbor` is no CSV, and `text/*`
 * is no type. `mime` has no parameters and is in lower case.
 */
const KEPT_TEXT_MIME_RE = /^(?:text\/[a-z0-9][a-z0-9!#$&^_.+-]*|application\/(?:json|markdown|xml|csv))$/;

export function isKeptTextMime(mime: string): boolean {
  return KEPT_TEXT_MIME_RE.test(mime);
}

// THE TEXT FORMS OF THE CONTENT CHANNEL, judged by the name of the form alone. This
// module reads no content, so a caller that only asks about a form does not load
// the content channel.

/**
 * The TEXT forms the content channel projects, by mime.
 *
 * A CLOSED SET on purpose. "Text for text forms" is a statement about what may
 * be handed to a display as a decoded string, not about what happens to be
 * valid UTF-8: an `image/svg+xml` is text on the wire and is emphatically NOT a
 * text projection, because a display that treats it as prose would be handed
 * active markup. Every entry here is a non-executable document form the host
 * already serves inline.
 *
 * NO PACKAGE'S OWN FORM STANDS HERE. A JSON document form that belongs to one
 * artifact type is projected because that type declares it
 * (`readDeclaredJsonTextMimes` in `./artifact-content-channel`).
 */
const TEXT_PROJECTION_MIMES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "text/csv",
  "application/json",
]);

/** Normalize a mime for matching: drop parameters, trim, lowercase. */
export function baseMime(mime: string): string {
  return (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
}

// THE JSON DOCUMENT FORM RULE (follow-up of cinatra#6285 / cinatra#6254), one
// rule for the content channel and for the agents' text read
// (`./artifact-representation-text`): `application/json` or an
// `application/<x>+json` structured-suffix type (RFC 6839). The subtype before
// `+json` must be non-empty and carry no wildcard. JSON is data, never active
// markup, so it meets the rule the closed set above states for its entries.
const JSON_DOCUMENT_MIME_RE = /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.+-]*\+json)$/;

/** Whether a mime is `application/json` or an `application/<x>+json` type. */
export function isJsonDocumentMime(mime: string): boolean {
  return JSON_DOCUMENT_MIME_RE.test(baseMime(mime));
}

/** Whether a mime is one of the text forms that the content channel always carries. */
export function isTextProjectionForm(mime: string): boolean {
  return TEXT_PROJECTION_MIMES.has(baseMime(mime));
}
