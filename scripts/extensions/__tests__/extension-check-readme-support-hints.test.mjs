import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { describe, expect, it } from "vitest";
import { checkWithHints } from "../../../docker/extension-check/hints.mjs";
import { createCheckServer } from "../../../docker/extension-check/server.mjs";
import { submissionHints } from "../../../packages/extensions/check/src/submission-hints.mjs";

const BUGS = "https://example.com/issues";

function hints({ readme, pkg = { bugs: BUGS }, files = [] } = {}) {
  const entries = [{ path: "package.json", bytes: Buffer.from(typeof pkg === "string" ? pkg : JSON.stringify(pkg)) }];
  if (readme !== undefined) entries.push({ path: "README.md", bytes: Buffer.from(readme) });
  for (const path of files) entries.push({ path, bytes: Buffer.alloc(1) });
  return submissionHints(entries);
}
const targets = async (readme, files) => (await hints({ readme, files })).map((hint) => hint.target);

describe("the support address", () => {
  it.each([
    ["an address", BUGS],
    ["an e-mail", "help@example.com"],
    ["a mailto address", "mailto:help@example.com"],
    ["a mailto address with a code for the at sign", "mailto:help%40example.com"],
    ["an object with url", { url: "http://example.com" }],
    ["an object with email", { email: "help@example.com" }],
    ["an object with a bad url and a good email", { url: "nothing", email: "help@example.com" }],
  ])("says nothing of %s", async (_, bugs) => {
    expect(await hints({ pkg: { bugs } })).toEqual([]);
  });

  it.each([
    ["no field", undefined],
    ["an empty text", ""],
    ["a text that is no address", "ask me"],
    ["an empty object", {}],
    ["a number", 7],
    ["a list", [BUGS]],
    ["null", null],
    ["an address without a host", "https://"],
    ["an address of another kind", "ftp://example.com"],
    ["an e-mail without a domain", "help@"],
    ["an empty url and email", { url: "", email: "" }],
    ["a mailto address without anyone", "mailto:"],
    ["a mailto address with a query only", "mailto:?to=help@example.com"],
    ["an address of another kind with a user", "ftp://help@example.com"],
    ["an e-mail with a blank", "a b@example.com"],
  ])("is missing with %s", async (_, bugs) => {
    expect(await hints({ pkg: { bugs } })).toEqual([{ code: "no_support_address" }]);
  });
});

describe("links of the README", () => {
  it("names a link and a picture whose target is not in the package", async () => {
    expect(await hints({ readme: "# A\n\nSee [the guide](docs/guide.md) and ![shot](./shot.png).\n" })).toEqual([
      { code: "readme_link", file: "README.md", target: "docs/guide.md" },
      { code: "readme_link", file: "README.md", target: "./shot.png" },
    ]);
  });

  it.each([
    "[a](docs/guide.md)",
    "[a](./docs/guide.md)",
    "[a](/docs/guide.md)",
    "[a](docs/guide.md#top)",
    "[a](docs/guide.md?raw=true)",
    "[a](docs)",
    "[a](docs/)",
    "[a](.)",
    "[a](docs/../docs/guide.md)",
    "[a](<docs/with blank.md>)",
    "[a](docs/with%20blank.md)",
    "[a](docs/guide_(1).md)",
    "[a](docs/guide_\\(1\\).md)",
    "[a](docs/a&amp;b.md)",
    '[a](docs/guide.md "A title")',
    "[a](docs/guide.md 'A title')",
    "[a](\n  docs/guide.md\n)",
    "[a]: docs/guide.md",
    '  [a]: <docs/guide.md> "A title"',
    "[![badge](https://example.com/b.svg)](docs/guide.md)",
  ])("says nothing of a target that is there: %s", async (readme) => {
    expect(await targets(readme, ["docs/guide.md", "docs/with blank.md", "docs/guide_(1).md", "docs/a&b.md"])).toEqual([]);
  });

  it.each([
    ["[a](gone.md)", "gone.md"],
    ["[a](../other/README.md)", "../other/README.md"],
    ["[a](Docs/guide.md)", "Docs/guide.md"],
    ["[a](docs/guide.md/)", "docs/guide.md/"],
    ["[a](%zz.md)", "%zz.md"],
    ["[a]: gone.md", "gone.md"],
    ["[a](<gone file.md>)", "gone file.md"],
    ['[a](gone.md "A title")', "gone.md"],
    ["[![b](gone.png)](docs/guide.md)", "gone.png"],
    ["[![b](docs/guide.md)](gone.md)", "gone.md"],
    ["[a [b] c](gone.md)", "gone.md"],
    ["- item\n\n    [a](gone.md)", "gone.md"],
    ["\\\\[a](gone.md)", "gone.md"],
    ["- ```sh\n  npm install\n  ```\n\nSee [a](gone.md).", "gone.md"],
    ["```npm i``` then:\n\n[a](gone.md)", "gone.md"],
    ["Run `npm i` and see [a](gone.md), then `npm t`.", "gone.md"],
    ["A lone \\` mark, [a](gone.md) and `b`.", "gone.md"],
    ["```\n`\n```\n[a](gone.md) `b`", "gone.md"],
    ['[a](gone.md "say \\"hi\\" now")', "gone.md"],
    ["> [a]: gone.md", "gone.md"],
    ["- Run `npm i\n- See [a](gone.md)\n- Run `npm t`", "gone.md"],
    ["A ` mark\n## See [a](gone.md) `x`", "gone.md"],
    ["Press \\` or see [a](gone.md) or \\`.", "gone.md"],
    ["[a]: gone.md\r\nmore\r\n", "gone.md"],
    ["A ` mark\n\n[a](gone.md) and a ` mark", "gone.md"],
    ["A ` mark\n```\nx ` y\n```\n[a](gone.md)", "gone.md"],
    ["``b``~~~\n[a](gone.md)", "gone.md"],
  ])("names the target of %s", async (readme, target) => {
    expect(await targets(readme, ["docs/guide.md"])).toEqual([target]);
  });

  it.each([
    "[a](#heading)",
    "[a]()",
    "```\n[a](gone.md)\n```",
    "~~~md\n[a]: gone.md\n~~~",
    "Write `[a](gone.md)` so.",
    "Write ``[a](gone.md)`` so.",
    "Write `` ` [a](gone.md) `` so.",
    "Write `code\n[a](gone.md)` so.",
    "> ```\n> [a](gone.md)\n> ```",
    "[a\r\n\r\nb](gone.md)",
    "[a](<gone.md\n)",
    "- ```sh\n  [a](gone.md)\n  ```",
    "1. ~~~\n   [a](gone.md)\n   ~~~",
    "<!-- [a](gone.md) -->",
    "<!--\n[a](gone.md)",
    "array](gone.md)",
    "[a\n\nb](gone.md)",
    "\\[a](gone.md)",
    "[a](gone.md",
    "[a](gone file.md)",
    "[a] (gone.md)",
    "[note]: this is a sentence.",
    "[^1]: Deprecated",
    "The old port[^1] still works.\n\n[^1]: Deprecated",
    "[the old port][^1]\n\n[^1]: Deprecated",
    "[^1][] and ![^1]\n\n[^1]: Deprecated",
    "[a](https://example.com/x)",
    "[a](HTTP://example.com)",
    "[a](//example.com/x)",
    "[a](mailto:help@example.com)",
    "[a](mailto:a@example.com,b@example.com?subject=x)",
    "[a](mailto:?subject=x)",
    "[a](tel:123)",
    "<https://example.com>",
    "<mailto:help@example.com>",
  ])("says nothing of %s", async (readme) => {
    expect(await targets(readme)).toEqual([]);
  });

  it.each([
    ["[a](https://)", "https://"],
    ["[a](http:example.com)", "http:example.com"],
    ["[a](https://exa mple.com)", undefined],
    ["[a](<https://exa mple.com>)", "https://exa mple.com"],
    ["[a](https://[bad)", "https://[bad"],
    ["[a](//[bad)", "//[bad"],
    ["[a](mailto:nobody)", "mailto:nobody"],
    ["[a](mailto:)", "mailto:"],
    ["[a](mailto:a@example.com,nobody)", "mailto:a@example.com,nobody"],
    ["<https://>", "https://"],
    ["<mailto:nobody>", "mailto:nobody"],
  ])("checks the form of an address: %s", async (readme, target) => {
    expect(await targets(readme)).toEqual(target === undefined ? [] : [target]);
  });

  it.each([
    ["a list", "- a\n  - [b](gone.md)"],
    ["words that start like a footnote", "[^b](gone.md)"],
    ["a quote", "> [b](gone.md)"],
    ["a heading", "# [b](gone.md)"],
    ["the head of a table", "| [b](gone.md) |\n|---|\n| x |"],
    ["a row of a table", "| x |\n|---|\n| [b](gone.md) |"],
    ["emphasis", "**see [b](gone.md)**"],
  ])("reads a link in %s", async (_, readme) => {
    expect(await targets(readme)).toEqual(["gone.md"]);
  });

  it("reads many links in much less than the time of a run", async () => {
    const began = performance.now();
    expect(await targets("[a](x)\n".repeat(9_000))).toEqual(["x"]);
    expect(performance.now() - began).toBeLessThan(2_000);
  }, 60_000);

  it("names each target once, in the order of the README", async () => {
    expect(await targets("[a](b.md) [c](a.md) [d](b.md)\n[e]: a.md\n")).toEqual(["b.md", "a.md"]);
  });

  it("reads the README.md at the root only", async () => {
    const entries = [
      { path: "package.json", bytes: Buffer.from(JSON.stringify({ bugs: BUGS })) },
      { path: "docs/README.md", bytes: Buffer.from("[a](gone.md)") },
    ];
    expect(await submissionHints(entries)).toEqual([]);
    const both = [...entries, { path: "README.md", bytes: Buffer.from("[a](docs/README.md)") }];
    expect(await submissionHints(both)).toEqual([]);
  });

  it("leaves out a target that the marketplace would not take, and keeps the hint", async () => {
    const long = `${"a".repeat(513)}.md`;
    expect(await hints({ readme: `[a](${long}) [b](<two\u202eways.md>) [c](< spaced.md >) [d](${"é".repeat(256)})` })).toEqual([
      { code: "readme_link", file: "README.md" },
      { code: "readme_link", file: "README.md" },
      { code: "readme_link", file: "README.md" },
      { code: "readme_link", file: "README.md", target: "é".repeat(256) },
    ]);
  });

  it("puts the support address first", async () => {
    expect((await hints({ pkg: {}, readme: "[a](gone.md)" })).map((hint) => hint.code)).toEqual(["no_support_address", "readme_link"]);
  });
});

describe("a README with a byte order mark", () => {
  it("is read without it, so that a code fence in its first line stays a fence", async () => {
    expect(await targets("\uFEFF```\nnpm i\n```\n\nSee [a](gone.md)")).toEqual(["gone.md"]);
  });
});

describe("the README links in the service", () => {
  const entry = (path, text) => {
    const bytes = Buffer.from(text);
    const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
    header.encode();
    return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
  };
  const packed = (files) => {
    const manifest = { name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", requestedHostPorts: ["nango"] } };
    const all = { "package.json": JSON.stringify(manifest), ...files };
    return gzipSync(Buffer.concat([...Object.entries(all).map(([path, text]) => entry(path, text)), Buffer.alloc(1024)]));
  };
  const checked = { state: "checked", findings: [] };
  const check = async () => checked;
  const rights = { code: "rights", asked: ["nango"], unused: [] };
  const register = { "register.mjs": "export const register = (c) => c.nango;" };

  it("are at most 20 in the answer of the service, the others counted", async () => {
    const readme = Array.from({ length: 100 }, (_, at) => `[a](${at}.md)`).join("\n");
    const server = createCheckServer({ log: () => {} });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const response = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body: packed({ ...register, "README.md": readme }) });
      const { hints, hintsLeftOut } = await response.json();
      expect(hints.map((hint) => hint.code)).toEqual(["rights", "no_support_address", ...Array(20).fill("readme_link")]);
      expect(hints.at(-1).target).toBe("19.md");
      expect(hintsLeftOut).toBe(80);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("stand behind the rights hint and the support address", async () => {
    const { hints } = await checkWithHints({ bytes: packed({ ...register, "README.md": "[a](gone.md)" }) }, { check });
    expect(hints).toEqual([rights, { code: "no_support_address" }, { code: "readme_link", file: "README.md", target: "gone.md" }]);
  });

  it("are not read from a README of more than 64 KiB, and the other hints stand", async () => {
    const readme = (bytes) => `[a](gone.md)\n\n${"x".repeat(bytes - 14)}`;
    const found = async (bytes) => (await checkWithHints({ bytes: packed({ ...register, "README.md": readme(bytes) }) }, { check })).hints;
    expect(await found(64 * 1024)).toHaveLength(3);
    expect(await found(64 * 1024 + 1)).toEqual([rights, { code: "no_support_address" }]);
  });

  it("leave the whole field out where the thread of the hints takes too long, and the check counts", async () => {
    // A thread that never answers: how long a README takes depends on the machine.
    const worker = new URL("data:text/javascript,setInterval(() => {}, 1000)");
    const logged = [];
    expect(await checkWithHints({ bytes: packed(register) }, { check, worker, timeLimitMs: 500, log: (line) => logged.push(line) })).toEqual(checked);
    expect(logged).toEqual(["The hints answered stopped-after-20-seconds."]);
  }, 30_000);

  it("leave the whole field out for a README that the library cannot read, and the check counts", async () => {
    const bytes = packed({ ...register, "README.md": "> ".repeat(30_000) });
    const logged = [];
    expect(await checkWithHints({ bytes }, { check, log: (line) => logged.push(line) })).toEqual(checked);
    expect(logged).toEqual(["The hints answered could-not-run."]);
  }, 60_000);

  // Built here, so that no line of this file is a token.
  const token = ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");

  it("quote no target where a token stands in the README, also of a package that the check cannot read", async () => {
    const bytes = packed({ "register.mjs": "const = (", "README.md": `[a](setup.html?key=${token}) [b](gone.md)` });
    const { hints } = await checkWithHints({ bytes }, { check });
    expect(hints).toEqual([{ code: "rights", asked: ["nango"], unused: ["nango"] }, { code: "no_support_address" }, { code: "readme_link", file: "README.md" }, { code: "hard_to_read", file: "register.mjs" }]);
    expect(JSON.stringify(hints)).not.toContain(token);
  });

  it("quote no target that is a token once its escapes are taken out", async () => {
    const escaped = token.replace("_", "\\_");
    const { hints } = await checkWithHints({ bytes: packed({ ...register, "README.md": `[a](setup.html?key=${escaped})` }) }, { check });
    expect(hints.slice(2)).toEqual([{ code: "readme_link", file: "README.md" }]);
  });

  // Built here, so that no line of this file is an address with a password.
  const word = ["Zq9h", "unter2x"].join("");
  const env = { ".env": `DATABASE_URL=${[["postgres://writer", word].join(":"), "db.corp.internal/app"].join("@")}\n` };
  const SECRET = "secrets.key-in-package";
  const UNREADABLE = "check.package-unreadable";
  it.each([
    ["quote no link target where the check found a password in another file", env, {}, [SECRET]],
    ["quote no link target where a broken manifest hides the password the check found", { ...env, "sub/package.json": "{" }, {}, [UNREADABLE]],
    ["quote no link target where a code file that does not parse ends the check", { ...env, "register.mjs": "const = (" }, {}, [UNREADABLE]],
    ["quote the link target where the check read the package and found no key", {}, { target: `admin/${word}` }, []],
  ])("%s", async (_label, more, quoted, rules) => {
    const bytes = packed({ ...register, ...more, "README.md": `[panel](admin/${word})` });
    const result = await checkWithHints({ bytes });
    expect(result.findings.map(({ rule }) => rule).filter((rule) => rule === SECRET || rule === UNREADABLE)).toEqual(rules);
    expect(result.hints.filter(({ code }) => code === "readme_link")).toEqual([{ code: "readme_link", file: "README.md", ...quoted }]);
  }, 30_000);

  it.each([
    ["name no code file where the check found a password in another file", env, [{ code: "loaded_later" }, { code: "hard_to_read" }], [SECRET]],
    ["name no code file where the check could not read the package", { "sub/package.json": "{" }, [{ code: "loaded_later" }, { code: "hard_to_read" }], [UNREADABLE]],
    ["name the code files where the check read the package and found no key", {}, [{ code: "loaded_later", file: `admin/${word}.mjs`, line: 1 }, { code: "hard_to_read", file: `admin/${word}-2.mjs` }], []],
  ])("%s", async (_label, more, expected, rules) => {
    const bytes = packed({ ...register, ...more, [`admin/${word}.mjs`]: "eval(a);", [`admin/${word}-2.mjs`]: "x=1;".repeat(1500) });
    const result = await checkWithHints({ bytes });
    expect(result.findings.map(({ rule }) => rule).filter((rule) => rule === SECRET || rule === UNREADABLE)).toEqual(rules);
    expect(result.hints.filter(({ code }) => code === "loaded_later" || code === "hard_to_read")).toEqual(expected);
  }, 30_000);

  it("quote no target at all where the search finds the password of an address", async () => {
    const address = ["https://user", "word@"].join(":");
    const { hints } = await checkWithHints({ bytes: packed({ ...register, "README.md": `[a](${address}) [b](gone.md)` }) }, { check });
    expect(hints.slice(2)).toEqual([{ code: "readme_link", file: "README.md" }]);
  });

  it.each([
    ["that holds a slash", ["https://user:pa/ss", "example.com/x"].join("@")],
    ["that holds a number sign", ["https://user:pa#ss", "example.com"].join("@")],
    ["in an address without its slashes", ["https:user:word", "example.com"].join("@")],
    ["in an address without a scheme", ["//user:pa?ss", "example.com"].join("@")],
    ["behind a scheme of one letter", ["u:word", "example.com"].join("@")],
  ])("quote no target with a password %s", async (_label, address) => {
    const { hints } = await checkWithHints({ bytes: packed({ ...register, "README.md": `[a](${address}) [b](gone.md)` }) }, { check });
    expect(hints.slice(2)).toEqual([{ code: "readme_link", file: "README.md" }, { code: "readme_link", file: "README.md", target: "gone.md" }]);
  });
});
