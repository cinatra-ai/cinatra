// red-first-expect: card-registration-caller-gate
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { GATE_REL, RECORDED_REL, runCheck } from "../card-registration-caller-gate.mjs";
import { makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const file = "src/lib/lifecycle/card.ts";
const definition = "export function registerCard() {}";
const entry = { file, name: "registerCard", issue: "cinatra#7512" };
const empty = { registrations: [] };
const listed = { registrations: [entry] };
const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

function check(caller, declaration = definition, recorded = empty, extra = {}) {
  const repoRoot = mkdtempSync(join(tmpdir(), "card-registration-"));
  cleanup.push(() => rmSync(repoRoot, { recursive: true, force: true }));
  const files = {
    [file]: declaration,
    "src/app.tsx": caller,
    [RECORDED_REL]: JSON.stringify(recorded),
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) {
    const dest = join(repoRoot, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  return runCheck({ repoRoot, env: {} });
}

const imported = 'import { registerCard } from "./lib/lifecycle/card";';
const call = imported + " registerCard();";

it.each([
  call,
  imported + " const module = { registerCapabilities: registerCard };",
  imported + " export default { registerCapabilities: registerCard };",
  imported + " export function createModule() { return { registerCapabilities: registerCard }; }",
  imported + " const module = { registerCard };",
  imported + " install(registerCard);",
  imported + " install({ wire: registerCard });",
  imported + " new Registry({ registerCard });",
  imported + " const wire = registerCard; wire();",
  imported + " let wire; wire = registerCard; wire();",
  imported + " function run(wire = registerCard) { wire(); }",
  imported + " const { wire = registerCard } = {}; wire();",
  imported + " (registerCard as Function)!.call(null);",
  imported + " install(...[enabled ? registerCard : fallback]);",
  'import { registerCard as wire } from "./lib/lifecycle/card"; wire();',
  'import * as card from "./lib/lifecycle/card"; card.registerCard();',
  'const { registerCard: wire } = await import("./lib/lifecycle/card"); wire();',
  'import("./lib/lifecycle/card").then(({ registerCard }) => registerCard());',
  '(await import("./lib/lifecycle/card")).registerCard();',
])("counts a product caller in %s", (caller) => {
  const result = check(caller);
  expect(result.ok, result.lines.join("\n")).toBe(true);
});

it("follows a registrar destructured from parallel dynamic imports", () => {
  const caller = `
    const [{ registerCard }] = await Promise.all([
      import("./lib/lifecycle/card"), import("./other")
    ]);
    registerCard();
  `;
  const result = check(caller, definition, empty, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2017", lib: ["dom", "dom.iterable", "esnext"], module: "esnext" },
    }),
    "src/other.ts": "export const other = 1;",
  });
  expect(result.ok, result.lines.join("\n")).toBe(true);
});

it.each(["mts", "cts"])("checks registrations and callers in explicitly included .%s files", (ext) => {
  const card = `src/lib/lifecycle/card.${ext}`;
  const caller = `import { registerCard } from "./lib/lifecycle/card.${ext}"; registerCard();`;
  const files = {
    "tsconfig.json": JSON.stringify({ include: [`src/**/*.${ext}`] }),
    [card]: definition,
  };
  expect(check(caller, "", empty, files).unused).toEqual([`${card} :: registerCard`]);
  files[`src/app.${ext}`] = caller;
  const result = check("", "", empty, files);
  expect(result.ok, result.lines.join("\n")).toBe(true);
});

it("follows a dynamic import through a package barrel", () => {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@cinatra-ai/agents": ["./packages/agents/src/index.ts"] } } }),
    "packages/agents/src/index.ts": 'export { registerCard } from "./card";',
    "packages/agents/src/card.ts": definition,
  };
  expect(check("", "", empty, files).unused).toEqual(["packages/agents/src/card.ts :: registerCard"]);
  const result = check('const { registerCard } = await import("@cinatra-ai/agents"); registerCard();', "", empty, files);
  expect(result.ok, result.lines.join("\n")).toBe(true);
});

it("keeps identically named registrations distinct across the two host directories", () => {
  const result = check(call, definition, empty, { "src/lib/artifacts/card.ts": definition });
  expect(result.unused).toEqual(["src/lib/artifacts/card.ts :: registerCard"]);
});

it.each([
  definition,
  "export async function registerCard() {}",
  "export const registerCard = () => {};",
  "export const registerCard = function () {};",
  "export const registerCard = makeRegistrar();",
  "export function registerCard(): void; export function registerCard() {}",
  "function registerCard() {} export { registerCard };",
  "export function registerCard() { registerCard(); }",
])("reports an unused definition in %s", (declaration) => {
  const result = check("", declaration);
  expect(result.ok).toBe(false);
  expect(result.unused).toEqual([`${file} :: registerCard`]);
});

it.each([
  imported,
  '// registerCard()\nconst text = "registerCard()";',
  imported + " export default registerCard;",
  'import * as card from "./lib/lifecycle/card"; export default card.registerCard;',
  imported + " const wire = registerCard;",
  imported + " function run(wire = registerCard) {}",
  imported + " inspect(typeof registerCard);",
  imported + " function get() { return registerCard; }",
  'const { registerCard } = await import("./lib/lifecycle/card");',
  'const { registerCard: wire } = await import("./lib/lifecycle/card");',
  imported + " export { registerCard };",
  'export { registerCard } from "./lib/lifecycle/card";',
  'import { registerCard } from "./other"; registerCard();',
  imported + " function run(registerCard: () => void) { registerCard(); }",
])("ignores %s and test callers", (caller) => {
  const result = check(caller, definition, empty, { "src/other.ts": definition, "src/app.test.ts": call });
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain(`no product caller for ${file} :: registerCard`);
});

it("accepts a recorded gap until used or removed", () => {
  expect(check("", definition, listed).ok).toBe(true);
  for (const result of [check(call, definition, listed), check("", "", listed)]) {
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("stale entry");
  }
});

it("rejects growth even when the new list matches the tree", () => {
  const fixture = makeFloorRepo({
    base: { [GATE_REL]: "// gate", [RECORDED_REL]: empty },
    head: { [file]: definition, [RECORDED_REL]: listed },
  });
  cleanup.push(fixture.cleanup);
  const result = runCheck({ repoRoot: fixture.root, env: PULL_REQUEST_RUN });
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain("GREW");
});

it("checks the repository against its recorded list", () => {
  const result = runCheck();
  expect(result.ok, result.lines.join("\n")).toBe(true);
}, 300_000);
