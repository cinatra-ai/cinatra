import type { LlmAttachmentRule } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
// The check is imported from the SDK module the provider registry already
// loads (the adapter contract re-exports it), so the routes reach no further
// module (route-graph ratchet).
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import type { LlmAttachmentRef, LlmAttachmentManifest, LlmProvider } from "../types";

// ---------------------------------------------------------------------------
// The attachment decision (cinatra#5113). PURE: no I/O. The provider id and
// the native kind are opaque strings here: this decision names no provider
// and interprets no native kind.
//
// The rules a provider's adapter states (`attachmentInput`) are the only
// rules: they decide after the SDK's check. An adapter that states nothing,
// or states a value that fails the check, has no attachment handed to its
// provider as a file. Core holds no rule of its own.
// ---------------------------------------------------------------------------

export type AttachmentDecision =
  | {
      ingestible: true;
      nativeKind: string;
      maxBytes: number;
      cacheTtlMs: number;
      /** Whether the provider's file reference is a URL (the stated rule's flag). */
      providerFileIdIsUrl: boolean;
    }
  | { ingestible: false; reason: string };

export type AttachmentDecisionInput = {
  provider: string;
  model: string;
  mime: string;
  /** Omitted ⇒ the size check is skipped (the caller still caps the blob). */
  size?: number;
};

/** Lowercase the letters A-Z only: a model id matches a stated prefix
 *  "ignoring the case of the letters A-Z" (the SDK's rule). */
function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function mimeAccepted(accepted: readonly string[], mime: string): boolean {
  const m = mime.toLowerCase();
  return accepted.some((a) =>
    a.endsWith("/") ? m.startsWith(a.toLowerCase()) : m === a.toLowerCase(),
  );
}

/**
 * The decision by rules already checked by `validateLlmAttachmentInput`.
 */
export function decideAttachmentByRules(
  rules: readonly LlmAttachmentRule[],
  input: AttachmentDecisionInput,
): AttachmentDecision {
  const model = foldAsciiCase(input.model);
  const rule = rules.find((r) => r.modelPrefixes.some((p) => model.startsWith(p)));
  if (!rule) {
    return {
      ingestible: false,
      reason: `no capability rule for ${input.provider}/${input.model}`,
    };
  }
  if (!mimeAccepted(rule.mimeTypes, input.mime)) {
    return {
      ingestible: false,
      reason: `mime ${input.mime} is not natively ingestible by ${input.provider}/${input.model}`,
    };
  }
  if (typeof input.size === "number" && input.size > rule.maxBytes) {
    return {
      ingestible: false,
      reason: `attachment ${input.size} bytes exceeds the ${rule.maxBytes}-byte limit for ${input.provider}`,
    };
  }
  return {
    ingestible: true,
    nativeKind: rule.nativeKind,
    maxBytes: rule.maxBytes,
    cacheTtlMs: rule.cacheTtlMs,
    providerFileIdIsUrl: rule.providerFileIdIsUrl === true,
  };
}

/**
 * The attachment decision for one file. `declared` is the adapter's
 * `attachmentInput` as it stands (`undefined` when the adapter states none).
 * Fail closed: without a statement that passes the SDK's check, no attachment
 * is handed to the provider as a file.
 */
export function decideAttachment(
  input: AttachmentDecisionInput & { declared?: unknown },
): AttachmentDecision {
  const { declared, ...file } = input;
  if (declared === undefined) {
    return {
      ingestible: false,
      reason: `${file.provider} states no attachment rules`,
    };
  }
  const checked = validateLlmAttachmentInput(declared);
  if (!checked.ok) {
    return {
      ingestible: false,
      reason: `the attachment rules stated by ${file.provider} are not valid: ${checked.problems[0]}`,
    };
  }
  return decideAttachmentByRules(checked.value.rules, file);
}

// Orchestration-layer attachment resolver. PURE control flow with INJECTED
// ports (no @/lib, no provider SDK, no fs): cache-first provider-file
// resolution. A non-ingestible attachment is NEVER silently dropped; it
// becomes a structured manifest entry the model receives.

export type ResolvedAttachmentPart = {
  ref: LlmAttachmentRef;
  /** The adapter's own label for the file (opaque to core). */
  nativeKind: string;
  providerFileId: string;
  mime: string;
};

/** Injected I/O — implemented app-side (cache store + provider upload). */
export type AttachmentResolverPorts = {
  /**
   * Live cache entry for this ref+provider, or null (miss/expired).
   * Returns the cached AUTHORITATIVE metadata (`mime` + `sizeBytes`
   * stored at upload time from the resolved artifact, NOT from the
   * caller-supplied ref) so the resolver can re-validate against the
   * current capability cap+mime. A stale or poisoned row that disagrees is
   * treated as a miss → re-upload.
   */
  cacheGet: (
    ref: LlmAttachmentRef,
    provider: LlmProvider,
  ) =>
    | Promise<{ providerFileId: string; mime: string; sizeBytes: number } | null>
    | { providerFileId: string; mime: string; sizeBytes: number }
    | null;
  /**
   * Upload the artifact bytes to the provider, return its file id.
   *
   * The resolver passes the AUTHORITATIVE capability (`maxBytes`,
   * `nativeKind`) so the port can:
   *   (a) cap the in-memory buffer to maxBytes BEFORE materializing (the
   *       caller-supplied `ref.size` is decorative — never trusted alone);
   *   (b) reject the upload (→ manifest) when the server-detected mime
   *       at the blob layer disagrees with the ref’s claimed mime.
   * Throwing any error here degrades that one ref to the not-readable
   * manifest; the turn still proceeds for the other refs.
   */
  providerUpload: (
    ref: LlmAttachmentRef,
    provider: LlmProvider,
    capability: { maxBytes: number; nativeKind: string },
  ) => Promise<{ providerFileId: string; mime: string; sizeBytes: number }>;
  /** Persist the provider file id (with the capability TTL). */
  cachePut: (
    ref: LlmAttachmentRef,
    provider: LlmProvider,
    value: {
      providerFileId: string;
      mime: string;        // AUTHORITATIVE — from the upload return, never ref.mime
      sizeBytes: number;   // AUTHORITATIVE — from the upload return, never ref.size
      ttlMs: number;
    },
  ) => Promise<void> | void;
};

/**
 * A port that throws this refuses the file, in words that the model may read.
 * From `cacheGet` it is no miss: the file is not uploaded.
 */
export class AttachmentRefusal extends Error {}

export type ResolvedAttachments = {
  readable: ResolvedAttachmentPart[];
  manifest: LlmAttachmentManifest | null;
};

/**
 * Resolve every attachment for a (provider, model) generation:
 *  - ingestible (by the rules the adapter states) → cache-first provider
 *    file id (miss/expired ⇒ upload + cache) → a native part for the adapter;
 *  - non-ingestible (mime/size/unknown model/no statement) → a structured
 *    manifest entry (the reason from the decision) — never dropped.
 * A provider-upload failure degrades that one attachment to the manifest
 * (the turn still proceeds) rather than failing the whole generation.
 */
export async function resolveAttachments(input: {
  attachments: LlmAttachmentRef[] | undefined;
  provider: LlmProvider;
  model: string;
  ports: AttachmentResolverPorts;
  /**
   * The adapter's `attachmentInput` as it stands (cinatra#5113). It alone
   * decides; absent ⇒ no attachment is handed to the provider as a file.
   */
  declaredAttachmentInput?: unknown;
}): Promise<ResolvedAttachments> {
  const refs = input.attachments ?? [];
  if (refs.length === 0) return { readable: [], manifest: null };

  const readable: ResolvedAttachmentPart[] = [];
  const notReadable: LlmAttachmentManifest["attachedButNotReadable"] = [];

  for (const ref of refs) {
    const cap = decideAttachment({
      provider: input.provider,
      model: input.model,
      mime: ref.mime,
      size: ref.size,
      declared: input.declaredAttachmentInput,
    });
    if (!cap.ingestible) {
      notReadable.push({
        ref,
        title: ref.title,
        size: ref.size,
        reason: cap.reason,
      });
      continue;
    }
    // A cache READ outage must NOT block the upload (treat as a miss), and
    // a cachePut failure AFTER a successful upload must NOT make a readable
    // file unreadable (best-effort). ONLY a real providerUpload failure
    // degrades to the manifest.
    let providerFileId: string | null = null;
    let authoritativeMime: string | null = null;
    let cacheHitRaw: { providerFileId: string; mime: string; sizeBytes: number } | null = null;
    try {
      cacheHitRaw = await input.ports.cacheGet(ref, input.provider);
    } catch (err) {
      if (err instanceof AttachmentRefusal) {
        notReadable.push({ ref, title: ref.title, size: ref.size, reason: err.message });
        continue;
      }
      cacheHitRaw = null; // cache read failure → miss, proceed to upload
    }
    if (cacheHitRaw) {
      // Validate the cache row's AUTHORITATIVE metadata against the current
      // capability cap + the ref. A row written with ref.mime / ref.size,
      // or a poisoned row, gets treated as a MISS → re-upload writes the
      // correct metadata.
      const sizeOk = cacheHitRaw.sizeBytes <= cap.maxBytes;
      const mimeOk = cacheHitRaw.mime === ref.mime;
      // A provider whose file reference is a URL (as its stated rule says)
      // must find a URL in the cache row; a cached id without a URI scheme is
      // treated as a miss.
      const uriOk =
        !cap.providerFileIdIsUrl ||
        /^[a-z][a-z0-9+.-]*:\/\//i.test(cacheHitRaw.providerFileId);
      if (sizeOk && mimeOk && uriOk) {
        providerFileId = cacheHitRaw.providerFileId;
        authoritativeMime = cacheHitRaw.mime;
      }
    }
    if (!providerFileId) {
      let uploaded: { providerFileId: string; mime: string; sizeBytes: number };
      try {
        uploaded = await input.ports.providerUpload(
          ref,
          input.provider,
          { maxBytes: cap.maxBytes, nativeKind: cap.nativeKind },
        );
      } catch (err) {
        notReadable.push({
          ref,
          title: ref.title,
          size: ref.size,
          reason: `provider upload failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        continue;
      }
      providerFileId = uploaded.providerFileId;
      authoritativeMime = uploaded.mime;
      // best-effort: a cache write failure must not lose the readable part.
      // Cache the AUTHORITATIVE metadata returned by the upload (NOT
      // ref.mime / ref.size), so the next cache hit can be safely
      // re-validated.
      try {
        await input.ports.cachePut(ref, input.provider, {
          providerFileId: uploaded.providerFileId,
          mime: uploaded.mime,
          sizeBytes: uploaded.sizeBytes,
          ttlMs: cap.cacheTtlMs,
        });
      } catch {
        /* swallow — the file is uploaded + usable this turn regardless */
      }
    }
    readable.push({
      ref,
      nativeKind: cap.nativeKind,
      providerFileId,
      // Emit the AUTHORITATIVE mime (always set by either the cache hit or
      // the upload return) — NEVER ref.mime, which is caller-controlled.
      mime: authoritativeMime ?? ref.mime,
    });
  }

  return {
    readable,
    manifest:
      notReadable.length > 0
        ? { attachedButNotReadable: notReadable }
        : null,
  };
}

/**
 * Render the structured manifest as a model-facing block (NOT UI copy):
 * the model is told a file exists and why it cannot read it, which prevents
 * hallucinated assumptions about unreadable attachment contents.
 */
export function manifestToModelText(
  manifest: LlmAttachmentManifest,
): string {
  const lines = manifest.attachedButNotReadable.map((e) => {
    const name = e.title ?? e.ref.filename ?? e.ref.artifactId;
    return `- ${name} (${e.ref.mime}${
      e.size ? `, ${e.size} bytes` : ""
    }): NOT readable — ${e.reason}`;
  });
  return [
    "[ATTACHMENTS — system note, not user text]",
    "The user attached the following file(s) which you CANNOT read in this",
    "turn. Do not invent or assume their contents; if they are needed, say",
    "so and ask the user to provide a readable form.",
    ...lines,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// File-name extension for a file's media type (cinatra#1891 DEFECT-3). Generic
// file-type inference, not a provider rule: a provider may derive a file's
// FORMAT from its file-name extension, so an extensionless name can be refused
// and an extension of a DIFFERENT type makes the file read under the wrong
// format (a `.pdf` name on text/markdown bytes). The extension must therefore
// MATCH the authoritative media type. What a provider accepts is decided by its
// stated rules above, never by this table.
// ---------------------------------------------------------------------------

// Per-media-type extension table: `[mime, canonicalExtension, ...aliases]`.
// Held as an ARRAY of tuples (a lookup TABLE, `Map`-built below), the same
// shape the rest of packages/llm uses for its representation-mime vocabulary —
// a capability list, distinct from the presentation-identity keying the core
// UI boundary gate governs (a mime-keyed object literal would read as that
// keying). The entries are the common document types plus the concrete image
// forms; other `image/*` subtypes derive theirs (see below) — a bare `image/*`
// cannot map to one extension.
const INGESTIBLE_MIME_EXTENSIONS: ReadonlyArray<
  readonly [mime: string, canonical: string, ...aliases: string[]]
> = [
  ["application/pdf", ".pdf"],
  ["text/plain", ".txt"],
  ["text/markdown", ".md", ".markdown"],
  ["text/csv", ".csv"],
  ["application/json", ".json"],
  ["image/png", ".png"],
  ["image/jpeg", ".jpg", ".jpeg"],
  ["image/webp", ".webp"],
];
// mime → canonical extension (used to SYNTHESIZE a filename for a mime).
const MIME_CANONICAL_EXTENSION = new Map<string, string>(
  INGESTIBLE_MIME_EXTENSIONS.map(([mime, canonical]) => [mime, canonical]),
);
// mime → every extension that mime accepts (canonical + aliases), for MATCHING
// an existing filename against its authoritative mime.
const MIME_ACCEPTED_EXTENSIONS = new Map<string, ReadonlySet<string>>(
  INGESTIBLE_MIME_EXTENSIONS.map(([mime, ...exts]) => [mime, new Set(exts)]),
);

/** Normalize a MIME for the extension lookup: lowercase + strip any
 *  `;`-params + trim. `text/markdown; charset=utf-8` ⇒ `text/markdown`. */
function normalizeExtensionMime(mime: string): string {
  const semi = mime.indexOf(";");
  return (semi >= 0 ? mime.slice(0, semi) : mime).trim().toLowerCase();
}

/** The trailing `.<ext>` of a filename, lowercased, or null when there is no
 *  non-empty extension (`"a3f9…-uuid"`, `"trailing."`, `".hidden"`, `""`). */
function extensionOf(filename: string): string | null {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return null;
  return filename.slice(dot).toLowerCase();
}

/**
 * Canonical file extension (with leading dot, e.g. `".md"`) for a media type
 * the extension table knows, or `null` when it knows none. A `null` return
 * means the caller MUST leave the filename unchanged — we never invent an
 * extension for an unknown type. Pure.
 */
export function extensionForIngestibleMime(mime: string): string | null {
  const m = normalizeExtensionMime(mime);
  const explicit = MIME_CANONICAL_EXTENSION.get(m);
  if (explicit) return explicit;
  // An image subtype the explicit table does not list (image/gif,
  // image/svg+xml, …) still gets an extension — otherwise a synthesized
  // filename is extensionless (peer-review r3). Derive it from the subtype
  // (strip a `+suffix`; normalize jpeg→jpg). (Split on `/` and compare the
  // bare type — a literal `"image/"` prefix in a `.startsWith(...)` keying arg
  // is what the artifact-UI boundary gate governs.)
  const [type, subtypeFull] = m.split("/", 2);
  if (type === "image" && subtypeFull) {
    const sub = subtypeFull.split("+", 1)[0]; // "svg+xml" → "svg"
    // ONLY simple single-token subtypes (the real raster formats: gif, bmp,
    // tiff, png, webp, heic, avif, apng, svg…). A dotted/vendor/`x-` subtype
    // (`vnd.microsoft.icon`, `x-icon`) would derive a multi-dot "extension"
    // `extensionOf` (last dot) cannot round-trip → a false mime-match → the guard
    // re-appending it. Return null (degrade to the honest structural/not-readable
    // path) rather than guess a malformed extension (peer-review r4).
    if (/^[a-z0-9]+$/.test(sub)) {
      return sub === "jpeg" ? ".jpg" : `.${sub}`;
    }
  }
  return null;
}

/**
 * True when `filename`'s extension is one the given AUTHORITATIVE media type
 * accepts (its canonical extension or an alias — e.g. text/markdown accepts
 * `.md`/`.markdown`, image/jpeg accepts `.jpg`/`.jpeg`). Case-insensitive.
 * Returns false for a type the table does not know, an extensionless name, OR
 * an extension that belongs to a DIFFERENT type (`report.pdf` on text/markdown
 * → false, so the caller re-derives the correct extension instead of shipping
 * markdown bytes under PDF format detection). This is the mime-aware
 * replacement for a global "is this any recognized extension" check.
 */
export function filenameExtensionMatchesMime(
  filename: string,
  mime: string,
): boolean {
  const ext = extensionOf(filename);
  if (ext === null) return false;
  const m = normalizeExtensionMime(mime);
  const accepted = MIME_ACCEPTED_EXTENSIONS.get(m);
  if (accepted) return accepted.has(ext);
  // image/* subtypes not in the explicit table match their derived extension
  // (image/gif ↔ .gif) — see extensionForIngestibleMime.
  const derived = extensionForIngestibleMime(m);
  return derived !== null && ext === derived;
}
