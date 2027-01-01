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
const IV_BYTES = 12;
/** The least sealed request: its value and the authentication tag. */
const MIN_SEALED_BYTES = 64 + 16;

/** The used one-time values, each with the last moment at which its age still passes. */
const used = new Map<string, number>();
// A clock correction must not make a discarded request valid again.
let lastDiscardedExpiry = -Infinity;

/**
 * How many bytes a text stands for, when it is the one form `encryptSecret`
 * writes them in: standard base64 with its padding. Else -1, and for a value
 * that is no text: the decoder takes an object with a length for a list.
 */
function sealedBytes(text: unknown): number {
  if (typeof text !== "string") return -1;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes.length : -1;
}

/**
 * The header, when it is `JSON.stringify` of what `encryptSecret` returns, else
 * null. Checked before anything is opened.
 */
function sealedRequest(header: string): { ciphertext: string; iv: string } | null {
  const { ciphertext, iv } = JSON.parse(header) as { ciphertext: string; iv: string };
  // A short text would also give a short authentication tag.
  if (sealedBytes(iv) !== IV_BYTES || sealedBytes(ciphertext) < MIN_SEALED_BYTES) return null;
  // One way of writing it: the two members in this order, and no other member, white space, escape
  // or member written twice.
  return JSON.stringify({ ciphertext, iv }) === header ? { ciphertext, iv } : null;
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
    const expires = at + MAX_AGE_MS;
    if (expires <= lastDiscardedExpiry) return null;
    for (const [seen, until] of used) {
      if (until >= now) continue;
      lastDiscardedExpiry = Math.max(lastDiscardedExpiry, until);
      used.delete(seen);
    }
    if (used.has(value) || used.size >= MAX_USED) return null;
    used.set(value, expires);
    return value;
  } catch {
    return null;
  }
}
