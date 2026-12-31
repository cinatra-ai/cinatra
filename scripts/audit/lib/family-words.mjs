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

function plural(word) {
  if (/[^aeiou]y$/u.test(word)) return `${word.slice(0, -1)}ies`;
  if (/[^aeiou]is$/u.test(word)) return `${word.slice(0, -2)}es`;
  return /(?:s|x|z|ch|sh)$/u.test(word) ? `${word}es` : `${word}s`;
}

/** The word, its plural and, for a word declared in the plural, its singular. */
function formsOf(word) {
  const forms = new Set([word, plural(word)]);
  if (/ies$/u.test(word)) forms.add(`${word.slice(0, -3)}y`);
  if (/[^sui]s$/u.test(word)) forms.add(word.slice(0, -1));
  return forms;
}

const GENERAL_FORMS = new Set(GENERAL_WORDS.flatMap(({ word, only }) => only ? [word] : [...formsOf(word)]));
const familyForms = (word) => [...formsOf(word)].filter((form) => !GENERAL_FORMS.has(form));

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

/** The parts of one text in their order: fixed text, and `{ node }` where a value is put in. */
function partsOf(node) {
  if (!node) return [];
  if (ts.isJsxText(node)) return [{ text: node.text, at: node.pos }];
  if (ts.isStringLiteralLike(node)) return [{ text: node.text, at: node.getStart() + 1 }];
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return partsOf(node.expression);
  if (ts.isTemplateExpression(node)) {
    const fixed = (n) => ({ text: n.text, at: n.getStart() + 1 });
    return [fixed(node.head), ...node.templateSpans.flatMap((span) => [...partsOf(span.expression), fixed(span.literal)])];
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [...partsOf(node.left), ...partsOf(node.right)];
  }
  return [{ node }];
}

/** The ending that `n === 1 ? "" : "s"` puts on the word before it, or null. */
function ending(node) {
  if (!ts.isConditionalExpression(node)) return null;
  const branches = [node.whenTrue, node.whenFalse];
  if (!branches.every((b) => ts.isStringLiteralLike(b) && /^\p{Ll}{0,3}$/u.test(b.text))) return null;
  const [a, b] = branches.map((branch) => branch.text);
  return a.length > b.length ? a : b;
}

function* textsOf(parts) {
  let text = "";
  let starts = [];
  const values = [];
  const add = (part) => {
    starts.push({ from: text.length, at: part.at });
    text += part.text;
  };
  for (const part of [...parts, null]) {
    if (part?.text !== undefined) {
      add(part);
      continue;
    }
    const end = part && /\p{L}$/u.test(text) ? ending(part.node) : null;
    if (end) {
      add({ text: end, at: part.node.getStart() });
      continue;
    }
    if (text.trim()) yield { text, starts };
    text = "";
    starts = [];
    if (part) values.push(part.node);
  }
  for (const node of values) {
    if (ts.isConditionalExpression(node)) {
      yield* textsOf(partsOf(node.whenTrue));
      yield* textsOf(partsOf(node.whenFalse));
    } else if (ts.isBinaryExpression(node)) {
      const either = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind);
      if (either) yield* textsOf(partsOf(node.left));
      if (either || node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) yield* textsOf(partsOf(node.right));
    }
  }
}

/** The texts of one `.tsx` file that a person sees or hears. */
function* screenTexts(file, source) {
  const sf = parseSource(file, source);
  const found = [];
  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName.getText(sf) : "";
      if (tag !== "style" && tag !== "script") found.push(...textsOf(node.children.flatMap(partsOf)));
    } else if (ts.isJsxAttribute(node)) {
      if (isTextName(node.name.getText(sf))) found.push(...textsOf(partsOf(node.initializer)));
    } else if (ts.isPropertyAssignment(node)) {
      if (!ts.isComputedPropertyName(node.name) && isTextName(node.name.text)) found.push(...textsOf(partsOf(node.initializer)));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const { text, starts } of found) {
    const lineAt = (index) => {
      const { from, at } = starts.findLast((start) => start.from <= index);
      return sf.getLineAndCharacterOfPosition(Math.min(at + index - from, source.length)).line + 1;
    };
    yield { text, lineAt };
  }
}

const escaped = (word) => word.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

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
    for (const { text, lineAt } of screenTexts(file, source.replace(/\r\n?/g, "\n"))) {
      // An address or a package name inside a text is no word of it.
      const read = text.replace(/\S*(?::\/\/|@)\S*/gu, (run) => " ".repeat(run.length));
      const places = patterns.flatMap(({ word, re }) => [...read.matchAll(re)].map((m) => ({ word, from: m.index, to: m.index + m[0].length })));
      places.sort((a, b) => a.from - b.from || b.to - a.to || (a.word < b.word ? -1 : 1));
      let covered = 0;
      for (const { word, from, to } of places) {
        if (to <= covered) continue;
        covered = to;
        yield { value: word, line: lineAt(from) };
      }
    }
  };
}
