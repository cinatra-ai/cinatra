// The one reader of a declared `cinatra.logo`: a package-relative ".svg" path,
// read inside the package only and inlined as a sanitized data URI. Two callers
// share it, so both roads give the same picture for the same package:
//   - the manifest generator, for an extension that is in the image;
//   - the host (src/lib/extension-install-resolution.ts), for an extension that
//     is installed while the app runs, after its package passed the trust gate.
// Kind-neutral: `cinatra.logo` is a cross-kind key. What the file may hold stands in the
// check package, so a package that passes the check gives a picture here.

import { placeInFolder } from "../../../packages/extensions/check/src/package-files.mjs";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { LOGO_FORM, logoProblem, MAX_LOGO_BYTES, sanitizeSvgToDataUri } from "../../../packages/extensions/check/src/logo-content.mjs";

/**
 * Resolve a DECLARED `cinatra.logo` to `{ dataUri, error }` (cinatra#1482).
 *
 * Containment first, then the sanitizer; and it REPORTS WHY a declared logo did
 * not resolve, so the per-connector `cinatra.logo` rollout cannot degrade
 * SILENTLY. The distinction that matters:
 *
 *   - ABSENT (`undefined` / `null`) → `{ dataUri: null, error: null }`. The
 *     documented default: the host falls back through its client icon map →
 *     catalog icon → vendor logo → kind emblem exactly as before. NOT an error.
 *   - DECLARED but unresolvable (wrong extension, missing file, escapes the
 *     package, unreadable, or REJECTED by the SVG sanitizer) →
 *     `{ dataUri: null, error: "<why>" }`. The author asked for a self-describing
 *     logo and would otherwise get the generic fallback with no signal at all;
 *     the generation gate turns that into a loud build failure.
 *
 * @param {string} packageRoot the directory that holds the package.json
 * @param {unknown} logoRel the raw `cinatra.logo` value
 * @returns {{ dataUri: string | null, error: string | null }}
 */
export function resolveDeclaredLogoInPackage(packageRoot, logoRel) {
  if (logoRel === undefined || logoRel === null) return { dataUri: null, error: null };
  if (typeof logoRel !== "string" || logoRel.trim().length === 0) {
    return {
      dataUri: null,
      error:
        `cinatra.logo must be a non-empty package-relative ".svg" path ` +
        `(got ${typeof logoRel === "string" ? "an empty/blank string" : typeof logoRel})`,
    };
  }
  // NOTE (codex round-1): resolution runs on the RAW value, exactly as before —
  // `trim()` is used only for the emptiness + ".svg" suffix checks, which is
  // what the pre-#1482 function did. Trimming the path before `resolve` would
  // silently START resolving `" ./logo.svg "` (a declaration that used to fail);
  // that stays a failure, now with a reason instead of a silent null.
  const rel = logoRel;
  if (!rel.trim().toLowerCase().endsWith(".svg")) {
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" is not a ".svg" path — the host inlines a sanitized SVG, no other format is read`,
    };
  }
  const pkgRoot = resolve(/* turbopackIgnore: true */ packageRoot);
  const place = placeInFolder(pkgRoot, rel);
  // Lexical containment first (cheap reject of `../` escapes).
  if (!place.inside) {
    return { dataUri: null, error: `cinatra.logo "${rel}" escapes the package directory` };
  }
  // "./": on Windows a name such as "C:logo.svg" would be read as a drive.
  const abs = resolve(/* turbopackIgnore: true */ pkgRoot, `./${place.rel}`);
  let realRoot;
  let realAbs;
  try {
    realRoot = realpathSync(pkgRoot);
    realAbs = realpathSync(abs); // follows symlinks — then re-check containment
  } catch {
    // realpath fails for a missing path AND for an unreadable/permission-denied
    // one (codex round-2) — say both rather than assert the file is absent.
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" does not resolve to a readable file inside the package`,
    };
  }
  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + sep)) {
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" resolves (through a symlink) outside the package directory`,
    };
  }
  let svg;
  try {
    // Size and file type are read before the content: an installed package is
    // untrusted, so an oversize file is never loaded and a pipe never opened.
    const stat = statSync(realAbs);
    if (!stat.isFile()) throw new Error("not a regular file");
    svg = stat.size > MAX_LOGO_BYTES ? null : readFileSync(realAbs);
  } catch {
    return { dataUri: null, error: `cinatra.logo "${rel}" could not be read` };
  }
  const dataUri = sanitizeSvgToDataUri(svg);
  if (dataUri === null) {
    return {
      dataUri: null,
      error:
        `cinatra.logo "${rel}" was REJECTED by the SVG sanitizer — ${logoProblem(svg)} The file must be ${LOGO_FORM}`,
    };
  }
  return { dataUri, error: null };
}
