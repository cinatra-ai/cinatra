// THE ROWS OF AN ITEM (cinatra#7947). An item whose content is a list holds it as
// one JSON object with an array `rows`; every entry is an object with a text `key`
// that no other entry has. This module reads the keys and nothing else: what a row
// holds beside its key belongs to the item's type.

/** The content has `rows`, but an entry has no key or a key stands twice. */
export class ArtifactItemRowsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactItemRowsError";
  }
}

/** The row keys of an item's content, in the item's order; null = the content is
 *  no list. A list with a missing or a double key THROWS: it is not "no list". */
export function readArtifactItemRowKeys(text: string): string[] | null {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    return null;
  }
  const rows = (content as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return null;
  const keys = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const key = (row as { key?: unknown } | null)?.key;
    if (typeof key !== "string" || key === "") throw new ArtifactItemRowsError(`row ${index} has no key`);
    if (keys.has(key)) throw new ArtifactItemRowsError(`row ${index} repeats a key`);
    keys.add(key);
  }
  return [...keys];
}
