// THE JSON DOCUMENT FORM RULE (follow-up of cinatra#6285 / cinatra#6254).
//
// One rule, read by the content channel (`./artifact-content-channel`) and by
// the agents' text read (`./artifact-representation-text`): a mime is a JSON
// document form when it is `application/json` or an `application/<x>+json`
// structured-suffix type (RFC 6839). JSON is data, never active markup. An
// artifact extension that stores JSON declares such a type in its
// `accepts.file.mimeTypes`; core reads the rule, never a list of extensions.
// A leaf module with no imports, so neither reader's module graph grows.

// The subtype before `+json` must be non-empty and carry no wildcard.
const JSON_DOCUMENT_MIME_RE = /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.+-]*\+json)$/;

/** Normalize a mime for matching: drop parameters, trim, lowercase. */
export function baseMime(mime: string): string {
  return (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
}

/** Whether a mime is `application/json` or an `application/<x>+json` type. */
export function isJsonDocumentMime(mime: string): boolean {
  return JSON_DOCUMENT_MIME_RE.test(baseMime(mime));
}
