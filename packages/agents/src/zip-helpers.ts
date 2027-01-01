// ---------------------------------------------------------------------------
// ZIP helpers — pure Node.js module, no "use server", no external dependencies.
// Safe to import from instrumentation context (ensureAgentPackage).
// Stores files uncompressed (method 0).
// ---------------------------------------------------------------------------

function buildCrc32Table(): Uint32Array {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
}

const CRC32_TABLE = buildCrc32Table();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff];
  return ((crc ^ 0xffffffff) >>> 0);
}

export function createZipBuffer(files: { name: string; content: string | Uint8Array }[]): Buffer {
  const encoded = files.map((f) => ({ name: Buffer.from(f.name, "utf8"), data: Buffer.from(f.content as Uint8Array) }));
  const chunks: Buffer[] = [];
  const localOffsets: number[] = [];
  let offset = 0;
  for (const { name, data } of encoded) {
    localOffsets.push(offset);
    const c = crc32(data);
    const h = Buffer.alloc(30 + name.length);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0, 12); h.writeUInt32LE(c, 14);
    h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    name.copy(h, 30);
    chunks.push(h, data);
    offset += h.length + data.length;
  }
  const centralStart = offset;
  for (let i = 0; i < encoded.length; i++) {
    const { name, data } = encoded[i];
    const c = crc32(data);
    const e = Buffer.alloc(46 + name.length);
    e.writeUInt32LE(0x02014b50, 0); e.writeUInt16LE(20, 4); e.writeUInt16LE(20, 6); e.writeUInt16LE(0, 8);
    e.writeUInt16LE(0, 10); e.writeUInt16LE(0, 12); e.writeUInt16LE(0, 14); e.writeUInt32LE(c, 16);
    e.writeUInt32LE(data.length, 20); e.writeUInt32LE(data.length, 24); e.writeUInt16LE(name.length, 28);
    e.writeUInt16LE(0, 30); e.writeUInt16LE(0, 32); e.writeUInt16LE(0, 34); e.writeUInt16LE(0, 36);
    e.writeUInt32LE(0, 38); e.writeUInt32LE(localOffsets[i], 42);
    name.copy(e, 46);
    chunks.push(e);
    offset += e.length;
  }
  const centralSize = offset - centralStart;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(encoded.length, 8); eocd.writeUInt16LE(encoded.length, 10);
  eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(centralStart, 16); eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

/** The members of an archive as text. */
export function readZipFiles(buf: Buffer): Map<string, string> {
  return new Map([...readZipBytes(buf)].map(([name, data]) => [name, data.toString("utf8")]));
}

/** One entry of an archive's directory. */
export type ZipEntry = { name: string; kind: "file" | "folder" | "link" | "other"; content: Buffer };

/**
 * What an entry is. The file type of its Unix mode (the upper half of the
 * attributes, none from a system without one) and its name have to agree.
 */
function entryKind(name: string, attributes: number, size: number): ZipEntry["kind"] {
  const type = (attributes >>> 16) & 0o170000;
  if (type === 0o120000) return "link";
  if (name.endsWith("/")) return (type === 0 || type === 0o040000) && size === 0 ? "folder" : "other";
  // 0x10 is the folder attribute of a system without Unix modes.
  return (type === 0 || type === 0o100000) && (attributes & 0x10) === 0 ? "file" : "other";
}

/**
 * Every entry of an archive's directory, byte for byte. Nothing is unpacked here, so a compressed
 * member refuses the whole archive instead of passing on its packed bytes.
 * One name that stands twice refuses the archive, whatever the two entries are.
 */
export function readZipEntries(buf: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) return entries;
  const numEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = centralDirOffset;
  for (let i = 0; i < numEntries; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const filenameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const filename = buf.subarray(pos + 46, pos + 46 + filenameLen).toString("utf8");
    const lfhFilenameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + lfhFilenameLen + lfhExtraLen;
    const method = buf.readUInt16LE(pos + 10) || buf.readUInt16LE(localHeaderOffset + 8);
    if (method !== 0) {
      throw new Error(
        `Invalid archive: ${JSON.stringify(filename)} is compressed (method ${method}${method === 8 ? ", deflate" : ""}). ` +
          "Only files that are stored without compression can be read. Create the archive again without compression.",
      );
    }
    if (names.has(filename)) {
      throw new Error(`Invalid archive: entry ${JSON.stringify(filename)} names a file the archive already carries.`);
    }
    names.add(filename);
    const content = buf.subarray(dataOffset, dataOffset + compressedSize);
    entries.push({ name: filename, kind: entryKind(filename, buf.readUInt32LE(pos + 38), content.length), content });
    pos += 46 + filenameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * The members of an archive byte for byte, by name.
 * A symlink member is left out: its content is a path, not the file.
 */
export function readZipBytes(buf: Buffer): Map<string, Buffer> {
  return new Map(
    readZipEntries(buf)
      .filter((entry) => entry.kind !== "link")
      .map((entry) => [entry.name, entry.content]),
  );
}
