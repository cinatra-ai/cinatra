import { describe, expect, it } from "vitest";
import {
  LLM_TOOL_ANSWER_TEXT_LIMIT,
  cutLlmToolAnswerText,
  prepareLlmToolAnswer,
  validateLlmToolAnswerInput,
  type LlmProviderAdapter,
  type LlmToolAnswer,
  type LlmToolAnswerPart,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// On the base branch the contract has no such functions, so every call fails here:
// red-first-expect: is not a function
const text = (text: string) => ({ type: "text" as const, text });
const image = { type: "image", name: "cat.png", mimeType: "Image/PNG", bytes: new Uint8Array([1]) } as const;
const file = { type: "file", name: "book.pdf", mimeType: "application/pdf", bytes: new Uint8Array([2]) } as const;
const large = { ...file, name: "big.pdf", bytes: new Uint8Array([2, 3]) };
const marked = (...parts: LlmToolAnswerPart[]): LlmToolAnswer => ({ cinatraToolAnswer: 1, parts });
const rule = { modelPrefixes: ["test"], answerMimeTypes: ["image/", "application/pdf"], maxBytes: 1 };
const input: LlmProviderAdapter["toolAnswerInput"] = { rules: [rule] };

describe("tool answers", () => {
  it("keeps text, a picture and a file in order with the same bytes", () => {
    const value = marked(text("hello"), image, file);
    const result = prepareLlmToolAnswer(value, input, "TEST-1");
    expect(result).toEqual({ answer: value.parts, message: [] });
    const bytes = result.answer.map((part) => part.type !== "text" && part.bytes);
    expect(bytes[1]).toBe(image.bytes);
    expect(bytes[2]).toBe(file.bytes);
  });

  it("keeps the JSON spelling of a plain answer", () => {
    const value = { parts: ["hello"], count: 2 };
    expect(prepareLlmToolAnswer(value, input, "test")).toEqual({ answer: [text(JSON.stringify(value))], message: [] });
    expect(prepareLlmToolAnswer(undefined, undefined, "test").answer).toEqual([text("null")]);
  });

  it("keeps the data of a plain answer whose own field has the name of the mark", () => {
    for (const mark of [false, "1", 2, null, { cinatraToolAnswer: 1 }]) {
      const value = { cinatraToolAnswer: mark, count: 42 };
      expect(prepareLlmToolAnswer(value, input, "test")).toEqual({ answer: [text(JSON.stringify(value))], message: [] });
    }
  });

  it("fits 40,000 characters when fields and escaping add at most 20,000, and reports longer cuts", () => {
    const value = { name: "notes", body: 'abc"'.repeat(10_000) };
    expect(prepareLlmToolAnswer(value, input, "test").answer).toEqual([text(JSON.stringify(value))]);
    const quotes = { body: '"'.repeat(40_000) };
    expect(prepareLlmToolAnswer(quotes, input, "test").answer).toEqual([
      text(`${JSON.stringify(quotes).slice(0, 60_000)}\nThe tool answer was cut. Showing 60000 of 80011 characters.`),
    ]);
    const longer = { body: "x".repeat(65_000) };
    expect(prepareLlmToolAnswer(longer, input, "test").answer).toEqual([
      text(cutLlmToolAnswerText(JSON.stringify(longer))),
    ]);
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
      expect(prepareLlmToolAnswer(marked(file), statement, model)).toEqual({
        answer: [text("This model cannot open book.pdf (application/pdf).")], message: [],
      });
    }
  });

  it("sends a message-only file after a note even if a later rule accepts it directly", () => {
    const first = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    expect(prepareLlmToolAnswer(marked(file), { rules: [first, rule] }, "test")).toEqual({
      answer: [text("book.pdf follows in the next message.")], message: [file],
    });
  });

  it("does not pass on a file larger than the rule allows, in the answer or the next message", () => {
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    for (const statement of [input, { rules: [later] }]) {
      expect(prepareLlmToolAnswer(marked(large), statement, "test")).toEqual({
        answer: [text("big.pdf is too large for this model (2 bytes; at most 1).")], message: [],
      });
    }
  });

  it("shortens a long name and a long media type in every note, not on the file it passes on", () => {
    const name = "n".repeat(100_000);
    const short = `${"n".repeat(200)}…`;
    const long = { ...file, name };
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    expect(prepareLlmToolAnswer(marked({ ...long, mimeType: `application/${"x".repeat(100_000)}` }), undefined, "test").answer)
      .toEqual([text(`This model cannot open ${short} (application/${"x".repeat(188)}…).`)]);
    expect(prepareLlmToolAnswer(marked({ ...large, name }), input, "test").answer)
      .toEqual([text(`${short} is too large for this model (2 bytes; at most 1).`)]);
    expect(prepareLlmToolAnswer(marked(long), { rules: [later] }, "test"))
      .toEqual({ answer: [text(`${short} follows in the next message.`)], message: [long] });
    expect(prepareLlmToolAnswer(marked({ ...file, name: `${"n".repeat(199)}😀` }), undefined, "test").answer)
      .toEqual([text(`This model cannot open ${"n".repeat(199)}… (application/pdf).`)]);
  });

  it("lists at most 100 notes, says how many are left out and still passes on every file", () => {
    const files = Array.from({ length: 103 }, () => file);
    const later = { ...rule, answerMimeTypes: [], messageMimeTypes: ["application/"] };
    const result = prepareLlmToolAnswer(marked(...files), { rules: [later] }, "test");
    expect(result.message).toEqual(files);
    expect(result.answer).toHaveLength(101);
    expect(result.answer[100]).toEqual(text("Notes about 3 more files are left out."));
    const listed = prepareLlmToolAnswer(marked(...files.slice(3)), undefined, "test").answer;
    expect(listed).toHaveLength(100);
    expect(listed[99]).toEqual(text("This model cannot open book.pdf (application/pdf)."));
  });

  it("shares one limit across text parts and keeps later file notes", () => {
    const first = text("a".repeat(59_998));
    const value = marked(first, text("abcd"), text("later"), file);
    expect(prepareLlmToolAnswer(value, undefined, "test").answer).toEqual([
      first, text("ab\nThe tool answer was cut. Showing 60000 of 60007 characters."),
      text("This model cannot open book.pdf (application/pdf)."),
    ]);
  });

  it("never serializes bytes from a malformed marked answer", () => {
    for (const value of [
      { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: [3] }] },
      { cinatraToolAnswer: 1, count: 42 },
      { cinatraToolAnswer: 1, parts: new Array(1) },
    ]) {
      expect(prepareLlmToolAnswer(value, input, "test")).toEqual({
        answer: [text("The tool's answer could not be read.")], message: [],
      });
    }
  });

  it("calls an answer unreadable when a part cannot be read, whatever the model takes", () => {
    const unreadable = { get() { throw new Error("unreadable"); } };
    const parts: unknown[] = [
      { ...file, bytes: new Proxy(new Uint8Array([1]), {}) },
      { ...file, bytes: Object.create(Uint8Array.prototype) },
      ...["type", "mimeType", "name", "bytes"].map((key) => Object.defineProperty({ ...file }, key, unreadable)),
      Object.defineProperty({ ...text("a") }, "text", unreadable),
    ];
    for (const part of parts) {
      for (const statement of [input, undefined]) {
        expect(prepareLlmToolAnswer({ cinatraToolAnswer: 1, parts: [part] }, statement, "test")).toEqual({
          answer: [text("The tool's answer could not be read.")], message: [],
        });
      }
    }
  });

  it("measures the bytes, not a size the tool wrote on them", () => {
    const sized = (length: number, size: PropertyDescriptor) =>
      ({ ...file, bytes: Object.defineProperty(new Uint8Array(length), "byteLength", size) });
    expect(prepareLlmToolAnswer(marked(sized(2, { value: 0 })), input, "test").answer)
      .toEqual([text("book.pdf is too large for this model (2 bytes; at most 1).")]);
    const small = sized(1, { get() { throw new Error("unreadable"); } });
    expect(prepareLlmToolAnswer(marked(small), input, "test").answer[0]).toMatchObject({ type: "file", name: "book.pdf" });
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
