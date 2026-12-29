import { expect, it } from "vitest";
import { restoreGateSchema, storeGateSchema } from "../gate-keys-not-from-run-inputs";

// red-first-expect: storeGateSchema) is not a function
const key = "x-declared-field-order";

function lengthSort(schema: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(schema, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.length - b.length))
      : value));
}

it("restores each field list after storage and removes the private key", () => {
  const text = { type: "string" };
  const nested = { type: "object", properties: { longer: text, a: text } };
  const schema = {
    type: "object",
    properties: {
      properties: nested,
      ["__proto__"]: text,
      list: { type: "array", items: nested },
      [key]: text,
    },
    default: { properties: { data: true } },
  };
  const stored = lengthSort(storeGateSchema({ ...schema, [key]: ["list"] }));
  expect(stored[key]).toEqual(Object.keys(schema.properties));
  expect(stored.default).toEqual(schema.default);
  const read = restoreGateSchema(stored) as typeof schema;
  expect(read).toEqual(schema);
  expect(Object.keys(read.properties)).toEqual(Object.keys(schema.properties));
  expect(Object.keys(read.properties.properties.properties)).toEqual(["longer", "a"]);
  expect(Object.keys(read.properties.list.items.properties)).toEqual(["longer", "a"]);
  expect(Object.hasOwn(read.properties, "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(read.properties)).toBe(Object.prototype);
});

it("keeps stored order without a list of exactly these fields", () => {
  const properties = { a: {}, bb: {}, ccc: {} };
  const plain = restoreGateSchema({ properties });
  expect(Object.keys(plain.properties as object)).toEqual(Object.keys(properties));
  for (const order of ["ccc", ["ccc"], ["ccc", "bb"], ["ccc", "bb", "bb"], ["ccc", "bb", "a", "bb"], ["ccc", "bb", "a", "unknown"], ["ccc", 1], ["ccc", "unknown"], ["ccc", "__proto__"], ["ccc", "ccc"]]) {
    const read = restoreGateSchema({ properties, [key]: order });
    expect(read).toEqual({ properties });
    expect(Object.keys(read.properties as object)).toEqual(Object.keys(properties));
  }
  const complete = restoreGateSchema({ properties, [key]: ["ccc", "a", "bb"] });
  expect(Object.keys(complete.properties as object)).toEqual(["ccc", "a", "bb"]);
});
