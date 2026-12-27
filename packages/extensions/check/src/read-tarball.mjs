import { createGunzip } from "node:zlib";
import { Header, Parser } from "tar";
import { FILE_LIST_LIMITS as limits, isPlainPath, PATH_PARTS_LIMIT } from "./list-limits.mjs";

const BLOCK = 512;
// Per entry one header and one block of padding; plus the two end blocks.
const expandedLimit = limits.totalBytes + (2 * limits.entries + 2) * BLOCK;

// An extended header or a long name block would replace what the next header
// block says.
const metadataTypes = new Set(["ExtendedHeader", "OldExtendedHeader", "GlobalExtendedHeader", "NextFileHasLongPath", "OldGnuLongPath", "NextFileHasLongLinkpath"]);

// The library turns a file whose name ends in a slash into a folder, and reads
// a folder as empty whatever its size field says. A folder therefore has to be
// one in its header block too, with a size field of zero.
function folderByItsHeader(block) {
  return String.fromCharCode(block[156]) === "5" && block.subarray(124, 136).every((byte) => byte === 0 || byte === 0x20 || byte === 0x30);
}

export class TarballError extends Error {
  constructor(code, message, path) {
    super(path === undefined ? message : `${message} (${JSON.stringify(path)})`);
    this.name = "TarballError";
    this.code = code;
  }
}

function broken(path) {
  return new TarballError("invalid-archive", "The gzip tar archive is damaged or incomplete.", path);
}

function extendedHeader(path) {
  return new TarballError("extended-header", "The archive holds an extended header or a long name block, which is not read. A packer writes one for a file name that is too long or not in ASCII: give the file a shorter name in ASCII and pack again.", path);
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
  let pending = false;
  let block;
  // Blocks after the last header block that are its content, still to come.
  let body = 0;

  // A metadata block over the parser's own limit comes as an ignored entry.
  const parser = new Parser({ strict: true, zstd: false, brotli: false });
  const invalid = (_error, data = _error) => { throw broken(data?.header?.path ?? data?.entry?.path ?? current); };
  parser.on("error", invalid);
  parser.on("warn", (_code, _message, data) => invalid(data ?? {}));
  parser.on("nullBlock", () => { closing = true; });
  parser.on("eof", () => { eof = true; });
  // No metadata header is taken: the archive is refused, at the entry it belongs
  // to so that the error can name that file. A second one in a row is refused at
  // once. The type is read from each header block, as the parser gives no event
  // for an empty one.
  function headerBlock() {
    const header = new Header(block);
    if (header.nullBlock) return;
    body = Math.ceil((header.size || 0) / BLOCK);
    if (!metadataTypes.has(header.type)) return;
    if (pending) throw extendedHeader();
    if (++count > limits.entries) throw new TarballError("too-many-entries", "Too many entries.");
    pending = true;
  }

  function accept(entry) {
    const { path: name, size, type } = entry;
    current = name;
    if (pending) throw extendedHeader(name);
    if (closing) throw broken(name);
    if (++count > limits.entries) throw new TarballError("too-many-entries", "Too many entries.", name);
    const directory = type === "Directory";
    if (entry.ignore || (!directory && type !== "File")) {
      throw new TarballError("entry-type", "Only files and folders are allowed.", name);
    }
    // Events run inside the write of `block`, the header block of this entry.
    if (!Number.isSafeInteger(size) || size < 0 || (directory && !folderByItsHeader(block))) throw broken(name);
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
  parser.on("ignoredEntry", accept);

  // With raw input and every entry drained, parser events run synchronously
  // inside write/end. Throwing stops the parser and closes the gzip iterator.
  const gzip = createGunzip();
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
        const content = body > 0;
        if (content) body--;
        parser.write(block);
        // After the parser, which refuses a header block it cannot read.
        if (!content) headerBlock();
      }
      rest = data.subarray(at);
    }
    if (pending) throw extendedHeader();
    // Before `end`: the parser calls an archive without entries unrecognized.
    if (eof && !count) throw noFiles();
    parser.end();
    if (!eof || rest.length) throw broken(current);
    // Gunzip can stop at a zero byte between members.
    if (input.subarray(gzip.bytesWritten).some((byte) => byte !== 0)) throw broken();
  } catch (error) {
    if (error instanceof TarballError) throw error;
    throw broken(current);
  }
  if (!fileCount) throw noFiles();
  return files;
}

/** Validate all headers before retaining any file content. */
export async function readPackageTarball(bytes) {
  if (!(bytes instanceof Uint8Array)) throw broken();
  if (bytes.byteLength > limits.totalBytes) throw new TarballError("input-too-large", "Compressed archive exceeds the size limit.");
  // Both passes must see the same bytes even if the caller changes its buffer.
  const input = Buffer.from(bytes);
  await scan(input, false);
  const files = await scan(input, true);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
