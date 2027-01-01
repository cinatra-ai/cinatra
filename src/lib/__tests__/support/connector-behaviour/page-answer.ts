// What a function of a connector's own page ends with, in the two forms that the listed connectors use.
import { types } from "node:util"

/**
 * An object whose fields are all texts, as `{ status: "connected" }`. JSON holds it as it is. Any other value ends the
 * run: it is never recorded as something else. A proxy is one of these: what it shows here is not what a reader gets.
 * The answer is made of the texts that were checked, and the value is not read a second time.
 */
function textFields(value: unknown) {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("A page function returned something else than an object with texts")
  }
  return Object.fromEntries(Reflect.ownKeys(value).map(name => {
    const field = Object.getOwnPropertyDescriptor(value, name)!
    if (typeof name === "symbol" || !field.enumerable || typeof field.value !== "string") {
      throw new Error("A page function returned an object with a field that is no text: " + String(name))
    }
    return [name, field.value]
  }))
}

/** The value, or a move to another page. Any other error ends the run. */
export async function pageAnswer(run: () => unknown) {
  try {
    return { status: 200, body: JSON.stringify({ result: textFields(await run()) }) }
  } catch (error) {
    const digest = (error as { digest?: unknown } | null)?.digest
    // The address can hold a semicolon.
    const move = typeof digest === "string" && /^NEXT_REDIRECT;(push|replace);([^]+);(303|307|308);$/.exec(digest)
    if (!move) throw error
    return { status: 303, body: JSON.stringify({ redirect: { to: move[2], history: move[1], status: Number(move[3]) } }) }
  }
}
