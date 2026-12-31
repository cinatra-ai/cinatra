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

// The schedule card assigns its cancel step inside the driver of its surface.
function scheduleStep(action) {
  let found;
  const visit = (node) => {
    if (
      ts.isBinaryExpression(node) && ts.isElementAccessExpression(node.left)
      && node.left.argumentExpression.text === action && ts.isObjectLiteralExpression(node.right)
    ) found = property(node.right, "run");
    ts.forEachChild(node, visit);
  };
  visit(contract);
  if (!found) throw new Error(`The actual schedule step ${action} is missing`);
  return found.getText(contract);
}

const wanted = [
  "clickUntil",
  "pressScheduleUntil",
  "scheduleCard",
  "scheduleFloor",
  "decisionRoads",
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
  `const openPicker = ${step("INSTALL_PANEL_DRIVER", "open-picker")};`,
  `const cancelSchedule = ${scheduleStep("cancel-schedule")};`,
].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const FACE = '[data-testid="extension-install-panel"]';
const instantiate = new Function(
  "expect", "openInstallPanel", "INSTALL_PANEL_FACE", "HYDRATION_TIMEOUT_MS",
  "typeNamePairPattern", "CONNECTOR_SHARING_INITIAL_SCOPE_LABEL", "CONNECTOR_SHARING_SELECTED_SCOPE_LABEL",
  "CONFORMANCE_INSTALL_PANEL_DEFAULT_LABEL",
  `${compiled}
  return {
    closePanel, cancelInstall, submitInstall, selectScope, openPicker, cancelSchedule,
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
        async toBeEnabled() {},
        async toContainText() {},
        async toHaveClass() {},
        async toHaveRole() {},
        async toHaveText(value) { check(actual.text() === value, `the text is not ${value}`); },
        async toHaveAttribute(name, value) { check((actual.attribute?.(name) ?? value) === value, `${name} is not ${value}`); },
        async toHaveCount(count) { check((actual.count?.() ?? count) === count, `the count is not ${count}`); },
        toBe(value) { if (actual !== value) throw new Error(`${actual} is not ${value}`); },
        toEqual(value) { expect(actual).toEqual(value); },
        toMatchObject(value) { expect(actual).toMatchObject(value); },
        toBeLessThanOrEqual(value) { expect(actual).toBeLessThanOrEqual(value); },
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
    browserExpect, async () => face, FACE, 90_000, (label) => label, "initial", "selected", "default",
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

// The install panel's scope picker: a press on its trigger opens the list, and
// a press on the open trigger closes it. The rows show `rowsAfter` after the
// list opened. The page always has another option, listed before the picker's,
// as the harness page does.
function installPicker({ lost = 0, rowsAfter = 0, startsOpen = false, opensAfterFirstReading = false } = {}) {
  const sim = browser({ lost });
  let openedAt = startsOpen ? 0 : null;
  let readings = 0;
  const open = () => openedAt !== null;
  const expanded = () => {
    const value = String(open());
    readings += 1;
    if (opensAfterFirstReading && readings === 1) openedAt = sim.now();
    return value;
  };
  const trigger = sim.control(() => { openedAt = open() ? null : sim.now(); }, {
    attribute: (name) => (name === "aria-expanded" ? expanded() : undefined),
    async getAttribute(name) { return name === "aria-expanded" ? expanded() : null; },
  });
  const row = { shown: () => open() && sim.now() >= openedAt + rowsAfter };
  const elsewhere = { shown: () => true };
  const page = { getByRole: () => ({ first: () => elsewhere, filter: () => row }) };
  const face = { locator: () => ({ getByRole: () => trigger }) };
  return { ...sim, open, step: () => sim.run("openPicker", face, page, {}) };
}

// The floor of a recurring schedule: its cancel button opens the confirm
// dialog, "Keep schedule" closes it. `unanswered` names the presses of the
// cancel button, counted from one, that have no effect.
function scheduleCancel({ unanswered = () => false } = {}) {
  const sim = browser();
  let open = false;
  let cancelled = false;
  const presses = { cancel: 0, keep: 0, confirm: 0 };
  const cancel = sim.control(() => {
    presses.cancel += 1;
    if (!unanswered(presses.cancel)) open = true;
  });
  const keep = sim.control(() => { presses.keep += 1; open = false; });
  const confirm = sim.control(() => { presses.confirm += 1; open = false; cancelled = true; });
  const dialog = {
    shown: () => open,
    count: () => (open ? 1 : 0),
    attribute: (name) => ({ "data-slot": "alert-dialog-content", "aria-modal": "true" })[name],
    async evaluate() {
      return {
        radius: "8px", padding: "24px", gap: "16px", border: "1px", titleSize: "18px", titleWeight: "600",
        descriptionSize: "14px", width: 420, title: "Stop this recurring schedule?",
        description: "No further runs will start from it. The runs it has already started are not affected, and this run is not changed. The schedule stays here, and you will not be able to change it afterwards.",
        buttons: ["Keep schedule", "Cancel schedule"],
      };
    },
    getByRole: (_role, { name }) => (name === "Keep schedule" ? keep : confirm),
  };
  const roads = {
    count: () => (cancelled ? 1 : 0),
    attribute: (name) => (name === "data-harness-road" ? "cancel" : "none"),
  };
  const floor = { locator: () => cancel, count: () => (cancelled ? 0 : 1) };
  const nodes = {
    '[data-conformance-id="schedule-proposal-floor"]': floor,
    '[data-conformance-id="schedule-cancel-confirm"]': { count: () => 0 },
    '[data-conformance-id="schedule-option-rows"]': {},
    '[data-readonly-field="recurring-hour"]': { text: () => "Hour: 09" },
    '[data-readonly-field="recurring-minute"]': { text: () => "00 Minute" },
    'button, input, [role="combobox"]': { count: () => 0, async all() { return []; } },
  };
  const card = { locator: (selector) => nodes[selector], getByText: () => ({}) };
  const root = {
    locator: (selector) => (selector === '[data-conformance-id="schedule-proposal-card"]' ? card : roads),
  };
  const page = {
    getByRole: () => dialog,
    locator: () => ({ async evaluate() { return { top: "64px", background: [0, 0, 0, 128] }; } }),
    async evaluate() { return "retro"; },
  };
  return { presses, cancelled: () => cancelled, step: () => sim.run("cancelSchedule", null, page, root) };
}

describe("the second opening of the schedule cancel dialog", () => {
  // The first press of the step opens the dialog; the second is the reopening.
  it("presses again when the first reopening press has no effect", async () => {
    const h = scheduleCancel({ unanswered: (press) => press === 2 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.presses).toEqual({ cancel: 3, keep: 1, confirm: 1 });
    expect(h.cancelled()).toBe(true);
  });

  it("fails without a confirm when no press opens the dialog again", async () => {
    const h = scheduleCancel({ unanswered: (press) => press > 1 });
    await expect(h.step()).rejects.toThrow("not visible");
    expect(h.presses.cancel).toBeGreaterThan(2);
    expect(h.presses.confirm).toBe(0);
  });
});

describe("the picker step of the install panel", () => {
  it("opens the picker again when the first press has no effect", async () => {
    const h = installPicker({ lost: 1 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(2);
    expect(h.open()).toBe(true);
  });

  // A second press would close the list the first one opened.
  it("does not press the open picker again while its rows are late", async () => {
    const h = installPicker({ rowsAfter: 12_000 });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(1);
    expect(h.open()).toBe(true);
  });

  it("fails when no press opens the picker", async () => {
    const h = installPicker({ lost: Infinity });
    await expect(h.step()).rejects.toThrow("not visible");
    expect(h.clicks.ready).toBeGreaterThan(1);
    expect(h.open()).toBe(false);
  });

  it("does not press a picker that is open before the step", async () => {
    const h = installPicker({ startsOpen: true });
    await expect(h.step()).rejects.toThrow("aria-expanded is not false");
    expect(h.clicks.ready).toBe(0);
    expect(h.open()).toBe(true);
  });

  // An open list that no press brought would otherwise pass the step.
  it("presses although the picker opens by itself after the first reading", async () => {
    const h = installPicker({ opensAfterFirstReading: true });
    await expect(h.step()).resolves.toBeUndefined();
    expect(h.clicks.ready).toBe(2);
    expect(h.open()).toBe(true);
  });
});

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
