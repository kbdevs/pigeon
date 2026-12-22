import { codeOf } from "./codes.mjs"
import { fetchHeaders } from "./imap.mjs"
import { fetchOutlookHeaders } from "./outlook-mail.mjs"
import { isPersonal } from "./sender-icons.mjs"

// Mass mail offers a way to unsubscribe, so it never belongs in Primary. Headers are { key, value }, with a lowercase key.
const value = (headers, name) => headers.find(header => header.key === name)?.value.trim() || ""
// A group discussion offers one too, and people write in those.
const isGroup = headers => /^list$/i.test(value(headers, "precedence")) || !!value(headers, "x-google-group-id")

export const isBulk = headers => !!value(headers, "list-unsubscribe") && !isGroup(headers)

// Some senders leave the header out and only put a link in the message. People quote such links in replies and forwards.
const quoting = /^\s*(?:re|fwd?)\s*:/i
// “To unsubscribe, click here” and “Click here to unsubscribe”, where only “here” is the link
const linkAfter = /^unsubscribe\b[^<>]{0,60}<a\s[^>]*>\s*(?:<[^>]*>\s*)*(?:please )?(?:click |tap )?(?:here|this link)\b/i
const linkBefore = /\b(?:here|this link) ?(?:<[^>]*> ?)*to (?:<[^>]*> ?)*$/
const plainLink = /^unsubscribe\b[^\n]{0,80}\s?[^\w\s]{0,3}\s?https?:\/\//i
export function hasOptOut(headers, row, { html, text }) {
  if (isPersonal(row.address) || isGroup(headers) || value(headers, "in-reply-to") || quoting.test(row.subject)) return false
  const body = html || text || ""
  return [...body.matchAll(/\bunsubscribe\b/gi)].slice(-20).some(({ index }) => {
    const before = body.slice(Math.max(0, index - 3000), index).replace(/\s+/g, " ").toLowerCase(), after = body.slice(index, index + 3000)
    return html ? before.lastIndexOf("<a ") > before.lastIndexOf("</a") || linkAfter.test(after) || before.includes("</a") && linkBefore.test(before.slice(-300))
      : /https?:\/\/\S*$/.test(before) || plainLink.test(after)
  })
}

// Until December 21, 2026, mail was saved without looking for any of this. Look now, at what ended up in Primary.
// Newest first, three accounts at a time. One that does not answer waits until this object starts again.
export async function checkPrimary(mail, valid) {
  if (mail.busy.has("bulk") || !valid()) return false
  mail.busy.add("bulk")
  try {
    const unknown = new Map(), quiet = mail.index.quiet ??= new Set()
    for (const row of await mail.all("message")) {
      if (row.category !== "Primary" || row.bulk !== undefined || quiet.has(row.account) || isPersonal(row.address) || codeOf(row)) continue
      if (!unknown.has(row.account)) unknown.set(row.account, [])
      unknown.get(row.account).push(row)
    }
    if (!unknown.size) return false
    const accounts = (await mail.all("account")).filter(a => unknown.has(a.id) && !a.trouble && !mail.busy.has(a.id)).slice(0, 3)
    const checked = await Promise.all(accounts.map(a => checkAccount(mail, a, unknown.get(a.id), valid).catch(() => {
      quiet.add(a.id)
      mail.tally("headers failed", unknown.get(a.id).length, 0)
    })))
    return checked.some(Boolean)
  } finally { mail.busy.delete("bulk") }
}

async function checkAccount(mail, a, unknown, valid) {
  const graph = a.provider === "outlook", { validity } = unknown[0]
  const rows = unknown.filter(row => row.validity === validity).sort((x, y) => y.date - x.date).slice(0, graph ? 100 : 500)
  const uids = rows.map(row => row.uid)
  let found
  // An Outlook access token needs the account to itself.
  if (graph) mail.busy.add(a.id)
  try {
    found = graph ? await fetchOutlookHeaders(await mail.accessToken(a.id), uids) : await fetchHeaders(mail.imapAccount(a), validity, uids)
  } finally { if (graph) mail.busy.delete(a.id) }
  const answers = new Map()
  for (const row of rows) {
    const headers = found.get(row.uid)
    if (headers) answers.set(row.id, isBulk(headers) || hasOptOut(headers, row, await mail.get("body", row.id) ?? {}))
  }
  return answers.size > 0 && mail.commit(book => {
    for (const [id, bulk] of answers) {
      const row = book.get(id)
      if (row) book.put({ ...row, bulk })
    }
  }, () => mail.tally("headers", answers.size, [...answers.values()].filter(Boolean).length), valid)
}
