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
const changed = (files, path, change) => files.map((file) => (file.path === path ? { path, bytes: Buffer.from(change(file.bytes.toString("utf8"))) } : file));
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

  it("is the same for another order of the list and for CR LF line ends", () => {
    const crlf = own.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes.toString("utf8").replace(/\r?\n/g, "\r\n")) }));
    expect(digestOf([...own].reverse())).toBe(digestOf(own));
    expect(digestOf(crlf)).toBe(digestOf(own));
  });

  it("takes a Uint8Array that is no Buffer", () => {
    expect(digestOf(made(small).map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) })))).toBe(digestOf(made(small)));
  });

  it("changes when a rule changes", () => {
    const rule = "manifest.sdk-abi-range-missing";
    const other = changed(own, "src/conformance-rules.mjs", (text) => text.replaceAll(rule, `${rule}-2`));
    expect(digestOf(other)).not.toBe(digestOf(own));
  });

  it("changes with any one of the counted files", () => {
    const counted = own.filter(({ path }) => path === "package.json" || path.startsWith("src/"));
    expect(counted.length).toBeGreaterThan(10);
    for (const { path } of counted) expect(digestOf(changed(own, path, (text) => `${text} `)), path).not.toBe(digestOf(own));
  });

  it("changes with a new file and with a new name under src/", () => {
    const base = digestOf(made(small));
    expect(digestOf(made({ ...small, "src/more.mjs": "" }))).not.toBe(base);
    expect(digestOf(made({ ...small, "src/a.mjs": "" }))).not.toBe(digestOf(made({ ...small, "src/b.mjs": "" })));
  });

  it("does not count other files, hidden files or node_modules", () => {
    const more = { ...small, "README.md": "x", "__tests__/fixtures/a.json": "x", "src/.DS_Store": "x", "src/node_modules/a/index.js": "x", "node_modules/a.js": "x" };
    expect(digestOf(made(more))).toBe(digestOf(made(small)));
  });

  it("counts every code file of the package: each one lies under src/", () => {
    const elsewhere = own.map(({ path }) => path).filter((path) => /\.[cm]?[jt]s$/.test(path) && !path.startsWith("src/") && !path.split("/").includes("__tests__"));
    expect(elsewhere).toEqual([]);
  });

  it.each([
    ["without package.json", made({ "src/index.mjs": "a", "src/conformance-rules.mjs": "b" }), /lack package\.json/],
    ["without the rules", made({ "package.json": "{}", "src/index.mjs": "a" }), /lack src\/conformance-rules\.mjs/],
    ["that is empty", [], /lack package\.json, src\/conformance-rules\.mjs, src\/index\.mjs/],
    ["with a file twice", [...made(small), ...made({ "src/index.mjs": "c" })], /stands twice/],
    ["with a path that is no plain path", made({ ...small, "src\\other.mjs": "c" }), /no plain path/],
    ["with a content that is no bytes", [...made(small), { path: "src/other.mjs", bytes: "c" }], /no Uint8Array/],
  ])("gives no digest for a list %s", (_label, files, message) => {
    expect(() => rulesVersion(files)).toThrow(message);
  });
});
