import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// cinatra#9014: design steps clicked once and then waited for what only that
// click can bring. A dismiss click that has no effect is made again; a click
// that would submit, decide or navigate twice waits until its control is ready
// and is made once. This suite executes the exact committed steps and helpers
// against deterministic doubles: no page, application, server or database.
const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const contractPath = path.join(rootPath, "tests/e2e/design/conformance/contract.ts");
const contract = ts.createSourceFile(contractPath, readFileSync(contractPath, "utf8"), ts.ScriptTarget.Latest, true);

function property(objectLiteral, name) {
  const found = objectLiteral.properties.find((node) => ts.isPropertyAssignment(node) && node.name.text === name);
  if (!found) throw new Error(`The actual driver property ${name} is missing`);
  return found.initializer;
}

function step(driverName, action) {
  const driver = contract.statements.flatMap((node) => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : [])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === driverName);
  if (!driver?.initializer) throw new Error(`The actual driver ${driverName} is missing`);
  return ["actions", action, "run"].reduce(property, driver.initializer).getText(contract);
}

const wanted = [
  "clickUntil",
  "waitForControlHydration",
  "expectCardRestored",
  "assertInstallMoreNavigates",
  "namesMarketplaceConnectorTab",
  "floorControl",
  "ratifiedFloorActions",
  "accessTrigger",
];
const functions = contract.statements
  .filter((node) => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text))
  .map((node) => node.getText(contract));

const compiled = ts.transpileModule([
  ...functions,
  `const closePanel = ${step("INSTALL_PANEL_DRIVER", "close-panel")};`,
  `const cancelInstall = ${step("INSTALL_PANEL_DRIVER", "cancel-install")};`,
  `const submitInstall = ${step("INSTALL_PANEL_DRIVER", "submit-install")};`,
  `const selectScope = ${step("CONNECTOR_SHARING_DRIVER", "select-scope")};`,
].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const FACE = '[data-testid="extension-install-panel"]';
const instantiate = new Function(
  "expect", "openInstallPanel", "INSTALL_PANEL_FACE", "HYDRATION_TIMEOUT_MS",
  "typeNamePairPattern", "CONNECTOR_SHARING_INITIAL_SCOPE_LABEL", "CONNECTOR_SHARING_SELECTED_SCOPE_LABEL",
  `${compiled}
  return {
    closePanel, cancelInstall, submitInstall, selectScope,
    installMore: (page, cta) => assertInstallMoreNavigates(page, cta),
    floor: (action, root) => ratifiedFloorActions()[action].run({}, root),
  };`,
);

// A simulated clock, and controls that become ready at `hydratedAt`: a click
// before that, or one of the first `lost` clicks after it, has no effect.
function browser({ hydratedAt = 0, lost = 0 } = {}) {
  let elapsed = 0;
  const clicks = { early: 0, ready: 0 };
  const ready = () => elapsed >= hydratedAt;
  const control = (press = () => {}, extra = {}) => ({
    async evaluate(read) {
      return read(ready() ? { __reactFiber$x: {} } : {});
    },
    async click() {
      if (!ready()) {
        clicks.early += 1;
        return;
      }
      clicks.ready += 1;
      if (clicks.ready > lost) press();
    },
    ...extra,
  });
  function check(met, reason) {
    if (met) return;
    elapsed += 5_000;
    throw new Error(reason);
  }
  const browserExpect = (actual) => {
    if (typeof actual !== "function") {
      return {
        async toBeVisible() { check(actual.shown?.() !== false, "not visible"); },
        async toBeHidden() { check(actual.shown?.() !== true, "shown before the step"); },
        async toBeDisabled() {},
        async toHaveRole() {},
        async toHaveText(value) { check(actual.text() === value, `the text is not ${value}`); },
        async toHaveAttribute(name, value) { check((actual.attribute?.(name) ?? value) === value, `${name} is not ${value}`); },
        async toHaveCount(count) { check((actual.count?.() ?? count) === count, `the count is not ${count}`); },
        toBe(value) { if (actual !== value) throw new Error(`${actual} is not ${value}`); },
      };
    }
    return {
      async toPass({ timeout }) {
        const deadline = elapsed + timeout;
        let failure;
        do {
          try {
            await actual();
            return;
          } catch (error) {
            failure = error;
          }
          elapsed += 100;
        } while (elapsed < deadline);
        throw failure;
      },
    };
  };
  browserExpect.poll = (read, { timeout }) => ({
    async toBe(value) {
      const deadline = elapsed + timeout;
      while ((await read()) !== value) {
        if (elapsed >= deadline) throw new Error("the control did not hydrate before interaction");
        elapsed += 100;
      }
    },
  });
  const run = (name, face, ...args) => instantiate(
    browserExpect, async () => face, FACE, 90_000, (label) => label, "initial", "selected",
  )[name](...args);
  return { clicks, control, run, now: () => elapsed };
}

// The install panel of one card: the panel is either open or gone, and the card
// shows its install button again once it is gone.
function installPanel(options = {}) {
  const sim = browser(options);
  let open = true;
  let installed = false;
  const controls = {
    '[data-testid="extension-install-panel-close"]': sim.control(() => { open = false; }),
    '[data-testid="extension-install-panel-cancel"]': sim.control(() => { open = false; }),
    '[data-testid="extension-install-panel-submit"]': sim.control(() => { open = false; installed = true; }),
  };
  const face = { locator: (selector) => controls[selector], count: () => (open ? 1 : 0) };
  const cta = { attribute: () => (installed ? "installed" : "install"), getByRole: () => ({}) };
  const root = { locator: (selector) => (selector === FACE ? face : cta) };
  return {
    ...sim,
    open: () => open,
    installed: () => installed,
    step: (name) => sim.run(name, face, {}, root),
  };
}

// The review floor: a press lands the outcome it names; a settled gate offers
// no control.
function reviewFloor(options) {
  const sim = browser(options);
  let outcome = options.startsAt ?? null;
  const landed = { "comment-review": "annotated", "regenerate-review": "changes-requested", "continue-review": "decided" };
  const root = {
    locator(selector) {
      if (selector === "[data-review-outcome]") return { shown: () => outcome !== null };
      const read = /data-review-outcome="([a-z-]+)"/.exec(selector);
      if (read) {
        return { shown: () => outcome === read[1], count: () => (outcome === read[1] ? 1 : 0), attribute: () => "requested" };
      }
      return {
        locator: (control) => {
          const action = /data-action="([a-z-]+) ->/.exec(control)[1];
          return sim.control(() => { outcome = landed[action]; }, {
            count: () => (outcome === "changes-requested" || outcome === "decided" ? 0 : 1),
          });
        },
      };
    },
  };
  return { ...sim, outcome: () => outcome, step: (action) => sim.run("floor", null, action, root) };
}

// The sharing picker: its option is ready a while after the list opens, and a
// pick toggles the scope. The first `lost` picks have no effect.
function sharingPicker({ lost = 0 } = {}) {
  const sim = browser();
  const picks = { early: 0, ready: 0 };
  let openedAt = null;
  let scope = "initial";
  const ready = () => openedAt !== null && sim.now() >= openedAt + 2_000;
  const trigger = sim.control(() => { openedAt = sim.now(); }, { text: () => scope });
  const option = {
    shown: () => openedAt !== null,
    async evaluate(read) {
      return read(ready() ? { __reactFiber$x: {} } : {});
    },
    async click() {
      if (!ready()) {
        picks.early += 1;
        return;
      }
      picks.ready += 1;
      if (picks.ready > lost) scope = scope === "selected" ? "initial" : "selected";
    },
  };
  const page = { getByRole: () => ({ first: () => option }), keyboard: { async press() {} } };
  const root = { locator: () => ({ first: () => trigger }) };
  return { picks, scope: () => scope, step: () => sim.run("selectScope", null, page, root) };
}

describe("the dismiss steps of the install panel", () => {
  it.each(["closePanel", "cancelInstall"])("%s clicks again when the first click has no effect", async (name) => {
    const h = installPanel({ lost: 1 });
    await expect(h.step(name)).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(2);
    expect(h.open()).toBe(false);
  });
});

describe("the steps that click once", () => {
  it("submits the install once, after the control is ready", async () => {
    const h = installPanel({ hydratedAt: 2_000 });
    await expect(h.step("submitInstall")).resolves.toBeUndefined();
    expect(h.clicks).toEqual({ early: 0, ready: 1 });
    expect(h.installed()).toBe(true);
  });

  it.each([
    ["comment-review", "annotated"],
    ["regenerate-review", "changes-requested"],
    ["continue-review", "decided"],
  ])("presses %s once, after the control is ready", async (action, outcome) => {
    const h = reviewFloor({ hydratedAt: 2_000 });
    await expect(h.step(action)).resolves.toBeUndefined();
    expect(h.clicks).toEqual({ early: 0, ready: 1 });
    expect(h.outcome()).toBe(outcome);
  });

  it("picks the sharing scope once, after the option is ready", async () => {
    const h = sharingPicker();
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.picks).toEqual({ early: 0, ready: 1 });
    expect(h.scope()).toBe("selected");
  });

  // The other half of "once": a press that has no effect is not repeated.
  it("does not submit the install a second time", async () => {
    const h = installPanel({ hydratedAt: 2_000, lost: 1 });
    await expect(h.step("submitInstall")).rejects.toThrow();
    expect(h.clicks).toEqual({ early: 0, ready: 1 });
  });

  it.each(["comment-review", "regenerate-review", "continue-review"])("does not press %s a second time", async (action) => {
    const h = reviewFloor({ hydratedAt: 2_000, lost: 1 });
    await expect(h.step(action)).rejects.toThrow();
    expect(h.clicks).toEqual({ early: 0, ready: 1 });
  });

  it("does not pick the sharing scope a second time", async () => {
    const h = sharingPicker({ lost: 1 });
    await expect(h.step()).rejects.toThrow();
    expect(h.picks).toEqual({ early: 0, ready: 1 });
  });

  const HARNESS = "http://localhost/design-fixtures/conformance";
  const TARGET = "http://localhost/configuration/marketplace?tab=connector";
  const at = (address) => ({ url: () => address, async waitForURL() {} });

  it("follows the install link once, after it is ready", async () => {
    const sim = browser({ hydratedAt: 2_000 });
    await sim.run("installMore", null, at(HARNESS), sim.control());
    expect(sim.clicks).toEqual({ early: 0, ready: 1 });
  });

  // An outcome that is already there would otherwise be taken for the outcome
  // of the click.
  it("does not follow the install link from the page it leads to", async () => {
    const sim = browser();
    await expect(sim.run("installMore", null, at(TARGET), sim.control())).rejects.toThrow("true is not false");
    expect(sim.clicks).toEqual({ early: 0, ready: 0 });
  });

  it.each([
    ["comment-review", "annotated"],
    ["regenerate-review", "changes-requested"],
    ["continue-review", "decided"],
  ])("does not press %s on a floor that already shows %s", async (action, outcome) => {
    const h = reviewFloor({ startsAt: outcome });
    await expect(h.step(action)).rejects.toThrow("shown before the step");
    expect(h.clicks).toEqual({ early: 0, ready: 0 });
  });
});
