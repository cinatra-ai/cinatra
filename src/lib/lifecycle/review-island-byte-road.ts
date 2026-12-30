import "server-only";

// ---------------------------------------------------------------------------
// THE BYTE ROAD'S ADOPTION — wave 3 of `PLAN: Agents Lifecycle (D) — Review`
// (cinatra#3091, epic #3087).
//
// THE PLAN'S OWN WORDS, §6.7: "Inside a third-party application every media
// display paints nothing until wave 3 retrofits it: the byte capability and its
// serving route landed with the sibling epic's W3 — sealed to the gate, the
// artifact and the revision — and wave 3 is the displays' adoption of them, not
// their construction. Displays never fetch host routes on their own after wave
// 3."
//
// SO THIS MODULE CONSTRUCTS NOTHING. The capability, its seal, its five-minute
// life and its serving route all exist; they simply had no caller. This is the
// caller: one minter, closed over ONE reader and ONE gate, that answers a pinned
// (artifact, revision) pair with the two addresses a display may paint from.
//
// A REFERENCE, NEVER A BYTE. Nothing here opens a blob, decodes a stream or
// buffers a payload. The minter's whole input is two identifiers and its whole
// output is a URL, so a byte of the reviewed work cannot enter this module, the
// props snapshot built from it, or anything assembled downstream from that
// snapshot. `assertNoInlineBytesInRendererProps` on the props contract is the
// machine-checked half of that sentence; this module's shape is the other half.
//
// WHICH FORMS TRAVEL HERE is read from what the display packages declare
// (cinatra#4847): core names no form. `isByteRoadForm` states the rule. The
// content channel carries the text forms, so the two roads divide the forms
// between them and no form is on both.
// ---------------------------------------------------------------------------

import {
  isScriptCapableForm,
  representationMatchSpecificity,
} from "@cinatra-ai/objects/artifact-renderer-registry";

import { baseMime, isJsonDocumentMime, isTextProjectionForm } from "@/lib/artifacts/artifact-text-forms";
import { GENERATED_ARTIFACT_RENDERERS } from "@/lib/generated/artifact-renderers";
import {
  mintReviewIslandByteCapability,
  reviewIslandByteUrl,
  type IslandByteDisposition,
} from "@/lib/lifecycle/review-island-byte-capability";

/** The standard's name for content of unknown type (RFC 2046, section 4.5.1). */
const UNKNOWN_CONTENT_FORM = "application/octet-stream";

/**
 * Whether a file of this form gets the two sealed addresses:
 *   - its form says what it is;
 *   - it cannot run script;
 *   - the content channel does not carry it: neither a text form nor a JSON
 *     document, whether or not an installed type declares that document;
 *   - a renderer that is built into this image declares it: as the stored form,
 *     parameters included, which is what the renderer lookup compares; as the form
 *     without its parameters; or as a family (`<type>/*`). The catch-all of every
 *     form declares none.
 */
export function isByteRoadForm(mime: string | null | undefined): boolean {
  if (typeof mime !== "string") return false;
  const form = baseMime(mime);
  if (form === UNKNOWN_CONTENT_FORM) return false;
  if (isScriptCapableForm(form)) return false;
  if (isJsonDocumentMime(form) || isTextProjectionForm(form)) return false;
  return Object.values(GENERATED_ARTIFACT_RENDERERS).some(({ representations }) =>
    representations.some((declared) => declared !== "*/*" && [mime, form].some((asked) => representationMatchSpecificity(declared, asked) >= 0)),
  );
}

/** The verified island reader a byte capability is minted for. */
export interface IslandBytePrincipal {
  orgId: string;
  userId: string;
  /** The `cwu_` token's own id — the capability's revocation handle. */
  jti: string;
  siteId: string;
  client: string;
  instanceId: string;
  /** The widget agent the token is bound to — re-checked live at serve time. */
  agentSlug: string;
}

/** The two addresses one pinned revision is painted and saved from. */
export interface IslandArtifactByteUrls {
  preview: string | null;
  download: string | null;
}

/**
 * How a surface addresses one pinned revision's bytes.
 *
 * A FUNCTION, not a flag, for the reason the capture pair's minter is one: the
 * props builder must stay unable to construct an island address by itself. It
 * transports whatever the surface's minter returns and has no idea a capability
 * exists.
 */
export type ArtifactByteUrlMinter = (input: {
  artifactId: string;
  representationRevisionId: string;
  /** The pinned revision's stored form. Not every form is on the road
   *  (`isByteRoadForm`), so the minter has to be told which one it looks at. */
  mime: string | null;
}) => IslandArtifactByteUrls | null;

/**
 * Build the byte minter for ONE reader on ONE gate.
 *
 * Exported on its own because it is the whole trust statement of the mint half:
 * every field except the target's own two ids is FIXED by the closure, so a
 * loader walking a gate's pinned set cannot vary the principal, the site or the
 * gate between two panels.
 *
 * MINTING IS NOT AUTHORIZING. The serving path re-proves the live `cwu_` row,
 * live run READ access and the gate's own frozen pinned set before a byte is
 * read; a capability minted for a target the reader may not see produces an
 * address that 404s. The caller still authorizes first — that is the surface's
 * job — but a mistake there is contained rather than exploitable.
 *
 * A capability that cannot be sealed degrades to `null`, so the display draws
 * its named gap and never a broken picture.
 */
export function buildIslandArtifactByteMinter(params: {
  principal: IslandBytePrincipal;
  runId: string;
  reviewTaskId: string;
  /** A publish row's road (cinatra#4738 round 2): `reviewTaskId` is the row's subject key. Absent ⇒ a gate. */
  subject?: "publish-decision";
}): ArtifactByteUrlMinter {
  const { principal, runId, reviewTaskId, subject } = params;
  const seal = (
    artifactId: string,
    representationRevisionId: string,
    disposition: IslandByteDisposition,
  ): string | null => {
    const sealed = mintReviewIslandByteCapability({
      orgId: principal.orgId,
      userId: principal.userId,
      jti: principal.jti,
      siteId: principal.siteId,
      client: principal.client,
      instanceId: principal.instanceId,
      agentSlug: principal.agentSlug,
      runId,
      reviewTaskId,
      artifactId,
      representationRevisionId,
      disposition,
      ...(subject ? { subject } : {}),
    });
    return sealed ? reviewIslandByteUrl(sealed) : null;
  };
  return ({ artifactId, representationRevisionId, mime }) => {
    // THE PARTITION IS ENFORCED HERE, not merely described above. The plan puts
    // the byte capability behind the displays that need the bytes, and the
    // three browser fetchers' forms travel the content channel
    // under its cap instead. Minting for every file-backed revision would hand
    // a json, csv or cms-fields display a sealed capability to the FULL raw
    // revision beside its capped projection — a wider grant than the wave
    // authorizes, arrived at by omission. A form off the road gets no island
    // address and falls back to the session one, which is exactly what it had.
    if (!isByteRoadForm(mime)) return null;
    return {
      // TWO SEALED ADDRESSES, never one address with a switch. The disposition
      // is part of the seal precisely so a preview cannot be edited into a
      // download.
      preview: seal(artifactId, representationRevisionId, "preview"),
      download: seal(artifactId, representationRevisionId, "download"),
    };
  };
}
