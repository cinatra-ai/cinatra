import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// cinatra#9014: the design check of the notifications list clicked "Next" once.
// A first click with no effect left the list on page 1, "Prev" stayed disabled
// and the step timed out. This suite executes the exact committed steps and
// retry helpers against deterministic doubles of the pager, of the status
// select and of the connector grid filter: no page, application, server or
// database.
const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const contractPath = path.join(rootPath, "tests/e2e/design/conformance/contract.ts");
const contract = ts.createSourceFile(contractPath, readFileSync(contractPath, "utf8"), ts.ScriptTarget.Latest, true);

function property(objectLiteral, name) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) throw new Error(`Expected an object literal holding ${name}`);
  const found = objectLiteral.properties.find((node) => ts.isPropertyAssignment(node) && node.name.text === name);
  if (!found) throw new Error(`The actual driver property ${name} is missing`);
  return found.initializer;
}

function step(driverName, ...keys) {
  const driver = contract.statements.flatMap((node) => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : [])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === driverName);
  if (!driver?.initializer) throw new Error(`The actual driver ${driverName} is missing`);
  return keys.reduce(property, driver.initializer).getText(contract);
}

const helpers = contract.statements
  .filter((node) => ts.isFunctionDeclaration(node) && ["clickUntil", "pickUntil"].includes(node.name?.text))
  .map((node) => node.getText(contract));

const compiled = ts.transpileModule([
  ...helpers,
  `const pagePrev = ${step("NOTIFICATIONS_LIST_DRIVER", "actions", "page-prev", "run")};`,
  `const filterStatus = ${step("INSTALLED_EXTENSIONS_FILTER_DRIVER", "actions", "filter-status", "run")};`,
  `const statusViews = ${step("INSTALLED_EXTENSIONS_STATUS_VIEWS_DRIVER", "present")};`,
  `const errorState = ${step("CONNECTOR_GRID_DRIVER", "states", "error")};`,
].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const counts = { active: 3, locked: 1, archived: 2, all: 6 };
const instantiate = new Function(
  "expect", "INSTALLED_LIST_SELECTOR", "SEEDED_INSTALLED_ACTIVE_COUNT", "SEEDED_INSTALLED_LOCKED_COUNT",
  "SEEDED_INSTALLED_ARCHIVED_COUNT", "SEEDED_INSTALLED_ALL_COUNT", "CONNECTOR_CARD_SELECTOR",
  "SEEDED_CONNECTOR_ERROR_SLUG",
  `${compiled}\nreturn { pagePrev, filterStatus, statusViews, errorState };`,
);

// A simulated clock: a failed wait, or a click on a control that cannot be
// clicked, costs its timeout, or all that is left when it has none.
function browser() {
  let elapsed = 0;
  let deadline = Infinity;
  const retries = [];
  function waitThenFail(options, reason) {
    const left = deadline - elapsed;
    elapsed += options?.timeout > 0 ? Math.min(options.timeout, left) : left;
    throw new Error(reason);
  }
  function check(holds, options, reason) {
    if (!holds) waitThenFail(options, reason);
  }
  const browserExpect = (actual) => {
    if (typeof actual === "function") {
      return {
        async toPass(options) {
          retries.push(options);
          deadline = elapsed + options.timeout;
          let failure;
          do {
            try {
              await actual();
              deadline = Infinity;
              return;
            } catch (error) {
              failure = error;
            }
            elapsed += Math.min(100, deadline - elapsed);
          } while (elapsed < deadline);
          deadline = Infinity;
          throw failure;
        },
      };
    }
    if (typeof actual !== "object" || Array.isArray(actual)) return expect(actual);
    return {
      async toBeEnabled(options) {
        check(!actual.disabled(), options, "the control stayed disabled");
      },
      async toBeVisible() {},
      async toBeDisabled(options) {
        check(actual.disabled(), options, "the control stayed enabled");
      },
      async toHaveAttribute(name, value, options) {
        check(actual.attribute(name) === value, options, `${name} is not ${value}`);
      },
      async toHaveCount(count, options) {
        check(actual.count() === count, options, `the count is not ${count}`);
      },
      async toHaveURL(pattern, options) {
        check(pattern.test(actual.url()), options, `the address does not match ${pattern}`);
      },
      not: {
        async toHaveAttribute(name, value, options) {
          check(actual.attribute(name) !== value, options, `${name} is ${value}`);
        },
        async toHaveURL(pattern, options) {
          check(!pattern.test(actual.url()), options, `the address matches ${pattern}`);
        },
      },
    };
  };
  const run = (name, ...args) => instantiate(browserExpect, "[row]", counts.active, counts.locked, counts.archived, counts.all, "[card]", "broken")[name](...args);
  return { run, waitThenFail, retries, elapsed: () => elapsed };
}

// The pager of the list harness: two pages, "Prev" disabled on the first and
// "Next" on the last. The first `lost` clicks on "Next" have no effect.
function pager({ lost = 0, lostPrev = 0 } = {}) {
  const sim = browser();
  let page = 1;
  let outcome = "idle";
  const clicks = { next: 0, prev: 0 };
  const button = (name, disabled, press) => ({
    disabled,
    async click(options) {
      if (disabled()) sim.waitThenFail(options, `"${name}" is disabled`);
      clicks[name] += 1;
      press();
    },
  });
  const next = button("next", () => page >= 2, () => {
    if (clicks.next <= lost) return;
    page = 2;
    outcome = "paged";
  });
  const prev = button("prev", () => page <= 1, () => {
    if (clicks.prev <= lostPrev) return;
    page = 1;
    outcome = "paged";
  });
  const root = {
    attribute: () => outcome,
    locator(selector) {
      if (selector === '[data-action="page-next -> paged"]') return next;
      if (selector === '[data-action="page-prev -> paged"]') return prev;
      throw new Error(`Unexpected pager selector ${selector}`);
    },
  };
  return { ...sim, clicks, page: () => page, step: () => sim.run("pagePrev", {}, root) };
}

// The status select: picking a view closes the list and names the view in the
// address. The first `lost` picks of each view close the list and do no more.
function statusSelect({ lost = 0 } = {}) {
  const sim = browser();
  let tab = "active";
  let open = false;
  const picks = {};
  const trigger = {
    async click(options) {
      if (open) sim.waitThenFail(options, "the open list covers the trigger");
      open = true;
    },
  };
  const option = (name) => ({
    async isVisible() {
      return open;
    },
    async click(options) {
      if (!open) sim.waitThenFail(options, `the option ${name} is not on the page`);
      open = false;
      picks[name] = (picks[name] ?? 0) + 1;
      if (picks[name] > lost) tab = name.toLowerCase();
    },
  });
  const list = {
    attribute: () => tab,
    count: () => counts[tab],
    locator: (selector) => ({ count: () => (selector === "[row]" || tab === "archived" ? counts[tab] : 0) }),
  };
  const page = {
    url: () => (tab === "active" ? "/extensions" : `/extensions?tab=${tab}`),
    locator: () => list,
    getByRole: (_role, filter) => filter
      ? option(filter.name)
      : { async allInnerTexts() { return ["All", "Active", "Locked", "Archived"]; } },
  };
  const root = { getByRole: () => trigger, locator: () => list };
  return {
    ...sim,
    picks,
    tab: () => tab,
    filter: () => sim.run("filterStatus", page, root),
    views: () => sim.run("statusViews", page, root),
  };
}

describe("the pager step of the notifications list", () => {
  it("clicks Next again when the first click has no effect", async () => {
    const h = pager({ lost: 1 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks).toEqual({ next: 2, prev: 1 });
    expect(h.page()).toBe(1);
    expect(h.retries[0]).toEqual({ timeout: 30_000 });
  });

  it("clicks each control once when the first click works", async () => {
    const h = pager();
    await h.step();
    expect(h.clicks).toEqual({ next: 1, prev: 1 });
  });

  // "Next" has already set the outcome, so only the page shows a lost "Prev".
  it("clicks Prev again when its first click has no effect", async () => {
    const h = pager({ lostPrev: 1 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks).toEqual({ next: 1, prev: 2 });
    expect(h.page()).toBe(1);
  });

  it("still fails, inside the time limit, when Next never turns the page", async () => {
    const h = pager({ lost: Infinity });
    await expect(h.step()).rejects.toThrow("the control stayed disabled");
    expect(h.elapsed()).toBe(30_000);
    expect(h.clicks.prev).toBe(0);
  });
});

describe("the status view picks of the installed list", () => {
  it("picks the view again when the first pick has no effect", async () => {
    const h = statusSelect({ lost: 1 });
    await expect(h.filter()).resolves.toBeUndefined();
    expect(h.picks).toEqual({ Archived: 2 });
  });

  it("picks each of the later views again when its first pick has no effect", async () => {
    const h = statusSelect({ lost: 1 });
    await expect(h.views()).resolves.toBeUndefined();
    expect(h.picks).toEqual({ Locked: 2, All: 2 });
  });

  it("picks each view once when the first pick works", async () => {
    const h = statusSelect();
    await h.views();
    expect(h.picks).toEqual({ Locked: 1, All: 1 });
  });

  it("still fails, inside the time limit, when a pick never changes the view", async () => {
    const h = statusSelect({ lost: Infinity });
    await expect(h.filter()).rejects.toThrow("the address does not match");
    expect(h.elapsed()).toBeGreaterThanOrEqual(30_000);
    expect(h.elapsed()).toBeLessThan(45_000);
    expect(h.tab()).toBe("active");
  });
});

// The connector grid: it opens on All, where the card with the broken probe
// already shows beside the connected cards. The first `lost` clicks on the
// Disconnected filter have no effect.
function connectorGrid({ lost = 0 } = {}) {
  const sim = browser();
  let filtered = false;
  let clicks = 0;
  const toggle = {
    async click() {
      clicks += 1;
      if (clicks > lost) filtered = true;
    },
  };
  const badge = { attribute: () => "Not connected" };
  const errorCard = { attribute: () => null, locator: () => badge };
  const connected = { count: () => (filtered ? 0 : 2) };
  const root = {
    getByRole: () => toggle,
    locator: (selector) => (selector === "[card][data-connected]" ? connected : errorCard),
  };
  return { ...sim, clicks: () => clicks, filtered: () => filtered, step: () => sim.run("errorState", {}, root) };
}

describe("the error state of the connector grid", () => {
  it("clicks the filter again when its first click has no effect", async () => {
    const h = connectorGrid({ lost: 1 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks()).toBe(2);
    expect(h.filtered()).toBe(true);
  });
});
