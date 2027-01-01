// cinatra#7326. The rule runs through the gate, so the tests also check which files and names it receives.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string; message: string };
type Entry = { rule: string; key: string; reason: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const gate = (await import(pathToFileURL(path.join(ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const RULE = "vendor-name-in-constant-web-link";
const FILE = "src/lib/links.ts";
const OWN = { type: "git", url: "git+https://quill.example/example-org/product.git" };

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

function scan(text: string, { file = FILE, entries = [] as Entry[], repository = OWN as unknown } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "border-link-"));
  function put(name: string, content: string) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const packages = ["@example-org/quill-connector"];
    const lock = JSON.stringify({ packages: packages.map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("src/app/page.tsx", "export default function Page() { return null; }");
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    put("package.json", JSON.stringify({ name: "product", ...(repository !== null && { repository }) }));
    put(file, text);
    put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const result = gate.scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      coreToolRegistrations: [],
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
      vendorShortNames: new Map([["quill", { packages, host: "fixture" }]]),
      providerShortNames: new Map([["ink", { packages, host: "fixture" }]]),
      connectionKeyShortNames: new Map([["nib", { packages, host: "fixture" }]]),
    });
    return {
      findings: result.findings.filter((f) => f.rule === RULE),
      violations: result.violations.filter((f) => f.rule === RULE).map((f) => f.detail),
      stale: result.stale,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, repository: unknown = OWN) => scan(text, { repository }).findings.map((f) => f.detail);
const link = (name: string, vendor = "quill") => `web link of constant ${name} carries ${vendor}`;

describe("addresses of an outside vendor in a constant", () => {
  // One entry for each row of the border document's table: the texts, and the finding or null.
  const ROWS: Record<string, [texts: string[], detail: string | null]> = {
    "An address whose host carries the vendor's name": [
      [
        'const API_URL = "https://api.quill.example/v1"', 'export const API_URL = "http://quill.example:8080"', "const API_URL = `https://quill.example`", 'const API_URL = ("https://eu-quill.example" as const)',
        'const API_URL = "HTTPS://API.QUILL.EXAMPLE"', 'const API_URL: string = "https://quill.example?a=1#b"',
      ],
      link("API_URL"),
    ],
    "An address of a web socket": [['const FEED_URL = "wss://quill.example/feed"', 'const FEED_URL = "ws://quill.example"'], link("FEED_URL")],
    "A page that a person opens": [['const KEYS_URL = "https://console.quill.example/keys"'], link("KEYS_URL")],
    "An address of the product's own repository": [
      [
        'const DOCS_URL = "https://quill.example/example-org/product/docs"', 'const DOCS_URL = "https://quill.example/example-org/product"', 'const DOCS_URL = "https://quill.example/example-org/product.git"',
        'const DOCS_URL = "https://quill.example/Example-Org/Product/releases?page=1#top"',
      ],
      null,
    ],
    "Another repository at the same host": [
      ['const TOOL_URL = "https://quill.example/example-org/tool"', 'const TOOL_URL = "https://quill.example/example-org/product-tool"', 'const TOOL_URL = "https://quill.example/other/example-org/product"', 'const TOOL_URL = "https://api.quill.example/example-org/product"', 'const TOOL_URL = "https://quill.example"'],
      link("TOOL_URL"),
    ],
    "The vendor's name behind the host only": [['const PAGE_URL = "https://example.org/quill"', 'const PAGE_URL = "https://quill@example.org/?to=quill.example"'], null],
    "A longer word": [['const API_URL = "https://quilling.example"', 'const API_URL = "https://tranquill.example"'], null],
    "A text that holds an address": [['const HELP = "See https://quill.example"', 'const HELP = "https://quill.example is the page"'], null],
    "A constant in a function, or a value in an object or a list": [
      ['const LINKS = { docs: "https://quill.example" }', 'const LINKS = ["https://quill.example"]', 'function open() { const LINK = "https://quill.example"; }', 'let LINK = "https://quill.example"'],
      null,
    ],
    "A template with a substitution, a joined string or `new URL(…)`": [
      ['const API_URL = new URL("https://quill.example")', "const API_URL = `https://quill.example/${version}`", 'const API_URL = "https://quill.example" + path'],
      null,
    ],
    "An address without a scheme": [['const CDN_URL = "//cdn.quill.example/x.js"', 'const CDN_URL = "ftp://quill.example"', 'const CDN_URL = "https://"'], null],
  };

  it("has one entry here for each row of the border document's table, with the row's example", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1]?.split("\n### ")[0] ?? "";
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map((row) => row[0].slice(2))).toEqual(Object.keys(ROWS));
    expect(rows.map((row) => row.at(-1) === "finding |")).toEqual(Object.values(ROWS).map(([, detail]) => detail !== null));
    for (const row of rows) expect(ROWS[row[0].slice(2)][0], row[1]).toContain(row[1].slice(1, -1));
  });

  it.each(Object.entries(ROWS))("%s", (_row, [texts, detail]) => {
    for (const text of texts) expect(details(text), text).toEqual(detail === null ? [] : [detail]);
  });

  it.each<[string, unknown, boolean]>([
    ["an object with an address", { type: "git", url: "https://quill.example/example-org/product" }, true],
    ["a text with an address", "https://quill.example/example-org/product.git", true],
    ["no field", null, false],
    ["an object without an address", { type: "git" }, false],
    ["a short form without a host", "example-org/product", false],
  ])("reads the own repository from %s", (_name, repository, known) => {
    expect(details('const DOCS_URL = "https://quill.example/example-org/product/docs"', repository)).toEqual(known ? [] : [link("DOCS_URL")]);
  });

  it("knows this product's own repository", () => {
    const { repository } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { repository: { url: string } };
    expect(repository.url).toBe("git+https://github.com/cinatra-ai/cinatra.git");
  });

  it("uses the names a provider and a connection key declare", () => {
    expect(details('const A = "https://ink.example"; const B = "https://nib.example";')).toEqual([link("A", "ink"), link("B", "nib")]);
  });

  it.each([["src/app/run/page.tsx", 1], ["packages/sample/src/run.ts", 1], ["src/lib/run.test.ts", 0], ["packages/sample/scripts/run.ts", 0]])("reads the file %s: %i", (file, count) => {
    expect(scan('const API_URL = "https://quill.example"', { file }).findings).toHaveLength(count);
  });

  it("accepts a recorded place, refuses a new one beside it, and marks a removed one stale", () => {
    const entries = [{ rule: RULE, key: `${FILE}::${link("API_URL")}`, reason: "A place recorded in the fixture." }];
    expect(scan('const API_URL = "https://quill.example"; const KEYS_URL = "https://quill.example/keys";', { entries })).toMatchObject({ violations: [link("KEYS_URL")], stale: [] });
    expect(scan('const API_URL = "https://example.org"', { entries }).stale).toEqual([`${RULE}::${entries[0].key}`]);
  });
});
