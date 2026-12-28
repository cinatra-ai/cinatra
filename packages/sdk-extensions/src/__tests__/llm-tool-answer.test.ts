import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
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
const unreadable = { answer: [text("The tool's answer could not be read.")], message: [] };

describe("tool answers", () => {
  it("keeps text, a picture and a file in order with the same bytes", () => {
    const value = marked(text("hello"), image, file);
    const result = prepareLlmToolAnswer(value, input, "TEST-1");
    expect(result).toEqual({ answer: value.parts, message: [] });
  });

  it("keeps the JSON spelling of a plain answer", () => {
    const value = { parts: ["hello"], count: 2 };
    expect(prepareLlmToolAnswer(value, input, "test")).toEqual({ answer: [text(JSON.stringify(value))], message: [] });
    for (const plain of [null, "hello", 7, false, [1, "a"], {}, { error: "MCP call failed: 500", more: undefined }]) {
      expect(prepareLlmToolAnswer(plain, undefined, "test").answer).toEqual([text(JSON.stringify(plain))]);
    }
  });

  // Each row: what the tool returns and the JSON the model gets, or null for the sentence.
  const twice = { a: 1 };
  const cycle: Record<string, unknown> = { a: 1 };
  cycle.self = [cycle];
  const hidden = Object.defineProperty({ a: 1 }, "b", { value: 2, enumerable: false });
  const ownIterator = Object.create(Array.prototype, { [Symbol.iterator]: { value: function* () { yield 1; } } });
  let deep: unknown = 1;
  for (let level = 0; level < 100_000; level++) deep = [deep];
  it.each<[string, unknown, string | null]>([
    ["nothing", undefined, null],
    ["NaN", NaN, null],
    ["Infinity", Infinity, null],
    ["-Infinity in a field", { a: -Infinity }, null],
    ["NaN in a list", [1, NaN], null],
    ["a BigInt", BigInt(1), null],
    ["a BigInt in a field", { a: BigInt(1) }, null],
    ["a function", () => 1, null],
    ["a function in a field", { a: 1, run() {} }, null],
    ["a symbol", Symbol("a"), null],
    ["a symbol in a field", { a: Symbol("a") }, null],
    ["a symbol as a key", { a: 1, [Symbol("b")]: 2 }, null],
    ["a hidden field", hidden, null],
    ["undefined in a list", [1, undefined], null],
    ["a hole in a list", [1, , 2], null],
    ["a field written on a list", Object.assign([1], { a: 2 }), null],
    ["a Date", new Date(0), null],
    ["a Date in a field", { at: new Date(0) }, null],
    ["a Map", new Map([["a", 1]]), null],
    ["a Set in a field", { a: new Set([1]) }, null],
    ["an Error", new Error("a"), null],
    ["a class object", new (class Row { a = 1; })(), null],
    ["a boxed number", Object(1), null],
    ["bytes outside a file part", { a: new Uint8Array([1]) }, null],
    ["a cycle", cycle, null],
    ["a very deep answer", deep, null],
    ["a getter that throws", { get a() { throw new Error("a"); } }, null],
    ["-0", { a: -0 }, '{"a":0}'],
    ["an undefined field", { a: 1, b: undefined }, '{"a":1}'],
    ["a getter", { get a() { return 1; } }, '{"a":1}'],
    ["the same object twice", [twice, { b: twice }], '[{"a":1},{"b":{"a":1}}]'],
    ["an object without a prototype", Object.assign(Object.create(null), { a: 1 }), '{"a":1}'],
    ["a plain object of another realm", runInNewContext("({ a: { b: 1 } })"), '{"a":{"b":1}}'],
    ["a class object of another realm", runInNewContext("new (class Row { a = 1; })()"), null],
    ["a subclass of Array, as the list it is", (class Rows extends Array<number> {}).of(1, 2), "[1,2]"],
    ["a list of another realm", runInNewContext("[1, { a: [2] }]"), '[1,{"a":[2]}]'],
    ["a list with its own iterator", Object.setPrototypeOf([1, 2], ownIterator), "[1,2]"],
    ["a list that inherits toJSON", (class Rows extends Array<number> { toJSON() { return "a"; } }).of(1), null],
    ["a toJSON function", { a: 1, toJSON: () => ({ b: 2 }) }, null],
    ["a toJSON function in a field", { a: { toJSON: () => 1 } }, null],
    ["a field named toJSON that is data", { toJSON: "a" }, '{"toJSON":"a"}'],
    ["a field named __proto__", JSON.parse('{"__proto__":{"a":1}}'), '{"__proto__":{"a":1}}'],
    ["parsed JSON", JSON.parse('{"a":[null,true,1.5,"b",{}]}'), '{"a":[null,true,1.5,"b",{}]}'],
  ])("reads a plain answer: %s", (_name, value, json) => {
    expect(prepareLlmToolAnswer(value, input, "test")).toEqual(
      json === null ? unreadable : { answer: [text(json)], message: [] },
    );
  });

  it("reads every field of a tool once", () => {
    const reads: string[] = [];
    const once = <T,>(name: string, value: T) => ({ enumerable: true, get() { reads.push(name); return value; } });
    const inner = Object.defineProperties({}, { b: once("b", 2) });
    const plain = Object.defineProperties({}, { cinatraToolAnswer: once("mark", 0), a: once("a", inner) });
    expect(prepareLlmToolAnswer(plain, input, "test").answer).toEqual([text('{"cinatraToolAnswer":0,"a":{"b":2}}')]);
    expect(reads.splice(0).sort()).toEqual(["a", "b", "mark"]);

    const fields = Object.entries(file).map(([key, value]) => [key, once(key, value)]);
    const part = Object.defineProperties({}, Object.fromEntries(fields));
    const value = Object.defineProperties({}, { cinatraToolAnswer: once("mark", 1), parts: once("parts", [part]) });
    expect(prepareLlmToolAnswer(value, input, "test").answer).toEqual([file]);
    expect(reads.sort()).toEqual(["bytes", "mark", "mimeType", "name", "parts", "type"]);
  });

  // The getter gives an object around it first and plain data later, so only one read finds the cycle.
  it("finds a cycle at the root, in a field, in a list and in a file part, on the first read", () => {
    const loop = (around: (inner: object) => unknown) => {
      let reads = 0;
      const inner: object = { get again() { return reads++ ? 1 : value; } };
      const value = around(inner);
      return { value, reads: () => reads };
    };
    for (const { value, reads } of [
      loop((inner) => inner),
      loop((inner) => ({ a: inner })),
      loop((inner) => [inner]),
      loop((inner) => ({ cinatraToolAnswer: 1, parts: [{ ...text("a"), inner }] })),
    ]) {
      expect(prepareLlmToolAnswer(value, input, "test")).toEqual(unreadable);
      expect(reads()).toBe(1);
    }
  });

  it("reads in the order of JSON, so a value that changes on each read gives the same text", () => {
    const build = () => {
      let count = 0;
      const next = { enumerable: true, get: () => ++count };
      const list = Object.defineProperties([0, 0], { 0: next, 1: next });
      return Object.defineProperties({}, {
        b: next, a: { enumerable: true, value: { list, c: 0 } }, 7: next, d: next,
      });
    };
    expect(JSON.stringify(build())).toBe('{"7":1,"b":2,"a":{"list":[3,4],"c":0},"d":5}');
    expect(prepareLlmToolAnswer(build(), input, "test").answer).toEqual([text(JSON.stringify(build()))]);
  });

  it("reads a field named toJSON once", () => {
    let reads = 0;
    const value = { get toJSON() { return reads++; } };
    expect(prepareLlmToolAnswer(value, input, "test").answer).toEqual([text('{"toJSON":0}')]);
    expect(reads).toBe(1);
  });

  it("does not opt in on a second look when the mark changes", () => {
    let reads = 0;
    const value = { get cinatraToolAnswer() { return reads++; }, parts: [text("a")] };
    expect(prepareLlmToolAnswer(value, input, "test").answer).toEqual([
      text('{"cinatraToolAnswer":0,"parts":[{"type":"text","text":"a"}]}'),
    ]);
  });

  it("takes a marked answer of another realm with its bytes", () => {
    const value = runInNewContext(`({ cinatraToolAnswer: 1, parts: [
      { type: "file", name: "book.pdf", mimeType: "application/pdf", bytes: new Uint8Array([2]) },
    ] })`);
    const { answer } = prepareLlmToolAnswer(value, input, "test");
    expect(answer).toEqual([file]);
    expect(Object.getPrototypeOf((answer[0] as typeof file).bytes)).toBe(Uint8Array.prototype);
  });

  it("gives the bytes memory of their own, so the tool cannot change them later", () => {
    // A Buffer shares its memory with a slice of it, so a slice is no copy.
    for (const bytes of [new Uint8Array(1), new Uint8Array(new SharedArrayBuffer(1)), Buffer.from([0])]) {
      bytes[0] = 7;
      const { answer } = prepareLlmToolAnswer(marked({ ...file, bytes }), input, "test");
      bytes[0] = 8;
      expect(answer).toEqual([{ ...file, bytes: new Uint8Array([7]) }]);
      const copy = (answer[0] as typeof file).bytes;
      expect(Object.getPrototypeOf(copy)).toBe(Uint8Array.prototype);
      expect(copy.buffer).toBeInstanceOf(ArrayBuffer);
      expect(copy.buffer.byteLength).toBe(1);
    }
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

  it("shows a name and a media type of exactly 200 characters whole, and cuts one more", () => {
    const note = (name: string, mimeType: string) =>
      prepareLlmToolAnswer(marked({ ...file, name, mimeType }), undefined, "test").answer;
    const name = "n".repeat(200);
    const mime = `application/${"x".repeat(188)}`;
    expect(note(name, mime)).toEqual([text(`This model cannot open ${name} (${mime}).`)]);
    expect(note(`${name}n`, `${mime}x`)).toEqual([text(`This model cannot open ${name}… (${mime}…).`)]);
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

  it("keeps text parts of exactly 60,000 characters in total whole, and cuts one more", () => {
    const first = text("a".repeat(30_000));
    const fits = marked(first, text("b".repeat(30_000)));
    expect(prepareLlmToolAnswer(fits, undefined, "test").answer).toEqual(fits.parts);
    expect(prepareLlmToolAnswer(marked(first, text("b".repeat(30_001))), undefined, "test").answer).toEqual([
      first, text(`${"b".repeat(30_000)}\nThe tool answer was cut. Showing 60000 of 60001 characters.`),
    ]);
  });

  it("shares one limit across text parts and keeps later file notes", () => {
    const first = text("a".repeat(59_998));
    const value = marked(first, text("abcd"), text("later"), file);
    expect(prepareLlmToolAnswer(value, undefined, "test").answer).toEqual([
      first, text("ab\nThe tool answer was cut. Showing 60000 of 60007 characters."),
      text("This model cannot open book.pdf (application/pdf)."),
    ]);
  });

  it("answers a malformed marked answer with one sentence and never turns it into JSON", () => {
    const gone = new Uint8Array([1]);
    structuredClone(gone.buffer, { transfer: [gone.buffer] });
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const results = [
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: [3] }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: gone }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: new Proxy(new Uint8Array([1]), {}) }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: Object.create(Uint8Array.prototype) }] },
        { cinatraToolAnswer: 1, parts: [file, { ...text("a"), text: 1 }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, get name() { throw new Error("a"); } }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, mimeType: "image/" }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, mimeType: "png" }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, name: 1 }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, type: "audio" }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: new Uint16Array([1]) }] },
        { cinatraToolAnswer: 1, parts: [file, { ...image, bytes: { ...image.bytes } }] },
        { cinatraToolAnswer: 1, parts: [file], at: new Date(0) },
        { cinatraToolAnswer: 1, parts: [file, null] },
        { cinatraToolAnswer: 1, parts: [file, "a"] },
        { cinatraToolAnswer: 1, parts: new Array(1) },
        { cinatraToolAnswer: 1, parts: [] },
        { cinatraToolAnswer: 1, count: 42 },
      ].map((value) => prepareLlmToolAnswer(value, input, "test"));
      const calls = stringify.mock.calls.length;
      stringify.mockRestore();
      expect(results).toEqual(results.map(() => unreadable));
      expect(calls).toBe(0);
    } finally {
      stringify.mockRestore();
    }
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
