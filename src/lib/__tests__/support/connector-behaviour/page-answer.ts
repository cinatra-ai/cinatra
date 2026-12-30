// What a function of a connector's own page ends with, written so that no difference is lost on the way through JSON.

type Fields = [name: unknown, value: unknown][]
const mark = "not JSON"

/** A value that JSON has no form for: what it is, and what it holds. */
const marked = (kind: string, held: Record<string, unknown> = {}) => ({ [mark]: kind, ...held })

/**
 * The value as JSON can hold it. What JSON would drop or turn into something else gets a form of its own, at any depth.
 * A value without such a form ends the run: it is never written as another one.
 */
export function written(value: unknown, above: object[] = []): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0) ? value : marked("number", { text: Object.is(value, -0) ? "-0" : String(value) })
  if (typeof value === "undefined") return marked("undefined")
  if (typeof value === "bigint" || typeof value === "symbol") return marked(typeof value, { text: String(value) })
  if (typeof value === "function") {
    if (Reflect.ownKeys(value).some(name => !["length", "name", "prototype", "arguments", "caller"].includes(name as string))) throw new Error("A page function returned a function with a field")
    return marked("function", { name: value.name })
  }
  if (above.includes(value)) throw new Error("A page function returned a value that holds itself")
  const inside = (held: unknown) => written(held, [...above, value])
  const pairs = (fields: Iterable<unknown[]>) => Array.from(fields, pair => pair.map(inside))
  // Every own field, so that one that is hidden or named by a symbol is not passed over.
  const names = Reflect.ownKeys(value)
  const kind = Object.getPrototypeOf(value)
  const hidden = names.filter(name => typeof name === "symbol" || !Object.prototype.propertyIsEnumerable.call(value, name))
  const only = (...expected: string[]) => {
    const other = hidden.find(name => !expected.includes(name as string))
    if (other !== undefined) throw new Error("A page function returned a value with a hidden field: " + String(other))
  }
  if (Array.isArray(value) && kind === Array.prototype) {
    only("length")
    if (names.some(name => name !== "length" && !(/^(0|[1-9]\d*)$/.test(name as string) && Number(name) < value.length))) throw new Error("A page function returned a list with a named field")
    return Array.from(value, (held, index) => index in value ? inside(held) : marked("nothing"))
  }
  const fields: Fields = Object.entries(value)
  if (kind === Object.prototype) {
    only()
    // An object that looks like such a form is written as one itself.
    return Object.hasOwn(value, mark) ? marked("object", { fields: pairs(fields) })
      : Object.fromEntries(fields.map(([name, held]) => [name, inside(held)]))
  }
  if (kind === null) {
    only()
    return marked("object without a prototype", { fields: pairs(fields) })
  }
  // Of the language's own classes only: another class can stand for more than its name and its fields say.
  if (value instanceof Error && (globalThis as unknown as Record<string, { prototype?: unknown }>)[kind.constructor.name]?.prototype === kind) {
    only("stack", "message", "cause", "name", "errors")
    const held = hidden.filter(name => name !== "stack" && name !== "message").map(name => [name, (value as unknown as Record<PropertyKey, unknown>)[name]])
    return marked("error", { name: value.name, message: value.message, fields: pairs([...held, ...fields]) })
  }
  if (!names.length) {
    if (kind === Date.prototype) return marked("date", { text: Number.isNaN(Number(value)) ? "invalid" : (value as Date).toISOString() })
    if (kind === Map.prototype) return marked("map", { fields: pairs(value as Map<unknown, unknown>) })
    if (kind === Set.prototype) return marked("set", { values: Array.from(value as Set<unknown>, inside) })
  }
  throw new Error("A page function returned a value that has no written form: " + Object.prototype.toString.call(value))
}

/** A value, or a move to another page. Any other error ends the run. */
export async function pageAnswer(run: () => unknown) {
  try {
    return { status: 200, body: JSON.stringify({ result: written(await run()) }) }
  } catch (error) {
    const parts = String((error as { digest?: unknown } | null)?.digest).split(";")
    if (parts[0] !== "NEXT_REDIRECT") throw error
    // "NEXT_REDIRECT;<push or replace>;<address, which can hold a semicolon>;<status>;"
    return { status: 303, body: JSON.stringify({ redirect: { to: parts.slice(2, -2).join(";"), history: parts[1], status: Number(parts.at(-2)) } }) }
  }
}
