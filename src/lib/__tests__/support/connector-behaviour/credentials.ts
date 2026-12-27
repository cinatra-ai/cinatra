import { createHmac, randomBytes } from "node:crypto"

function make() {
  const key = (label: string) => label + "_" + randomBytes(32).toString("hex")
  const secret = process.env.BETTER_AUTH_SECRET!
  const sign = (token: string) => createHmac("sha256", secret).update(token).digest("base64")
  const administrator = key("administrator")
  const member = key("member")
  return {
    "first key": key("first"),
    "second key": key("second"),
    "third key": key("third"),
    "service key": key("service"),
    "administrator session": administrator,
    "administrator signature": sign(administrator),
    "member session": member,
    "member signature": sign(member),
    "encryption key": process.env.CINATRA_ENCRYPTION_KEY!,
    "session secret": secret,
  }
}

const saved = process.env.CONNECTOR_BEHAVIOUR_CREDENTIALS
export const credentials: Record<string, string> = saved ? JSON.parse(saved) : make()
