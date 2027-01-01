import { createGunzip } from "node:zlib";
import { Header, Parser } from "tar";
import { FILE_LIST_LIMITS as limits, isPlainPath, PATH_PARTS_LIMIT } from "./list-limits.mjs";
import { TarballError } from "./tarball-error.mjs";

export { TarballError };

const BLOCK = 512;
// Per entry one header and one block of padding; plus the two end blocks.
const expandedLimit = limits.totalBytes + (2 * limits.entries + 2) * BLOCK;

// The header block is judged here, from its own bytes, before the library gets
// it: the library only ever sees a file or a folder, so nothing outside a header
// block can rename or resize an entry. An error about a header block quotes the
// name field of that block, without a path prefix.
const FILE_TYPES = ["\0", "0"];
const FOLDER_TYPE = "5";
// Extended headers and long name blocks of every kind.
const METADATA_TYPES = ["x", "g", "X", "L", "N", "K"];
// A size as packers write it: ten or eleven octal digits, then spaces or NUL.
const SIZE_FIELD = /^([0-7]{10,11})[ \0]+$/;
// What zlib says of compressed data it cannot read.
const DATA_ERRORS = ["Z_DATA_ERROR", "Z_BUF_ERROR", "Z_NEED_DICT"];
export const POSIX_MAGIC = "ustar\x0000";

/**
 * Whether the checksum of `block` holds and its numbers can be read. The library
 * reads and compares the sum. It also takes the sum of the bytes as signed numbers,
 * and eight digits that run into the type; neither holds here, and neither does a
 * number that cannot be read.
 */
export function checksumHolds(block) {
  const header = new Header(block);
  if (!header.cksumValid || /^[0-7]{2}$/.test(block.toString("latin1", 155, 157))) return false;
  const sum = block.reduce((total, byte, at) => total + (at >= 148 && at < 156 ? 0x20 : byte), 0);
  return header.cksum === sum && numbersHold(block);
}

// The number fields besides the checksum. A number in base 256 starts with 0x80,
// or with 0xff when it is negative; for any other start, and for a number that is
// not exact, the library gives no value and, but for the size, no complaint.
function numbersHold(block) {
  const fields = [[100, 8], [108, 8], [116, 8], [124, 12], [136, 12]];
  if (block.toString("latin1", 257, 265) === POSIX_MAGIC) {
    fields.push([329, 8], [337, 8]);
    if (block[475] === 0) fields.push([476, 12], [488, 12]);
  }
  return fields.every(([at, length]) => {
    const first = block[at];
    if (first < 0x80) return true;
    if (first !== 0x80 && first !== 0xff) return false;
    const digits = BigInt(`0x${block.toString("hex", at + 1, at + length)}`);
    return Number.isSafeInteger(Number(first === 0x80 ? digits : digits - (1n << BigInt(8 * (length - 1)))));
  });
}

/**
 * Whether the name or the prefix holds more than the name that is read: a line
 * break behind the NUL that ends it, or a prefix with a last byte and no first one.
 */
export function hidesInName(block) {
  return hides(block, 0, 100) || hides(block, 345, block[475] === 0 ? 475 : 500) || (block[345] === 0 && block[475] !== 0);
}

/** Whether the field of the link name holds a name, or a line break behind its NUL. */
export const hasLinkName = (block) => block[157] !== 0 || hides(block, 157, 257);

/**
 * Whether a line break (LF, CR, U+2028 or U+2029) stands behind the first NUL of the
 * bytes from `from` to `to`. Each byte is read once.
 */
export function hides(bytes, from, to) {
  let ended = false;
  for (let at = from; at < to; at++) {
    const byte = bytes[at];
    if (byte === 0) ended = true;
    if (!ended) continue;
    if (byte === 0x0a || byte === 0x0d) return true;
    if (byte === 0xe2 && at + 2 < to && bytes[at + 1] === 0x80 && (bytes[at + 2] === 0xa8 || bytes[at + 2] === 0xa9)) return true;
  }
  return false;
}

function broken(path) {
  return new TarballError("invalid-archive", "The gzip tar archive is damaged or incomplete.", path);
}

// What such a header stands for is not read. Its own name field can carry the
// start of the last part of the entry's path, without the folders and shortened
// where that part is long, and no more is said of it.
function extendedHeader(start) {
  const which = start ? ` It was written for an entry whose last path part starts with ${JSON.stringify(start)}.` : "";
  return new TarballError("extended-header", `The archive holds an extended header or a long name block, which is not read. A packer writes one for a file name that is too long or not in ASCII: give the file and its folders shorter names in ASCII and pack again.${which}`);
}

function noFiles() {
  return new TarballError("no-files", "The archive contains no files.");
}

function checkPath(name, directory, seen, parents) {
  const full = directory && name.endsWith("/") ? name.slice(0, -1) : name;
  if (!isPlainPath(full)) throw new TarballError("unsafe-path", "Unsafe entry path.", name);
  // The library reads a name as UTF-8, so every byte above ASCII shows here.
  if (/[^\x20-\x7e]/.test(full)) {
    throw new TarballError("name-not-ascii", "A name is not in ASCII: give the file or folder a name in ASCII and pack again.", name);
  }
  if (!(directory && full === "package") && !full.startsWith("package/")) {
    throw new TarballError("outside-package", "Entry is outside package/.", name);
  }
  const path = full.slice("package/".length);
  if (path && !isPlainPath(path)) throw new TarballError("unsafe-path", "Unsafe file path.", name);

  // Every parent of a path is remembered below, so its depth is bounded first.
  if (path.split("/", PATH_PARTS_LIMIT + 1).length > PATH_PARTS_LIMIT) {
    throw new TarballError("path-too-deep", "An entry path has too many parts.");
  }

  const conflict = () => new TarballError("path-conflict", "Entry conflicts with another path.", name);
  if (seen.has(path) || (!directory && parents.has(path))) throw conflict();
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    const parent = path.slice(0, i);
    if (seen.get(parent) === "file") throw conflict();
    parents.add(parent);
  }
  seen.set(path, directory ? "folder" : "file");
  return path;
}

async function scan(input, collect) {
  const seen = new Map();
  const parents = new Set();
  const files = [];
  let count = 0;
  let fileCount = 0;
  let total = 0;
  let expanded = 0;
  // The archive ends with two blocks of zeros: one is read, both are read.
  let closing = false;
  let eof = false;
  let current;
  // Where the content of the current file goes, when it is kept.
  let bytes;
  let offset = 0;
  let block;
  // The name fields of `block` contain more than the name that is read.
  let hidden = false;
  // Blocks after the last header block that are its content, still to come.
  let body = 0;

  const parser = new Parser({ strict: true });
  // Judged here because tar puts its own code on any Error that it hands on: a text
  // is its own finding about the bytes, an Error is a fault of the check. Every
  // header block it reads has passed `headerBlock`, so a name from it can be quoted.
  parser.warn = (_code, complaint, data) => {
    if (typeof complaint !== "string") throw complaint;
    throw broken(data?.header?.path ?? data?.entry?.path ?? current);
  };
  // The parser hands no complaint on, but throws by itself, where it cannot tell
  // the size or the name of an entry. Such an error carries the code of the library.
  function nextEvent() {
    try {
      return parser.next();
    } catch (error) {
      if (error?.tarCode === undefined) throw error;
      throw broken(error.header?.path ?? current);
    }
  }

  // Every header is counted first, then judged by its type and its size.
  function headerBlock() {
    // Until the checksum of a block holds, it can be any bytes, also text of a file,
    // and nothing of it is quoted.
    if (!checksumHolds(block)) throw broken();
    const nul = block.subarray(0, 100).indexOf(0);
    const name = block.toString("utf8", 0, nul === -1 ? 100 : nul);
    if (++count > limits.entries) throw new TarballError("too-many-entries", "Too many entries.", name);
    const type = String.fromCharCode(block[156]);
    if (METADATA_TYPES.includes(type)) {
      // A packer names such a header after the file it stands for.
      throw extendedHeader(name.startsWith("PaxHeader/") ? name.slice("PaxHeader/".length) : undefined);
    }
    if (type !== FOLDER_TYPE && !FILE_TYPES.includes(type)) {
      throw new TarballError("entry-type", "Only files and folders are allowed.", name);
    }
    // A path prefix is read only under the magic of the POSIX format: under another
    // one these bytes would be left out of the name.
    if (block.toString("latin1", 257, 265) !== POSIX_MAGIC && block.subarray(345, 500).some((byte) => byte !== 0)) throw broken(name);
    const prefixEnd = block[475] === 0 ? 475 : 500;
    if (block.subarray(0, 100).includes(0x5c) || block.subarray(345, prefixEnd).includes(0x5c)) {
      throw new TarballError("unsafe-path", "Unsafe entry path.", name);
    }
    const digits = SIZE_FIELD.exec(block.toString("latin1", 124, 136))?.[1];
    if (digits === undefined) throw broken(name);
    const size = parseInt(digits, 8);
    if (type === FOLDER_TYPE && size !== 0) throw broken(name);
    // Bytes behind the NUL that ends a name are no part of it, and the library says
    // nothing of them. With a line break among them, or as a prefix that has a last
    // byte and no first one, they are refused with the path.
    hidden = hidesInName(block);
    // No entry comes after a block of zeros, and only a link has a link name. The
    // library reads nothing after such a block and ignores such a name.
    if (closing || hasLinkName(block)) throw broken(new Header(block).path);
    body = Math.ceil(size / BLOCK);
  }

  function accept(entry) {
    const { path: name, size, type } = entry;
    current = name;
    const directory = type === "Directory";
    // The library turns a file whose name ends in a slash into a folder. `block` is
    // the header block of this entry: its event comes before the next block is given.
    // Never leave an entry out in silence.
    if (entry.ignore || (directory && String.fromCharCode(block[156]) !== FOLDER_TYPE)) throw broken(name);
    if (size > limits.fileBytes) throw new TarballError("file-too-large", "File exceeds the size limit.", name);
    total += size;
    if (total > limits.totalBytes) throw new TarballError("total-too-large", "Files exceed the combined size limit.", name);
    if (hidden) throw new TarballError("unsafe-path", "Unsafe entry path.", name);
    const path = checkPath(name, directory, seen, parents);
    if (!directory) fileCount++;
    bytes = collect && !directory ? new Uint8Array(size) : undefined;
    offset = 0;
    if (bytes) files.push({ path, bytes });
  }

  // Give the parser one block and take every event that follows from it. A throw
  // ends the reading and closes the gzip iterator.
  function parse() {
    parser.push(block);
    for (let event = nextEvent(); event; event = nextEvent()) {
      if (event.type === "entry") accept(event.entry);
      else if (event.type === "body" && bytes) {
        bytes.set(event.data, offset);
        offset += event.data.length;
      }
    }
  }

  const gzip = createGunzip();
  // Judged at its source: a fault from anywhere else can carry the same code.
  const unreadable = new WeakSet();
  gzip.on("error", (error) => { if (DATA_ERRORS.includes(error.code)) unreadable.add(error); });
  gzip.end(input);
  let rest = Buffer.alloc(0);
  try {
    for await (const chunk of gzip) {
      // A second layer of gzip is not read.
      if (!expanded && chunk[0] === 0x1f) throw broken();
      expanded += chunk.length;
      if (expanded > expandedLimit) throw new TarballError("expanded-too-large", "Expanded archive exceeds the size limit.");
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let at = 0;
      for (; at + BLOCK <= data.length; at += BLOCK) {
        block = data.subarray(at, at + BLOCK);
        const zeros = body === 0 && block.every((byte) => byte === 0);
        // Only zero padding may follow the end blocks.
        if (eof && !zeros) throw broken();
        if (zeros) {
          eof = closing;
          closing = true;
          continue;
        }
        // Blocks of a file's content are not headers.
        if (body > 0) body--;
        else headerBlock();
        parse();
      }
      rest = data.subarray(at);
    }
    if (eof && !count) throw noFiles();
    // Without the end blocks the archive stops short, also inside a file.
    if (!eof || rest.length) throw broken(current);
    // Gunzip can stop at a zero byte between members.
    if (input.subarray(gzip.bytesWritten).some((byte) => byte !== 0)) throw broken();
  } catch (error) {
    // Only the data of the archive makes it damaged; all else is a fault of the check.
    throw unreadable.has(error) ? broken(current) : error;
  }
  if (!fileCount) throw noFiles();
  return files;
}

/** Validate all headers before retaining any file content. */
export async function readPackageTarball(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("The archive must be given as bytes.");
  if (bytes.byteLength > limits.totalBytes) throw new TarballError("input-too-large", "Compressed archive exceeds the size limit.");
  // Both passes must see the same bytes even if the caller changes its buffer.
  const input = Buffer.from(bytes);
  await scan(input, false);
  const files = await scan(input, true);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
