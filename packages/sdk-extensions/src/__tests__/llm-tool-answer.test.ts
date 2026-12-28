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
const list = (...parts: LlmToolAnswerPart[]) => parts;
const rule = { modelPrefixes: ["test"], answerMimeTypes: ["image/", "application/pdf"], maxBytes: 1 };
const input: LlmProviderAdapter["toolAnswerInput"] = { rules: [rule] };

describe("tool answers", () => {
  it("keeps text, a picture and a file in order with the same bytes", () => {
    const value = list(text("hello"), image, file);
    const result = prepareLlmToolAnswer(value, input, "TEST-1");
    expect(result).toEqual({ answer: value, message: [] });
    expect(result.answer.map((part, index) => part === value[index])).toEqual([true, true, true]);
  });

  it("gives a plain answer the text that JSON gives, whatever its fields are called", () => {
    for (const value of [
      { parts: ["hello"], count: 2 }, [1, "a", { b: null }], {}, null, "hello", 7, false,
      { type: "file", name: "a.pdf" }, { at: new Date(0), sum: NaN, gone: undefined }, { toJSON: () => "own" },
    ]) {
      expect(llmToolAnswerText(value)).toBe(JSON.stringify(value));
    }
  });

  it("gives one sentence when JSON gives no text or throws", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [undefined, () => 1, Symbol("a"), BigInt(1), cycle, { toJSON() { throw new Error("a"); } }]) {
      expect(llmToolAnswerText(value)).toBe("The tool's answer could not be read.");
    }
  });

  it("fits 40,000 characters when fields and escaping add at most 20,000, and reports longer cuts", () => {
    const value = { name: "notes", body: 'abc"'.repeat(10_000) };
    expect(llmToolAnswerText(value)).toBe(JSON.stringify(value));
    const quotes = { body: '"'.repeat(40_000) };
    expect(llmToolAnswerText(quotes)).toBe(
      `${JSON.stringify(quotes).slice(0, 60_000)}\nThe tool answer was cut. Showing 60000 of 80011 characters.`,
    );
    expect(LLM_TOOL_ANSWER_TEXT_LIMIT).toBe(60_000);
    const prefix = "a".repeat(59_999);
    expect(cutLlmToolAnswerText(prefix + "b")).toBe(prefix + "b");
    expect(cutLlmToolAnswerText(prefix + "😀")).toBe(
      prefix + "\nThe tool answer was cut. Showing 59999 of 60001 characters.",
    );
  });

  it("gives text only when the connector states no matching file forms", () => {
    for (const statement of [undefined, { rules: [] }, input, { rules: [rule, null] }]) {
      const model = statement === input ? "other" : "test";
      expect(prepareLlmToolAnswer(list(file), statement, model)).toEqual({
        answer: [text("This model cannot open book.pdf (application/pdf).")], message: [],
      });
    }
  });

  it("sends a message-only file after a note even if a later rule accepts it directly", () => {
    const first = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    expect(prepareLlmToolAnswer(list(file), { rules: [first, rule] }, "test")).toEqual({
      answer: [text("book.pdf follows in the next message.")], message: [file],
    });
  });

  it("does not pass on a file larger than the rule allows, in the answer or the next message", () => {
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    for (const statement of [input, { rules: [later] }]) {
      expect(prepareLlmToolAnswer(list(large), statement, "test")).toEqual({
        answer: [text("big.pdf is too large for this model (2 bytes; at most 1).")], message: [],
      });
    }
  });

  it("shortens a long name and a long media type in every note, not on the file it passes on", () => {
    const name = "n".repeat(100_000);
    const short = `${"n".repeat(200)}…`;
    const long = { ...file, name };
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    expect(prepareLlmToolAnswer(list({ ...long, mimeType: `application/${"x".repeat(100_000)}` }), undefined, "test").answer)
      .toEqual([text(`This model cannot open ${short} (application/${"x".repeat(188)}…).`)]);
    expect(prepareLlmToolAnswer(list({ ...large, name }), input, "test").answer)
      .toEqual([text(`${short} is too large for this model (2 bytes; at most 1).`)]);
    expect(prepareLlmToolAnswer(list(long), { rules: [later] }, "test"))
      .toEqual({ answer: [text(`${short} follows in the next message.`)], message: [long] });
    expect(prepareLlmToolAnswer(list({ ...file, name: `${"n".repeat(199)}😀` }), undefined, "test").answer)
      .toEqual([text(`This model cannot open ${"n".repeat(199)}… (application/pdf).`)]);
  });

  it("shows a name and a media type of exactly 200 characters whole, and cuts one more", () => {
    const note = (name: string, mimeType: string) =>
      prepareLlmToolAnswer(list({ ...file, name, mimeType }), undefined, "test").answer;
    const name = "n".repeat(200);
    const mime = `application/${"x".repeat(188)}`;
    expect(note(name, mime)).toEqual([text(`This model cannot open ${name} (${mime}).`)]);
    expect(note(`${name}n`, `${mime}x`)).toEqual([text(`This model cannot open ${name}… (${mime}…).`)]);
  });

  it("lists at most 100 notes, says how many are left out and still passes on every file", () => {
    const files = Array.from({ length: 103 }, () => file);
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    const result = prepareLlmToolAnswer(list(...files), { rules: [later] }, "test");
    expect(result.message).toEqual(files);
    expect(result.answer).toHaveLength(101);
    expect(result.answer[100]).toEqual(text("Notes about 3 more files are left out."));
    const listed = prepareLlmToolAnswer(list(...files.slice(3)), undefined, "test").answer;
    expect(listed).toHaveLength(100);
    expect(listed[99]).toEqual(text("This model cannot open book.pdf (application/pdf)."));
  });

  it("keeps text parts of exactly 60,000 characters in total whole, and cuts one more", () => {
    const first = text("a".repeat(30_000));
    const fits = list(first, text("b".repeat(30_000)));
    expect(prepareLlmToolAnswer(fits, undefined, "test").answer).toEqual(fits);
    expect(prepareLlmToolAnswer(list(first, text("b".repeat(30_001))), undefined, "test").answer).toEqual([
      first, text(`${"b".repeat(30_000)}\nThe tool answer was cut. Showing 60000 of 60001 characters.`),
    ]);
  });

  it("shares one limit across text parts and keeps later file notes", () => {
    const first = text("a".repeat(59_998));
    const value = list(first, text("abcd"), text("later"), file);
    expect(prepareLlmToolAnswer(value, undefined, "test").answer).toEqual([
      first, text("ab\nThe tool answer was cut. Showing 60000 of 60007 characters."),
      text("This model cannot open book.pdf (application/pdf)."),
    ]);
  });

  it("rejects a bad statement as a whole even when reading it throws", () => {
    expect(validateLlmToolAnswerInput({ get rules() { throw new Error("unreadable"); } }).ok).toBe(false);
    for (const bad of [
      { modelPrefixes: ["TEST"] },
      { answerMimeTypes: ["image/*"] },
      { messageMimeTypes: new Array(1) },
      { maxBytes: undefined },
      { maxBytes: 0 },
      { maxBytes: 1.5 },
    ]) {
      expect(validateLlmToolAnswerInput({ rules: [rule, { ...rule, ...bad }] }).ok).toBe(false);
    }
  });

  it("copies and freezes the statement", () => {
    const checked = validateLlmToolAnswerInput(input);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const copy = checked.value.rules[0]!;
    expect(copy.answerMimeTypes === rule.answerMimeTypes).toBe(false);
    expect([checked.value, checked.value.rules, copy, copy.modelPrefixes, copy.answerMimeTypes].every(Object.isFrozen)).toBe(true);
  });
});
