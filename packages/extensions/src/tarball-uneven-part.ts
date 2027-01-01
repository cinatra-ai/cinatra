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
// One version leaves out an entry with a longer name, the other has no such limit.
const MAX_NAME = 32768;
// Cuts tried in one archive. Only a line with a wrong length needs any.
const MAX_CUTS = 10_000;
const STRAY_LINK_NAME = "a link name on an entry that is no link";
const TWO_READINGS = "an extended header with two readings";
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

// One version turns content into text piece by piece. Each piece has at least one
// block, and its end can be inside a character, which is then no longer that character.
const inCharacter = (byte: number) => (byte & 0xc0) === 0x80;

// Both versions end a name at its first NUL; one of them keeps what stands behind a
// line break there. An empty name is no name for one of them.
// Looked up in two steps: one pattern for both takes too long on a name of many NULs.
function evenName(name: string): boolean {
  const nul = name.indexOf("\0");
  const end = nul === -1 ? name.length : nul;
  return end > 0 && end <= MAX_NAME && !/[\n\r\u2028\u2029]/.test(name.slice(end));
}

interface Given {
  path?: string;
  size?: number;
  linkpath?: string;
}

// A record without its length. `end` is what stands behind the NUL that ends a value.
function keyAndValue(record: string, end: RegExp): Given {
  const [key, ...rest] = record.split("=");
  const value = rest.join("=").replace(end, "");
  if (key === "size") return Number(value) >= 0 ? { size: Number(value) } : {};
  return key === "path" || key === "linkpath" ? { [key]: value } : {};
}

// The records of an extended header by their lengths, as the format defines them:
// length, blank, key, "=", value, line break. A NUL in place of a length ends them.
function readByLength(body: Buffer): Given | null {
  const given: Given = {};
  for (let at = 0; at < body.length && body[at] !== 0; ) {
    const blank = body.indexOf(" ", at);
    const length = Number(body.toString("latin1", at, blank));
    if (!(length > 0)) return null;
    Object.assign(given, keyAndValue(body.toString("utf8", blank + 1, at + length - 1), /\0[^]*/));
    at += length;
  }
  return given;
}

// What the version reading line by line can take from one line: a line counts when it
// starts with its own length. First the whole line, then one reading for each place
// where its text can be cut. Null when it is so long that it can be cut twice, and it
// could count then, or when `cuts`, the number for the archive, is used up.
function readLine(line: Buffer, at: number, keys: Set<string>, cuts: { left: number }): Given[] | null {
  const read = (text: string) => {
    const length = parseInt(text, 10);
    return length === Buffer.byteLength(text) + 1 ? keyAndValue(text.slice(`${length} `.length), /\0.*/) : {};
  };
  const text = line.toString("utf8");
  const length = parseInt(text, 10);
  const all = [read(text)];
  // A cut character becomes up to four marks of three bytes, so the text gets longer by
  // at most eight bytes for each cut. A line that cannot count then is not cut.
  const more = length - Buffer.byteLength(text) - 1;
  if (!(more >= 0 && more <= 8 * (1 + Math.floor(line.length / BLOCK))) || !keys.has(text.slice(`${length} `.length).split("=", 1)[0])) return all;
  for (let cut = Math.max(1, BLOCK - at); cut < line.length; cut++) {
    if (!inCharacter(line[cut])) continue;
    // With its own length it no longer counts once it is cut.
    if (more === 0) return [...all, {}];
    if (line.length > BLOCK || cuts.left-- <= 0) return null;
    all.push(read(line.toString("utf8", 0, cut) + line.toString("utf8", cut)));
  }
  return all;
}

// Every value that the same header can come to when it is read line by line. The last
// line with a key decides, so the lines are read from the end.
function readByLine(body: Buffer, cuts: { left: number }): Record<keyof Given, Set<string | number | undefined>> | null {
  type Values = Set<string | number | undefined>;
  const values = { path: new Set() as Values, size: new Set() as Values, linkpath: new Set() as Values };
  const open = new Set(Object.keys(values) as (keyof Given)[]);
  for (let end = body.length; end > 0 && open.size > 0; ) {
    const start = body.lastIndexOf("\n", end - 1) + 1;
    const all = readLine(body.subarray(start, end), start, open, cuts);
    if (!all) return null;
    for (const key of open) {
      for (const given of all) if (key in given) values[key].add(given[key]);
      if (all.every((given) => key in given)) open.delete(key);
    }
    end = start - 1;
  }
  for (const key of open) values[key].add(undefined);
  return values;
}

// What an extended header gives in both readings, or null when that is not clear.
function readRecords(body: Buffer, cuts: { left: number }) {
  const given = readByLength(body);
  const byLine = readByLine(body, cuts);
  // An empty name is no name for one of them.
  if (!given || !byLine || given.path === "" || (given.path?.length ?? 0) > MAX_NAME) return null;
  return { given, byLine, link: [given.linkpath, ...byLine.linkpath].some(Boolean) };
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
  // The extended header for the next entry, and the long name for it.
  let before: ReturnType<typeof readRecords> = null;
  let longName: string | undefined;
  const cuts = { left: MAX_CUTS };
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
        // By that size one version also decides whether to read a global header between them.
        if (type === "g" && size > 0 && before?.byLine.size.has(0)) return "an extended header of another one";
        if (!EXTENDED_TYPES.includes(type) && type !== "L" && type !== "K") {
          if (before) {
            const { given, byLine } = before;
            // A name in the prefix alone ends in a slash and is still no folder, so no
            // other value is the same.
            const own = { path: longName ?? (block[0] === 0 ? undefined : header.path), size };
            for (const key of ["path", "size"] as const) {
              // Without a value of the extended header the entry has its own.
              if ([...byLine[key]].some((value) => (value ?? own[key]) !== (given[key] ?? own[key]))) return TWO_READINGS;
            }
            if (FILE_TYPES.includes(type)) size = given.size ?? size;
          }
          before = null;
          longName = undefined;
        }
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
          const records = readRecords(text, cuts);
          if (!records) return TWO_READINGS;
          if (type !== "g") before = records;
          // In a global header these hold for every entry behind it, not for the next one alone.
          else if (records.link) return STRAY_LINK_NAME;
          else if ([...records.byLine.size].some((value) => value !== undefined)) return TWO_READINGS;
          link ||= records.link;
        } else {
          const name = text.toString("utf8");
          longName = name.split("\0", 1)[0];
          const end = Buffer.byteLength(longName);
          if (!evenName(name) || text.subarray(BLOCK, Math.max(BLOCK, end)).some(inCharacter)) return "a long name with two readings";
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
