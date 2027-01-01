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

/** The words of a text in lower case, each with its place. Names and screen texts both pass through it. */
const wordsOf = (text) => [...text.matchAll(/[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd}_]*/gu)].map((match) => (
  { word: match[0].toLowerCase(), at: match.index, end: match.index + match[0].length }));
const keyOf = (words) => words.map(({ word }) => word).join(" ");

/** The forms of a name that give a word. They hold plain ASCII letters only. The vendor and the pack of a
 *  type have the form of CLAIMED_OBJECT_TYPE_ID_RE in packages/objects/src/claims.ts. */
const DISPLAY_NAME = /^([A-Za-z]+(?: [A-Za-z]+)*)$/;
const RECORD_TYPE = /^@[\w-]+\/[\w-]+:([a-z]+(?:-[a-z]+)*)$/;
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
    for (const key of Object.keys(entry?.schema?.properties ?? {})) take(ID_KEY, key);
  }
  return [...new Set(names)].filter((word) => word.replaceAll(" ", "").length > 2 && !GENERAL.has(word));
}

/** A character that no word holds. It stands where a `{...}` touches a text. */
const VALUE = "\uFFFC";

/** A `{...}` that can continue the word beside it: any but `{" "}`, which is a space. */
const continues = (node) => Boolean(node) && ts.isJsxExpression(node)
  && !(node.expression && ts.isStringLiteralLike(node.expression) && /^\s+$/u.test(node.expression.text));

/** Hides the run at a side where something without a space between touches the text. */
function hideTouched(text, before, after) {
  const hide = (run) => VALUE.repeat(run.length);
  const left = before ? text.replace(/^\S+/u, hide) : text;
  return after ? left.replace(/(?<!\S)\S+$/u, hide) : left;
}

/** These entities are a space that JSX never drops. The length stays, for the line numbers. */
const withSpaces = (text) => text.replace(/&(?:nbsp|#160|#x[aA]0|ensp|emsp|thinsp);/g, (entity) => "\u00a0".repeat(entity.length));

const siblings = (node) => {
  const { children } = node.parent;
  const index = children.indexOf(node);
  return [children[index - 1], children[index + 1]];
};

/** The strings and templates that an expression in braces can show: itself, or a branch of a condition. A run
 *  of a template that touches a `${...}` is hidden. `escaped` says that places in the text are not places in
 *  the source. */
function* shownTexts(node, sf) {
  const place = (literal) => {
    const at = literal.getStart(sf) + 1;
    return { at, escaped: !sf.text.startsWith(literal.text, at) };
  };
  if (ts.isParenthesizedExpression(node)) yield* shownTexts(node.expression, sf);
  else if (ts.isConditionalExpression(node)) {
    yield* shownTexts(node.whenTrue, sf);
    yield* shownTexts(node.whenFalse, sf);
  } else if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    const either = operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken;
    if (either) yield* shownTexts(node.left, sf);
    if (either || operator === ts.SyntaxKind.AmpersandAmpersandToken) yield* shownTexts(node.right, sf);
  } else if (ts.isStringLiteralLike(node)) yield { ...place(node), text: node.text };
  else if (ts.isTemplateExpression(node)) {
    for (const part of [node.head, ...node.templateSpans.map(({ literal }) => literal)]) {
      yield { ...place(part), text: hideTouched(part.text, !ts.isTemplateHead(part), !ts.isTemplateTail(part)) };
    }
  }
}

/** The texts of one file that a person sees or hears, each with its place. A `.ts` file has only the keys. */
function screenTexts(sf) {
  const found = [];
  const inBraces = (node, before, after) => {
    if (!node.expression) return;
    for (const { text, at, escaped } of shownTexts(node.expression, sf)) {
      found.push({ text: hideTouched(text, before, after), at, escaped });
    }
  };
  const visit = (node) => {
    const child = ts.isJsxText(node) || (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent));
    if (child) {
      const tag = ts.isJsxElement(node.parent) ? node.parent.openingElement.tagName.getText(sf) : "";
      if (tag !== "style" && tag !== "script") {
        const [before, after] = siblings(node);
        if (ts.isJsxText(node)) found.push({ text: hideTouched(withSpaces(node.text), continues(before), continues(after)), at: node.pos });
        else {
          inBraces(node,
            continues(before) || (before && ts.isJsxText(before) && /\S$/u.test(withSpaces(before.text))),
            continues(after) || (after && ts.isJsxText(after) && /^\S/u.test(withSpaces(after.text))));
        }
      }
    } else if (ts.isJsxAttribute(node) || (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name))) {
      const name = ts.isJsxAttribute(node) ? node.name.getText(sf) : node.name.text;
      const value = node.initializer;
      if (value && isTextName(name)) {
        if (ts.isStringLiteral(value)) {
          found.push({ text: ts.isJsxAttribute(node) ? withSpaces(value.text) : value.text, at: value.getStart(sf) + 1 });
        } else if (ts.isJsxExpression(value)) inBraces(value);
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
  return function* (file, text) {
    if (!/\.tsx?$/.test(file)) return;
    const wanted = new Set([...words.keys(), ...(recorded.get(file) ?? [])]);
    if (!wanted.size) return;
    const longest = Math.max(...[...wanted].map((word) => word.split(" ").length));
    // The parser gives a template's text with LF line ends, whatever the file has.
    const source = text.replace(/\r\n?/g, "\n");
    const sf = parseSource(file, source);
    for (const { text: whole, at, escaped } of screenTexts(sf)) {
      const shown = withoutAddresses(whole);
      const read = wordsOf(shown);
      for (let first = 0; first < read.length; first++) {
        // The words that stand together from here on, then the longest of them that is wanted.
        let last = first;
        while (last + 1 < read.length && last - first + 1 < longest && /^(?:\s+|-)$/u.test(shown.slice(read[last].end, read[last + 1].at))) last++;
        while (last >= first && !wanted.has(keyOf(read.slice(first, last + 1)))) last--;
        if (last < first) continue;
        yield {
          value: keyOf(read.slice(first, last + 1)),
          line: sf.getLineAndCharacterOfPosition(Math.min(at + (escaped ? 0 : read[first].at), source.length)).line + 1,
        };
        first = last;
      }
    }
  };
}
