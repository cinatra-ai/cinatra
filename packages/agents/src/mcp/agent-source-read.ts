import "server-only";

// The one way agent_source_read and agent_source_validate get the content of a
// package on disk. Only text leaves this file; the place is for the answer.

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { isSafePathSegment } from "@cinatra-ai/registries";
import { findAgentDefinition } from "../agent-definition-order";
import { resolveDevExtensionSourceRoot } from "../agent-runtime-mount";
import { safeVendorSegmentsForRead } from "./agent-source-paths";

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;

/**
 * The text of a file, from one open: the handle is checked and then read, never
 * the path again. A link is not followed and a pipe does not block. It throws
 * for anything but a regular file at exactly this place, so also when a folder
 * above it is a link. `place` starts at the real source root.
 */
async function readPlainFile(place: string): Promise<string> {
  const handle = await open(place, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const there = await lstat(place);
    const isThere = opened.dev === there.dev && opened.ino === there.ino && (await realpath(place)) === place;
    if (!opened.isFile() || !isThere) throw new Error("not a regular file at its place");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The package a short name stands for: the first folder that holds a definition
 * file decides, as for compile and publish. `name` is the one its package.json
 * states, which has to be the folder's `@vendor/name`; null when the folder has
 * no package.json (agent_source_write writes the definition first).
 */
async function openSource(slug: string): Promise<{ name: string | null; text: string; shownAt: string } | null> {
  const vendors = safeVendorSegmentsForRead();
  if (!isSafePathSegment(slug)) return null;
  const root = resolveDevExtensionSourceRoot();
  const found = findAgentDefinition({ root, vendors, slug });
  if (found?.kind !== "oas") return null;
  const vendor = basename(dirname(found.rootDir));
  try {
    const folder = join(await realpath(root), vendor, slug);
    const text = await readPlainFile(join(folder, "cinatra", "oas.json"));
    const source = { text, shownAt: relative(process.cwd(), found.path) };
    const manifest = await readPlainFile(join(folder, "package.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (manifest === null) return { ...source, name: null };
    const name = `@${vendor}/${slug}`;
    return (JSON.parse(manifest) as { name?: unknown } | null)?.name === name ? { ...source, name } : null;
  } catch {
    return null;
  }
}

/** The source a caller asks for by its short name, for a caller who may see it; `missing` is the answer when there is none. */
export async function readAgentSourceAsCaller(
  actor: PrimitiveActorContext | undefined, slug: string, missing: string,
): Promise<{ text: string; shownAt: string } | { error: string }> {
  const source = await openSource(slug);
  const { checkSourceAccess } = await import("../agent-version-access");
  const access = await checkSourceAccess(actor, source?.name ?? null, missing);
  if ("error" in access) return access;
  return source ? { text: source.text, shownAt: source.shownAt } : { error: missing };
}
