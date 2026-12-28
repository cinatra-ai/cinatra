/**
 * cinatra#7458 — the rule that says which setup form a run is asked next stood inside the setup step. It is one function
 * now, which the resume uses too. The setup step must draw the same form as before, field for field: `before` below is
 * the earlier text of the step, with its rule for an answered field written out here, so that it shares nothing with the
 * function. Both answer the same for every schema and every run of this grid.
 */
import { describe, expect, it } from "vitest";
import { GROUPED_SETUP_FORM_RENDERER_ID } from "../agent-builder-ids";
import { isEmptyDeclaredValue, setupFormFields } from "../input-schema-resolver";

type Schema = { properties: Record<string, Record<string, unknown>>; required: string[] };

/** Whether a required field needs no question: it is there, and it has a default or a value with content. */
function answered(fieldSchema: Record<string, unknown>, inputParams: Record<string, unknown>, fieldName: string): boolean {
  if (!Object.hasOwn(inputParams, fieldName)) return false;
  if ("default" in fieldSchema) return true;
  const value = inputParams[fieldName];
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return /\S/.test(value);
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function before({ properties, required: requiredFields }: Schema, inputParams: Record<string, unknown>) {
  const pendingFields = requiredFields.filter((fieldName) => {
    const fieldSchema = properties[fieldName] ?? {};
    if ((fieldSchema as { "x-hidden"?: boolean })["x-hidden"]) return false;
    if (answered(fieldSchema, inputParams, fieldName)) return false;
    return true;
  });
  const agentOptsIntoGrouped = pendingFields.some((fieldName) => {
    const fieldSchema = properties[fieldName] ?? {};
    return (fieldSchema as { "x-renderer"?: string })["x-renderer"] === GROUPED_SETUP_FORM_RENDERER_ID;
  });
  if (pendingFields.length === 0) return null;
  if (pendingFields.length === 1 || !agentOptsIntoGrouped) return { grouped: false, required: [pendingFields[0]], optional: [] };
  const optionalFieldNames: string[] = [];
  for (const [fieldName, fieldSchema] of Object.entries(properties)) {
    if (requiredFields.includes(fieldName)) continue;
    if ((fieldSchema as { "x-hidden"?: boolean })["x-hidden"]) continue;
    if (Object.prototype.hasOwnProperty.call(inputParams, fieldName)) continue;
    optionalFieldNames.push(fieldName);
  }
  return { grouped: true, required: pendingFields, optional: optionalFieldNames };
}

describe("the setup form that a run is asked next", () => {
  it("is the one that the setup step drew before, for every kind of field and every kind of present value", () => {
    const absent = Symbol("absent");
    const kinds = [true, false].flatMap((required) => [{}, { "x-hidden": true }, { default: "d" },
      { "x-renderer": GROUPED_SETUP_FORM_RENDERER_ID }, { "x-renderer": "text", "x-hidden": false }]
      .flatMap((schema) => [absent, "", " ", "x", null, 0, []].map((value) => ({ required, schema, value }))));
    let compared = 0;
    const forms = new Set<string>();
    for (const a of kinds) for (const b of kinds) for (const c of kinds) {
      const fields = Object.entries({ a, b, c });
      const schema: Schema = { properties: Object.fromEntries(fields.map(([name, { schema }]) => [name, schema])),
        required: fields.filter(([, { required }]) => required).map(([name]) => name).reverse() };
      const present = Object.fromEntries(fields.filter(([, { value }]) => value !== absent).map(([name, { value }]) => [name, value]));
      const [is, was] = [setupFormFields(schema, present), before(schema, present)].map((form) => JSON.stringify(form));
      if (is !== was) expect({ schema, present, form: is }).toEqual({ schema, present, form: was });
      forms.add(is!);
      compared += 1;
    }
    expect(compared).toBe(70 ** 3);
    // The grid reaches every shape: none, one field, and grouped forms with zero, one and no more optional fields.
    expect(forms).toContain("null");
    expect(forms).toContain('{"grouped":false,"required":["a"],"optional":[]}');
    expect(forms).toContain('{"grouped":true,"required":["b","a"],"optional":["c"]}');
    expect(forms).toContain('{"grouped":true,"required":["c","b","a"],"optional":[]}');
  });

  it("asks a required field that the schema does not describe, as before", () => {
    expect(setupFormFields({ properties: {}, required: ["a"] }, {})).toEqual({ grouped: false, required: ["a"], optional: [] });
    expect(before({ properties: {}, required: ["a"] }, {})).toEqual({ grouped: false, required: ["a"], optional: [] });
  });

  it("reads a value without content as empty, and a zero or a false as an answer", () => {
    for (const value of [undefined, null, "", " \n", [], {}]) expect(isEmptyDeclaredValue(value)).toBe(true);
    for (const value of ["x", 0, false, ["x"], { x: 1 }]) expect(isEmptyDeclaredValue(value)).toBe(false);
  });
});
