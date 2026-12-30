// The version of the extension check: a number and a digest of the rules (cinatra#7011).

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RULES_NUMBER, rulesVersion } from "../../../packages/extensions/check/src/version.mjs";

const PACKAGE_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "packages", "extensions", "check");

// Every file of the package folder, as a caller hands it over.
const own = readdirSync(PACKAGE_DIR, { recursive: true })
  .map((rel) => String(rel).replaceAll("\\", "/"))
  .filter((rel) => !rel.split("/").includes("node_modules") && statSync(join(PACKAGE_DIR, rel)).isFile())
  .map((path) => ({ path, bytes: readFileSync(join(PACKAGE_DIR, path)) }));

const digestOf = (files) => rulesVersion(files).digest;
// latin1 keeps every byte: the product reads bytes, never text.
const changed = (files, path, change) => files.map((file) => (file.path === path ? { path, bytes: Buffer.from(change(file.bytes.toString("latin1")), "latin1") } : file));
const made = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const small = { "package.json": "{}\n", "src/index.mjs": "a\n", "src/conformance-rules.mjs": "b\n" };

describe("the version of the check", () => {
  it("is the number 1 and a SHA-256 digest of the package's own files", () => {
    expect(RULES_NUMBER).toBe(1);
    expect(rulesVersion(own)).toEqual({ number: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  // The expected value was made apart from the code, with sha256sum.
  it("is SHA-256 over the paths, lengths and bytes in the order of the paths", () => {
    expect(digestOf(made(small))).toBe("6f1d7ff9343faa749b3ba101b6e765e8122f8974dd2df65a981546f8c908dfc3");
  });

  // Made with sha256sum too. "Z" stands before "c" by code unit, and the bytes
  // are no UTF-8, with one CR LF and one CR alone.
  it("orders the paths by code unit and keeps every byte but the CR of CR LF", () => {
    const files = [...made(small), { path: "src/Z.mjs", bytes: new Uint8Array([0xff, 0x0d, 0x0a, 0x0d, 0x00]) }];
    expect(digestOf(files)).toBe("448d329948c3922d3bab6e1f60575037c13454bea51e404431fb6d0f68290060");
  });

  it("is the same for another order of the list and for CR LF line ends", () => {
    const files = [...own, { path: "src/bytes.bin", bytes: Buffer.from([0xff, 0x0a, 0xfe]) }];
    const crlf = files.reduce((all, { path }) => changed(all, path, (text) => text.replace(/\r?\n/g, "\r\n")), files);
    expect(digestOf([...files].reverse())).toBe(digestOf(files));
    expect(digestOf(crlf)).toBe(digestOf(files));
  });

  it("takes a Uint8Array that is no Buffer", () => {
    expect(digestOf(made(small).map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) })))).toBe(digestOf(made(small)));
  });

  it("reads the content as it is, whatever a subclass says of its length", () => {
    class Short extends Uint8Array {
      get length() {
        return 0;
      }
    }
    expect(digestOf(made(small).map(({ path, bytes }) => ({ path, bytes: new Short(bytes) })))).toBe(digestOf(made(small)));
  });

  it.each(["src/index.mjs", "README.md"])("does not take bytes that are gone for an empty file: %s", (path) => {
    const bytes = new Uint8Array(4);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    expect(() => rulesVersion([...made(small).filter((file) => file.path !== path), { path, bytes }])).toThrow(TypeError);
  });

  it.each(["src/other.mjs", "README.md"])("gives no digest for a look-alike of bytes: %s", (path) => {
    expect(() => rulesVersion([...made(small), { path, bytes: Object.create(Uint8Array.prototype) }])).toThrow(`${path} is no Uint8Array`);
  });

  it("gives no digest for a list that is no array", () => {
    for (const files of [undefined, null, {}, new Set(made(small)), made(small).values()]) {
      expect(() => rulesVersion(files)).toThrow("the file list is no list");
    }
  });

  it("changes when a rule changes", () => {
    const rule = "manifest.sdk-abi-range-missing";
    const other = changed(own, "src/conformance-rules.mjs", (text) => text.replaceAll(rule, `${rule}-2`));
    expect(digestOf(other)).not.toBe(digestOf(own));
  });

  it("changes with any one of the counted files", () => {
    // A folder on a disk can hold files that are not counted.
    const files = [...own, ...made({ "src/.DS_Store": "x", "src/sub/data.json": "x" })];
    // package.json and what lies under src/, no part hidden or node_modules.
    const counted = files.filter(({ path }) => /^(package\.json|src(\/(?!\.|node_modules(\/|$))[^/]+)+)$/.test(path));
    expect(counted.length).toBeGreaterThan(10);
    for (const { path } of counted) expect(digestOf(changed(files, path, (text) => `${text} `)), path).not.toBe(digestOf(files));
  });

  it("changes with a new file and with a new name under src/", () => {
    const base = digestOf(made(small));
    expect(digestOf(made({ ...small, "src/more.mjs": "" }))).not.toBe(base);
    expect(digestOf(made({ ...small, "src/sub/data.json": "" }))).not.toBe(base);
    expect(digestOf(made({ ...small, "src/a.mjs": "" }))).not.toBe(digestOf(made({ ...small, "src/b.mjs": "" })));
  });

  it("does not count other files, hidden files or node_modules", () => {
    const more = { ...small, "README.md": "x", "__tests__/fixtures/a.json": "x", "src/.DS_Store": "x", "src/.cache/a.mjs": "x", "__tests__/src/a.mjs": "x", "src/node_modules/a/index.js": "x", "node_modules/a.js": "x" };
    expect(digestOf(made(more))).toBe(digestOf(made(small)));
  });

  it("counts every code file of the package: each one lies under src/", () => {
    // The made-up packages under test-packages/ are data: the check reads them and runs none of them.
    const elsewhere = own.map(({ path }) => path).filter((path) => /\.[cm]?[jt]s$/.test(path) && !path.startsWith("src/") && !path.startsWith("test-packages/") && !path.split("/").some((part) => part === "__tests__" || part.startsWith(".")));
    expect(elsewhere).toEqual([]);
  });

  it.each([
    ["without package.json", made({ "src/index.mjs": "a", "src/conformance-rules.mjs": "b" }), /lack package\.json/],
    ["without the rules", made({ "package.json": "{}", "src/index.mjs": "a" }), /lack src\/conformance-rules\.mjs/],
    ["without src/index.mjs", made({ "package.json": "{}", "src/conformance-rules.mjs": "b" }), /lack src\/index\.mjs/],
    ["that is empty", [], /lack package\.json, src\/conformance-rules\.mjs, src\/index\.mjs/],
    ["with a file twice", [...made(small), ...made({ "src/index.mjs": "c" })], /stands twice/],
    ["with a path that is no plain path", made({ ...small, "src\\other.mjs": "c" }), /no plain path/],
    ["with a file without a path", [...made(small), { bytes: new Uint8Array() }], /no plain path/],
    ["with a path that is no well-formed text", made({ ...small, "src/\ud800.mjs": "c" }), /no plain path/],
    ["with a file that does not count and is no bytes", [...made(small), { path: "README.md", bytes: "text" }], /README\.md is no Uint8Array/],
    ["with a content that is no bytes", [...made(small), { path: "src/other.mjs", bytes: "c" }], /no Uint8Array/],
  ])("gives no digest for a list %s", (_label, files, message) => {
    expect(() => rulesVersion(files)).toThrow(message);
  });
});
