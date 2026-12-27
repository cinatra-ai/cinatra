// cinatra#7756: the model receives the content of an attached file, but not which
// stored item it is. This names each one, so that a later tool call can point to
// it. The titles are user-supplied: they stand in the user-controlled part of the
// system prompt, quoted, each on one line. Naming an item grants nothing; every
// tool that takes an id checks the right of the person itself.

/** The most files named in one turn; the newest ones are kept. */
export const ATTACHED_FILES_NAMED_MAX = 50;

type AttachedRef = { artifactId?: unknown; title?: unknown; filename?: unknown };
type MessageWithAttachments = { attachments?: readonly AttachedRef[] };

const oneLine = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "";

export function attachedFilesContext(messages: readonly MessageWithAttachments[]): string {
  const named = new Map<string, string>();
  for (const message of messages) {
    for (const ref of message.attachments ?? []) {
      const id = oneLine(ref.artifactId);
      if (!id) continue;
      // A file attached again counts as the newest.
      named.delete(id);
      named.set(id, oneLine(ref.title) || oneLine(ref.filename) || "(no title)");
    }
  }
  if (named.size === 0) return "";
  const lines = [...named]
    .slice(-ATTACHED_FILES_NAMED_MAX)
    .map(([id, title]) => `- ${JSON.stringify(title)}: artifact id ${JSON.stringify(id)}`);
  return `\n\nFiles attached in this conversation, by stored item:\n${lines.join("\n")}`;
}
