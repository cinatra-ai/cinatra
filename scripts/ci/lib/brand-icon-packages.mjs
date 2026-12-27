// The packages whose icons are vendor marks, for the rule `brand-icon-import-in-core` of
// scripts/ci/core-extension-border-gate.mjs (cinatra#4517). See the rule's section in
// docs/internals/contracts/core-extension-border.md.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Packages that hold vendor marks and nothing else: every import of one is a vendor mark. */
const MARK_PACKAGES = ["@icons-pack/react-simple-icons", "simple-icons"];

/** The entry of react-icons that holds vendor marks and nothing else (Simple Icons). */
const MARK_ENTRIES = new Set(["react-icons/si"]);

/** The entries of react-icons that hold Font Awesome: brand icons beside generic ones. */
const MIXED_ENTRIES = new Set(["react-icons/fa", "react-icons/fa6"]);

/** The entry of react-icons that draws Font Awesome again, its names with `Lia` for `Fa`. */
const LINE_AWESOME_ENTRY = "react-icons/lia";

/** What a specifier names, or null when it is no brand icon package: `set`, the package or entry;
 *  `mark`, the one icon a per-icon path names (`<package>/icons/SiGithub.mjs`), else null; `mixed`,
 *  whether the set also holds generic icons. */
export function brandIconSource(specifier) {
  if (MARK_ENTRIES.has(specifier)) return { set: specifier, mark: null, mixed: false };
  if (MIXED_ENTRIES.has(specifier) || specifier === LINE_AWESOME_ENTRY) return { set: specifier, mark: null, mixed: true };
  const set = MARK_PACKAGES.find((p) => specifier === p || specifier.startsWith(`${p}/`));
  if (!set) return null;
  const icon = /^\/icons\/([^/]+?)(?:\.[a-z]+)?$/.exec(specifier.slice(set.length));
  return { set, mark: icon ? icon[1] : null, mixed: false };
}

/** The names up to the end of the first run of names that start with a digit. */
function leadingBlock(names) {
  const digit = (n) => /^Fa\d/.test(n);
  let end = names.findIndex(digit);
  while (end >= 0 && end < names.length && digit(names[end])) end += 1;
  return new Set(names.slice(0, Math.max(end, 0)));
}

/** The brand icons among `names`, the exports of a Font Awesome entry of react-icons in file order.
 *  react-icons writes the entry folder by folder: Font Awesome's `brands`, then `solid`, then
 *  `regular` (`FaReg...`), each from Z to A with the names that start with a digit last. So the
 *  brands are the names up to the end of the first run of names that start with a digit. The order is
 *  not a documented property of the package, so the result is checked against what the styles say of
 *  themselves, and a list that does not hold fails closed: Font Awesome draws no brand but its own
 *  logo in the regular style, so no other brand `FaX` has a `FaRegX`; well-known brands and generic
 *  icons stand on their own side; and a name that `otherNames`, the exports of the other Font Awesome
 *  entry, also has stands on the same side there. */
export function fontAwesomeBrands(names, entry, otherNames) {
  const brands = leadingBlock(names);
  const all = new Set(names);
  const others = new Set(otherNames);
  const otherBrands = leadingBlock(otherNames);
  const sound =
    names.every((n) => !others.has(n) || brands.has(n) === otherBrands.has(n)) &&
    [...brands].every((n) => n.startsWith("FaFontAwesome") || !all.has(n.replace(/^Fa/, "FaReg"))) &&
    ["FaAws", "FaGithub", "FaLinkedin", "FaWordpress", "FaYoutube"].every((n) => brands.has(n)) &&
    ["FaArrowRight", "FaUser", "FaCircle", "FaXRay"].every((n) => all.has(n) && !brands.has(n));
  if (!sound) {
    throw new Error(
      `[core-extension-border] the brand icons of ${entry} cannot be told from its generic ones (the order of the installed ` +
        "package changed) — the brand-icon-import-in-core rule fails closed; see scripts/ci/lib/brand-icon-packages.mjs",
    );
  }
  return brands;
}

/** The names a Font Awesome entry exports, in file order, from the type declarations of the installed
 *  react-icons, a dependency of the root package (no network). A package that is not installed fails
 *  closed. */
function installedNames(entry) {
  let text;
  try {
    text = readFileSync(join(REPO_ROOT, "node_modules", entry, "index.d.ts"), "utf8");
  } catch (e) {
    throw new Error(`[core-extension-border] ${entry} is not installed, so its brand icons cannot be read — failing closed (${e.message})`);
  }
  return [...text.matchAll(/^export declare const (\w+): IconType;/gm)].map((m) => m[1]);
}

const brandsByEntry = new Map();

/** The brand icons of one Font Awesome entry of the installed react-icons, checked against the other;
 *  of Line Awesome, the names of the brands of both. */
export function installedFontAwesomeBrands(entry) {
  if (entry === LINE_AWESOME_ENTRY) {
    return new Set([...MIXED_ENTRIES].flatMap((fa) => [...installedFontAwesomeBrands(fa)].map((n) => `Lia${n.slice(2)}`)));
  }
  if (!brandsByEntry.has(entry)) {
    const [other] = [...MIXED_ENTRIES].filter((e) => e !== entry);
    brandsByEntry.set(entry, fontAwesomeBrands(installedNames(entry), entry, installedNames(other)));
  }
  return brandsByEntry.get(entry);
}
