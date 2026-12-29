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
