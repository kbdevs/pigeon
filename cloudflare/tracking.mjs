import { digest, randomToken, validToken, noStore, error } from "./passkeys.mjs"
import { open, seal, sessionKey } from "./vault.mjs"

const pixel = Uint8Array.fromBase64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
export const pixelPath = /^\/o\/([\w-]{43})\.gif$/

// Only the sender can read the encrypted index. The image URL is a random
// capability to record the first load. It never contains a recipient or subject.
export async function prepareTracking(mail, draft) {
  const token = randomToken()
  const id = await digest(token)
  const item = { id, token, sent: Date.now(), subject: draft.fields.subject, account: draft.account }
  const box = await mail.pack("tracked", id, item)
  const url = "https://" + mail.env.RP_ID + "/o/" + token + ".gif"
  draft.trackingURL = url
  return () => {
    mail.put("tracked", id, box)
    // Bound storage, including encrypted load timestamps for older messages.
    mail.sql.exec("DELETE FROM vault WHERE kind IN ('tracked','loaded') AND id IN (SELECT id FROM vault WHERE kind='tracked' ORDER BY rowid DESC LIMIT -1 OFFSET 200)")
  }
}

export function imageResponse() {
  return new Response(pixel, { headers: { ...noStore, "content-type": "image/gif", "referrer-policy": "no-referrer" } })
}

export async function recordLoad(sql, secret, token) {
  const id = await digest(token)
  const eligible = () => sql.exec("SELECT 1 FROM vault WHERE kind='tracked' AND id=? AND NOT EXISTS (SELECT 1 FROM vault WHERE kind='loaded' AND id=?)", id, id).toArray().length
  if (!eligible()) return
  const opened = Date.now()
  const key = await sessionKey(token, secret, "image")
  const box = await seal(key, "loaded/" + id, opened)
  if (eligible()) sql.exec("INSERT OR IGNORE INTO vault VALUES ('loaded',?,?)", id, box)
}

export async function tracking(mail, method, input) {
  if (method === "POST") {
    if (!validToken(input?.id) || Object.keys(input).length !== 1) return error(400, "Invalid message.")
    mail.storage.transactionSync(() => {
      mail.remove("tracked", input.id)
      mail.remove("loaded", input.id)
    })
    return Response.json({ ok: true }, { headers: noStore })
  }
  const items = await Promise.all((await mail.all("tracked")).reverse().map(async ({ token, ...item }) => {
    const load = mail.sql.exec("SELECT box FROM vault WHERE kind='loaded' AND id=?", item.id).toArray()[0]
    const opened = load ? await open(await sessionKey(token, mail.env.MAIL_KEY, "image"), "loaded/" + item.id, load.box) : null
    return { ...item, opened }
  }))
  return Response.json({ items }, { headers: noStore })
}
