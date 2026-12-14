// The hand-written CheckBox and TextField types (a2ui-messages.ts) against the
// installed spec 0.9 basic catalog (cinatra#5649), as the ChoicePicker type is
// compared in a2ui-choice-translator.test.ts: each type's own key list is the
// schema's (less `accessibility`, left out on purpose), its required keys are
// not optional, and its variant list is the schema's.
//
// red-first-expect: the type mirrors the installed schema
// red-first-expect: the package entry exports the input types
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder } from "./upstream-spec-support";
// Through the package entry (its `main`), not the private source: the typecheck
// fails here when one of these names is not exported from it.
import type { A2UiCheckCall, A2UiCheckRule, A2UiDynamicBoolean, CheckBoxComponent, TextFieldComponent } from "../index";

type SchemaPart = { $ref?: string; properties?: Record<string, { enum?: string[] }>; required?: string[] };

function componentSchema(folder: string, name: string) {
  const dir = path.join(folder, "src", "v0_9", "schemas");
  const read = (f: string) => JSON.parse(readFileSync(path.join(dir, f), "utf8"));
  const catalog = read("catalogs/basic/catalog.json");
  const common = read("common_types.json").$defs;
  const props: Record<string, { enum?: string[] }> = {};
  const required: string[] = [];
  for (const part of catalog.components[name].allOf as SchemaPart[]) {
    const def: SchemaPart = part.$ref ? (part.$ref.startsWith("#/$defs/") ? catalog.$defs[part.$ref.slice(8)] : common[part.$ref.split("#/$defs/")[1]!]) : part;
    Object.assign(props, def.properties ?? {});
    required.push(...(def.required ?? []));
  }
  return { props, required };
}

/** The body of a closed type alias of a2ui-messages.ts, or null. */
function typeBody(typeName: string): string | null {
  const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
  const start = source.indexOf(`export type ${typeName} = {`);
  if (start === -1) return null;
  const block = source.slice(start);
  return block.slice(block.indexOf("{") + 1, block.indexOf("\n};"));
}

const NOT_MODELLED = ["accessibility"];

describe("the input types against the installed spec 0.9 schema", () => {
  const folder = installedUpstreamFolder(import.meta.url);
  const need = (ctx: { skip: (note: string) => void }) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    return folder!;
  };

  for (const [component, typeName] of [
    ["CheckBox", "CheckBoxComponent"],
    ["TextField", "TextFieldComponent"],
  ] as const) {
    it(`${typeName}: the closed type alias's own key list, its required keys and its variants are the schema's`, (ctx) => {
      const { props, required } = componentSchema(need(ctx), component);
      const body = typeBody(typeName);
      expect(body, "the type mirrors the installed schema").not.toBeNull();
      expect(body!).not.toMatch(/\[\s*\w+\s*:\s*string\s*\]/);
      const keys = [...body!.matchAll(/^ {2}(\w+)(\??):/gm)].map((m) => ({ key: m[1]!, optional: m[2] === "?" }));
      expect(keys.map((k) => k.key).sort(), "the type mirrors the installed schema").toEqual(Object.keys(props).filter((k) => !NOT_MODELLED.includes(k)).sort());
      for (const k of NOT_MODELLED) expect(Object.keys(props)).toContain(k);
      for (const k of keys) expect(k.optional, `${typeName}.${k.key}`).toBe(!required.includes(k.key));
      expect(body).toContain(`component: "${component}";`);
      if (props.variant?.enum) expect(body).toContain(`variant?: ${props.variant.enum.map((v) => JSON.stringify(v)).join(" | ")};`);
    });
  }
});

describe("the input types through the package entry", () => {
  it("the package entry exports the input types and their check and dynamic types", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { main: string };
    const entry = readFileSync(fileURLToPath(new URL(`../../${pkg.main}`, import.meta.url)), "utf8");
    const fromMessages = [...entry.matchAll(/export type \{([^}]*)\} from "\.\/a2ui-messages";/g)].flatMap((m) => m[1]!.split(",").map((s) => s.trim()).filter(Boolean));
    for (const name of ["CheckBoxComponent", "TextFieldComponent", "A2UiCheckRule", "A2UiCheckCall", "A2UiDynamicBoolean"]) {
      expect(fromMessages, "the package entry exports the input types").toContain(name);
    }
    const check: A2UiCheckCall = { call: "required", args: { value: { path: "/b" } } };
    const rule: A2UiCheckRule = { condition: check, message: "Tick this." };
    const agree: A2UiDynamicBoolean = { path: "/b" };
    const box: CheckBoxComponent = { id: "b", component: "CheckBox", label: "B", value: agree, checks: [rule] };
    const field: TextFieldComponent = { id: "a", component: "TextField", label: "A", value: { path: "/a" }, variant: "number" };
    expect([box.component, field.component]).toEqual(["CheckBox", "TextField"]);
  });
});
