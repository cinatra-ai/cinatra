// The packages whose icons are vendor marks, for the rule `brand-icon-import-in-core` of
// scripts/ci/core-extension-border-gate.mjs (cinatra#4517). See the rule's section in
// docs/internals/contracts/core-extension-border.md.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Packages that hold vendor marks and nothing else: every import of one is a vendor mark. */
const MARK_PACKAGES = ["@icons-pack/react-simple-icons", "simple-icons"];

/** The entry of react-icons that holds vendor marks and nothing else (Simple Icons). */
const MARK_ENTRIES = new Set(["react-icons/si"]);

/** The entries of react-icons that hold Font Awesome: brand icons beside generic ones. */
const FONT_AWESOME_ENTRIES = new Set(["react-icons/fa", "react-icons/fa6"]);

/** The entries of react-icons that draw things and hold no vendor mark: every import of one passes,
 *  and the words of their icon names are ordinary words for the reading of the other entries. */
const DRAWING_ENTRIES = new Set(["react-icons/gi", "react-icons/hi", "react-icons/hi2", "react-icons/wi"]);

/** The entries of react-icons that are sets of logos (Devicons): there a brand name is a mark also where
 *  the package uses the word for a thing. Every other entry is a general drawing set. */
const LOGO_ENTRIES = new Set(["react-icons/di"]);

/** An icon entry of react-icons; `react-icons/lib` holds the code the entries share, no icon. */
const isIconEntry = (specifier) => /^react-icons\/[a-z0-9]+$/.test(specifier) && specifier !== "react-icons/lib";

/** What a specifier names, or null when it is no brand icon package: `set`, the package or entry;
 *  `mark`, the one icon a per-icon path names (`<package>/icons/SiGithub.mjs`), else null; `mixed`,
 *  whether the set also holds generic icons. */
export function brandIconSource(specifier) {
  if (MARK_ENTRIES.has(specifier)) return { set: specifier, mark: null, mixed: false };
  if (isIconEntry(specifier)) return DRAWING_ENTRIES.has(specifier) ? null : { set: specifier, mark: null, mixed: true };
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

/** The brand icons of one Font Awesome entry of the installed react-icons, checked against the other. */
export function installedFontAwesomeBrands(entry) {
  if (!brandsByEntry.has(entry)) {
    const [other] = [...FONT_AWESOME_ENTRIES].filter((e) => e !== entry);
    brandsByEntry.set(entry, fontAwesomeBrands(installedNames(entry), entry, installedNames(other)));
  }
  return brandsByEntry.get(entry);
}

// The other entries of react-icons (Bootstrap, Flat Color, Remix and the rest) mark no icon as a
// brand, so a brand icon is told from its name and from what the package itself says of that name.

/** The words of an icon name: `AiOutlineOpenAI` -> Ai, Outline, Open, AI. */
const wordsOf = (name) => name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g) ?? [];

/** Words of an icon name that name a drawing style, not the thing drawn. */
const STYLE_WORDS = /^(fill|filled|line|outline|outlined|sharp|thin|light|bold|duotone|regular|solid|square|circle|circular|md|alt|mark)$/i;

/** Brand names that are also the name of an everyday thing a set draws by that one word. They pass
 *  unless their set labels them (a stated limit). */
const EVERYDAY_GLYPHS = new Set(["bento", "capacitor", "hive", "spectrum", "tapas", "toll"]);

/** A heading level, a key or a resolution (`H3`, `F5`, `2K`): no mark unless labelled. */
const SIGN = /^([a-z][0-9]+|[0-9]+[a-z])$/;

/** The words of an icon name after the prefix of its entry, without the style words. A name of style
 *  words alone keeps its first word: `RiLineFill` is `Line`, the messaging product. */
const thingWords = (name, prefix) => {
  const words = wordsOf(name.slice(prefix.length));
  const things = words.filter((w) => !STYLE_WORDS.test(w));
  return things.length ? things : words.slice(0, 1);
};

/** The prefix all names of one entry share (`Bs`, `Io`, `Tfi`). */
const prefixOf = (names) =>
  names.reduce((prefix, name) => {
    let i = 0;
    while (i < prefix.length && prefix[i] === name[i]) i += 1;
    return prefix.slice(0, i);
  }, names[0] ?? "");

/** An icon name as `{ label, thing }`: the word by which a set says it is a mark (`Brand` or `Logo`
 *  anywhere, `Social` or `Vendor` in front), or null, and the other words in lower case. */
function readName(name, prefix) {
  const words = thingWords(name, prefix);
  const at = words.findIndex((w, i) => w === "Brand" || w === "Logo" || (i === 0 && (w === "Social" || w === "Vendor")));
  return { label: at < 0 ? null : words[at], thing: words.filter((_, i) => i !== at).map((w) => w.toLowerCase()) };
}

/** `thing` as one name, and the same without a variant number at its end (`Linkedin2`). */
const spellings = (thing) => [thing.join(""), thing.join("").replace(/[0-9]+$/, "")].filter(Boolean);

/** Whether a brand name of the two sources that hold brands alone spells `thing`. */
const isNamed = (thing, { fontAwesome, simple }) => spellings(thing).some((s) => fontAwesome.has(s) || simple.has(s));

/** An unlabelled icon that is a mark: one of Font Awesome's brands, or a Simple Icons name that the
 *  package uses for no ordinary thing. */
const isUnlabelledMark = (thing, { marks, ordinary }) => {
  const spelled = spellings(thing);
  if (spelled.some((s) => EVERYDAY_GLYPHS.has(s) || SIGN.test(s))) return false;
  return spelled.some((s) => marks.fontAwesome.has(s) || (marks.simple.has(s) && !ordinary.has(s)));
};

/** Whether the icon `name` of an entry with the name prefix `prefix` is a vendor mark. A labelled
 *  icon: `Brand` always; the other labels when the name is a brand name or holds a word the package
 *  uses for no thing (Ionicons also labels currency signs `Logo`). An unlabelled icon: none in an
 *  entry that labels its marks (`labels`), else isUnlabelledMark; and in a general drawing set (no
 *  `logoSet`) a name the package draws a thing by (`things`) is that thing (`LuApple`, a fruit). */
export function isBrandName(name, prefix, { labels, logoSet, ...vocabulary }) {
  const { label, thing } = readName(name, prefix);
  if (label === "Brand") return true;
  if (label) return isNamed(thing, vocabulary.marks) || thing.some((w) => !vocabulary.ordinary.has(w));
  if (labels || !isUnlabelledMark(thing, vocabulary)) return false;
  return Boolean(logoSet) || !spellings(thing).some((s) => vocabulary.things.has(s));
}

/** What the installed package says of icon names: `marks`, the brand names of its two sources that
 *  hold brands alone (Font Awesome's brands; `react-icons/si`, Simple Icons); `things`, the words of
 *  the sources that draw things, the drawing entries and Font Awesome's other styles; and `ordinary`,
 *  `things` with the words of every longer unlabelled name of another entry. A drawing entry that
 *  holds a labelled or a well-known mark fails closed. */
function iconVocabulary() {
  const fontAwesome = new Set();
  const things = new Set();
  const ordinary = new Set();
  const simple = new Set(installedNames("react-icons/si").map((n) => n.slice(2).toLowerCase()));
  for (const entry of FONT_AWESOME_ENTRIES) {
    const brands = installedFontAwesomeBrands(entry);
    for (const name of installedNames(entry)) {
      const words = thingWords(name, name.startsWith("FaReg") ? "FaReg" : "Fa").map((w) => w.toLowerCase());
      if (brands.has(name)) fontAwesome.add(words.join(""));
      else for (const w of words) things.add(w);
    }
  }
  const root = join(REPO_ROOT, "node_modules", "react-icons");
  const entries = readdirSync(root)
    .filter((d) => existsSync(join(root, d, "index.d.ts")))
    .map((d) => `react-icons/${d}`)
    .filter((e) => isIconEntry(e) && !FONT_AWESOME_ENTRIES.has(e) && !MARK_ENTRIES.has(e));
  for (const entry of entries) {
    const names = installedNames(entry);
    const prefix = prefixOf(names);
    const drawing = DRAWING_ENTRIES.has(entry);
    for (const name of names) {
      const { label, thing } = readName(name, prefix);
      if (drawing && (label === "Brand" || label === "Logo" || /^(github|google|youtube|linkedin|wordpress)$/.test(thing.join("")))) {
        throw new Error(
          `[core-extension-border] ${entry} holds the vendor mark ${name}, so it is no drawing entry any more — failing closed; ` +
            "see scripts/ci/lib/brand-icon-packages.mjs",
        );
      }
      const counted = thing.filter((w) => !/^[0-9]+$/.test(w));
      if (drawing) for (const w of counted) things.add(w);
      else if (!label && counted.length > 1) for (const w of counted) ordinary.add(w);
    }
  }
  for (const w of things) ordinary.add(w);
  return { marks: { fontAwesome, simple }, things, ordinary };
}

let installedVocabulary = null;
const entryReadings = new Map();

/** One other entry of the installed react-icons: its name prefix, and whether it labels its marks,
 *  read from the entry itself: more of its brand names stand with a label than without one. */
function entryReading(entry, vocabulary) {
  if (!entryReadings.has(entry)) {
    const names = installedNames(entry);
    const prefix = prefixOf(names);
    let labelled = 0;
    let unlabelled = 0;
    for (const name of names) {
      const { label, thing } = readName(name, prefix);
      if (label && isNamed(thing, vocabulary.marks)) labelled += 1;
      else if (!label && isUnlabelledMark(thing, vocabulary)) unlabelled += 1;
    }
    entryReadings.set(entry, { prefix, labels: labelled > unlabelled });
  }
  return entryReadings.get(entry);
}

/** Whether the icon `name` of the react-icons entry `entry` is a vendor mark: in a Font Awesome entry
 *  by Font Awesome's own brands, in every other entry by isBrandName. */
export function installedBrandIcon(entry, name) {
  if (FONT_AWESOME_ENTRIES.has(entry)) return installedFontAwesomeBrands(entry).has(name);
  installedVocabulary ??= iconVocabulary();
  const { prefix, labels } = entryReading(entry, installedVocabulary);
  return isBrandName(name, prefix, { ...installedVocabulary, labels, logoSet: LOGO_ENTRIES.has(entry) });
}
