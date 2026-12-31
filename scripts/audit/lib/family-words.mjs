// Words of extension families in the texts of core screens (cinatra#8997).
// See ../core-declared-value-gate.md, "Family words".

import ts from "typescript";

import { parseSource } from "../../ci/core-extension-border-gate.mjs";

/** Declared words that core uses for a thing of its own, or that are ordinary English. */
export const GENERAL_WORDS = [
  { word: "artifact", reason: "core keeps artifacts of every type and has a page for them" },
  { word: "run", reason: "core runs agents and shows each run" },
  { word: "connector", reason: "a kind of extension that core installs and lists" },
  { word: "thread", reason: "a conversation in core's chat" },
  { word: "audit", reason: "core's own audit log" },
  { word: "profile", reason: "the profile of a person or a vendor" },
  { word: "recipient", reason: "who receives an invitation or an email that core sends" },
  { word: "body", reason: "ordinary English for the main part of a text" },
  { word: "contract", reason: "ordinary English for an agreed form between two programs" },
  { word: "screenshot", reason: "ordinary English for a picture of a screen" },
  { word: "guide", reason: "ordinary English for instructions" },
  { word: "post", reason: "also a verb and an HTTP method" },
  { word: "contact", reason: "also a verb, as in \"Contact your administrator\"" },
  { word: "company", reason: "ordinary English, as in \"Company name\"" },
];

/** Attributes and object keys whose text a person reads or hears. */
export const TEXT_NAMES = [
  "title", "subtitle", "heading", "label", "description", "placeholder", "hint", "tooltip", "caption", "blurb",
  "badge", "message", "text", "body", "error", "alt", "aria-label", "aria-description", "aria-roledescription",
  "aria-placeholder", "aria-valuetext",
];
export const TEXT_NAME_ENDINGS = ["Title", "Label", "Description", "Placeholder", "Message", "Text"];

const isTextName = (name) => TEXT_NAMES.includes(name) || TEXT_NAME_ENDINGS.some((end) => name.endsWith(end));
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The words of a text, each with its place. This is the only comparison: names, general words and
 *  screen texts all pass through it. It evens out upper and lower case, and an accent written as a
 *  sign of its own. */
const wordsOf = (text) => [...text.matchAll(/[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd}_]*/gu)].map((match) => (
  { word: match[0].toLowerCase().normalize("NFC"), at: match.index, end: match.index + match[0].length }));
const keyOf = (words) => words.map(({ word }) => word).join(" ");
/** The letters and digits of a word as a person counts them. */
const lengthOf = (key) => [...key].filter((sign) => /[\p{L}\p{Nd}]/u.test(sign)).length;

/** Words of letters and digits with white space or one hyphen between them, as in a text. */
const NAME = /^\s*[\p{L}\p{M}\p{Nd}]+(?:(?:\s+|-)[\p{L}\p{M}\p{Nd}]+)*\s*$/u;

/** The family words an artifact pack declares, as they stand. A pack of another kind declares none.
 *  A name in a form that is not listed here gives no word; the documentation names those forms. */
export function declaredFamilyWords(name, cinatra) {
  if (cinatra.kind !== "artifact") return [];
  const { displayName = "", artifact = {} } = cinatra;
  if (typeof displayName !== "string") throw new Error(`${name}: cinatra.displayName must be a string`);
  if (!isObject(artifact)) throw new Error(`${name}: cinatra.artifact must be an object`);
  const types = artifact.objectTypes ?? [];
  if (!Array.isArray(types)) throw new Error(`${name}: artifact.objectTypes must be a list`);
  const names = NAME.test(displayName) ? [displayName] : [];
  for (const entry of types) {
    const record = /^@[^/]+\/[^:]+:(.+)$/u.exec(typeof entry?.type === "string" ? entry.type : "")?.[1];
    if (!record) throw new Error(`${name}: artifact.objectTypes needs entries with a type like @vendor/name:record`);
    if (/^[\p{Ll}\p{Nd}_-]+$/u.test(record)) names.push(record.replaceAll("_", " "));
    for (const property of Object.keys(isObject(entry.schema?.properties) ? entry.schema.properties : {})) {
      const noun = /^((?:\p{Ll}\p{M}*)+)Id$/u.exec(property)?.[1];
      if (noun) names.push(noun);
    }
  }
  const general = new Set(GENERAL_WORDS.map(({ word }) => keyOf(wordsOf(word))));
  return [...new Set(names.map((shown) => keyOf(wordsOf(shown))))].filter((word) => lengthOf(word) > 2 && !general.has(word));
}

/** A character that no word holds. It stands where a `{...}` touches a text. */
const VALUE = "\uFFFC";

/** `{" "}` is a space. Any other `{...}` can continue the word beside it. */
const continues = (node) => Boolean(node) && ts.isJsxExpression(node)
  && !(node.expression && ts.isStringLiteral(node.expression) && /^\s+$/u.test(node.expression.text));

/** The text between two tags or braces. JSX drops the space at its ends when a line break stands
 *  there, so a `{...}` on the next line touches it too. The length stays, for the line numbers. */
function jsxText(node) {
  const { children } = node.parent;
  const index = children.indexOf(node);
  const touch = (run) => VALUE.repeat(run.length);
  let text = node.text;
  if (continues(children[index - 1])) text = text.replace(/^(?:\s*\n\s*|(?=\S))\S*/u, touch);
  if (continues(children[index + 1])) text = text.replace(/(?<!\S)\S*(?:\s*\n\s*|(?<=\S))$/u, touch);
  return text;
}

/** The texts of one `.tsx` file that a person sees or hears, each with its place. */
function screenTexts(sf) {
  const found = [];
  const visit = (node) => {
    if (ts.isJsxText(node)) {
      const tag = ts.isJsxElement(node.parent) ? node.parent.openingElement.tagName.getText(sf) : "";
      if (tag !== "style" && tag !== "script") found.push({ text: jsxText(node), at: node.pos });
    } else if (ts.isJsxAttribute(node) || (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name))) {
      const name = ts.isJsxAttribute(node) ? node.name.getText(sf) : node.name.text;
      const value = node.initializer;
      if (value && ts.isStringLiteral(value) && isTextName(name)) found.push({ text: value.text, at: value.getStart(sf) + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** An address (`://`), a handle, a package name or an email address (`@`) is no text, and neither is
 *  the name of an entity such as `&copy;`. */
const withoutAddresses = (text) => text
  .replace(/\S*(?::\/\/|@)\S*/gu, (run) => VALUE.repeat(run.length))
  .replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/giu, (entity) => VALUE.repeat(entity.length));

/** Every place of a family word in the screen texts of a file. `recorded` gives, for a file, the
 *  recorded words that no pack declares any more. */
export function familyReader(words, recorded) {
  return function* (file, source) {
    if (!file.endsWith(".tsx")) return;
    const wanted = new Set([...words.keys(), ...(recorded.get(file) ?? [])]);
    if (!wanted.size) return;
    const longest = Math.max(...[...wanted].map((word) => word.split(" ").length));
    const sf = parseSource(file, source);
    for (const { text: whole, at } of screenTexts(sf)) {
      const text = withoutAddresses(whole);
      const read = wordsOf(text);
      for (let first = 0; first < read.length; first++) {
        // The words that stand together from here on, then the longest of them that is wanted.
        let last = first;
        while (last + 1 < read.length && last - first + 1 < longest && /^(?:\s+|-)$/u.test(text.slice(read[last].end, read[last + 1].at))) last++;
        while (last >= first && !wanted.has(keyOf(read.slice(first, last + 1)))) last--;
        if (last < first) continue;
        yield {
          value: keyOf(read.slice(first, last + 1)),
          line: sf.getLineAndCharacterOfPosition(Math.min(at + read[first].at, source.length)).line + 1,
        };
        first = last;
      }
    }
  };
}
