import { expect, it } from "vitest";

import { installTargets } from "../lib/install-commands.mjs";

const targets = (prepare, scripts = {}) => installTargets({ prepare, ...scripts }, "prepare");

it("reads quoted words, assignments, cross-env and each shell separator", () => {
  expect(targets(`A='x && wget' cross-env B="a;b" node "a & b.js" && curl x || wget x; git clone x | git fetch & git pull`))
    .toEqual([{ file: "a & b.js" }, ...["curl", "wget", "git clone", "git fetch", "git pull"].map(name => ({ name }))]);
  expect(targets("pnpm dlx x; yarn dlx y; git status; echo 'curl x'")).toEqual([{ name: "pnpm dlx" }, { name: "yarn dlx" }]);
});

it("reads the file after runtime options and skips inline programs", () => {
  expect(targets("tsx --import a --require b -r c --loader d --env-file e --opt=value -s ./go.ts arg"))
    .toEqual([{ file: "./go.ts" }]);
  for (const flag of ["-e", "-p", "--eval", "--print", "--eval=x"]) expect(targets("node " + flag + " x.js")).toEqual([]);
});

it.each(["pnpm run -s", "pnpm --silent", "npm run --silent", "yarn -s", "yarn run"])("follows %s with a loop guard", prefix => {
  expect(targets(prefix + " load", { load: "npm run prepare && node task", other: "wget" })).toEqual([{ file: "task" }]);
});
