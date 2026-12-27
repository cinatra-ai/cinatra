import { describe, expect, it } from "vitest";

import { createZipBuffer, readZipFiles } from "../zip";

describe("cli-api zip codec", () => {
  it("round-trips a store-only archive", () => {
    const buf = createZipBuffer([
      { name: "agent.json", content: '{"formatVersion":1}' },
      { name: "manifest.json", content: '{"version":1}' },
    ]);
    const files = readZipFiles(buf);
    expect(files.get("agent.json")).toBe('{"formatVersion":1}');
    expect(files.get("manifest.json")).toBe('{"version":1}');
  });

  it("preserves UTF-8 content exactly", () => {
    const content = '{"name":"Café — 日本語 — 🚀"}';
    const buf = createZipBuffer([{ name: "agent.json", content }]);
    expect(readZipFiles(buf).get("agent.json")).toBe(content);
  });

  it("returns empty for a too-short buffer without throwing", () => {
    expect(readZipFiles(Buffer.from([1, 2, 3])).size).toBe(0);
    expect(readZipFiles(Buffer.alloc(0)).size).toBe(0);
  });

  it("returns empty when no EOCD signature is present", () => {
    expect(readZipFiles(Buffer.alloc(64, 0xff)).size).toBe(0);
  });

  it("does not throw on a truncated central directory", () => {
    const full = createZipBuffer([
      { name: "agent.json", content: '{"formatVersion":1}' },
    ]);
    // Corrupt the central-directory offset region by truncating the tail just
    // past where the EOCD would normally let the reader walk into OOB territory.
    const truncated = full.subarray(0, Math.floor(full.length / 2));
    // Must not throw — returns whatever parsed cleanly (possibly nothing).
    expect(() => readZipFiles(truncated)).not.toThrow();
  });

  // cinatra#7068: a compressed member was taken for its own content.
  const pair = () =>
    createZipBuffer([
      { name: "agent.json", content: '{"formatVersion":1}' },
      { name: "notes.md", content: "Notes" },
    ]);

  it.each([
    [8, "method 8, deflate"],
    [93, "method 93"],
  ])("refuses a compressed member and names it and the method (%i)", (method, words) => {
    for (const [signature, offset] of [[[0x50, 0x4b, 0x01, 0x02], 10], [[0x50, 0x4b, 0x03, 0x04], 8]] as const) {
      const buf = pair();
      buf.writeUInt16LE(method, buf.lastIndexOf(Buffer.from(signature)) + offset);
      expect(() => readZipFiles(buf)).toThrow(`"notes.md" is compressed (${words})`);
    }
  });

  // red-first-pin: returns what it could read when the last member is cut off
  it("returns what it could read when the last member is cut off", () => {
    const buf = pair();
    const last = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    buf.writeUInt32LE(buf.length, last + 20);
    expect([...readZipFiles(buf).keys()]).toEqual(["agent.json"]);
  });
});
