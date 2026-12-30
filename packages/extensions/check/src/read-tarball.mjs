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
// The two errors that tar's header reader throws about a number in base 256.
const HEADER_ERRORS = ["invalid base256 encoding", "parsed number outside of javascript safe integer range"];

// Until the checksum of a block holds, it can be any bytes, also text of a file,
// and nothing of it is quoted. The library reads and compares the sum, so a block
// holds here exactly when it holds for the parser.
function checksumHolds(block) {
  try {
    return new Header(block).cksumValid;
  } catch (error) {
    if (!HEADER_ERRORS.includes(error?.message)) throw error;
    return false;
  }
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
  let closing = false;
  let eof = false;
  let current;
  let block;
  // Blocks after the last header block that are its content, still to come.
  let body = 0;

  const parser = new Parser({ strict: true, zstd: false, brotli: false });
  parser.on("error", (error) => { throw error; });
  // Judged here because tar puts its own code on any Error that it hands on: a text
  // is its own finding about the bytes, an Error is a fault of the check. Every
  // header block it reads has passed `headerBlock`, so a name from it can be quoted.
  parser.warn = (_code, complaint, data) => {
    if (typeof complaint !== "string") throw complaint;
    throw broken(data?.header?.path ?? data?.entry?.path ?? current);
  };
  parser.on("nullBlock", () => { closing = true; });
  parser.on("eof", () => { eof = true; });
  // Every header is counted first, then judged by its type and its size.
  function headerBlock() {
    if (block.every((byte) => byte === 0)) return;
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
    // The library takes a path prefix only under the magic of the POSIX format:
    // under another one it would leave these bytes out of the name.
    if (block.toString("latin1", 257, 265) !== "ustar\x0000" && block.subarray(345, 500).some((byte) => byte !== 0)) throw broken(name);
    // On Windows the library turns a backslash into a slash.
    const prefixEnd = block[475] === 0 ? 475 : 500;
    if (block.subarray(0, 100).includes(0x5c) || block.subarray(345, prefixEnd).includes(0x5c)) {
      throw new TarballError("unsafe-path", "Unsafe entry path.", name);
    }
    const digits = SIZE_FIELD.exec(block.toString("latin1", 124, 136))?.[1];
    if (digits === undefined) throw broken(name);
    const size = parseInt(digits, 8);
    if (type === FOLDER_TYPE && size !== 0) throw broken(name);
    body = Math.ceil(size / BLOCK);
  }

  function accept(entry) {
    const { path: name, size, type } = entry;
    current = name;
    if (closing) throw broken(name);
    const directory = type === "Directory";
    // The library turns a file whose name ends in a slash into a folder. Events
    // run inside the write of `block`, the header block of this entry.
    if (directory && String.fromCharCode(block[156]) !== FOLDER_TYPE) throw broken(name);
    if (size > limits.fileBytes) throw new TarballError("file-too-large", "File exceeds the size limit.", name);
    total += size;
    if (total > limits.totalBytes) throw new TarballError("total-too-large", "Files exceed the combined size limit.", name);
    const path = checkPath(name, directory, seen, parents);
    if (!directory) fileCount++;
    if (collect && !directory) {
      const bytes = new Uint8Array(size);
      let offset = 0;
      entry.on("data", (chunk) => {
        bytes.set(chunk, offset);
        offset += chunk.length;
      });
      files.push({ path, bytes });
    }
    entry.resume();
  }
  parser.on("entry", accept);
  // Never leave an entry out in silence.
  parser.on("ignoredEntry", (entry) => { throw broken(entry.path); });

  // With raw input and every entry drained, parser events run synchronously
  // inside write/end. Throwing stops the parser and closes the gzip iterator.
  const gzip = createGunzip();
  // Judged at its source: a fault from anywhere else can carry the same code.
  const unreadable = new WeakSet();
  gzip.on("error", (error) => { if (DATA_ERRORS.includes(error.code)) unreadable.add(error); });
  gzip.end(input);
  let rest = Buffer.alloc(0);
  try {
    for await (const chunk of gzip) {
      // Parser always sniffs gzip. Never let it inflate a second layer.
      if (!expanded && chunk[0] === 0x1f) throw broken();
      expanded += chunk.length;
      if (expanded > expandedLimit) throw new TarballError("expanded-too-large", "Expanded archive exceeds the size limit.");
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let at = 0;
      for (; at + BLOCK <= data.length; at += BLOCK) {
        block = data.subarray(at, at + BLOCK);
        // The parser stops at the end blocks. Only zero padding may follow.
        if (eof) {
          if (block.some((byte) => byte !== 0)) throw broken();
          continue;
        }
        // Blocks of a file's content are not headers.
        if (body > 0) body--;
        else headerBlock();
        parser.write(block);
      }
      rest = data.subarray(at);
    }
    // Before `end`: the parser calls an archive without entries unrecognized.
    if (eof && !count) throw noFiles();
    parser.end();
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
