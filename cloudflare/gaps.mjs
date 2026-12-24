import { fetchInboxByUIDs } from "./imap.mjs"
import { fetchOutlookByUIDs } from "./outlook-mail.mjs"

// Until December 23, 2026, large messages were saved without their files and first lines. A busy check still saves some with only the headers.
// This brings the preview, the paper clip and the code to the list. Newest first, three accounts at a time.
export async function fillGaps(mail, valid) {
  if (mail.busy.has("gaps") || !valid()) return false
  mail.busy.add("gaps")
  try {
    const waiting = new Map(), resting = mail.index.resting ??= new Set()
    for (const row of await mail.all("message")) {
      if (!row.peek || resting.has(row.account)) continue
      if (!waiting.has(row.account)) waiting.set(row.account, [])
      waiting.get(row.account).push(row)
    }
    if (!waiting.size) return false
    const newest = a => waiting.get(a.id).reduce((last, row) => Math.max(last, row.date), 0)
    const accounts = (await mail.all("account")).filter(a => waiting.has(a.id) && !a.trouble && !mail.busy.has(a.id)).sort((a, b) => newest(b) - newest(a)).slice(0, 3)
    // An account that does not answer waits until this object starts again.
    const filled = await Promise.all(accounts.map(a => fill(mail, a, waiting.get(a.id), valid).catch(() => {
      resting.add(a.id)
      mail.tally("gaps failed", waiting.get(a.id).length, 0)
    })))
    return filled.some(Boolean)
  } finally { mail.busy.delete("gaps") }
}

async function fill(mail, a, waiting, valid) {
  const { validity } = waiting[0], rows = waiting.filter(row => row.validity === validity).sort((x, y) => y.date - x.date).slice(0, 12), uids = rows.map(row => row.uid)
  const { messages } = a.provider === "outlook" ? await fetchOutlookByUIDs(await mail.accessToken(a.id), uids) : await fetchInboxByUIDs(mail.imapAccount(a), validity, uids)
  const found = new Map(), before = [], full = messages.some(message => !message.headerOnly)
  for (const [i, row] of rows.entries()) {
    const msg = messages.find(message => message.uid === row.uid), fresh = { ...row, files: [] }
    // There was no room left for its text. It goes first the next time.
    if (msg?.headerOnly && full) { delete rows[i]; continue }
    try {
      if (msg) await mail.prepareMessage(fresh, msg, [], true)
      if (msg) found.set(row.id, fresh)
    } catch { /* It stays in the list the way it is. */ }
  }
  return mail.commit(book => {
    for (const { id } of rows.filter(Boolean)) {
      const now = book.get(id)
      if (!now) continue
      // Every message gets one more look, whatever comes of it. What was kept of it here had no files, so opening it loads it again.
      const { peek, ...row } = now, { snippet, attachment, bulk, code, date, sent } = found.get(id) ?? row
      before.push(now)
      book.put({ ...row, files: [], snippet, attachment, bulk, date, ...(code ? { code } : {}), ...(sent ? { sent } : {}),
        // The sorter has only seen the subject so far.
        ...(snippet && !row.snippet && row.category && !row.chosen ? { again: true } : {}) })
    }
  }, () => {
    for (const row of before) mail.deleteParts(row)
    mail.tally("gaps", before.length, found.size)
    mail.bump()
  }, valid)
}
