import { describe, expect, it } from "vitest";
import {
  LLM_TOOL_ANSWER_TEXT_LIMIT,
  cutLlmToolAnswerText,
  llmToolAnswerText,
  prepareLlmToolAnswer,
  validateLlmToolAnswerInput,
  type LlmProviderAdapter,
  type LlmToolAnswerPart,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// On the base branch the contract has no such functions, so every call fails here:
// red-first-expect: is not a function
const text = (text: string) => ({ type: "text" as const, text });
const image = { type: "image", name: "cat.png", mimeType: "Image/PNG", bytes: new Uint8Array([1]) } as const;
const file = { type: "file", name: "book.pdf", mimeType: "application/pdf", bytes: new Uint8Array([2]) } as const;
const large = { ...file, name: "big.pdf", bytes: new Uint8Array([2, 3]) };
/** Every stretch of it is different, so a text cut at the wrong place shows. */
const numbered = (length: number) =>
  Array.from({ length: Math.ceil(length / 6) }, (_, index) => String(index).padStart(6, "0")).join("").slice(0, length);
const list = (...parts: LlmToolAnswerPart[]) => parts;
const rule = { modelPrefixes: ["test"], answerMimeTypes: ["image/", "application/pdf"], maxBytes: 1 };
const input: LlmProviderAdapter["toolAnswerInput"] = { rules: [rule] };
const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };

/** Every object and list inside a value, itself included. */
const within = (value: unknown): object[] =>
  typeof value === "object" && value !== null ? [value, ...Object.values(value).flatMap(within)] : [];

/** Runs `call` and shows that it left what it was given as it was: no value changed, nothing frozen. */
function leavesAlone<T>(given: unknown, call: () => T): T {
  const before = structuredClone(given);
  const result = call();
  expect(given).toStrictEqual(before);
  expect(within(given).filter(Object.isFrozen)).toEqual([]);
  return result;
}

/** Sorts the parts. The pictures and files in the result are the very parts that were handed over. */
function sort(parts: LlmToolAnswerPart[], statement: unknown, modelId = "test") {
  const result = leavesAlone([parts, statement], () => prepareLlmToolAnswer(parts, statement, modelId));
  const passedOn = [...result.answer, ...result.message].filter((part) => part.type !== "text");
  expect(passedOn.filter((part) => !parts.includes(part))).toEqual([]);
  expect(result.answer === parts || result.message === parts).toBe(false);
  return result;
}

const plain = (value: unknown) => leavesAlone(value, () => llmToolAnswerText(value));
const check = (statement: unknown) => leavesAlone(statement, () => validateLlmToolAnswerInput(statement));

describe("tool answers", () => {
  it("keeps a file, text and a picture in order with the same bytes", () => {
    const value = list(file, text("hello"), image, text("bye"));
    const result = sort(value, input, "TEST-1");
    expect(result).toStrictEqual({ answer: value, message: [] });
    expect(result.answer.map((part, index) => part === value[index])).toEqual([true, true, true, true]);
  });

  it("gives a plain answer the text that JSON gives, whatever its fields are called", () => {
    for (const value of [
      { parts: ["hello"], count: 2 }, [1, "a", { b: null }], {}, null, "hello", 7, false,
      { type: "file", name: "a.pdf" }, { at: new Date(0), sum: NaN, gone: undefined },
    ]) {
      const json = JSON.stringify(value);
      expect(plain(value)).toBe(json);
    }
    expect(llmToolAnswerText({ toJSON: () => "own" })).toBe('"own"');
    expect(plain({ at: new Date(0), sum: NaN, gone: undefined }))
      .toBe('{"at":"1970-01-01T00:00:00.000Z","sum":null}');
  });

  it("gives one sentence when JSON gives no text or throws", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [
      undefined, () => 1, Symbol("a"), BigInt(1), cycle,
      { toJSON() { throw new Error("a"); } }, { get a() { throw new Error("a"); } },
    ]) {
      expect(llmToolAnswerText(value)).toBe("The tool's answer could not be read.");
    }
  });

  it("fits 40,000 characters when fields and escaping add at most 20,000, and reports longer cuts", () => {
    const value = { name: "notes", body: 'abc"'.repeat(10_000) };
    const json = JSON.stringify(value);
    expect(plain(value)).toBe(json);
    const quotes = { body: '"'.repeat(40_000) };
    expect(plain(quotes)).toBe(
      `${JSON.stringify(quotes).slice(0, 60_000)}\nThe tool answer was cut. Showing 60000 of 80011 characters.`,
    );
    expect(LLM_TOOL_ANSWER_TEXT_LIMIT).toBe(60_000);
    const long = numbered(65_000);
    expect(llmToolAnswerText(long)).toBe(
      `"${long.slice(0, 59_999)}\nThe tool answer was cut. Showing 60000 of 65002 characters.`,
    );
    const prefix = numbered(59_999);
    expect(cutLlmToolAnswerText(prefix + "b")).toBe(prefix + "b");
    expect(cutLlmToolAnswerText(prefix + "😀")).toBe(
      prefix + "\nThe tool answer was cut. Showing 59999 of 60001 characters.",
    );
  });

  it("gives text only when the connector states no matching file forms", () => {
    for (const statement of [undefined, { rules: [] }, input, { rules: [rule, null] }]) {
      const model = statement === input ? "other" : "test";
      expect(sort(list(text("before"), image, file, text("after")), statement, model)).toEqual({
        answer: [
          text("before"), text("This model cannot open cat.png (Image/PNG)."),
          text("This model cannot open book.pdf (application/pdf)."), text("after"),
        ],
        message: [],
      });
    }
  });

  it("sends a message-only file after a note even if a later rule accepts it directly", () => {
    const closer = { ...rule, modelPrefixes: ["test-1"] };
    expect(sort(list(file), { rules: [later, closer] }, "test-1")).toStrictEqual({
      answer: [text("book.pdf follows in the next message.")], message: [file],
    });
  });

  it("takes a file in the answer when one rule names its form for the answer and the message", () => {
    const both = { ...rule, modelPrefixes: ["none", "test"], messageMimeTypes: ["application/pdf"] };
    expect(sort(list(file), { rules: [both] })).toStrictEqual({ answer: [file], message: [] });
  });

  it("matches the start of a model id and a whole media type, not a part of them", () => {
    const cannot = { answer: [text("This model cannot open book.pdf (application/pdf).")], message: [] };
    expect(sort(list(file), input, "my-test")).toStrictEqual(cannot);
    expect(sort(list(file), { rules: [{ ...rule, answerMimeTypes: ["application/pd"] }] })).toStrictEqual(cannot);
  });

  it("does not pass on a file larger than the rule allows, in the answer or the next message", () => {
    for (const statement of [input, { rules: [later] }]) {
      expect(sort(list(large), statement)).toEqual({
        answer: [text("big.pdf is too large for this model (2 bytes; at most 1).")], message: [],
      });
    }
  });

  it("shortens a long name and a long media type in every note, not on the file it passes on", () => {
    const name = numbered(100_000);
    const short = `${name.slice(0, 200)}…`;
    const long = { ...file, name };
    const mimeType = `application/${name}`;
    expect(sort(list({ ...long, mimeType }), undefined).answer)
      .toEqual([text(`This model cannot open ${short} (${mimeType.slice(0, 200)}…).`)]);
    expect(sort(list({ ...large, name }), input).answer)
      .toEqual([text(`${short} is too large for this model (2 bytes; at most 1).`)]);
    expect(sort(list(long), { rules: [later] }))
      .toEqual({ answer: [text(`${short} follows in the next message.`)], message: [long] });
    const pair = numbered(199);
    expect(sort(list({ ...file, name: `${pair}😀` }), undefined).answer)
      .toEqual([text(`This model cannot open ${pair}… (application/pdf).`)]);
  });

  it("shows a name and a media type of exactly 200 characters whole, and cuts one more", () => {
    const note = (name: string, mimeType: string) =>
      sort(list({ ...file, name, mimeType }), undefined).answer;
    const name = numbered(200);
    const mime = `application/${numbered(188)}`;
    expect(note(name, mime)).toEqual([text(`This model cannot open ${name} (${mime}).`)]);
    expect(note(`${name}z`, `${mime}z`)).toEqual([text(`This model cannot open ${name}… (${mime}…).`)]);
  });

  it("lists at most 100 notes, says how many are left out and still passes on every file", () => {
    const files = Array.from({ length: 103 }, (_, index) =>
      ({ ...file, name: `${index}.pdf`, bytes: new Uint8Array([index]) }));
    const notes = (words: string) => files.slice(0, 100).map(({ name }) => text(words.replace("NAME", name)));
    expect(sort(list(...files), { rules: [later] })).toEqual({
      answer: [...notes("NAME follows in the next message."), text("Notes about 3 more files are left out.")],
      message: files,
    });
    // All kinds of notes count together, and the last line stands after everything else.
    expect(sort(list(...files, large, text("after")), { rules: [later] })).toEqual({
      answer: [
        ...notes("NAME follows in the next message."), text("after"),
        text("Notes about 4 more files are left out."),
      ],
      message: files,
    });
    expect(sort(list(...files.slice(0, 100)), undefined)).toEqual({
      answer: notes("This model cannot open NAME (application/pdf)."), message: [],
    });
    // Files the model takes in the answer need no note, so none is left out.
    expect(sort(list(...files), input)).toEqual({ answer: files, message: [] });
  });

  it("keeps text parts of exactly 60,000 characters in total whole, and cuts one more", () => {
    const whole = numbered(60_000);
    const first = text(whole.slice(0, 30_000));
    const fits = list(first, text(whole.slice(30_000)));
    expect(sort(fits, undefined).answer).toEqual(fits);
    expect(sort(list(first, text(`${whole.slice(30_000)}z`)), undefined).answer).toEqual([
      first, text(`${whole.slice(30_000)}\nThe tool answer was cut. Showing 60000 of 60001 characters.`),
    ]);
  });

  it("shares one limit across text parts and keeps later file notes", () => {
    const first = text(numbered(59_998));
    const value = list(first, text("abcd"), text("later"), file);
    expect(sort(value, undefined).answer).toEqual([
      first, text("ab\nThe tool answer was cut. Showing 60000 of 60007 characters."),
      text("This model cannot open book.pdf (application/pdf)."),
    ]);
  });

  it("does not split a character that stands half in one text part and half in the next", () => {
    const whole = numbered(59_999);
    expect(sort(list(text(whole + "😀".charAt(0)), text("😀".charAt(1))), undefined).answer).toEqual([
      text(`${whole}\nThe tool answer was cut. Showing 59999 of 60001 characters.`),
    ]);
  });

  it("rejects a bad statement as a whole, names the place, and gives such a model text only", () => {
    const unreadable = { get rules() { throw new Error("unreadable"); } };
    expect(validateLlmToolAnswerInput(unreadable)).toEqual({ ok: false, problems: ["toolAnswerInput could not be read"] });
    expect(prepareLlmToolAnswer(list(file), unreadable, "test").answer)
      .toEqual([text("This model cannot open book.pdf (application/pdf).")]);
    for (const [bad, place] of [
      [{ modelPrefixes: ["TEST"] }, "modelPrefixes"],
      [{ modelPrefixes: [] }, "modelPrefixes"],
      [{ modelPrefixes: [""] }, "modelPrefixes"],
      [{ answerMimeTypes: ["image/*"] }, "answerMimeTypes"],
      [{ answerMimeTypes: undefined }, "answerMimeTypes"],
      [{ messageMimeTypes: new Array(1) }, "messageMimeTypes"],
      [{ messageMimeTypes: null }, "messageMimeTypes"],
      ...[undefined, 0, 1.5, "1", NaN, Infinity].map((maxBytes) => [{ maxBytes }, "maxBytes"] as const),
    ] as const) {
      expect(check({ rules: [rule, { ...rule, ...bad }] })).toEqual({
        ok: false, problems: [expect.stringContaining(`toolAnswerInput.rules[1].${place}`)],
      });
    }
    for (const bad of [undefined, null, [], {}, { rules: {} }, { rules: [[]] }, { rules: [rule, null] }]) {
      expect(check(bad)).toEqual({ ok: false, problems: [expect.stringContaining("must be")] });
    }
  });

  it("copies and freezes the statement", () => {
    const full = { rules: [rule, { ...rule, modelPrefixes: ["a", "b"], messageMimeTypes: ["audio/"], maxBytes: 7 }] };
    const checked = check(full);
    expect(checked).toStrictEqual({ ok: true, value: full });
    if (!checked.ok) return;
    const copied = within(checked.value);
    expect(copied).toHaveLength(9);
    expect(copied.filter((part) => !Object.isFrozen(part))).toEqual([]);
    expect(copied.filter((part) => within(full).includes(part))).toEqual([]);
  });
});
