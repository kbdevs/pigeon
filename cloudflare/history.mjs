import { error, noStore } from "./passkeys.mjs"
import { classify, decisionFailure, oldPlaceholder, sorter } from "./categories.mjs"
import { currentPrompt } from "./lessons.mjs"
import { listInboxSince, fetchInboxByUIDs } from "./imap.mjs"
import { listOutlookSince, fetchOutlookByUIDs } from "./outlook-mail.mjs"

// Liquid D1.3 Ultra bills $0.042 per million input tokens. The fixture average
// was 316. Allow 360 for longer real previews. This is an estimate, not a cap.
export const estimatedUSD = total => Number((total * 360 * 0.042 / 1e6).toFixed(8))
const empty = { state: "idle", id: "", since: "", total: 0, done: 0, failed: 0, unavailable: 0 }
const read = mail => mail.get("history", "current")
// Before automatic retries, a failed decision and a genuine Primary label
// looked identical. Only an explicit Primary review may revisit those labels.
const eligible = (row, primaryOnly) => {
  if (Number.isInteger(row?.sortAttempts) || row?.chosen) return false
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
async function estimate(mail, since, valid, primaryOnly, request) {
  const accounts = await mail.all("account")
  const rows = request ? [] : await mail.all("message")
  const job = { ...empty, state: "estimated", since, primaryOnly, id: crypto.randomUUID(), pages: [], offset: 0 }
  const writes = []
  const scan = async a => {
    let listing
    try {
      listing = a.provider === "outlook" ? await listOutlookSince(await mail.accessToken(a.id), since)
        : await listInboxSince(mail.imapAccount(a), since)
    } catch { job.unavailable++; return }
    const { uidValidity, uids } = listing
    const known = new Map(rows.filter(m => m.account === a.id && m.validity === uidValidity).map(m => [m.uid, m]))
    const remaining = request ? uids : uids.filter(uid => eligible(known.get(uid), primaryOnly))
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
  if (request) {
    // The new snapshot replaces an older partial run only after every provider
    // has answered. A request is consumed atomically with its encrypted cursor.
    if (!valid()) return signedOut()
    if (!accounts.length || job.unavailable) {
      mail.progress("history", { ...job, state: "listing", issue: "provider" })
      return false
    }
    job.request = request
    job.state = job.total ? "running" : "completed"
  }
  const box = await mail.pack("history", "current", job)
  if (!valid()) return signedOut()
  mail.storage.transactionSync(() => {
    mail.sql.exec("DELETE FROM vault WHERE kind='history-page'")
    for (const [id, page] of writes) mail.put("history-page", id, page)
    mail.put("history", "current", box)
    if (request) {
      mail.sql.exec("UPDATE mail_reprocess SET state=? WHERE request=?", job.state, request)
      mail.progress("history", job)
    }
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
      recordProgress(mail, job)
    })
    if (job.state === "running") resume()
    return response(job)
  } finally { mail.busy.delete("history-control") }
}

function recordProgress(mail, job) {
  mail.progress?.("history", job)
  if (job.request && job.state !== "running") {
    mail.sql.exec("UPDATE mail_reprocess SET state=? WHERE request=?", job.state, job.request)
  }
}

// Only a private operator request can trigger a full reclassification. The
// operator has no mailbox key. Work starts inside a normal signed-in sync.
async function startQueued(mail, valid) {
  const request = mail.env.PIGEON_REPROCESS
  if (!request || !mail.sql.exec("SELECT 1 FROM mail_reprocess WHERE request=? AND state='queued'", request).toArray().length) return
  if (mail.busy.has("history-control")) return
  mail.busy.add("history-control")
  try { return await estimate(mail, "1970-01-01", valid, false, request) }
  finally { mail.busy.delete("history-control") }
}

async function loadBatch(mail, page, uids, primaryOnly) {
  const account = await mail.get("account", page.account), graph = account?.provider === "outlook"
  // Someone removed it in the meantime.
  if (!account) return { known: new Map() }
  const rows = (await mail.all("message")).filter(m => m.account === page.account && m.validity === page.validity && uids.includes(m.uid))
  const known = new Map(rows.map(m => [m.uid, m]))
  const missing = uids.filter(uid => !known.has(uid))
  if (missing.length && !primaryOnly) {
    try {
      const batch = graph
        ? await fetchOutlookByUIDs(await mail.accessToken(page.account), missing)
        : await fetchInboxByUIDs(mail.imapAccount(account), page.validity, missing)
      if (batch.uidValidity === page.validity) {
        for (const msg of batch.messages) if (missing.includes(msg.uid)) known.set(msg.uid, msg)
      }
    } catch { return { graph } }
  }
  return { known, graph }
}

// Each slice runs with an unlocked session. Both the job cursor and the new
// messages commit together. A stopped job cannot be revived by a late response.
export async function runHistory(mail, valid, refresh, decide = async (rows, key) => classify(rows, key, await currentPrompt(mail))) {
  // A free Worker may send 50 requests at a time, and one batch from Outlook needs up to 15.
  if (!mail.env.OPENROUTER_API_KEY || mail.busy.has("history-run") || !valid() || mail.asked > 32) return
  mail.busy.add("history-run")
  const deadline = Date.now() + 18000
  try {
    if (await startQueued(mail, valid) === false) return
    for (let batch = 0; batch < 10 && valid() && Date.now() < deadline; batch++) {
      const job = await read(mail)
      if (job?.state !== "running" || job.retryAfter > Date.now()) return
      const pageID = job.pages[0]
      const page = await mail.get("history-page", pageID)
      if (!page || mail.busy.has(page.account)) return
      // Give foreground actions and incoming sync a turn between batches.
      let release
      if (mail.index) mail.index.batch = { account: page.account, finished: new Promise(resolve => { release = resolve }) }
      mail.busy.add(page.account)
      try {
        const uids = page.uids.slice(job.offset, job.offset + 12)
        const { known, graph } = await loadBatch(mail, page, uids, job.primaryOnly)
        const writes = [], changed = [], ready = [], retry = []
        let problem = null
        const fail = (uid, issue, again) => {
          problem = issue
          if (again) retry.push(uid)
          else job.failed++
        }
        for (const uid of uids) {
          if (!known) { fail(uid, "provider", true); continue }
          const msg = known.get(uid)
          if (!msg) { job.failed++; job.issue = "missing"; continue }
          if (job.request ? msg.sorter === sorter || msg.chosen : !eligible(msg, job.primaryOnly)) continue
          const parts = [], row = msg.id ? { ...msg } : { id: crypto.randomUUID(), account: page.account, validity: page.validity,
            files: [], uid, unseen: msg.unseen, starred: msg.starred }
          try { if (!msg.id) await mail.prepareMessage(row, msg, parts, !!job.request) }
          catch { fail(uid, "parse", false); continue }
          if (row.snippet === oldPlaceholder) row.snippet = ""
          ready.push({ uid, row, parts })
        }
        const current = await read(mail)
        if (!valid() || current?.id !== job.id || current.state !== "running") return
        if (ready.length) try {
          const found = await decide(ready.map(item => item.row), mail.env.OPENROUTER_API_KEY)
          ready.forEach(({ uid, row, parts }, i) => {
            if (!found[i]) return fail(uid, "model-answer", job.request)
            Object.assign(row, { category: found[i], categoryConfirmed: true, sorter })
            delete row.sortAttempts
            delete row.retryAfter
            writes.push(...parts)
            changed.push(row)
          })
        } catch (err) {
          const again = job.request || err?.status || err?.name === "TimeoutError"
          for (const { uid } of ready) fail(uid, decisionFailure(err), again)
        }
        // Preserve failed IDs without billing again for successful decisions.
        if (retry.length) {
          job.issue = problem
          job.retries = (job.retries || 0) + 1
          job.retryAfter = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(job.retries, 6))
          page.uids.splice(job.offset, uids.length, ...retry)
        } else {
          delete job.retryAfter
          delete job.retries
          delete job.issue
          job.offset += uids.length
        }
        job.done += uids.length - retry.length
        if (job.offset >= page.uids.length) { job.pages.shift(); job.offset = 0 }
        if (!job.pages.length) job.state = "completed"
        const retryBox = retry.length ? await mail.pack("history-page", pageID, page) : null
        const box = await mail.pack("history", "current", job)
        const saved = await mail.commit(book => { for (const row of changed) book.put(row) }, () => {
          for (const write of writes) mail.put(...write)
          if (retryBox) mail.put("history-page", pageID, retryBox)
          else if (!job.offset) mail.remove("history-page", pageID)
          mail.put("history", "current", box)
          recordProgress(mail, job)
          if (changed.length) mail.bump()
        }, async () => {
          const current = await read(mail)
          return valid() && !mail.busy.has("history-control") && current?.id === job.id && current.state === "running"
        })
        if (!saved) return
        if (changed.length) refresh()
        // Outlook needs up to 25 requests for one batch, and a free Worker may only send 50.
        if (retry.length || job.state === "completed" || graph) return
      } finally {
        mail.busy.delete(page.account)
        if (mail.index) delete mail.index.batch
        release?.()
      }
    }
  } finally { mail.busy.delete("history-run") }
}
