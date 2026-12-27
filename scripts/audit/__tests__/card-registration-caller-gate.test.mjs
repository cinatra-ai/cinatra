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

const barrel = 'export { registerCard } from "./lib/lifecycle/card";';

it.each([
  ["call in another file", call],
  ["local property", "", definition + " const card = { registerCapabilities: registerCard };"],
  ["argument", imported + " install(registerCard);"],
  ["argument inside a default export", imported + " const install = (f: unknown) => ({ handler: f }); export default install(registerCard).handler;"],
  ["call in a product folder named test", "", definition, { "src/app/test/route.ts": 'import { registerCard } from "../../lib/lifecycle/card"; registerCard();' }],
  ["call through a renamed import", 'import { registerCard as wire } from "./lib/lifecycle/card"; wire();'],
  ["call through a default import", 'import wire from "./lib/lifecycle/card"; wire();', "export default function registerCard() {}"],
  ["namespace member", 'import * as card from "./lib/lifecycle/card"; card.registerCard;'],
  ["barrel", 'import { registerCard } from "./barrel"; registerCard();', definition, { "src/barrel.ts": barrel }],
  // A reference counts even when the registrar never runs.
  ["presence check", imported + ' registerCard && "x";'],
  ["unused alias", imported + " const wire = registerCard;"],
  ["unused dynamic binding", 'const { registerCard } = await import("./lib/lifecycle/card");'],
])("counts %s", (_, caller, declaration, extra) => {
  const result = check(caller, declaration, empty, extra);
  expect(result.ok, result.lines.join("\n")).toBe(true);
});

it.each([
  ["declaration alone", ""],
  ["recursion", "", "export function registerCard() { registerCard(); }"],
  ["import alone", imported],
  ["JSDoc link", imported + "\n/** See {@link registerCard} and {@link registerCard | the card}. */\nexport const x = 1;"],
  ["type query", imported + " type Card = typeof registerCard;"],
  ["re-export alone", barrel],
  ["local export", "", "function registerCard() {} export { registerCard };"],
  ["bare default export", imported + " export default registerCard;"],
  ["comment or string", imported + '\n// registerCard()\nconst text = "registerCard()";'],
  ["test only", "", definition, { "src/app.test.ts": call }],
  ["different symbol", 'import { registerCard } from "./other"; registerCard();', definition, { "src/other.ts": definition }],
])("ignores %s", (_, caller, declaration, extra) => {
  const result = check(caller, declaration, empty, extra);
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
