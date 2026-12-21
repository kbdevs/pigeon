import { error, noStore } from "./passkeys.mjs"
import { classify } from "./categories.mjs"
import { listInboxSince, fetchInboxByUIDs } from "./imap.mjs"
import { listOutlookSince, fetchOutlookByUIDs } from "./outlook-mail.mjs"

// Liquid D1.3 Ultra bills $0.042 per million input tokens. The fixture average
// was 203. Allow 250 for longer real previews. This is an estimate, not a cap.
export const estimatedUSD = total => Number((total * 250 * 0.042 / 1e6).toFixed(8))
const empty = { state: "idle", id: "", since: "", total: 0, done: 0, failed: 0, unavailable: 0 }
const read = mail => mail.get("history", "current")
// Before automatic retries, a failed decision and a genuine Primary label
// looked identical. Only an explicit Primary review may revisit those labels.
const eligible = (row, primaryOnly) => {
  if (Number.isInteger(row?.sortAttempts)) return false
  return primaryOnly ? row?.category === "Primary" && !row.categoryConfirmed : !row?.category
}
const response = job => {
  const { state, id, since, total, done, failed, unavailable } = job || empty
  return Response.json({ state, id, since, total, done, failed, unavailable, estimatedUSD: estimatedUSD(total),
    ...(job?.primaryOnly ? { primaryOnly: true } : {}) }, { headers: noStore })
}
const signedOut = () => error(401, "Sign in required")
const conflict = () => error(409, "This estimate changed. Check the date and estimate again.")

export function validDate(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const stamp = Date.parse(day)
  return Number.isFinite(stamp) && stamp <= Date.now() + 14 * 3600000 && new Date(stamp).toISOString().slice(0, 10) === day
}

// Store only an encrypted snapshot of eligible provider IDs. Estimating never
// fetches a body, contacts the model, or authorizes future arrivals.
async function estimate(mail, since, valid, primaryOnly) {
  const accounts = await mail.all("account")
  const rows = await mail.all("message")
  const job = { ...empty, state: "estimated", since, primaryOnly, id: crypto.randomUUID(), pages: [], offset: 0 }
  const writes = []
  const scan = async a => {
    const graph = a.provider === "outlook"
    if (graph && mail.busy.has(a.id)) { job.unavailable++; return }
    if (graph) mail.busy.add(a.id)
    let listing
    try {
      listing = graph ? await listOutlookSince(await mail.accessToken(a.id), since)
        : await listInboxSince(mail.imapAccount(a), since)
    } catch { job.unavailable++; return }
    finally { if (graph) mail.busy.delete(a.id) }
    const { uidValidity, uids } = listing
    const known = new Map(rows.filter(m => m.account === a.id && m.validity === uidValidity).map(m => [m.uid, m]))
    const remaining = uids.filter(uid => eligible(known.get(uid), primaryOnly))
    job.total += remaining.length
    for (let i = 0; i < remaining.length; i += 240) {
      const id = crypto.randomUUID()
      const page = { account: a.id, validity: uidValidity, uids: remaining.slice(i, i + 240) }
      writes.push([id, await mail.pack("history-page", id, page)])
      job.pages.push(id)
    }
  }
  for (let i = 0; i < accounts.length; i += 3) {
    if (!valid()) return signedOut()
    await Promise.all(accounts.slice(i, i + 3).map(scan))
  }
  const box = await mail.pack("history", "current", job)
  if (!valid()) return signedOut()
  mail.storage.transactionSync(() => {
    mail.sql.exec("DELETE FROM vault WHERE kind='history-page'")
    for (const [id, page] of writes) mail.put("history-page", id, page)
    mail.put("history", "current", box)
  })
  return response(job)
}

export async function historyRequest(mail, input, valid, resume) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return error(400, "Invalid request")
  const { action, since, id } = input
  const estimating = action === "estimate" || action === "estimate-primary"
  const starting = action === "start" || action === "start-primary"
  if ((!estimating && !starting && action !== "status" && action !== "cancel") ||
      Object.keys(input).length !== (action === "status" ? 1 : 2) ||
      (estimating && !validDate(since))) return error(400, "Check the date and try again.")
  if (action === "status") {
    const job = await read(mail)
    if (!valid()) return signedOut()
    if (job?.state === "running") resume()
    return response(job)
  }
  if (mail.busy.has("history-control")) return error(409, "Another device is updating mail sorting.")
  mail.busy.add("history-control")
  try {
    const job = await read(mail)
    if (!valid()) return signedOut()
    if (action !== "cancel" && !mail.env.OPENROUTER_API_KEY) return error(503, "Mail sorting is unavailable.")
    if (estimating) {
      if (job?.state === "running") return error(409, "Mail sorting is already running.")
      return await estimate(mail, since, valid, action === "estimate-primary")
    }
    if (!job || job.id !== id) return conflict()
    if (starting && (job.state === "cancelled" || !!job.primaryOnly !== (action === "start-primary"))) return conflict()
    if (starting && job.state === "estimated") {
      if (!job.total) return error(400, "No messages to sort.")
      job.state = "running"
    } else if (action === "cancel" && ["running", "estimated"].includes(job.state)) {
      job.state = "cancelled"
      job.pages = []
    } else {
      if (job.state === "running") resume()
      return response(job)
    }
    const box = await mail.pack("history", "current", job)
    if (!valid()) return signedOut()
    mail.storage.transactionSync(() => {
      if (job.state === "cancelled") mail.sql.exec("DELETE FROM vault WHERE kind='history-page'")
      mail.put("history", "current", box)
    })
    if (job.state === "running") resume()
    return response(job)
  } finally { mail.busy.delete("history-control") }
}

async function loadBatch(mail, page, uids, primaryOnly) {
  const account = await mail.get("account", page.account)
  const rows = (await mail.all("message")).filter(m => m.account === page.account && m.validity === page.validity && uids.includes(m.uid))
  const known = new Map(rows.map(m => [m.uid, m]))
  const missing = uids.filter(uid => !known.has(uid))
  if (missing.length && !primaryOnly) {
    try {
      const batch = account.provider === "outlook"
        ? await fetchOutlookByUIDs(await mail.accessToken(page.account), missing)
        : await fetchInboxByUIDs(mail.imapAccount(account), page.validity, missing)
      if (batch.uidValidity === page.validity) {
        for (const msg of batch.messages) if (missing.includes(msg.uid)) known.set(msg.uid, msg)
      }
    } catch { /* Keep cached mail available. Missing items can be retried with another estimate. */ }
  }
  return known
}

// Each slice runs with an unlocked session. Both the job cursor and the new
// messages commit together. A stopped job cannot be revived by a late response.
export async function runHistory(mail, valid, refresh, decide = classify) {
  if (!mail.env.OPENROUTER_API_KEY || mail.busy.has("history-run") || !valid()) return
  mail.busy.add("history-run")
  const deadline = Date.now() + 18000
  try {
    for (let batch = 0; batch < 4 && valid() && Date.now() < deadline; batch++) {
      const job = await read(mail)
      if (job?.state !== "running") return
      const pageID = job.pages[0]
      const page = await mail.get("history-page", pageID)
      if (!page || mail.busy.has(page.account)) return
      mail.busy.add(page.account)
      try {
        const uids = page.uids.slice(job.offset, job.offset + 12)
        const known = await loadBatch(mail, page, uids, job.primaryOnly)
        const writes = []
        const sort = async uid => {
          const msg = known.get(uid)
          if (!msg) { job.failed++; return }
          if (!eligible(msg, job.primaryOnly)) return
          const parts = []
          try {
            const row = msg.id ? msg : { id: crypto.randomUUID(), account: page.account, validity: page.validity,
              files: [], uid, unseen: msg.unseen, starred: msg.starred }
            if (!msg.id) await mail.prepareMessage(row, msg, parts)
            if (!valid()) return
            row.category = await decide(row, mail.env.OPENROUTER_API_KEY)
            row.categoryConfirmed = true
            writes.push(...parts, ["message", row.id, await mail.pack("message", row.id, row)])
          } catch { job.failed++ }
        }
        for (let i = 0; i < uids.length; i += 4) {
          const current = await read(mail)
          if (!valid() || current?.id !== job.id || current.state !== "running") return
          await Promise.all(uids.slice(i, i + 4).map(sort))
        }
        job.done += uids.length
        job.offset += uids.length
        if (job.offset >= page.uids.length) { job.pages.shift(); job.offset = 0 }
        if (!job.pages.length) job.state = "completed"
        const box = await mail.pack("history", "current", job)
        const current = await read(mail)
        if (!valid() || mail.busy.has("history-control") || current?.id !== job.id || current.state !== "running") return
        mail.storage.transactionSync(() => {
          for (const write of writes) mail.put(...write)
          if (!job.offset) mail.remove("history-page", pageID)
          mail.put("history", "current", box)
          if (writes.length) mail.bump()
        })
        if (writes.length) refresh()
        if (job.state === "completed") return
      } finally { mail.busy.delete(page.account) }
    }
  } finally { mail.busy.delete("history-run") }
}
