import type { LlmAttachmentRule } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
// The check is imported from the SDK module the provider registry already
// loads (the adapter contract re-exports it), so the routes reach no further
// module (route-graph ratchet).
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import type { LlmAttachmentRef, LlmAttachmentManifest } from "../types";
import {
  resolveAttachmentCapability,
  type LlmProviderId,
} from "./capability-registry";

// ---------------------------------------------------------------------------
// The attachment decision (cinatra#5113). PURE: no I/O. The provider id and
// the native kind are opaque strings here: this decision names no provider
// and interprets no native kind.
//
// An adapter that states `attachmentInput` is decided by its rules alone,
// after the SDK's check (a value that fails it hands no attachment to the
// provider as a file). An adapter that states nothing is decided by the core
// rules of `capability-registry.ts`, as before; those leave once the provider
// connectors state theirs (later steps of cinatra#5113).
// ---------------------------------------------------------------------------

export type AttachmentDecision =
  | {
      ingestible: true;
      nativeKind: string;
      maxBytes: number;
      cacheTtlMs: number;
      /**
       * Set only when the decision came from rules the adapter stated: whether
       * the provider's file reference is a URL. Absent on the core-rules path.
       */
      providerFileIdIsUrl?: boolean;
    }
  | { ingestible: false; reason: string };

export type AttachmentDecisionInput = {
  provider: string;
  model: string;
  mime: string;
  /** Omitted ⇒ the size check is skipped (the caller still caps the blob). */
  size?: number;
};

/** Lowercase the letters A-Z only: the case folding a `/^…/i` pattern without
 *  the `u` flag applies to an ASCII pattern. */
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
 * The decision by rules already checked by `validateLlmAttachmentInput`. The
 * reasons have the same wording as the core rules give.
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
 */
export function decideAttachment(
  input: AttachmentDecisionInput & { declared?: unknown },
): AttachmentDecision {
  const { declared, ...file } = input;
  if (declared === undefined) {
    // The core rules know a closed set of ids; any other id finds no rule.
    return resolveAttachmentCapability({
      ...file,
      provider: file.provider as LlmProviderId,
    });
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
    provider: LlmProviderId,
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
    provider: LlmProviderId,
    capability: { maxBytes: number; nativeKind: string },
  ) => Promise<{ providerFileId: string; mime: string; sizeBytes: number }>;
  /** Persist the provider file id (with the capability TTL). */
  cachePut: (
    ref: LlmAttachmentRef,
    provider: LlmProviderId,
    value: {
      providerFileId: string;
      mime: string;        // AUTHORITATIVE — from the upload return, never ref.mime
      sizeBytes: number;   // AUTHORITATIVE — from the upload return, never ref.size
      ttlMs: number;
    },
  ) => Promise<void> | void;
};

export type ResolvedAttachments = {
  readable: ResolvedAttachmentPart[];
  manifest: LlmAttachmentManifest | null;
};

/**
 * Resolve every attachment for a (provider, model) generation:
 *  - ingestible (capability registry) → cache-first provider file id
 *    (miss/expired ⇒ upload + cache) → a native part for the adapter;
 *  - non-ingestible (mime/size/unknown) → a structured manifest entry
 *    (the reason from the capability registry) — never dropped.
 * A provider-upload failure degrades that one attachment to the manifest
 * (the turn still proceeds) rather than failing the whole generation.
 */
export async function resolveAttachments(input: {
  attachments: LlmAttachmentRef[] | undefined;
  provider: LlmProviderId;
  model: string;
  ports: AttachmentResolverPorts;
  /**
   * The adapter's `attachmentInput` as it stands (cinatra#5113). Stated ⇒ it
   * alone decides; absent ⇒ the core rules decide, as before.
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
    } catch {
      cacheHitRaw = null; // cache read failure → miss, proceed to upload
    }
    if (cacheHitRaw) {
      // Validate the cache row's AUTHORITATIVE metadata against the current
      // capability cap + the ref. A row written with ref.mime / ref.size,
      // or a poisoned row, gets treated as a MISS → re-upload writes the
      // correct metadata.
      const sizeOk = cacheHitRaw.sizeBytes <= cap.maxBytes;
      const mimeOk = cacheHitRaw.mime === ref.mime;
      // A provider whose file reference is a URL must find a URL in the
      // cache row; a cached id without a URI scheme is treated as a miss.
      // Stated rules say so themselves; without them the core rule holds:
      // Gemini cache rows must hold the provider file URI.
      const urlRequired = cap.providerFileIdIsUrl ?? input.provider === "gemini";
      const uriOk =
        !urlRequired ||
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
