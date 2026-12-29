/**
 * THE DECLARED TYPES THAT STAY WHEN A STORED FILE IS A TEXT (cinatra#7745).
 *
 * One rule for both sides: the blob store keeps such a type for a file whose
 * bytes are text and calls every other text `text/plain`
 * (`./local-disk-blob-store`), and the text readers read what the store keeps
 * (`./artifact-representation-text`). The store keeps a declared
 * `application/<x>+json` by a rule of its own, because it also looks at the
 * bytes. `mime` has no parameters and is in lower case.
 */
export function isKeptTextMime(mime: string): boolean {
  return /^text\/|application\/(json|markdown|xml|csv)/.test(mime);
}
