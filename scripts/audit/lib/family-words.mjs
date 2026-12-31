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
const GENERAL = new Set(GENERAL_WORDS.map(({ word }) => word));

/** Attributes and object keys whose text a person reads or hears. */
export const TEXT_NAMES = [
  "title", "subtitle", "heading", "label", "description", "placeholder", "hint", "tooltip", "caption", "blurb",
  "badge", "message", "text", "body", "error", "alt", "aria-label", "aria-description", "aria-roledescription",
  "aria-placeholder", "aria-valuetext",
];
export const TEXT_NAME_ENDINGS = ["Title", "Label", "Description", "Placeholder", "Message", "Text"];

const isTextName = (name) => TEXT_NAMES.includes(name) || TEXT_NAME_ENDINGS.some((end) => name.endsWith(end));
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The words of a text in lower case, each with its place. Names and screen texts both pass through it. */
const wordsOf = (text) => [...text.matchAll(/[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd}_]*/gu)].map((match) => (
  { word: match[0].toLowerCase(), at: match.index, end: match.index + match[0].length }));
const keyOf = (words) => words.map(({ word }) => word).join(" ");

/** The forms of a name that give a word. They hold plain ASCII letters only. */
const DISPLAY_NAME = /^([A-Za-z]+(?: [A-Za-z]+)*)$/;
const RECORD_TYPE = /^@[^/]+\/[^:]+:([a-z]+(?:-[a-z]+)*)$/;
const ID_KEY = /^([a-z]+)Id$/;

/** The family words an artifact pack declares, as they stand. A pack of another kind declares none.
 *  Each field is read by itself. A field or a name in another form gives no word and is no fault: the
 *  product judges the manifest. */
export function declaredFamilyWords(cinatra) {
  if (cinatra.kind !== "artifact") return [];
  const names = [];
  const take = (form, value) => {
    const name = typeof value === "string" && form.exec(value)?.[1];
    if (name) names.push(keyOf(wordsOf(name)));
  };
  take(DISPLAY_NAME, cinatra.displayName);
  const types = cinatra.artifact?.objectTypes;
  for (const entry of Array.isArray(types) ? types : []) {
    take(RECORD_TYPE, entry?.type);
    const properties = entry?.schema?.properties;
    for (const key of isObject(properties) ? Object.keys(properties) : []) take(ID_KEY, key);
  }
  return [...new Set(names)].filter((word) => word.replaceAll(" ", "").length > 2 && !GENERAL.has(word));
}

/** A character that no word holds. It stands where a `{...}` touches a text. */
const VALUE = "\uFFFC";

/** `{" "}` is a space. Any other `{...}` can continue the word beside it. */
const continues = (node) => Boolean(node) && ts.isJsxExpression(node)
  && !(node.expression && ts.isStringLiteral(node.expression) && /^\s+$/u.test(node.expression.text));

/** An entity that stands for a space is a space. The length stays, for the line numbers. */
const withSpaces = (text) => text.replace(/&(?:nbsp|ensp|emsp|thinsp|#(\d+)|#x([\da-fA-F]+));/g, (entity, decimal, hex) => {
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  const isSpace = !(decimal || hex) || (code <= 0x10ffff && /\s/u.test(String.fromCodePoint(code)));
  return isSpace ? "\u00a0".repeat(entity.length) : entity;
});

/** The text between two tags or braces. JSX drops spaces, tabs and line breaks at its ends when a line
 *  break stands there, so a `{...}` on the next line touches it too. Any other space stays. */
function jsxText(node) {
  const { children } = node.parent;
  const index = children.indexOf(node);
  const touch = (run) => VALUE.repeat(run.length);
  let text = withSpaces(node.text);
  if (continues(children[index - 1])) text = text.replace(/^(?:[ \t]*[\r\n][ \t\r\n]*|(?=\S))\S*/u, touch);
  if (continues(children[index + 1])) text = text.replace(/(?<!\S)\S*(?:[ \t]*[\r\n][ \t\r\n]*|(?<=\S))$/u, touch);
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
      if (value && ts.isStringLiteral(value) && isTextName(name)) {
        found.push({ text: ts.isJsxAttribute(node) ? withSpaces(value.text) : value.text, at: value.getStart(sf) + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** A run without a space is not read when it holds `://` or `@` (an address, a handle, a package name)
 *  or anything written like an entity (`&copy;`), which can stand for a letter or for one of these signs. */
const withoutAddresses = (text) => text.replace(
  /\S*(?::\/\/|@|&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);)\S*/giu, (run) => VALUE.repeat(run.length));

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
