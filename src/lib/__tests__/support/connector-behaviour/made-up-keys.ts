import { createHmac } from "node:crypto"

const secret = process.env.BETTER_AUTH_SECRET!
const sign = (token: string) => createHmac("sha256", secret).update(token).digest("base64")
const administrator = "made-up-administrator-session"
const member = "made-up-member-session"

export const keys = {
  "first key": "made-up-first-key",
  "second key": "made-up-second-key",
  "third key": "made-up-third-key",
  "service key": "made-up-service-key",
}

export const privateValues = {
  "administrator session": administrator,
  "administrator signature": sign(administrator),
  "member session": member,
  "member signature": sign(member),
  "encryption key": process.env.CINATRA_ENCRYPTION_KEY!,
  "session secret": secret,
}

export const credentials: Record<string, string> = { ...keys, ...privateValues }
