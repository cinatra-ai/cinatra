// Words of extension families in the texts of core screens (cinatra#8997).
// See ../core-declared-value-gate.md, "Family words".

import ts from "typescript";

import { parseSource } from "../../ci/core-extension-border-gate.mjs";

/** Declared words that core uses for a thing of its own, or that are ordinary English.
 *  Each word stands for its singular and its plural, except with `only: "singular"`. */
export const GENERAL_WORDS = [
  { word: "artifact", reason: "core keeps artifacts of every type and has a page for them" },
  { word: "run", reason: "core runs agents and shows each run" },
  { word: "connector", reason: "a kind of extension that core installs and lists" },
  { word: "account", reason: "the account a person signs in with" },
  { word: "thread", reason: "a conversation in core's chat" },
  { word: "audit", reason: "core's own audit log" },
  { word: "profile", reason: "the profile of a person or a vendor" },
  { word: "destination", reason: "the destination class in core's review policy" },
  { word: "recipient", reason: "who receives an invitation or an email that core sends" },
  { word: "email", reason: "a person's address, and the email that core sends" },
  { word: "created by run", reason: "core records which run made an item" },
  { word: "latest representation revision", reason: "core's own record of the versions of an item" },
  { word: "external", reason: "ordinary English" },
  { word: "body", reason: "ordinary English for the main part of a text" },
  { word: "contract", reason: "ordinary English for an agreed form between two programs" },
  { word: "screenshot", reason: "ordinary English for a picture of a screen" },
  { word: "guide", reason: "ordinary English for instructions" },
  { word: "post", only: "singular", reason: "also a verb and an HTTP method" },
  { word: "contact", only: "singular", reason: "also a verb, as in \"Contact your administrator\"" },
  { word: "company", only: "singular", reason: "ordinary English, as in \"Company name\"" },
];

/** Attributes and object keys whose text a person reads or hears. */
export const TEXT_NAMES = [
  "title", "subtitle", "heading", "label", "description", "placeholder", "hint", "tooltip", "caption", "blurb",
  "badge", "message", "text", "body", "error", "alt", "aria-label", "aria-description", "aria-roledescription",
  "aria-placeholder", "aria-valuetext",
];
export const TEXT_NAME_ENDINGS = ["Title", "Label", "Description", "Placeholder", "Message", "Text"];

const isTextName = (name) => TEXT_NAMES.includes(name) || TEXT_NAME_ENDINGS.some((end) => name.endsWith(end));

const plain = (text) => text.split(/[^\p{L}\p{Nd}]+/u).filter(Boolean).join(" ").toLowerCase();
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Words with one form, singulars that end in s, and singulars that end in ie. */
const NO_OTHER_FORM = ["news", "series", "species", "goods", "basics"];
const SINGULAR_IN_S = ["alias", "atlas", "bias", "canvas", "chaos", "gas", "lens"];
const SINGULAR_IN_IE = ["calorie", "cookie", "movie"];

/** Endings of a singular and of its plural. The first row that fits decides. */
const PLURAL_ENDINGS = [
  [/[^aeiou]y$/u, (w) => `${w.slice(0, -1)}ies`],
  [/[sx]is$/u, (w) => `${w.slice(0, -2)}es`],
  [/iz$/u, (w) => `${w}zes`],
  [/(?:s|x|z|ch|sh)$/u, (w) => `${w}es`],
  [/$/u, (w) => `${w}s`],
];
/** Endings of a plural and of its singular; `null` marks a word that is no plural. */
const SINGULAR_ENDINGS = [
  [/(?:ss|us|is)$/u, () => null],
  [/[^aeiou]ies$/u, (w) => `${w.slice(0, -3)}y`],
  [/izzes$/u, (w) => w.slice(0, -3)],
  [/(?:ly|the|cri|nop|gno)ses$/u, (w) => `${w.slice(0, -2)}is`],
  [/(?:ss|x|zz|sh|tch|nch|rch|[aeo][aeo]ch|[^aeo]us)es$/u, (w) => w.slice(0, -2)],
  [/s$/u, (w) => w.slice(0, -1)],
  [/$/u, () => null],
];

/** The forms of a declared word or phrase; its last word changes. A singular shorter than four
 *  letters is not made: it would be too likely another word. */
export function wordForms(word) {
  const last = word.split(" ").at(-1);
  if (NO_OTHER_FORM.includes(last)) return [word];
  const change = (endings) => endings.find(([ending]) => ending.test(last))[1](word);
  const without = (count, list) => list.includes(last.slice(0, -count)) && word.slice(0, -count);
  const singular = SINGULAR_IN_S.includes(last) ? null
    : without(2, SINGULAR_IN_S) || without(1, SINGULAR_IN_IE) || change(SINGULAR_ENDINGS);
  if (singular === null) return [word, change(PLURAL_ENDINGS)];
  return singular.replaceAll(" ", "").length < 4 ? [word] : [word, singular];
}

const GENERAL_FORMS = new Set(GENERAL_WORDS.flatMap(({ word, only }) => only ? [word] : wordForms(word)));
const familyForms = (word) => wordForms(word).filter((form) => !GENERAL_FORMS.has(form));

/** The nouns of the `<noun>Id` properties of a JSON schema, at any depth. */
function* idNouns(schema) {
  if (Array.isArray(schema)) {
    for (const part of schema) yield* idNouns(part);
  } else if (isObject(schema)) {
    for (const [key, value] of Object.entries(schema)) {
      if (["const", "enum", "default", "examples"].includes(key)) continue;
      if (key !== "properties" || !isObject(value)) {
        yield* idNouns(value);
        continue;
      }
      for (const [name, property] of Object.entries(value)) {
        const noun = /^(.+)Id$/u.exec(name)?.[1];
        if (noun) yield noun.replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, "$1 $2");
        yield* idNouns(property);
      }
    }
  }
}

/** The family words an artifact pack declares. A pack of another kind declares none. */
export function declaredFamilyWords(name, cinatra) {
  if (cinatra.kind !== "artifact") return [];
  const { displayName, artifact = {} } = cinatra;
  if (displayName !== undefined && typeof displayName !== "string") throw new Error(`${name}: cinatra.displayName must be a string`);
  if (!isObject(artifact)) throw new Error(`${name}: cinatra.artifact must be an object`);
  const types = artifact.objectTypes ?? [];
  if (!Array.isArray(types)) throw new Error(`${name}: artifact.objectTypes must be a list`);
  const texts = [(displayName ?? "").replace(/(?:^|\s+)(?:artifacts?|records?)\s*$/iu, "")];
  for (const entry of types) {
    const local = /^@[^/]+\/[^:]+:(.+)$/u.exec(typeof entry?.type === "string" ? entry.type : "")?.[1];
    if (!local) throw new Error(`${name}: artifact.objectTypes needs entries with a type like @vendor/name:record`);
    texts.push(local, ...idNouns(entry.schema));
  }
  return [...new Set(texts.map(plain))].filter((word) => word && familyForms(word).length);
}

const NOTHING = [[]];
const BREAK = null;
const ALWAYS_BREAK = [[BREAK]];
const RENDERS_NOTHING = [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword];

/** Fixed text as a list of characters with their places in the source. */
function fixed(text, at) {
  const spaced = text.replace(/&(?:nbsp|#160|#xa0);/giu, (entity) => " ".repeat(entity.length));
  // An address or a package name is no text: what stands before it and after it is not one phrase.
  const pieces = spaced.split(/(\S*(?::\/\/|@)\S*)/u);
  const parts = [];
  let from = at;
  pieces.forEach((piece, index) => {
    if (index % 2) parts.push(BREAK);
    else if (piece) parts.push({ text: piece, at: from });
    from += piece.length;
  });
  return [parts];
}

/** JSX drops the space at the start and the end of a text when a line break stands in it. */
function jsxText(node) {
  const text = node.text.replace(/\s*\n\s*$/u, "");
  const start = /^\s*\n\s*/u.exec(text)?.[0].length ?? 0;
  return text.length > start ? fixed(text.slice(start), node.pos + start) : NOTHING;
}

/** What one part of a text can be: a list of choices, each a list of fixed texts and breaks.
 *  The table in ../core-declared-value-gate.md, "How a text is put together", names each kind. */
function choices(node) {
  if (!node) return NOTHING;
  if (ts.isJsxText(node)) return jsxText(node);
  if (ts.isStringLiteralLike(node)) return node.text ? fixed(node.text, node.getStart() + 1) : NOTHING;
  if (RENDERS_NOTHING.includes(node.kind) || (ts.isIdentifier(node) && node.text === "undefined")) return NOTHING;
  if (ts.isJsxExpression(node)) return node.dotDotDotToken ? ALWAYS_BREAK : choices(node.expression);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node)) return choices(node.expression);
  if (ts.isConditionalExpression(node)) return [...choices(node.whenTrue), ...choices(node.whenFalse)];
  if (ts.isTemplateExpression(node)) {
    const literal = (n) => (n.text ? fixed(n.text, n.getStart() + 1) : NOTHING);
    return inOrder([literal(node.head), ...node.templateSpans.flatMap((span) => [choices(span.expression), literal(span.literal)])]);
  }
  if (ts.isBinaryExpression(node)) {
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken: return inOrder([choices(node.left), choices(node.right)]);
      case ts.SyntaxKind.AmpersandAmpersandToken: return [...NOTHING, ...choices(node.right)];
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.QuestionQuestionToken: return [...choices(node.left), ...choices(node.right)];
    }
  }
  return ALWAYS_BREAK;
}

const partKey = (part) => (part === BREAK ? "|" : `${part.at}+${part.text.length}`);
const distinct = (lists) => [...new Map(lists.map((list) => [list.map(partKey).join(), list])).values()];

/** Texts that are put together inside one expression: every choice with every other. */
function inOrder(parts) {
  return parts.reduce((lists, next) => distinct(lists.flatMap((list) => next.map((choice) => [...list, ...choice]))), NOTHING);
}

/** Every text the parts can give, each as `{ text, at }` with the source place of every character.
 *  A break ends a text. After `words` words an older start can no longer be part of a match, so only
 *  the last words are carried on: many conditions in one element stay cheap. */
function* textsOf(parts, words) {
  const tail = new RegExp(`(?:^|\\s)(?:\\S+\\s+){${words}}\\S*$`, "u");
  let open = [{ text: "", at: [] }];
  for (const part of parts) {
    const next = new Map();
    const keep = (state) => next.set(state.text.trim() ? `${state.text} ${state.at.join()}` : "", state);
    for (const state of open) {
      for (const choice of part) {
        let { text, at } = state;
        for (const piece of choice) {
          if (piece === BREAK) {
            if (text.trim()) yield { text, at };
            [text, at] = ["", []];
          } else {
            text += piece.text;
            at = [...at, ...Array.from({ length: piece.text.length }, (_, i) => piece.at + i)];
          }
        }
        const cut = tail.exec(text)?.index ?? 0;
        // The last word may go on in the next part. It stays in the tail and is not judged here.
        if (cut > 0) yield { text: text.replace(/\S+$/u, ""), at };
        keep({ text: text.slice(cut), at: at.slice(cut) });
      }
    }
    open = [...next.values()];
  }
  for (const state of open) if (state.text.trim()) yield state;
}

/** The parts of each text of one `.tsx` file that a person sees or hears. */
function screenTexts(sf) {
  const found = [];
  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName.getText(sf) : "";
      if (tag !== "style" && tag !== "script") found.push(node.children.map(choices));
    } else if (ts.isJsxAttribute(node)) {
      if (isTextName(node.name.getText(sf))) found.push([choices(node.initializer)]);
    } else if (ts.isPropertyAssignment(node)) {
      if (!ts.isComputedPropertyName(node.name) && isTextName(node.name.text)) found.push([choices(node.initializer)]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const escaped = (word) => word.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

/** The places of the words in one text of the screen. A place is the source characters it covers, so
 *  the same place found with two choices counts once. A place inside a longer one does not count. */
function placesOf(parts, patterns, words) {
  const found = new Map();
  for (const { text, at } of textsOf(parts, words)) {
    for (const { word, re } of patterns) {
      for (const match of text.matchAll(re)) {
        const chars = at.slice(match.index, match.index + match[0].length);
        const key = `${word} ${chars[0]}`;
        if (!(found.get(key)?.chars.size >= chars.length)) found.set(key, { word, from: chars[0], chars: new Set(chars) });
      }
    }
  }
  const places = [...found.values()].sort((a, b) => b.chars.size - a.chars.size || (a.word < b.word ? -1 : 1));
  return places
    .filter((place, index) => !places.slice(0, index).some((longer) => [...place.chars].every((c) => longer.chars.has(c))))
    .sort((a, b) => a.from - b.from);
}

/** Every place of a family word in the screen texts of a file. `recorded` gives, for a file, the
 *  recorded words that no pack declares any more. */
export function familyReader(words, recorded) {
  const pattern = (word) => {
    const forms = familyForms(word).map((form) => form.split(" ").map(escaped).join("(?:\\s|-)+"));
    return forms.length ? [{ word, re: new RegExp(`(?<![\\p{L}\\p{Nd}_])(?:${forms.join("|")})(?![\\p{L}\\p{Nd}_])`, "giu") }] : [];
  };
  const declared = [...words.keys()].flatMap(pattern);
  return function* (file, source) {
    if (!file.endsWith(".tsx")) return;
    const patterns = [...declared, ...[...(recorded.get(file) ?? [])].flatMap(pattern)];
    if (!patterns.length) return;
    const longest = Math.max(...patterns.map(({ word }) => word.split(" ").length));
    const text = source.replace(/\r\n?/g, "\n");
    const sf = parseSource(file, text);
    for (const parts of screenTexts(sf)) {
      for (const { word, from } of placesOf(parts, patterns, longest)) {
        yield { value: word, line: sf.getLineAndCharacterOfPosition(Math.min(from, text.length)).line + 1 };
      }
    }
  };
}
