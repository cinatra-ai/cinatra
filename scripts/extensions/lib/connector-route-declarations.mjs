// The two route declarations of a connector: `cinatra.webhooks` (cinatra#340) and
// `cinatra.streams` (cinatra#344), and the rules that judge them.
//
// Read by the manifest generator (scripts/extensions/generate-extension-manifest.mjs,
// for the packages present at build) and by the host for a connector installed at
// run time (src/lib/runtime-installed-declarations.ts, cinatra#5459), so both
// judge a declaration with the same rule and the same sentence.
//
// Plain JavaScript with no imports: the generator runs before any install.

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

const WEBHOOK_HOOK_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WEBHOOK_FACTORY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WEBHOOK_HANDLER_SUBPATH_RE = /^\.\/[A-Za-z0-9._/-]+$/;
const WEBHOOK_SEGMENT_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function validateWebhooksDeclaration(pkgName, w) {
  const errors = [];
  const at = `${pkgName} cinatra.webhooks`;
  if (!isObj(w)) return [`${at}: must be an object`];
  if (!Array.isArray(w.hooks) || w.hooks.length === 0) {
    return [`${at}.hooks: must be a non-empty array`];
  }
  const seen = new Set();
  w.hooks.forEach((h, i) => {
    const hat = `${at}.hooks[${i}]`;
    if (!isObj(h)) {
      errors.push(`${hat}: must be an object`);
      return;
    }
    if (typeof h.id !== "string" || !WEBHOOK_HOOK_ID_RE.test(h.id)) {
      errors.push(`${hat}.id: must be a kebab-case hook id`);
    } else if (seen.has(h.id)) {
      errors.push(`${hat}.id: duplicate hook id "${h.id}" within ${pkgName}`);
    } else {
      seen.add(h.id);
    }
    if (typeof h.handler !== "string" || !WEBHOOK_HANDLER_SUBPATH_RE.test(h.handler)) {
      errors.push(`${hat}.handler: must be a package-relative subpath (e.g. "./src/webhooks/post")`);
    }
    if (typeof h.factory !== "string" || !WEBHOOK_FACTORY_RE.test(h.factory)) {
      errors.push(`${hat}.factory: must be a non-empty identifier`);
    }
    if (h.label !== undefined && (typeof h.label !== "string" || !h.label.trim())) {
      errors.push(`${hat}.label: must be a non-empty string when present`);
    }
    if (h.rejectStatus !== undefined) {
      if (!Number.isInteger(h.rejectStatus) || h.rejectStatus < 400 || h.rejectStatus > 499) {
        errors.push(`${hat}.rejectStatus: must be an integer 400-499 when present`);
      }
    }
    if (h.schemaVersion !== undefined) {
      if (!Number.isInteger(h.schemaVersion) || h.schemaVersion < 1) {
        errors.push(`${hat}.schemaVersion: must be a positive integer when present`);
      }
    }
  });
  return errors;
}

/**
 * The `<vendor>` and `<slug>` URL segments of a webhook-bearing package: the npm
 * scope and the package name, each kebab-case. `null` when the name does not
 * derive them (no silent remap).
 */
export function webhookSegmentsOfPackageName(packageName) {
  const m = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!m || !WEBHOOK_SEGMENT_RE.test(m[1]) || !WEBHOOK_SEGMENT_RE.test(m[2])) return null;
  return { vendor: m[1], slug: m[2] };
}

/** Derive a default human label from a kebab-case hook id (title-case words). */
export function deriveWebhookLabel(id) {
  return id
    .split("-")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

const STREAM_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STREAM_HANDLER_SUBPATH_RE = /^\.\/[A-Za-z0-9._/-]+$/;
const STREAM_FACTORY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function validateStreamsDeclaration(pkgName, decl) {
  const errors = [];
  const at = `${pkgName} cinatra.streams`;
  if (!isObj(decl)) return [`${at}: must be an object`];
  if (!Array.isArray(decl.streams) || decl.streams.length === 0) {
    return [`${at}.streams: must be a non-empty array`];
  }
  const seen = new Set();
  decl.streams.forEach((s, i) => {
    const sat = `${at}.streams[${i}]`;
    if (!isObj(s)) {
      errors.push(`${sat}: must be an object`);
      return;
    }
    if (typeof s.streamSlug !== "string" || !STREAM_SLUG_RE.test(s.streamSlug)) {
      errors.push(`${sat}.streamSlug: must be a kebab-case slug`);
    } else if (seen.has(s.streamSlug)) {
      errors.push(`${sat}.streamSlug: duplicate slug "${s.streamSlug}" within ${pkgName}`);
    } else {
      seen.add(s.streamSlug);
    }
    if (typeof s.label !== "string" || !s.label.trim()) {
      errors.push(`${sat}.label: must be a non-empty string`);
    }
    if (typeof s.handler !== "string" || !STREAM_HANDLER_SUBPATH_RE.test(s.handler)) {
      errors.push(`${sat}.handler: must be a package-relative subpath (e.g. "./src/streams/run")`);
    }
    if (typeof s.factory !== "string" || !STREAM_FACTORY_RE.test(s.factory)) {
      errors.push(`${sat}.factory: must be a non-empty identifier`);
    }
    if (s.resume !== undefined && typeof s.resume !== "boolean") {
      errors.push(`${sat}.resume: must be a boolean when present`);
    }
  });
  return errors;
}
