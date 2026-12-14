/**
 * The store of the operator theme (cinatra#4730): one connector-config record,
 * validated on read, never throwing.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/operator-theme-store.test.ts
 *
 * `@/lib/database` resolves to the root vitest stub (tests/__stubs__/database.ts),
 * whose connector-config pair is a module-local map, so a test can seed a row
 * the way a hand edit or an older shape would leave it.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import {
  OPERATOR_THEME_CONFIG_KEY,
  clearOperatorTheme,
  readOperatorTheme,
  writeOperatorTheme,
} from "../operator-theme-store";
import { emptyOperatorTheme, withCurrentTokenNames, type OperatorThemeSet } from "../operator-theme";

const valid: OperatorThemeSet = {
  pack: "retro",
  overrides: { shared: { "--radius": "14px" }, light: { "--primary": "#2559c9" }, dark: {} },
  branding: { name: "Nordlicht" },
};

describe("readOperatorTheme", () => {
  beforeEach(() => {
    clearOperatorTheme();
  });

  it("returns null when nothing is stored", () => {
    expect(readOperatorTheme()).toBeNull();
  });

  it("returns what writeOperatorTheme stored, under the instance_appearance key", () => {
    writeOperatorTheme(valid);
    expect(readOperatorTheme()).toEqual(valid);
    expect(readConnectorConfigFromDatabase(OPERATOR_THEME_CONFIG_KEY, null)).toEqual({ ...valid, tokenNames: 3 });
  });

  it("treats a stored row that fails the validator as absent, so a failing palette never renders", () => {
    writeConnectorConfigToDatabase(OPERATOR_THEME_CONFIG_KEY, {
      pack: "retro",
      overrides: { light: { "--muted-foreground": "#c0c0c0" } },
    });
    expect(readOperatorTheme()).toBeNull();
    writeConnectorConfigToDatabase(OPERATOR_THEME_CONFIG_KEY, "not an object");
    expect(readOperatorTheme()).toBeNull();
  });

  it("keeps a shadow stored in expert mode", () => {
    const expert: OperatorThemeSet = {
      ...emptyOperatorTheme(),
      overrides: { shared: { "--cinatra-shadow-soft": "0 1px 2px rgba(0, 0, 0, 0.2)" }, light: {}, dark: {} },
    };
    writeOperatorTheme(expert);
    expect(readOperatorTheme()).toEqual(expert);
  });

  it("clears the record", () => {
    writeOperatorTheme(valid);
    clearOperatorTheme();
    expect(readOperatorTheme()).toBeNull();
  });
});

describe("the token names of a stored record (cinatra#5902)", () => {
  beforeEach(() => {
    clearOperatorTheme();
  });

  it("reads a record with no version in the current names: its `--muted` was the muted ink", () => {
    writeConnectorConfigToDatabase(OPERATOR_THEME_CONFIG_KEY, {
      pack: "retro",
      overrides: { shared: {}, light: { "--muted": "#4a5468" }, dark: {} },
      branding: {},
    });
    expect(readOperatorTheme()?.overrides.light).toEqual({ "--muted-foreground": "#4a5468" });
  });

  it("keeps `--muted` as the muted ground in a record written in the current names", () => {
    const ground: OperatorThemeSet = {
      ...emptyOperatorTheme("retro"),
      overrides: { shared: {}, light: { "--muted": "#e4e4de" }, dark: {} },
    };
    writeOperatorTheme(ground);
    expect(readOperatorTheme()?.overrides.light).toEqual({ "--muted": "#e4e4de" });
  });

  it("an older `--muted-foreground` wins over the moved `--muted`, in the scope and from `shared`", () => {
    const sameScope = withCurrentTokenNames({
      overrides: { light: { "--muted": "#111111", "--muted-foreground": "#222222" } },
    });
    expect(sameScope).toEqual({ overrides: { light: { "--muted-foreground": "#222222" } } });
    const fromShared = withCurrentTokenNames({
      overrides: { shared: { "--muted-foreground": "#222222" }, dark: { "--muted": "#111111" } },
    });
    expect(fromShared).toEqual({ overrides: { shared: { "--muted-foreground": "#222222" }, dark: {} } });
    const sharedOnly = withCurrentTokenNames({ overrides: { shared: { "--muted": "#111111" } } });
    expect(sharedOnly).toEqual({ overrides: { shared: { "--muted-foreground": "#111111" } } });
  });

  it("moves the brand colour of an older record from `--accent` to `--primary`", () => {
    writeConnectorConfigToDatabase(OPERATOR_THEME_CONFIG_KEY, {
      pack: "retro",
      overrides: { shared: {}, light: { "--accent": "#2559c9", "--primary": "#2559c9" }, dark: { "--accent": "#73a2ff" } },
      branding: {},
    });
    const read = readOperatorTheme();
    expect(read?.overrides.light).toEqual({ "--primary": "#2559c9" });
    expect(read?.overrides.dark).toEqual({ "--primary": "#73a2ff" });
  });

  it("a record in the names of version 2 keeps its `--muted` and moves only its `--accent`", () => {
    const two = withCurrentTokenNames({
      tokenNames: 2,
      overrides: { light: { "--muted": "#e4e4de", "--accent": "#2559c9" } },
    });
    expect(two).toEqual({ tokenNames: 2, overrides: { light: { "--muted": "#e4e4de", "--primary": "#2559c9" } } });
  });

  it("returns a current record, and a value that is no record, as it is", () => {
    const current = { tokenNames: 3, overrides: { light: { "--muted": "#e4e4de", "--accent": "#e6ede7" } } };
    expect(withCurrentTokenNames(current)).toBe(current);
    expect(withCurrentTokenNames("not an object")).toBe("not an object");
    expect(withCurrentTokenNames(null)).toBeNull();
  });
});
