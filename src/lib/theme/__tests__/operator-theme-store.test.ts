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
} from "@/lib/theme/operator-theme-store";
import { emptyOperatorTheme, type OperatorThemeSet } from "@/lib/theme/operator-theme";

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
    expect(readConnectorConfigFromDatabase(OPERATOR_THEME_CONFIG_KEY, null)).toEqual(valid);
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
