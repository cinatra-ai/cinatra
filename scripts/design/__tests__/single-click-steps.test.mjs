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
  "pickUntil",
  "openDetailModal",
  "waitForControlHydration",
  "expectCardRestored",
  "assertInstallMoreNavigates",
  "namesMarketplaceConnectorTab",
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
    pickUntil: typeof pickUntil === "function" ? pickUntil : undefined,
    openDetailModal,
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
        toBe(value) { if (actual !== value) throw new Error(`${actual} is not ${value}`); },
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
  let installed = options.startsInstalled ?? false;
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
  const installedCard = { count: () => (installed ? 1 : 0) };
  const root = {
    locator(selector) {
      if (selector === FACE) return face;
      return selector.includes('[data-cta-state="installed"]') ? installedCard : cta;
    },
  };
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

  const HARNESS = "http://localhost/design-fixtures/conformance";
  const TARGET = "http://localhost/configuration/marketplace?tab=connector";
  const at = (address) => ({ url: () => address, async waitForURL() {} });

  it("follows the install link once, after it is ready", async () => {
    const sim = browser({ hydratedAt: 2_000 });
    await sim.run("installMore", null, at(HARNESS), sim.control());
    expect(sim.clicks).toEqual({ early: 0, ready: 1 });
  });

  // Each one-click step reads its starting state first: an outcome that is
  // already there would otherwise be taken for the outcome of the click.
  it("does not follow the install link from the page it leads to", async () => {
    const sim = browser();
    await expect(sim.run("installMore", null, at(TARGET), sim.control())).rejects.toThrow("true is not false");
    expect(sim.clicks).toEqual({ early: 0, ready: 0 });
  });

  it("does not submit on a card that is already installed", async () => {
    const h = installPanel({ startsInstalled: true });
    await expect(h.step("submitInstall")).rejects.toThrow("the count is not 0");
    expect(h.clicks).toEqual({ early: 0, ready: 0 });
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

// A target that nobody clicked for: hidden at the start-state reading, shown at
// the next one.
function selfOpening(extra = {}) {
  let visible = false;
  const target = {
    shown() {
      const now = visible;
      visible = true;
      return now;
    },
    async isVisible() {
      return visible;
    },
    ...extra,
  };
  return target;
}

describe("the helpers that read a state before they click", () => {
  it("openUntil clicks although the target shows itself after the start reading", async () => {
    const sim = browser();
    let presses = 0;
    const trigger = sim.control(() => { presses += 1; });
    await sim.run("openUntil", null, trigger, selfOpening());
    expect(presses).toBe(1);
  });

  it("openUntil never passes when its click does not go through", async () => {
    const sim = browser();
    const trigger = sim.control(() => { throw new Error("the trigger is covered"); });
    await expect(sim.run("openUntil", null, trigger, selfOpening())).rejects.toThrow("the trigger is covered");
  });

  // pickUntil may skip the opening, never the pick: the pick is its act.
  // red-first-pin: pickUntil still picks from a list that is already open
  it("pickUntil still picks from a list that is already open", async () => {
    const sim = browser();
    let opens = 0;
    let picks = 0;
    const option = { ...sim.control(() => { picks += 1; }), async isVisible() { return true; } };
    await sim.run("pickUntil", null, sim.control(() => { opens += 1; }), option, async () => {});
    expect({ opens, picks }).toEqual({ opens: 0, picks: 1 });
  });

  // red-first-pin: pickUntil never passes when its pick does not go through
  it("pickUntil never passes when its pick does not go through", async () => {
    const sim = browser();
    const option = {
      ...sim.control(() => { throw new Error("the option is covered"); }),
      async isVisible() { return true; },
    };
    await expect(sim.run("pickUntil", null, sim.control(), option, async () => {})).rejects.toThrow("the option is covered");
  });

  it("openDetailModal fails on a modal that starts open", async () => {
    const sim = browser();
    const page = { getByRole: () => ({ shown: () => true, async isVisible() { return true; } }) };
    const root = { getByRole: () => sim.control() };
    await expect(sim.run("openDetailModal", null, page, root)).rejects.toThrow("shown before the step");
    expect(sim.clicks).toEqual({ early: 0, ready: 0 });
  });
});

// awaitingMount reads whether a surface is mounted and then runs the step or
// skips the test. A skip is reported as a skip, so no step passes unrun.
function guardedStep(mounted) {
  const source = contract.statements
    .find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "awaitingMount")
    .getText(contract);
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const skip = (condition) => {
    if (condition) throw new Error("test skipped");
  };
  const awaitingMount = new Function(
    "test", "awaitedSurfaces", "pageKey", "DRAWN_SURFACES", "THEME_PACK_COOKIE", "surfaceSkipReason",
    `${code}\nreturn awaitingMount;`,
  )({ skip }, { async lookFor() { return mounted; } }, () => "page", new Set(), "pack", () => "reason");
  let runs = 0;
  const driver = awaitingMount("surface", {
    path: "/surface",
    present: async () => {},
    fields: {},
    actions: { act: { outcome: "done", run: async () => { runs += 1; } } },
    states: {},
  }, "reason");
  const page = { context: () => ({ async cookies() { return []; } }) };
  return { runs: () => runs, step: () => driver.actions.act[0].run(page, {}) };
}

describe("the guard for a surface that is not mounted yet", () => {
  // red-first-pin: an unmounted surface is reported as skipped, never passed
  it("an unmounted surface is reported as skipped, never passed", async () => {
    const h = guardedStep(false);
    await expect(h.step()).rejects.toThrow("test skipped");
    expect(h.runs()).toBe(0);
  });

  // red-first-pin: a mounted surface runs its step
  it("a mounted surface runs its step", async () => {
    const h = guardedStep(true);
    await h.step();
    expect(h.runs()).toBe(1);
  });
});
