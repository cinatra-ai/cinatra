// Two versions of the tar library read packages here: the one this code calls, and
// the older one inside pacote. They read some archives in two ways: a header that
// only one of them takes, or a name that only one of them uses. What is checked
// with one and unpacked with the other could then be two different packages, so an
// archive with such a part is refused.
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { Header, Parser } from "tar";
import { checksumHolds, hasLinkName, hidesInName, POSIX_MAGIC } from "../check/src/read-tarball.mjs";

const BLOCK = 512;
// The limit of the library.
const MAX_RATIO = 1000;
const STRAY_LINK_NAME = "a link name on an entry that is no link";
const LINK_TYPES = ["1", "2"];
const EXTENDED_TYPES = ["x", "X", "g"];
// What can be unpacked: an extended header before it is about it in both versions.
const FILE_TYPES = ["0", "\0", "1", "2", "3", "4", "5", "6", "7", "D"];

function unevenHeader(block: Buffer): string | null {
  if (!checksumHolds(block)) return "a header that is damaged";
  const type = block.toString("latin1", 156, 157);
  // One version leaves a sparse file out; the other reads the blocks behind it as its map.
  if (type === "S") return "an entry of a type that is not read";
  // One version leaves out such a header, also one that tells about an entry.
  if (block[0] === 0 && !FILE_TYPES.includes(type)) return "a header without a name";
  if (hidesInName(block)) return "bytes behind the end of a name";
  if (!LINK_TYPES.includes(type)) {
    if (hasLinkName(block)) return STRAY_LINK_NAME;
  } else if (block[157] === 0) {
    // One version leaves such a link out and gives its extended header to the next entry.
    return "a link without a link name of its own";
  }
  const magic = block.toString("latin1", 257, 265);
  // The prefix of the name under such a mark is read by one of them only.
  if (magic.startsWith("ustar\0") && magic !== POSIX_MAGIC && block.subarray(345, 500).some((byte) => byte !== 0)) {
    return "a name prefix under an unknown mark";
  }
  // Octal digits, nothing at all (the label of a volume), or the binary form, which
  // `checksumHolds` has read.
  if (block[124] < 0x80 && !/^(?: *[0-7]+[ \0]*|\0+)$/.test(block.toString("latin1", 124, 136))) return "a size that is no number";
  return null;
}

// One version turns content into text piece by piece, and the first piece has at
// least one block. A piece behind it can end inside a character that is not in
// ASCII, which is then lost. Whether that can happen from byte `from` to `to`.
const canBreak = (content: Buffer, from: number, to: number) =>
  content.subarray(Math.max(from, BLOCK), to).some((byte) => byte > 0x7f);

// Both versions end a name at its first NUL; one of them keeps what stands behind a
// line break there. An empty name is no name for one of them.
// Looked up in two steps: one pattern for both takes too long on a name of many NULs.
function evenName(name: string): boolean {
  const end = name.indexOf("\0");
  return name !== "" && end !== 0 && (end === -1 || !/[\n\r\u2028\u2029]/.test(name.slice(end)));
}

// A line that the version reading line by line could take for a record with a name
// or a size. By its length, by a lost character or by a blank that decides whether
// it does; here each such line counts, whatever it comes to.
const couldBeRecord = (line: string) => /^\s*[+-]?\d[^]*(?:path|size)/.test(line);

// The name and the size that the records of an extended header give, or null when
// they can have two readings. One version reads the records by their lengths, the
// other line by line, so a value with a line break can contain a record that only
// one of them sees.
function evenRecords(body: Buffer): { path?: string; size?: number; link?: boolean } | null {
  const given: { path?: string; size?: number; link?: boolean } = {};
  let at = 0;
  while (at < body.length && body[at] !== 0) {
    let space = at;
    while (body[space] >= 0x30 && body[space] <= 0x39) space++;
    const digits = body.toString("latin1", at, space);
    const length = Number(digits);
    if (length === 0) return null;
    const record = body.toString("utf8", at, at + length);
    const lines = record.replace(/\n$/, "").split("\n");
    // Zeros before the length move the key for one of them.
    if (lines.slice(digits === `${length}` ? 1 : 0).some(couldBeRecord)) return null;
    const [key, ...rest] = record.slice(digits.length + 1).split("=");
    if (key === "linkpath") given.link = true;
    if (key === "path" || key === "size") {
      // Bytes that are no text change the length of the text.
      if (lines.length > 1 || Buffer.byteLength(record) !== length || canBreak(body, at, at + length)) return null;
      const value = rest.join("=").replace(/\n$/, "");
      if (key === "size") given.size = Number(value);
      else if (evenName(value)) given.path = value;
      else return null;
    }
    at += length;
  }
  return body.toString("utf8", at).split("\n").some(couldBeRecord) ? null : given;
}

/**
 * The first part of an archive that is not read in one way only, or null.
 *
 * Call it after the library has read the archive without an error. The library stops
 * at the end blocks; this reads on, and fails when the packed data ends too early
 * there or unpacks to more than the library takes before them.
 */
export async function findUnevenPart(bytes: Uint8Array): Promise<string | null> {
  const mark = Buffer.from(bytes.subarray(0, 4)).toString("hex");
  // Of several parts, one version can read the first alone. Packages come as gzip.
  if (mark === "28b52ffd") return "data packed with zstd";
  const source = Readable.from([bytes]);
  const unpack = mark.startsWith("1f8b") ? createGunzip() : null;
  if (unpack) source.pipe(unpack);
  const parser = new Parser({ strict: true });
  let rest = Buffer.alloc(0);
  let size = 0;
  let type = "0";
  // Blocks of content still to come, and the content when it is about an entry.
  let body = 0;
  let about: Buffer[] = [];
  // The size that an extended header gives to the entry behind it.
  let given: number | undefined;
  // Whether a header before an entry gives it a link name. One version checks that name
  // for a file too, and leaves the file out when it goes outside the folder.
  let link = false;
  // The blocks of zeros at the end, up to two.
  let zeroBlocks = 0;
  let unpacked = 0;
  for await (const chunk of (unpack ?? source) as AsyncIterable<Uint8Array>) {
    unpacked += chunk.length;
    if (unpacked > MAX_RATIO * bytes.length) throw new Error("The archive unpacks to too much");
    if (zeroBlocks === 2) continue;
    const data = Buffer.concat([rest, chunk]);
    let at = 0;
    for (; zeroBlocks < 2 && at + BLOCK <= data.length; at += BLOCK) {
      const block = data.subarray(at, at + BLOCK);
      const inBody = body > 0;
      if (!inBody) {
        const zeros = block.every((byte) => byte === 0);
        // The archive ends with two blocks of zeros. One version stops at the first.
        if (zeros) {
          zeroBlocks++;
          continue;
        }
        if (zeroBlocks > 0) return "an entry behind a block of zeros";
        const uneven = unevenHeader(block);
        if (uneven) return uneven;
        const header = new Header(block);
        type = block.toString("latin1", 156, 157);
        size = header.size ?? 0;
        if (link && FILE_TYPES.includes(type) && !LINK_TYPES.includes(type)) return STRAY_LINK_NAME;
        if (LINK_TYPES.includes(type)) link = false;
        else if (type === "K") link = true;
        if (FILE_TYPES.includes(type)) size = given ?? size;
        // By that size one version also decides whether to read a global header between them.
        else if (type === "g" && size > 0 && given === 0) return "an extended header of another one";
        if (type !== "g") given = undefined;
        about = [];
        body = Math.ceil(size / BLOCK);
      } else {
        body--;
        // The target of a link is left out: no link is unpacked.
        if (EXTENDED_TYPES.includes(type) || type === "L") about.push(Buffer.from(block));
      }
      parser.push(block);
      for (let event = parser.next(); event; event = parser.next()) {
        if (event.type !== "entry") continue;
        const { entry } = event;
        // One version reads a sparse file as a plain one, the other a long name of the old kind.
        if (entry.type === "SparseFile" || type === "N" || (entry.ignore && FILE_TYPES.includes(type))) return "an entry of a type that is not read";
        if (entry.size !== size) return "an entry with two sizes";
      }
      if (inBody && body === 0 && about.length > 0) {
        const text = Buffer.concat(about).subarray(0, size);
        if (EXTENDED_TYPES.includes(type)) {
          const records = evenRecords(text);
          if (!records) return "an extended header with two readings";
          if (type !== "g") given = records.size;
          link ||= records.link === true;
        } else if (!evenName(text.toString("utf8")) || canBreak(text, 0, text.length)) {
          return "a long name with two readings";
        }
      }
    }
    rest = data.subarray(at);
  }
  if (zeroBlocks === 2) return null;
  if (zeroBlocks === 1 && rest.some((byte) => byte !== 0)) return "an entry behind a block of zeros";
  // Zeros end the packed data. One version can go on behind them, by where a chunk starts.
  if (unpack && bytes.subarray(unpack.bytesWritten).some((byte) => byte !== 0)) return "bytes behind the packed data";
  return null;
}
