import "server-only";

import { decryptSecret } from "@/lib/instance-secrets";

// How the knowledge-graph indexer proves that it belongs to this instance
// (cinatra#5114): a one-time value and the time of the request, sealed with the
// instance's encryption key.

const PURPOSE = "knowledge-graph-indexer-key:request";
/** A sealed request is under 200 characters. */
const MAX_HEADER_LENGTH = 512;
/** How old a request may be, and how far ahead the caller's clock may run. */
const MAX_AGE_MS = 60_000;
const MAX_AHEAD_MS = 30_000;
const MAX_USED = 1_000;
/** The form of a 12-byte IV and of base64 text, and the least sealed request: its value and the tag. */
const SEALED_IV = /^[A-Za-z0-9+/]{16}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MIN_SEALED_BYTES = 64 + 16;

/** The used one-time values, each with the last moment at which its age still passes. */
const used = new Map<string, number>();

/**
 * The header as `encryptSecret` writes it, else null. Checked before anything is
 * decoded: the decoder takes an object with a length for a list of that length,
 * and a short text for a short authentication tag.
 */
function sealedRequest(header: string): { ciphertext: string; iv: string } | null {
  const sealed: unknown = JSON.parse(header);
  if (typeof sealed !== "object" || sealed === null || Object.keys(sealed).length !== 2) return null;
  const { ciphertext, iv } = sealed as { ciphertext?: unknown; iv?: unknown };
  if (typeof iv !== "string" || !SEALED_IV.test(iv)) return null;
  if (typeof ciphertext !== "string" || !BASE64.test(ciphertext)) return null;
  return Buffer.from(ciphertext, "base64").length < MIN_SEALED_BYTES ? null : { ciphertext, iv };
}

/** The one-time value of a request that may be answered, else null. A value is taken once. */
export function openIndexerRequest(request: Request): string | null {
  try {
    const header = request.headers.get("x-cinatra-indexer-request");
    if (!header || header.length > MAX_HEADER_LENGTH) return null;
    const sealed = sealedRequest(header);
    if (!sealed) return null;
    const { value, at } = JSON.parse(decryptSecret(sealed, PURPOSE));
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return null;
    const now = Date.now();
    if (!Number.isInteger(at) || now - at > MAX_AGE_MS || at - now > MAX_AHEAD_MS) return null;
    for (const [seen, until] of used) if (until < now) used.delete(seen);
    if (used.has(value) || used.size >= MAX_USED) return null;
    used.set(value, at + MAX_AGE_MS);
    return value;
  } catch {
    return null;
  }
}
