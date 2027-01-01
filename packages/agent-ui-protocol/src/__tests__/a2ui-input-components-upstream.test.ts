// The hand-written CheckBox, TextField and DateTimeInput types (a2ui-messages.ts)
// against the installed basic catalog of the spec the copy states (cinatra#5649), as the
// ChoicePicker type is compared in a2ui-choice-translator.test.ts: each type's own key list is the
// schema's with the envelope's `id` (less the envelope's `@catalogId`, `@accessibility` and
// `@metadata`, left out on purpose), its required keys are
// not optional, and its variant list is the schema's. The bounds of the length
// and numeric checks are the schema's `anyOf`: a `min` or a `max` is required.
//
// red-first-expect: the type mirrors the installed schema
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder, specSchemaDir } from "./upstream-spec-support";
// Through the package entry (its `main`), not the private source: the typecheck
// fails here when one of these names is not exported from it.
import type { A2UiCheckBounds, A2UiCheckCall, A2UiCheckRule, A2UiDynamicBoolean, CheckBoxComponent, DateTimeInputComponent, TextFieldComponent } from "../index";

type SchemaPart = { $ref?: string; properties?: Record<string, { enum?: string[] }>; required?: string[] };

function componentSchema(folder: string, name: string) {
  const dir = specSchemaDir(folder);
  const read = (f: string) => JSON.parse(readFileSync(path.join(dir, f), "utf8"));
  const catalog = read("catalogs/basic/catalog.json");
  const common = read("common_types.json").$defs;
  const props: Record<string, { enum?: string[] }> = {};
  const required: string[] = [];
  // The envelope every component carries (ComponentCommon), then the catalog's own parts.
  for (const part of [{ $ref: "common_types.json#/$defs/ComponentCommon" }, ...(catalog.components[name].allOf as SchemaPart[])]) {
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

const NOT_MODELLED = ["@catalogId", "@accessibility", "@metadata"];

describe("the input types against the installed schema of the spec the copy states", () => {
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
    ["DateTimeInput", "DateTimeInputComponent"],
  ] as const) {
    it(`${typeName}: the closed type alias's own key list, its required keys and its variants are the schema's`, (ctx) => {
      const { props, required } = componentSchema(need(ctx), component);
      const body = typeBody(typeName);
      expect(body, "the type mirrors the installed schema").not.toBeNull();
      expect(body!).not.toMatch(/\[\s*\w+\s*:\s*string\s*\]/);
      const keys = [...body!.matchAll(/^ {2}(\w+|"@\w+")(\??):/gm)].map((m) => ({ key: m[1]!.replace(/"/g, ""), optional: m[2] === "?" }));
      expect(keys.map((k) => k.key).sort(), "the type mirrors the installed schema").toEqual(Object.keys(props).filter((k) => !NOT_MODELLED.includes(k)).sort());
      for (const k of NOT_MODELLED) expect(Object.keys(props)).toContain(k);
      for (const k of keys) expect(k.optional, `${typeName}.${k.key}`).toBe(!required.includes(k.key));
      expect(body).toContain(`component: "${component}";`);
      if (props.variant?.enum) expect(body).toContain(`variant?: ${props.variant.enum.map((v) => JSON.stringify(v)).join(" | ")};`);
    });
  }

  it("the bounds of the length and numeric checks are the schema's anyOf: a min or a max is required", (ctx) => {
    const dir = specSchemaDir(need(ctx));
    const functions = JSON.parse(readFileSync(path.join(dir, "catalogs/basic/catalog.json"), "utf8")).functions as Record<
      string,
      { properties: { args: { properties: Record<string, unknown>; required: string[]; anyOf?: { required: string[] }[] } } }
    >;
    const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
    for (const call of ["length", "numeric"]) {
      const args = functions[call]!.properties.args;
      expect(args.required, call).toEqual(["value"]);
      const bounds = Object.keys(args.properties).filter((k) => k !== "value");
      expect(bounds, call).toEqual(["min", "max"]);
      // One member per alternative of the anyOf: its required bound required, the other optional.
      const union = (args.anyOf ?? []).map((alt) => `{ ${bounds.map((b) => `${b}${alt.required.includes(b) ? "" : "?"}: number`).join("; ")} }`).join(" | ");
      expect(union, call).toBe("{ min: number; max?: number } | { min?: number; max: number }");
      expect(source, "the bounds type states the schema's anyOf").toContain(`export type A2UiCheckBounds = ${union};`);
      expect(source, "the bounds type states the schema's anyOf").toContain(`"@call": "${call}"; args: { value: `);
      expect(source.split("\n").find((l) => l.includes(`"@call": "${call}"`)), "the bounds type states the schema's anyOf").toContain("} & A2UiCheckBounds }");
    }
  });

  it("the length check's value takes a list beside a string, as the schema states", (ctx) => {
    const dir = specSchemaDir(need(ctx));
    const functions = JSON.parse(readFileSync(path.join(dir, "catalogs/basic/catalog.json"), "utf8")).functions as Record<
      string,
      { properties: { args: { properties: { value: { oneOf?: { type?: string; $ref?: string }[] } } } } }
    >;
    const taken = (functions.length!.properties.args.properties.value.oneOf ?? []).map((alt) => alt.type ?? alt.$ref!.split("#/$defs/")[1]);
    // The function-call form is left out of the type on purpose, as for every dynamic value.
    expect(taken, "the length check takes a string or a list").toEqual(["string", "array", "DataBinding", "FunctionCall"]);
    const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
    expect(source).toContain(`"@call": "length"; args: { value: A2UiDynamicString | unknown[] } & A2UiCheckBounds }`);
  });

  it("the bounds type's doc comment states each bound's schema type and minimum, which TypeScript cannot", (ctx) => {
    const dir = specSchemaDir(need(ctx));
    const functions = JSON.parse(readFileSync(path.join(dir, "catalogs/basic/catalog.json"), "utf8")).functions as Record<
      string,
      { properties: { args: { properties: Record<string, { type?: string; minimum?: number }> } } }
    >;
    const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
    const at = source.indexOf("export type A2UiCheckBounds");
    const doc = source.slice(source.lastIndexOf("/**", at), at).replace(/\n \* ?/g, " ");
    for (const call of ["length", "numeric"]) {
      for (const bound of ["min", "max"]) {
        const p = functions[call]!.properties.args.properties[bound]!;
        const stated = p.minimum === undefined ? `"type": "${p.type}"` : `"type": "${p.type}", "minimum": ${p.minimum}`;
        expect(doc, `the bounds type's comment states what the type cannot: ${call}.${bound}`).toContain(`For \`${call}\``);
        expect(doc, `the bounds type's comment states what the type cannot: ${call}.${bound}`).toContain(stated);
      }
    }
  });
});

describe("the input types through the package entry", () => {
  it("the package entry exports the input types and their check and dynamic types", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { main: string };
    const entry = readFileSync(fileURLToPath(new URL(`../../${pkg.main}`, import.meta.url)), "utf8");
    const fromMessages = [...entry.matchAll(/export type \{([^}]*)\} from "\.\/a2ui-messages";/g)].flatMap((m) => m[1]!.split(",").map((s) => s.trim()).filter(Boolean));
    for (const name of ["CheckBoxComponent", "TextFieldComponent", "DateTimeInputComponent", "A2UiCheckRule", "A2UiCheckCall", "A2UiCheckBounds", "A2UiDynamicBoolean"]) {
      expect(fromMessages, "the package entry exports the input types").toContain(name);
    }
    // The typecheck holds the bounds rule: one bound or both type-check, neither does not.
    const bounded: A2UiCheckCall[] = [
      { "@call": "numeric", args: { value: { "@path": "/n" }, min: 1 } },
      { "@call": "numeric", args: { value: { "@path": "/n" }, max: 9 } },
      { "@call": "length", args: { value: { "@path": "/s" }, min: 1, max: 9 } },
    ];
    // @ts-expect-error a numeric check needs a min or a max
    const unbounded: A2UiCheckCall = { "@call": "numeric", args: { value: { "@path": "/n" } } };
    // @ts-expect-error a length check needs a min or a max
    const noLength: A2UiCheckBounds = {};
    expect([bounded.length, unbounded["@call"], Object.keys(noLength).length]).toEqual([3, "numeric", 0]);
    const check: A2UiCheckCall = { "@call": "required", args: { value: { "@path": "/b" } } };
    const rule: A2UiCheckRule = { condition: check, message: "Tick this." };
    const agree: A2UiDynamicBoolean = { "@path": "/b" };
    const box: CheckBoxComponent = { id: "b", component: "CheckBox", label: "B", value: agree, "@checks": [rule] };
    const field: TextFieldComponent = { id: "a", component: "TextField", label: "A", value: { "@path": "/a" }, variant: "number" };
    const day: DateTimeInputComponent = { id: "d", component: "DateTimeInput", label: "D", value: { "@path": "/d" }, enableDate: true, min: "2026-01-01" };
    expect([box.component, field.component, day.component]).toEqual(["CheckBox", "TextField", "DateTimeInput"]);
  });
});
