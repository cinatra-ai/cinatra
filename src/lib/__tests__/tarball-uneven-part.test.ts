import { randomBytes } from "node:crypto";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { Header, Pax, createSync } from "tar";
import { describe, expect, it } from "vitest";
import { findUnevenPart } from "@/lib/extension-materialization-plan-executor";

// Before the change the module has no such export.
// red-first-expect: findUnevenPart) is not a function

const BLOCK = 512;
const zeros = (blocks: number) => Buffer.alloc(blocks * BLOCK);
type Change = [at: number, text: string];

function checksum(bytes: Buffer, signed = false) {
  bytes.fill(" ", 148, 156);
  const sum = bytes.reduce((total, byte) => total + byte - (signed && byte > 127 ? 256 : 0), 0);
  bytes.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
}
/** One entry; `changes` are written into its header block, with a new checksum. */
function entry(path: string, body: string | Buffer = "x", type = "0", changes: Change[] = [], signed = false) {
  const content = Buffer.from(body);
  const bytes = Buffer.alloc(BLOCK);
  new Header({ path, type: "File", size: content.length, mode: 0o644, mtime: new Date(0) }).encode(bytes);
  for (const [at, text] of [[156, type] as Change, ...changes]) bytes.write(text, at, "latin1");
  checksum(bytes, signed);
  return Buffer.concat([bytes, content, Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK)]);
}
const archive = (...parts: Uint8Array[]) => gzipSync(Buffer.concat([...parts, zeros(2)]));
const manifest = entry("package/package.json", "{}");
const record = (text: string) => {
  let length = Buffer.byteLength(text) + 3;
  while (Buffer.byteLength(`${length} ${text}\n`) !== length) length++;
  return `${length} ${text}\n`;
};
const extended = (...records: string[]) => entry("PaxHeader/a", records.join(""), "x");
const long = `package/${"d".repeat(120)}/${"é".repeat(60)}`;

describe("findUnevenPart finds", () => {
  const damaged = "a header that is damaged";
  const stray = "a link name on an entry that is no link";
  const twoSizes = "an entry with two sizes";
  const records = "an extended header with two readings";
  const longName = "a long name with two readings";
  it.each<[string, Uint8Array[], string]>([
    ["a checksum that is wrong", [manifest, zeros(1).fill("made-up")], damaged],
    ["a checksum over signed bytes", [entry("package/notes", manifest, "0", [[265, "\xe9"]], true)], damaged],
    ["a number that cannot be read", [entry("package/notes", manifest, "0", [[108, "\x81"]])], damaged],
    ["a prefix under another version of the mark", [manifest, entry("package/package.json", "{}", "0", [[263, "  "], [345, "package/x"]])], "a name prefix under an unknown mark"],
    ["a line break behind the end of a name", [entry("package/a", "x", "0", [[20, "\n"]])], "bytes behind the end of a name"],
    ["an extended header without a name", [manifest, entry("PaxHeader/a", record("path=package/b"), "x", [[0, "\0".repeat(11)]]), entry("package/package.json", "{}")], "a header without a name"],
    ["a long name block without a name", [entry("././@LongLink", "package/b\0", "L", [[0, "\0".repeat(13)]]), entry("package/a")], "a header without a name"],
    ["a file with a link name", [entry("package/a", "x", "0", [[157, "package/b"]])], stray],
    ["a folder with a link name", [entry("package/a/", "", "5", [[157, "package/b"]])], stray],
    // One version leaves such a file out when the link name goes outside the folder.
    ["a file with a link name in an extended header", [extended(record("linkpath=../b")), entry("package/a")], stray],
    ["a file with a link name in an extended header before a global one", [extended(record("linkpath=../b")), entry("pax_global_header", record("comment=a"), "g"), entry("package/a")], stray],
    ["a file with a link name in a line of a comment", [extended(record(`comment=a\n${record("linkpath=../b").trim()}`)), entry("package/a")], stray],
    ["a file behind a link and a global header with a link name in a line of a comment", [entry("pax_global_header", record(`comment=a\n${record("linkpath=../b").trim()}`), "g"), entry("package/l", "", "2", [[157, "x"]]), manifest], stray],
    ["a file with a link name before a long empty one that can be cut", [extended(record("linkpath=../b"), record(`linkpath=\0${"é".repeat(600)}`)), entry("package/a")], stray],
    ["a file with a long link name", [entry("././@LongLink", "../b\0", "K"), entry("package/a")], stray],
    ["a folder with a long link name", [entry("././@LongLink", "../b\0", "K"), entry("package/a/", "", "5")], stray],
    ["a link with its name in an extended header alone", [extended(record("path=package/l"), record("linkpath=x"), record("size=0")), entry("package/l", "", "2"), entry("package/data", manifest)], "a link without a link name of its own"],
    ["an extended header before a global one", [extended(record("size=0")), entry("pax_global_header", record("comment=a"), "g"), entry("package/a", "")], "an extended header of another one"],
    ["a long name of the old kind", [entry("././@LongLink", "package/package.json", "N"), entry("package/x.json")], "an entry of a type that is not read"],
    ["a sparse file", [extended(record("GNU.sparse.major=1")), entry("package/a")], "an entry of a type that is not read"],
    ["a sparse file of the old kind", [manifest, entry("package/a", "", "S")], "an entry of a type that is not read"],
    // A block of zeros ends the map, so the library names no entry before the end.
    ["a sparse file of the old kind with a map in more blocks", [manifest, entry("package/a", "", "S", [[482, "\x01"]]), zeros(1).fill("made-up")], "an entry of a type that is not read"],
    ["a size of letters behind digits", [entry("package/a", "x", "0", [[124, "0000000001x"]])], "a size that is no number"],
    ["a size in an extended header before an entry of an unknown type", [extended(record("size=1")), entry("package/a", "", "Z")], twoSizes],
    ["a record with a line break", [extended(record(`comment=a\n${record("path=package/b").trim()}`)), entry("package/a")], records],
    ["a file with its name in the prefix alone that a line of a comment makes a folder", [extended(record(`comment=a\n${record("path=package/lib/").trim()}`)), entry("", "", "0", [[345, "package/lib"]]), entry("package/lib/x.js")], records],
    ["a line in a value that is a size without a value", [Buffer.concat([extended(record("comment=hello\n7 size")), entry("package/a")])], records],
    ["a line that is a size once its line separator is lost", [extended(record(`comment=${"a".repeat(512)}\n18 size=1\0\u2028x`)), entry("package/a", "abc")], records],
    ["a line that is a name once a character is lost", [extended(record(`comment=${"a".repeat(512)}\n25 path=package/b\0é`)), entry("package/a")], records],
    ["a line that is a size once a blank is lost", [extended(record("size=3"), record(`comment=${"b".repeat(512)}\n10 size=1\n12 size=\u00a03`)), entry("package/a", "abc")], records],
    ["a length with zeros before it and a name", [extended("021 path=package/bcd\n"), entry("package/a")], records],
    ["a name with a byte that is no text", [entry("PaxHeader/a", Buffer.from("18 path=package/\xff\n", "latin1"), "x"), entry("package/a")], records],
    ["a line of another length in a value", [extended(record(`comment=a\n2036 path=package/package.json\0${"é".repeat(1000)}`)), entry("package/a")], records],
    ["a name with a line break behind a NUL", [extended(record("path=package/b\0c\rd")), entry("package/a")], records],
    ["a record behind a NUL", [extended("\0\n", record("path=package/b")), entry("package/a")], records],
    ["a length with a zero before it", [extended(`0${record("path=package/bcd").replace("20", "21")}`), entry("package/a")], records],
    ["an empty name", [extended(record("path=")), entry("package/a")], records],
    ["a long name with a line break behind its end", [entry("././@LongLink", "package/b\0\nc", "L"), entry("package/a")], longName],
    ["a long name above the limit for a path", [manifest, entry("././@LongLink", `package/${"c:".repeat(16_385)}package.json\0`, "L"), entry("package/x", randomBytes(5000))], longName],
    ["a name above the limit for a path in an extended header", [manifest, extended(record(`path=package/${"c:".repeat(16_385)}package.json`)), entry("package/x", randomBytes(5000))], records],
    ["a name not in ASCII in an extended header of two blocks", [extended(record(`path=package/d${"é".repeat(300)}`)), entry("package/a")], records],
    ["a name not in ASCII in the second block of an extended header", [extended(record(`comment=${"c".repeat(600)}`), record("path=package/café.txt")), entry("package/a")], records],
    ["a character across two blocks of an extended header", [extended(record(`path=package/${"d".repeat(494)}é`)), entry("package/a")], records],
    ["a long name of two blocks that is not in ASCII", [entry("././@LongLink", `package/d${"é".repeat(300)}\0`, "L"), entry("package/a")], longName],
    ["an entry behind one block of zeros", [manifest, zeros(1), manifest], "an entry behind a block of zeros"],
    ["an entry behind one block of zeros at the start", [zeros(1), manifest], "an entry behind a block of zeros"],
    // The archive ends above one chunk of the unpacking stream.
    ["an entry behind one block of zeros, far inside", [entry("package/a", "x".repeat(200_000)), zeros(1), manifest], "an entry behind a block of zeros"],
  ])("%s", async (_case, parts, expected) => {
    expect(await findUnevenPart(archive(...parts))).toBe(expected);
  });

  it.each([2, 200])("packed data that ends too early, behind %i blocks of zeros", async (blocks) => {
    await expect(findUnevenPart(gzipSync(Buffer.concat([manifest, zeros(blocks)])).subarray(0, -5))).rejects.toThrow("unexpected end of file");
  });

  it("packed data that unpacks to more than 1000 times its size", async () => {
    await expect(findUnevenPart(gzipSync(Buffer.concat([manifest, zeros(20_000)]), { level: 9 }))).rejects.toThrow("unpacks to too much");
  });

  it.each([14_848, 20_000])("data packed with zstd in two parts, the first with %i bytes of content", async (length) => {
    const first = Buffer.concat([manifest, entry("package/a", "a".repeat(length))]);
    const second = Buffer.concat([entry("package/package.json", '{"name":"other"}'), zeros(2)]);
    expect(await findUnevenPart(Buffer.concat([zstdCompressSync(first), zstdCompressSync(second)]))).toBe("data packed with zstd");
  });

  it("a second packed part behind zeros", async () => {
    expect(await findUnevenPart(Buffer.concat([gzipSync(manifest), zeros(1), gzipSync(manifest)]))).toBe("bytes behind the packed data");
  });

  it("bytes that are no whole block behind one block of zeros", async () => {
    expect(await findUnevenPart(gzipSync(Buffer.concat([manifest, zeros(1), Buffer.from("x")])))).toBe("an entry behind a block of zeros");
  });
});

// A line in the second block of a header can be cut inside a character, and is longer
// then: by 4 bytes for two bytes, by 3 or 6 for three, by 2, 5 or 8 for four.
describe("findUnevenPart and a line with a length that it can only have when it is cut", () => {
  const withLine = (line: string) => archive(extended(record(`comment=${"c".repeat(600)}\n${line}`)), entry("package/a", "abc"));
  it.each([
    ["é", 22, [22, 26], [21, 23, 25, 27, 99]],
    ["€", 23, [23, 26, 29], [22, 24, 25, 27, 28, 30]],
    ["😀", 24, [24, 26, 29, 32], [23, 25, 27, 28, 30, 31, 33]],
  ])("%s", async (character, whole, counts, doesNot) => {
    const line = (length: number) => `${length} path=package/caf${character}`;
    expect(Buffer.byteLength(line(whole)) + 1).toBe(whole);
    for (const length of counts) expect([length, await findUnevenPart(withLine(line(length)))]).toEqual([length, "an extended header with two readings"]);
    for (const length of doesNot) expect([length, await findUnevenPart(withLine(line(length)))]).toEqual([length, null]);
  });
});

it("findUnevenPart stops when an archive has too many lines to cut", async () => {
  // Each line says four bytes more than it has, so that each of its cuts has to be tried.
  const lines = `\n511 size=5000\0${"é".repeat(246)}`.repeat(1000);
  const header = extended(record(`comment=${"c".repeat(600)}${lines}`));
  const file = entry("package/a", randomBytes(5000));
  expect(await findUnevenPart(archive(...Array.from({ length: 20 }, () => [header, file]).flat()))).toBe("an extended header with two readings");
});

describe("findUnevenPart finds nothing in", () => {
  it.each<[string, Uint8Array]>([
    ["files and folders", archive(entry("package/", "", "5"), manifest, entry("package/a", "", "\0"))],
    ["an archive that is not packed", Buffer.concat([manifest, zeros(2)])],
    ["an archive in two gzip members", Buffer.concat([gzipSync(manifest), archive(entry("package/a"))])],
    ["zeros behind the packed data", Buffer.concat([gzipSync(manifest), zeros(1)])],
    ["a long run of zeros at the end", archive(manifest, zeros(400))],
    ["an archive with one block of zeros at the end", gzipSync(Buffer.concat([manifest, zeros(1)]))],
    ["an archive without a block of zeros", gzipSync(manifest)],
    ["a file of zeros", archive(entry("package/a", zeros(4)), manifest)],
    ["a file that holds an archive", archive(entry("package/a.tar", Buffer.concat([manifest, zeros(1), manifest])))],
    ["a link with a long name", archive(extended(record(`linkpath=${long}`)), entry("package/l", "", "2", [[157, long.slice(0, 100)]]), manifest)],
    ["a link with a long name not in ASCII in an extended header", archive(extended(record(`linkpath=package/${"é".repeat(300)}`)), entry("package/l", "", "2", [[157, "package/x"]]), manifest)],
    ["a link with a long name not in ASCII", archive(entry("././@LongLink", `package/${"é".repeat(300)}\0`, "K"), entry("package/l", "", "2", [[157, "package/x"]]), manifest)],
    ["a link with its name in an extended header too", archive(extended(record("linkpath=../b")), entry("package/l", "", "2", [[157, "../b"]]), manifest)],
    // Both versions stop at two blocks.
    ["an archive with an entry behind the two blocks", archive(manifest, zeros(2), manifest)],
    ["a long name in an extended header", archive(new Pax({ path: long, size: 1, mtime: new Date(0), uname: "é" }).encode(), entry("package/short"))],
    ["an extended header with a value that is no text", archive(entry("PaxHeader/a", Buffer.from("22 SCHILY.xattr.a=\xff\n\0\n" + record("path=package/b"), "latin1"), "x"), entry("package/short"))],
    ["an extended header with a name that stands twice", archive(extended(record("path=package/b"), record("path=package/c")), entry("package/a"))],
    ["a name not in ASCII in the first block of an extended header", archive(extended(record("path=package/café.txt"), record(`comment=${"c".repeat(600)}`)), entry("package/short"))],
    ["a file with its name in an extended header alone", archive(extended(record("path=package/b")), entry("a", "x", "0", [[0, "\0"]]))],
    ["a name of digits alone", archive(extended(record("path=123")), entry("package/a"))],
    ["a record length with many zeros before it", archive(extended("000000000000000030 comment=hi\n"), entry("package/a"))],
    ["a large size before a global header", archive(extended(record("size=1048577")), entry("pax_global_header", record("comment=a"), "g"), entry("package/a", Buffer.alloc(1048577, "ab")))],
    ["an archive that is not packed and starts like a gzip file", Buffer.concat([entry("\x1fvolume", "", "V"), manifest, zeros(2)])],
    ["a comment with a line that starts with a digit and has the word size", archive(extended(record("comment=first\n2nd line describes file size")), entry("package/a"))],
    ["a comment with a line that has another length than it says", archive(extended(record("comment=first\n99 path=package/b\n3 size=1")), entry("package/a"))],
    ["a comment that looks like a whole record", archive(extended(record(`comment=${record("path=package/b").trim()}`)), entry("package/a"))],
    ["a comment with a line that is a whole record of another kind", archive(extended(record(`comment=first\n${record("uname=path size").trim()}`)), entry("package/a"))],
    ["a comment not in ASCII with a line about a size, in the second block", archive(extended(record(`comment=${"c".repeat(600)}\n2. größe: size and path`)), entry("package/a"))],
    ["a comment with a line that is a name, before the name itself", archive(extended(record(`comment=a\n${record("path=package/c").trim()}`), record("path=package/b")), entry("package/a"))],
    ["a comment with a line that is the size that the file has", archive(extended(record(`comment=a\n${record("size=3").trim()}`)), entry("package/a", "abc"))],
    ["a comment with a line that is the name that the file has", archive(extended(record(`comment=a\n${record("path=package/a").trim()}`)), entry("package/a"))],
    ["a comment with a line that is the long name that the file has", archive(entry("././@LongLink", "package/b\0", "L"), extended(record(`comment=a\n${record("path=package/b").trim()}`)), entry("package/a"))],
    ["a comment with a line that is an empty link name", archive(extended(record(`comment=a\n${record("linkpath=").trim()}`)), entry("package/a"))],
    ["a line that is the same size whether it is cut or not", archive(extended(record("size=3"), record(`comment=${"c".repeat(600)}\n13 size=3\0é`)), entry("package/a", "abc"))],
    ["a long name with text not in ASCII behind its end, in the second block", archive(entry("././@LongLink", `package/${"d".repeat(600)}\0é`, "L"), entry("package/a"))],
    ["a comment with a line that is the name that the folder has", archive(extended(record(`comment=a\n${record("path=package/lib/").trim()}`)), entry("package/lib/", "", "5"), entry("package/lib/x.js"))],
    ["a name in the prefix alone", archive(extended(record("comment=a")), entry("", "", "0", [[345, "package/lib"]]))],
    ["a comment of two lines", archive(extended(record("comment=first\n2nd line"), record("path=package/b")), entry("package/a"))],
    ["a value with a line that starts with no number", archive(extended(record("comment=first\n    path=second")), entry("package/a"))],
    ["a name that ends at a NUL", archive(extended(record("path=package/b\0c")), entry("package/a"))],
    ["a size in an extended header alone", archive(extended(record("size=600")), entry("package/a", "x".repeat(600), "0", [[124, "00000000000"]]), manifest)],
    ["a size in an extended header before a global one", archive(extended(record("size=1")), entry("pax_global_header", record("comment=a"), "g"), entry("package/a"))],
    ["a long name with many NULs behind it", archive(entry("././@LongLink", `package/a${"\0".repeat(1_000_000)}`, "L"), entry("package/x", randomBytes(5000)))],
    ["a name with many NULs behind it in an extended header", archive(extended(record(`path=package/a${"\0".repeat(1_000_000)}`)), entry("package/x", randomBytes(5000)))],
    ["a long name of exactly 32768 characters, the limit for a path", archive(entry("././@LongLink", `package/${"d/".repeat(16_379)}ab\0`, "L"), entry("package/x", randomBytes(5000)))],
    ["a long name with a line separator", archive(entry("././@LongLink", `package/${"d".repeat(105)}\u2028ok.txt\0`, "L"), entry("package/a"))],
    ["an extended header without a size before a global one", archive(extended(record("path=package/b")), entry("pax_global_header", record("comment=a"), "g"), entry("package/a"))],
    ["the label of a volume", archive(entry("backup", "", "V"), manifest)],
    ["the label of a volume as GNU tar writes it", archive(entry("backup", "", "V", [[124, "\0".repeat(12)]]), manifest)],
    ["a name in ASCII in an extended header of two blocks", archive(extended(record(`path=package/${"d".repeat(600)}`)), entry("package/short"))],
    ["a text not in ASCII beside the name in an extended header of two blocks", archive(extended(record(`comment=${"é".repeat(300)}`), record("path=package/b")), entry("package/short"))],
    ["a long name of the GNU kind", archive(entry("././@LongLink", `${long}\0`, "L"), entry("package/short", "x", "0", [[257, "ustar  \0"]]))],
    ["the comment of git archive", archive(entry("pax_global_header", record(`comment=${"a".repeat(40)}`), "g"), manifest)],
    ["a size and an owner in base 256", archive(entry("package/a", "x", "0", [[124, `\x80${"\0".repeat(10)}\x01`], [108, "\x80\0\0\0\x01\0\0\0"]]))],
  ])("%s", async (_case, bytes) => {
    expect(await findUnevenPart(bytes)).toBe(null);
  });

  // Written in the test, so that the file also loads with version 7.
  it("what the library writes", async () => {
    const bytes = Buffer.concat([...createSync({ gzip: true, cwd: import.meta.dirname }, ["tarball-uneven-part.test.ts"])]);
    expect(await findUnevenPart(bytes)).toBe(null);
  });
});
