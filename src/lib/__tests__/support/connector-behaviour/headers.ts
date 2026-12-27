import { createHmac } from "node:crypto"

let h: Headers
export function signIn(token?: string) {
  h = new Headers({ host: "localhost:3126" })
  if (token) {
    const signature = createHmac("sha256", process.env.BETTER_AUTH_SECRET!).update(token).digest("base64")
    h.set("cookie", "better-auth.session_token=" + token + "." + encodeURIComponent(signature))
  }
}
export const headers = async () => h
export const cookies = async () => ({ get: () => undefined, getAll: () => [], has: () => false, set: () => undefined, delete: () => undefined })
export const draftMode = async () => ({ isEnabled: false })
