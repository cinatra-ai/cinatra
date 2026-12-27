import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Header, Pax } from "tar";
import { describe, expect, it } from "vitest";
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

  it("requires the package prefix", async () => {
    await refuses(archive(header("elsewhere/a")), "outside-package", "elsewhere/a");
  });

  it.each(["SymbolicLink", "Link", "CharacterDevice", "BlockDevice", "FIFO", "ContiguousFile", "SparseFile"])(
    "refuses %s even after a valid file", async (type) => {
      const link = type === "Link" || type === "SymbolicLink" ? "package/ok" : undefined;
      await refuses(archive(good, header("package/x", type, 0, link)), "entry-type", "package/x");
    },
  );

  // What `npm pack` writes for a name too long for the header.
  const extended = (fields) => new Pax(fields).encode();
  const long = `package/${"d".repeat(120)}/${"f".repeat(120)}`;

  it("reads the long name of an extended header", async () => {
    const input = archive(extended({ path: long }), file("package/short", "x"), good);
    expect((await readPackageTarball(input)).map((f) => f.path)).toEqual([long.slice("package/".length), "ok"]);
  });

  it("judges the name of an extended header, not the raw one", async () => {
    await refuses(archive(extended({ path: "package/../a" }), header("package/b")), "unsafe-path", "package/../a");
  });

  const longName = () => {
    const name = Buffer.alloc(block);
    name.write(long);
    return name;
  };
  it.each([
    ["an extended header", () => [extended({ path: long })]],
    ["a long name block", () => [header("././@LongLink", "NextFileHasLongPath", long.length), longName()]],
    ["a long link block", () => [header("././@LongLink", "NextFileHasLongLinkpath", long.length), longName()]],
  ])("refuses %s without the entry it belongs to", async (_, blocks) => {
    await refuses(archive(good, ...blocks()), "invalid-archive");
  });

  const nested = (parts) => `package/${"a/".repeat(parts - 1)}b`;
  it("reads a path with as many parts as the limit", async () => {
    const path = nested(PATH_PARTS_LIMIT);
    const files = await readPackageTarball(archive(extended({ path }), header("package/short")));
    expect(files.map((f) => f.path)).toEqual([path.slice("package/".length)]);
  });

  it.each([PATH_PARTS_LIMIT + 1, 200_000])("refuses a path with %i parts", async (parts) => {
    await refuses(archive(extended({ path: nested(parts) }), header("package/short")), "path-too-deep");
  });

  it("refuses an extended header larger than the parser reads", async () => {
    await refuses(archive(good, header("package/x", "ExtendedHeader", 2 * 1024 * 1024)), "entry-type", "package/x");
  });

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

  // A record counts its own length in bytes.
  const record = (key, value) => {
    const tail = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(tail);
    while (length !== Buffer.byteLength(tail) + String(length).length) length = Buffer.byteLength(tail) + String(length).length;
    return `${length}${tail}`;
  };
  const metadata = (body, type = "ExtendedHeader") => {
    const data = Buffer.from(body);
    return Buffer.concat([header("PaxHeader/made-up", type, data.length), data, Buffer.alloc((block - data.length % block) % block)]);
  };
  const short = file("package/short", "x");

  it.each([
    ["a file", [file("package/a", "x")], ["a"]],
    ["an empty file", [header("package/a")], ["a"]],
    ["a folder without a size beside a file", [folder("package/d/"), file("package/d/a", "x")], ["d/a"]],
    ["an extended header with the records a packer writes", [metadata(record("path", "package/long") + record("mtime", "1.5") + record("size", "1")), short], ["long"]],
    ["a global extended header with a comment", [metadata(record("comment", "made up"), "GlobalExtendedHeader"), short], ["short"]],
  ])("accepts %s", async (_, entries, paths) => {
    expect((await readPackageTarball(archive(...entries))).map((f) => f.path)).toEqual(paths);
  });

  it.each([
    ["a record whose length is wrong", [metadata("99 path=package/long\n"), short]],
    ["a record without its line break", [metadata("20 path=package/long"), short]],
    ["a line break inside a value", [metadata(record("comment", "a\nb")), short]],
    ["bytes after the last record", [metadata(record("path", "package/long") + "\0"), short]],
    ["a record that retypes the entry", [metadata(record("type", "Directory")), short]],
    ["a record that makes a header an end block", [metadata(record("nullBlock", "1")), header("package/a")]],
    ["a size record that differs from the header", [metadata(record("size", "2")), short]],
    ["a global size record", [metadata(record("size", "2"), "GlobalExtendedHeader"), short]],
    ["a long name block of another packer", [header("././@LongLink", "NextFileHasLongPath", 12), Buffer.from("package/long".padEnd(block, "\0")), short]],
    ["a regular file whose name ends in a slash", [header("package/lost/", "File", 1), Buffer.alloc(block)]],
    ["a folder with a size", [header("package/lost/", "Directory", 1), Buffer.alloc(block)]],
  ])("refuses %s", async (_, entries) => {
    await refuses(archive(good, ...entries), "invalid-archive");
  });

  it("reads what npm pack writes for long paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "tarball-read-"));
    try {
      const source = join(root, "package");
      const long = `${"d".repeat(120)}/\u00e9-${"f".repeat(120)}`;
      mkdirSync(join(source, "d".repeat(120)), { recursive: true });
      writeFileSync(join(source, long), "x");
      writeFileSync(join(source, "package.json"), JSON.stringify({ name: "made-up", version: "1.0.0" }));
      execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--cache", join(root, "cache"), "--pack-destination", root], { cwd: source, stdio: "ignore", shell: process.platform === "win32" });
      const packed = readdirSync(root).find((name) => name.endsWith(".tgz"));
      expect((await readPackageTarball(readFileSync(join(root, packed)))).map((f) => f.path)).toEqual([long, "package.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses parser warnings", async () => {
    await refuses(archive(good, header("package/link", "Link")), "invalid-archive", "package/link");
  });

  it("refuses a broken checksum", async () => {
    const bad = header("package/bad");
    bad[100] ^= 1;
    await refuses(archive(good, bad), "invalid-archive", "package/bad");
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
