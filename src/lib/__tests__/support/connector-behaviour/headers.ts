import { credentials } from "./made-up-keys"

let h: Headers
export function signIn(person?: string) {
  h = new Headers({ host: "localhost:3126" })
  if (person) {
    const token = credentials[person + " session"]
    const signature = credentials[person + " signature"]
    h.set("cookie", "better-auth.session_token=" + token + "." + encodeURIComponent(signature))
  }
}
export const headers = async () => h
export const cookies = async () => ({ get: () => undefined, getAll: () => [], has: () => false, set: () => undefined, delete: () => undefined })
export const draftMode = async () => ({ isEnabled: false })
