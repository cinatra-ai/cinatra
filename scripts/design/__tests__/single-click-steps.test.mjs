import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// cinatra#9014: the steps of the design contract that clicked a control once.
// A step whose control can safely be clicked again retries until the view
// answers; a submit, a toggle or a link waits until the control is ready and
// clicks once. This suite executes the exact committed steps and helpers
// against doubles of the controls: no page, application, server or database.
const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const contractPath = path.join(rootPath, "tests/e2e/design/conformance/contract.ts");
const contract = ts.createSourceFile(contractPath, readFileSync(contractPath, "utf8"), ts.ScriptTarget.Latest, true);

function property(objectLiteral, name) {
  const found = objectLiteral.properties.find((node) => ts.isPropertyAssignment(node) && node.name.text === name);
  if (!found) throw new Error(`The actual driver property ${name} is missing`);
  return found.initializer;
}

function step(action) {
  const driver = contract.statements.flatMap((node) => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : [])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === "INSTALL_PANEL_DRIVER");
  if (!driver?.initializer) throw new Error("The actual install panel driver is missing");
  return ["actions", action, "run"].reduce(property, driver.initializer).getText(contract);
}

const wanted = [
  "clickUntil",
  "openUntil",
  "waitForControlHydration",
  "expectCardRestored",
  "assertInstallMoreNavigates",
  "floorControl",
  "ratifiedFloorActions",
];
const functions = contract.statements
  .filter((node) => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text))
  .map((node) => node.getText(contract));

const compiled = ts.transpileModule([
  ...functions,
  `const closePanel = ${step("close-panel")};`,
  `const openPicker = ${step("open-picker")};`,
  `const cancelInstall = ${step("cancel-install")};`,
  `const submitInstall = ${step("submit-install")};`,
].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const FACE = '[data-testid="extension-install-panel"]';
const instantiate = new Function(
  "expect", "openInstallPanel", "INSTALL_PANEL_FACE", "HYDRATION_TIMEOUT_MS",
  "CONFORMANCE_INSTALL_PANEL_DEFAULT_LABEL", "typeNamePairPattern", "namesMarketplaceConnectorTab",
  `${compiled}
  return {
    closePanel, openPicker, cancelInstall, submitInstall,
    openUntil: typeof openUntil === "function" ? openUntil : undefined,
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
        async toContainText() {},
        async toHaveRole() {},
        async toHaveAttribute(name, value) { check((actual.attribute?.(name) ?? value) === value, `${name} is not ${value}`); },
        async toHaveCount(count) { check((actual.count?.() ?? count) === count, `the count is not ${count}`); },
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
    browserExpect, async () => face, FACE, 90_000, "Workspace: All", () => /Workspace/, () => true,
  )[name](...args);
  return { clicks, control, run, now: () => elapsed };
}

// The install panel of one card: the panel is either open or gone, and the card
// shows its install button again once it is gone.
function installPanel(options = {}) {
  const sim = browser(options);
  let open = true;
  let listed = options.startsOpen ?? false;
  let installed = false;
  let listedAt = 0;
  const trigger = sim.control(() => { listed = !listed; listedAt = sim.now(); }, {
    attribute: (name) => (name === "aria-expanded" ? String(listed) : undefined),
  });
  const shown = () => listed && sim.now() >= listedAt + (options.lag ?? 0);
  const rows = { shown, async isVisible() { return shown(); }, filter: () => rows };
  const controls = {
    '[data-testid="extension-install-panel-close"]': sim.control(() => { open = false; }),
    '[data-testid="extension-install-panel-cancel"]': sim.control(() => { open = false; }),
    '[data-testid="extension-install-panel-submit"]': sim.control(() => { open = false; installed = true; }),
    '[data-testid="extension-install-panel-picker"]': { getByRole: () => trigger },
  };
  const face = { locator: (selector) => controls[selector], count: () => (open ? 1 : 0) };
  const cta = { attribute: () => (installed ? "installed" : "install"), getByRole: () => ({}) };
  const root = { locator: (selector) => (selector === FACE ? face : cta) };
  const page = { getByRole: () => rows };
  return {
    ...sim,
    open: () => open,
    listed: () => listed,
    installed: () => installed,
    step: (name) => sim.run(name, face, page, root),
  };
}

// The review floor: a press lands the outcome it names; a settled gate offers
// no control.
function reviewFloor(options) {
  const sim = browser(options);
  let outcome = null;
  const landed = { "comment-review": "annotated", "regenerate-review": "changes-requested", "continue-review": "decided" };
  const root = {
    locator(selector) {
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

describe("the dismiss steps of the install panel", () => {
  it.each(["closePanel", "cancelInstall"])("%s clicks again when the first click has no effect", async (name) => {
    const h = installPanel({ lost: 1 });
    await expect(h.step(name)).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(2);
    expect(h.open()).toBe(false);
  });

  it("opens the picker again when the first click has no effect", async () => {
    const h = installPanel({ lost: 1 });
    await expect(h.step("openPicker")).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(2);
    expect(h.listed()).toBe(true);
  });

  // An open picker would satisfy the row checks without the step opening it.
  it.each([["its rows shown", 0], ["its rows still late", 4_000]])(
    "fails on a picker that starts open, %s",
    async (_name, lag) => {
      const h = installPanel({ startsOpen: true, lag });
      await expect(h.step("openPicker")).rejects.toThrow();
      expect(h.clicks).toEqual({ early: 0, ready: 0 });
    },
  );

  it("does not open what is already shown", async () => {
    const sim = browser();
    const shown = { shown: () => true, async isVisible() { return true; } };
    await expect(sim.run("openUntil", null, sim.control(), shown)).rejects.toThrow("shown before the step");
    expect(sim.clicks).toEqual({ early: 0, ready: 0 });
  });

  it("does not click a picker shut when its rows are late", async () => {
    const h = installPanel({ lag: 4_000 });
    await expect(h.step("openPicker")).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(1);
    expect(h.listed()).toBe(true);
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

  it("follows the install link once, after it is ready", async () => {
    const sim = browser({ hydratedAt: 2_000 });
    const page = { async waitForURL() {} };
    await sim.run("installMore", null, page, sim.control());
    expect(sim.clicks).toEqual({ early: 0, ready: 1 });
  });
});
