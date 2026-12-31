import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { Header, Parser, Pax } from "tar";
import { describe, expect, it, vi } from "vitest";
import { FILE_LIST_LIMITS as limits, PATH_PARTS_LIMIT } from "../../../packages/extensions/check/src/list-limits.mjs";
import { readPackageTarball, TarballError } from "../../../packages/extensions/check/src/read-tarball.mjs";

const block = 512;
const end = Buffer.alloc(2 * block);
function header(path, type = "File", size = 0, linkpath) {
  const entry = new Header({ path, type, size, linkpath });
  entry.encode();
  return entry.block;
}
function file(path, data) {
  const bytes = Buffer.from(data);
  return Buffer.concat([header(path, "File", bytes.length), bytes, Buffer.alloc((block - bytes.length % block) % block)]);
}
const folder = (path) => header(path, "Directory");
const archive = (...entries) => gzipSync(Buffer.concat([...entries, end]));
const good = header("package/ok");

async function refuses(input, code, path) {
  const result = readPackageTarball(input);
  await expect(result).rejects.toBeInstanceOf(TarballError);
  await expect(result).rejects.toMatchObject({ code });
  if (path) await expect(result).rejects.toThrow(JSON.stringify(path));
}

describe("reading a package tarball", () => {
  it("strips package/, sorts by code unit and preserves binary and empty files", async () => {
    const input = archive(file("package/a", [0, 255]), good, file("package/Z", "z"));
    expect(await readPackageTarball(input)).toEqual([
      { path: "Z", bytes: Uint8Array.of(122) },
      { path: "a", bytes: Uint8Array.of(0, 255) },
      { path: "ok", bytes: new Uint8Array() },
    ]);
  });

  it("gives the files in the form the submission check takes", async () => {
    const { checkSubmissionFiles } = await import("../../../packages/extensions/check/src/submission-rules.mjs").catch(() => ({}));
    expect(checkSubmissionFiles, "the check package has the submission check").toBeTypeOf("function");
    const files = await readPackageTarball(archive(good, file("package/package.json", JSON.stringify({ scripts: { install: "run" } }))));
    expect((await checkSubmissionFiles(files)).findings).toMatchObject([{ rule: "install.lifecycle-script", file: "package.json" }]);
  });

  it("accepts explicit folders before or after their contents and omits them", async () => {
    const input = archive(folder("package/"), header("package/src/a"), folder("package/src"), folder("package/empty/"));
    expect(await readPackageTarball(input)).toEqual([{ path: "src/a", bytes: new Uint8Array() }]);
  });

  it("gives the same result twice", async () => {
    const input = archive(file("package/data", "abc"));
    expect(await readPackageTarball(input)).toEqual(await readPackageTarball(input));
  });

  it("counts folders toward the header limit", async () => {
    const folders = Array.from({ length: limits.entries }, (_, i) => folder(`package/d${i}/`));
    await refuses(archive(...folders, good), "too-many-entries", "package/ok");
  });

  it("refuses a large file from its header without a body", async () => {
    await refuses(gzipSync(header("package/big", "File", limits.fileBytes + 1)), "file-too-large", "package/big");
  });

  // Concatenated gzip members stand in for large runs of zeros. Only a
  // small reusable block and its compressed representation are needed.
  const unit = 1024 * 1024;
  const zeros = gzipSync(Buffer.alloc(unit));
  it("refuses the combined size at the final header without its body", async () => {
    const parts = [];
    for (let offset = 0; offset < limits.totalBytes; offset += limits.fileBytes) {
      parts.push(gzipSync(header(`package/f${offset}`, "File", limits.fileBytes)));
      parts.push(...Array(limits.fileBytes / unit).fill(zeros));
    }
    parts.push(gzipSync(header("package/last", "File", 1)));
    await refuses(Buffer.concat(parts), "total-too-large", "package/last");
  });

  it("checks input length before copying or decompressing", async () => {
    // Copying a view reads its length, so the check has to stand before it.
    const input = Object.defineProperties(archive(good), {
      byteLength: { value: limits.totalBytes + 1 },
      length: { get: () => { throw new Error("copied"); } },
    });
    await refuses(input, "input-too-large");
  });

  it("bounds decompression even after the tar end marker", async () => {
    const padding = Array(Math.ceil((limits.totalBytes + (limits.entries * 4 + 2) * block) / unit) + 1).fill(zeros);
    await refuses(Buffer.concat([archive(good), ...padding]), "expanded-too-large");
  });

  it.each(["/package/a", "package/../a", "package/a\\b", "package/a\nb", "package//a", "package/./a", "package/C:/a"])(
    "refuses unsafe path %j", async (path) => {
      await refuses(archive(header(path)), "unsafe-path", path);
    },
  );

  // A name byte changed in a finished header block, with its checksum written again.
  const renamed = (path, at, byte) => {
    const bytes = Buffer.from(header(path));
    bytes[at] = byte;
    bytes.fill(" ", 148, 156);
    bytes.write(`${bytes.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, "0")}\0 `, 148);
    return bytes;
  };

  it.each([
    ["a letter that is not ASCII", header("package/\u00e9")],
    ["a folder name that is not ASCII", folder("package/\u00e9/")],
    ["a byte above ASCII that is no text", renamed("package/a", 8, 0xe9)],
  ])("refuses %s in a plain header, and says what to do", async (_, entry) => {
    const input = archive(good, entry);
    await refuses(input, "name-not-ascii");
    await expect(readPackageTarball(input)).rejects.toThrow("name in ASCII and pack again");
  });

  it("refuses a type the library does not know", async () => {
    await refuses(archive(good, renamed("package/a", 156, "Z".charCodeAt(0))), "entry-type", "package/a");
  });

  it("refuses a path prefix the library would leave out", async () => {
    const bytes = Buffer.from(header("package/a"));
    bytes.write("\0\0", 263, "latin1");
    bytes.write("package/hidden", 345);
    bytes.fill(" ", 148, 156);
    bytes.write(`${bytes.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, "0")}\0 `, 148);
    await refuses(archive(good, bytes), "invalid-archive", "package/a");
  });

  // The library reads a name as on Windows when this variable says so.
  it("refuses a backslash also where the library turns it into a slash", () => {
    const module = new URL("../../../packages/extensions/check/src/read-tarball.mjs", import.meta.url).href;
    const script = `const { readPackageTarball } = await import(${JSON.stringify(module)});
      for (const input of process.argv.slice(1)) await readPackageTarball(Buffer.from(input, "base64")).then(() => console.log("read"), (error) => console.log(error.code));`;
    const prefixed = Buffer.from(header("c"));
    prefixed.write("package/a\\b", 345);
    prefixed.fill(" ", 148, 156);
    prefixed.write(`${prefixed.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, "0")}\0 `, 148);
    const inputs = [header("package/a\\b"), prefixed].map((entry) => archive(entry).toString("base64"));
    const env = { ...process.env, TESTING_TAR_FAKE_PLATFORM: "win32" };
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", script, ...inputs], { env }).toString().trim().split(/\s+/)).toEqual(["unsafe-path", "unsafe-path"]);
  }, 60_000);

  it("requires the package prefix", async () => {
    await refuses(archive(header("elsewhere/a")), "outside-package", "elsewhere/a");
  });

  it.each(["SymbolicLink", "Link", "CharacterDevice", "BlockDevice", "FIFO", "ContiguousFile", "SparseFile"])(
    "refuses %s even after a valid file", async (type) => {
      const link = type === "Link" || type === "SymbolicLink" ? "package/ok" : undefined;
      await refuses(archive(good, header("package/x", type, 0, link)), "entry-type", "package/x");
    },
  );

  const extended = (fields) => new Pax(fields).encode();
  const long = `package/${"d".repeat(120)}/${"f".repeat(120)}`;
  const longName = () => {
    const name = Buffer.alloc(block);
    name.write(long);
    return name;
  };
  const metadata = (body, type = "ExtendedHeader") => {
    const data = Buffer.from(body);
    return Buffer.concat([header("PaxHeader/made-up", type, data.length), data, Buffer.alloc((block - data.length % block) % block)]);
  };
  const short = file("package/short", "x");

  it.each([
    ["an extended header with a long path", [extended({ path: long }), short]],
    ["an extended header with a size", [extended({ size: 1 }), short]],
    ["an extended header with a comment alone", [metadata("19 comment=made up\n"), short]],
    ["an extended header with two sizes", [metadata("10 size=2\n10 size=1\n"), short]],
    ["a global extended header", [metadata("19 comment=made up\n", "GlobalExtendedHeader"), short]],
    ["an extended header of the old kind", [metadata("19 comment=made up\n", "OldExtendedHeader"), short]],
    ["an extended header that is no records", [metadata(Buffer.from([0xff, 0x00, 0x0a])), short]],
    ["a long name block", [header("././@LongLink", "NextFileHasLongPath", long.length), longName(), short]],
    ["a long name block of the old kind", [header("././@LongLink", "OldGnuLongPath", long.length), longName(), short]],
    ["a long link block", [header("././@LongLink", "NextFileHasLongLinkpath", long.length), longName(), short]],
    ["an extended header without its entry", [extended({ path: long })]],
    ["an extended header larger than the parser reads", [header("package/x", "ExtendedHeader", 2 * 1024 * 1024)]],
  ])("refuses %s", async (_, entries) => {
    await refuses(archive(good, ...entries), "extended-header");
  });

  const empty = (type) => header("PaxHeader/made-up", type, 0);
  it.each(["ExtendedHeader", "OldExtendedHeader", "GlobalExtendedHeader", "NextFileHasLongPath", "OldGnuLongPath", "NextFileHasLongLinkpath"])(
    "refuses an empty %s, before an entry and alone", async (type) => {
      await refuses(archive(good, empty(type), short), "extended-header");
      await refuses(archive(good, empty(type)), "extended-header");
    },
  );

  it("counts a metadata header toward the header limit before judging it", async () => {
    const folders = Array.from({ length: limits.entries }, (_, i) => folder(`package/d${i}/`));
    await refuses(archive(...folders, extended({ path: long }), good), "too-many-entries");
    await refuses(archive(...folders.slice(1), empty("ExtendedHeader"), good), "extended-header");
  });

  // The content of a file is never read as a header, whatever it looks like.
  it("reads a file whose content looks like a metadata header", async () => {
    const inner = Buffer.concat([extended({ path: long }), empty("ExtendedHeader"), empty("ExtendedHeader")]);
    const [data] = await readPackageTarball(archive(file("package/inner.tar", inner)));
    expect(Buffer.from(data.bytes).equals(inner)).toBe(true);
  });

  it("reads nothing of an extended header: its path for the file is not used", async () => {
    const record = "32 path=package/from-the-record\n";
    // A record the library itself would apply: its length counts every byte.
    expect(Buffer.byteLength(record)).toBe(32);
    expect(Pax.parse(record).path).toBe("package/from-the-record");
    // Every block the library is given, to show which ones it never gets.
    const write = vi.spyOn(Parser.prototype, "write");
    try {
      const result = readPackageTarball(archive(good, metadata(record), short));
      await expect(result).rejects.toMatchObject({ code: "extended-header" });
      await expect(result).rejects.toThrow('an entry whose last path part starts with "made-up"');
      await expect(result).rejects.not.toThrow("from-the-record");
      // The file before the extended header alone: neither the header block of
      // the extended header nor its record ever reaches the library.
      expect(write.mock.calls.map(([block]) => Buffer.from(block))).toEqual([good]);
    } finally {
      write.mockRestore();
    }
  });

  const nested = (parts) => `package/${"a/".repeat(parts - 1)}b`;
  it("reads a path with as many parts as the limit", async () => {
    const path = nested(PATH_PARTS_LIMIT);
    const files = await readPackageTarball(archive(header(path)));
    expect(files.map((f) => f.path)).toEqual([path.slice("package/".length)]);
  });

  it("refuses a path with more parts than the limit", async () => {
    await refuses(archive(header(nested(PATH_PARTS_LIMIT + 1))), "path-too-deep");
  });

  // The size field written anew, with the checksum of the block.
  const sized = (field, path = "package/a", type = "File") => {
    const bytes = Buffer.from(header(path, type));
    bytes.write(field, 124, 12, "latin1");
    bytes.fill(" ", 148, 156);
    bytes.write(`${bytes.reduce((sum, value) => sum + value, 0).toString(8).padStart(6, "0")}\0 `, 148);
    return bytes;
  };

  it.each([
    ["a digit that is not octal", "00000000008\0"],
    ["a letter after the digits", "0000000000x\0"],
    ["no digits", "\0".repeat(12)],
    ["spaces before the digits", "         0 \0"],
    ["no end after the digits", "000000000000"],
    ["a NUL between the digits", "00000\x000000 \0"],
    ["the binary form", "\x80" + "\0".repeat(11)],
  ])("refuses a size field with %s", async (_, field) => {
    await refuses(archive(good, sized(field)), "invalid-archive", "package/a");
    await refuses(archive(good, sized(field, "package/d/", "Directory")), "invalid-archive");
  });

  it.each([["ten digits", "0000000000 \0"], ["eleven digits and NUL", "00000000000\0"], ["eleven digits and a space", "00000000000 "]])(
    "accepts a size field of %s", async (_, field) => {
      expect((await readPackageTarball(archive(sized(field)))).map((f) => f.path)).toEqual(["a"]);
    },
  );

  it.each([
    ["repeated file", good, good],
    ["repeated folder", folder("package/d"), folder("package/d/")],
    ["file then folder", good, folder("package/ok/")],
    ["folder then file", folder("package/ok"), good],
    ["child below file", good, header("package/ok/child")],
    ["file over parent", header("package/ok/child"), good],
  ])("refuses a path conflict (%s)", async (_, first, second) => {
    await refuses(archive(first, second), "path-conflict", new Header(second).path);
  });

  it.each([
    ["a file", [file("package/a", "x")], ["a"]],
    ["an empty file", [header("package/a")], ["a"]],
    ["a folder without a size beside a file", [folder("package/d/"), file("package/d/a", "x")], ["d/a"]],
    ["a file of the old type, a NUL", [renamed("package/a", 156, 0)], ["a"]],
  ])("accepts %s", async (_, entries, paths) => {
    expect((await readPackageTarball(archive(...entries))).map((f) => f.path)).toEqual(paths);
  });

  it.each([
    ["a regular file whose name ends in a slash", [header("package/lost/", "File", 1), Buffer.alloc(block)]],
    ["a folder with a size", [header("package/lost/", "Directory", 1), Buffer.alloc(block)]],
  ])("refuses %s", async (_, entries) => {
    await refuses(archive(good, ...entries), "invalid-archive");
  });

  // Packs a made-up package as an author's `npm pack` does.
  async function packed(paths) {
    const root = mkdtempSync(join(tmpdir(), "tarball-read-"));
    try {
      const source = join(root, "package");
      for (const path of paths) {
        mkdirSync(dirname(join(source, path)), { recursive: true });
        writeFileSync(join(source, path), path === "package.json" ? JSON.stringify({ name: "made-up", version: "1.0.0" }) : "x");
      }
      execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--cache", join(root, "cache"), "--pack-destination", root], { cwd: source, stdio: "ignore", shell: process.platform === "win32" });
      return readFileSync(join(root, readdirSync(root).find((name) => name.endsWith(".tgz"))));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("reads what npm pack writes for names that fit the header", async () => {
    const paths = [`${"d".repeat(90)}/${"f".repeat(90)}`, "package.json"];
    expect((await readPackageTarball(await packed(paths))).map((f) => f.path)).toEqual(paths);
  }, 60_000);

  it.each([
    ["too long for the header", "f".repeat(101)],
    ["not in ASCII", "\u00e9"],
    ["not in ASCII, in a folder", "src/\u00e9.js"],
    ["too long by its folders", `${"d".repeat(120)}/${"e".repeat(120)}/index.js`],
  ])("refuses what npm pack writes for a name %s, with the start of its last part and what to do", async (_, name) => {
    const input = await packed([name, "package.json"]);
    await refuses(input, "extended-header");
    const message = await readPackageTarball(input).then(() => "", (error) => error.message);
    const start = JSON.parse(/an entry whose last path part starts with (".*")\./.exec(message)[1]);
    const last = name.split("/").at(-1);
    expect(last.startsWith(start)).toBe(true);
    expect(start.length).toBeGreaterThanOrEqual(Math.min(last.length, 80));
    expect(message).toContain("the file and its folders shorter names in ASCII");
  }, 60_000);

  it("refuses parser warnings", async () => {
    await refuses(archive(good, header("package/a", "File", 0, "package/ok")), "invalid-archive", "package/a");
  });

  it("refuses a broken checksum without the name of that block", async () => {
    const bad = header("package/bad");
    bad[100] ^= 1;
    const error = await readPackageTarball(archive(good, bad)).then(() => null, (reason) => reason);
    expect(error).toBeInstanceOf(TarballError);
    expect([error.code, error.message]).toEqual(["invalid-archive", "The gzip tar archive is damaged or incomplete."]);
  });

  it("refuses a truncated file", async () => {
    await refuses(gzipSync(header("package/short", "File", 1)), "invalid-archive", "package/short");
  });

  it("requires both end blocks", async () => {
    await refuses(gzipSync(Buffer.concat([good, Buffer.alloc(block)])), "invalid-archive");
  });

  it("refuses hidden entries after the end", async () => {
    await refuses(archive(good, end, header("package/hidden")), "invalid-archive");
  });

  it("refuses truncated gzip", async () => {
    await refuses(archive(good).subarray(0, -1), "invalid-archive");
  });

  it("refuses junk hidden behind gzip padding", async () => {
    await refuses(Buffer.concat([archive(good), Buffer.from([0, 0, 1])]), "invalid-archive");
  });

  it("refuses raw tar", async () => {
    await refuses(Buffer.concat([good, end]), "invalid-archive");
  });

  it("refuses gzip without tar", async () => {
    await refuses(gzipSync("text"), "invalid-archive");
  });

  it("refuses nested gzip", async () => {
    await refuses(gzipSync(archive(good)), "invalid-archive");
  });

  it("refuses an empty archive", async () => {
    await refuses(archive(), "no-files");
  });

  it("refuses folders alone", async () => {
    await refuses(archive(folder("package/")), "no-files");
  });
});
