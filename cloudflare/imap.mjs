const encoder = new TextEncoder()
const decoder = new TextDecoder()
const MAX_LINE = 16 * 1024
const MAX_SEARCH_LINE = 1024 * 1024
const MAX_LITERAL = 1024 * 1024
const MAX_TOTAL = 8 * 1024 * 1024
const MAX_BODY_TOTAL = 5 * 1024 * 1024
const MAX_HEADER = 64 * 1024
const TIMEOUT = 10_000
const MAX_MESSAGES = 40

const cleanError = () => new Error("IMAP request failed")
const quote = value => {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) throw cleanError()
  return '"' + value.replace(/[\\"]/g, "\\$&") + '"'
}
const ascii = bytes => decoder.decode(bytes)
const okTag = (line, tag) => new RegExp(`^${tag} OK(?: |$)`, "i").test(line)
const validAccount = a => a && typeof a.imapHost === "string" && /^[A-Za-z0-9.-]+$/.test(a.imapHost) &&
  typeof a.address === "string" && typeof a.password === "string" && a.address.length <= 320 && a.password.length <= 1024

class Imap {
  constructor(socket) {
    this.socket = socket
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
    this.buffer = new Uint8Array(0)
    this.bufferStart = 0
    this.end = 0
    this.tag = 0
    this.total = 0
  }
  async timed(promise) {
    let timer
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(cleanError()), TIMEOUT) })]) }
    finally { clearTimeout(timer) }
  }
  async fill() {
    const { value, done } = await this.timed(this.reader.read())
    if (done || !value?.length) throw cleanError()
    if (this.total + value.length > MAX_TOTAL) throw cleanError()
    this.total += value.length
    const used = this.end - this.bufferStart
    if (this.buffer.length - this.end < value.length) {
      if (this.buffer.length - used >= value.length) this.buffer.copyWithin(0, this.bufferStart, this.end)
      else {
        const next = new Uint8Array(Math.max(used + value.length, this.buffer.length * 2, 4096))
        next.set(this.buffer.subarray(this.bufferStart, this.end)); this.buffer = next
      }
      this.bufferStart = 0; this.end = used
    }
    this.buffer.set(value, this.end); this.end += value.length
  }
  async line(limit = MAX_LINE) {
    let scanned = 1
    for (;;) {
      let end = -1
      for (let i = this.bufferStart + scanned; i < this.end; i++) if (this.buffer[i] === 10 && this.buffer[i - 1] === 13) { end = i; break }
      if (end >= 0) {
        if (end - this.bufferStart - 1 > limit) throw cleanError()
        const out = this.buffer.slice(this.bufferStart, end - 1); this.bufferStart = end + 1
        if (this.bufferStart === this.end) this.bufferStart = this.end = 0
        return out
      }
      scanned = Math.max(1, this.end - this.bufferStart)
      if (scanned > limit + 1) throw cleanError()
      await this.fill()
    }
  }
  async exact(n) {
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_LITERAL) throw cleanError()
    while (this.end - this.bufferStart < n) await this.fill()
    const out = this.buffer.slice(this.bufferStart, this.bufferStart + n); this.bufferStart += n
    if (this.bufferStart === this.end) this.bufferStart = this.end = 0
    return out
  }
  async send(text) { await this.timed(this.writer.write(encoder.encode(text + "\r\n"))) }
  async response(tag, lineLimit = MAX_LINE) {
    const rows = []
    for (;;) {
      const bytes = await this.line(lineLimit)
      const line = ascii(bytes)
      const literal = line.match(/\{(\d+)\+?\}$/)
      const value = literal ? await this.exact(Number(literal[1])) : null
      rows.push({ line, literal: value })
      if (line.startsWith(tag + " ")) {
        if (!okTag(line, tag)) throw cleanError()
        return rows
      }
    }
  }
  async command(command, lineLimit = MAX_LINE) {
    const tag = `A${++this.tag}`
    await this.send(`${tag} ${command}`)
    return this.response(tag, lineLimit)
  }
  async start(account) {
    if (!validAccount(account)) throw cleanError()
    const greeting = ascii(await this.line())
    if (!/^\* (OK|PREAUTH)(?: |$)/i.test(greeting)) throw cleanError()
    await this.command(`LOGIN ${quote(account.address)} ${quote(account.password)}`)
    const caps = await this.command("CAPABILITY")
    this.capabilities = caps.flatMap(x => x.line.toUpperCase().split(/\s+/)).filter(x => /^[A-Z0-9=._-]+$/.test(x))
    const selected = await this.command('SELECT "INBOX"')
    this.uidValidity = selected.map(x => x.line.match(/\* OK \[UIDVALIDITY (\d+)\]/i)?.[1]).find(Boolean)
    this.exists = Number(selected.find(x => /^\* \d+ EXISTS$/i.test(x.line))?.line.match(/^\* (\d+) EXISTS/i)?.[1] || 0)
    if (!this.uidValidity || !selected.some(x => /^\* \d+ EXISTS$/i.test(x.line))) throw cleanError()
  }
  async close() {
    try { await this.writer.write(encoder.encode(`A${++this.tag} LOGOUT\r\n`)) } catch {}
    try { await this.reader.cancel() } catch {}
    try { await this.writer.close() } catch {}
    try { await this.socket.close() } catch {}
  }
}

const create = async (account, connector, action) => {
  let socket
  try {
    if (!validAccount(account)) throw cleanError()
    socket = await connector(account.imapHost, { secureTransport: "on" })
    const imap = new Imap(socket)
    try { await imap.start(account); return await action(imap) }
    finally { await imap.close() }
  } catch { if (socket) try { await socket.close() } catch {}; throw cleanError() }
}

const defaultConnector = async host => (await import("cloudflare:sockets")).connect({ hostname: host, port: 993 }, { secureTransport: "on" })

const fetchEntries = rows => {
  const entries = []
  let current
  for (const row of rows) {
    if (/^\* \d+ FETCH \(/i.test(row.line)) {
      if (current) entries.push(current)
      current = { line: row.line, literal: row.literal, depth: 0 }
    } else if (current) {
      current.line += " " + row.line
      if (row.literal) current.literal = row.literal
    }
    if (current) {
      current.depth += (row.line.match(/\(/g) || []).length - (row.line.match(/\)/g) || []).length
      if (current.depth <= 0) { entries.push(current); current = null }
    }
  }
  if (current) entries.push(current)
  return entries.map(row => ({
    sequence: Number(row.line.match(/^\* (\d+) FETCH/i)?.[1]),
    uid: Number(row.line.match(/\bUID (\d+)/i)?.[1]),
    flags: row.line.match(/\bFLAGS \(([^)]*)\)/i)?.[1] || "",
    size: Number(row.line.match(/\bRFC822\.SIZE (\d+)/i)?.[1]),
    literal: row.literal,
  })).filter(row => Number.isSafeInteger(row.uid) && row.uid > 0)
}

const validDate = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

async function listInboxSinceOnImap(imap, since) {
  if (!validDate(since)) throw cleanError()
  const [, year, month, day] = since.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const monthName = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(month) - 1]
  const rows = await imap.command(`UID SEARCH SINCE ${Number(day)}-${monthName}-${year}`, MAX_SEARCH_LINE)
  const line = rows.find(row => /^\* SEARCH(?: |$)/i.test(row.line))?.line
  const uids = line ? line.slice(8).trim().split(/\s+/).filter(Boolean).map(Number) : []
  if (uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  return { uidValidity: imap.uidValidity, uids: [...new Set(uids)].sort((a, b) => b - a) }
}

async function downloadMessages(imap, metadata, knownUids = new Set(), skipMissing = false) {
  const messages = metadata.map(row => ({
    uid: row.uid, unseen: !/\\Seen/i.test(row.flags), starred: /\\Flagged/i.test(row.flags),
    ...(knownUids.has(row.uid) ? {} : { raw: null }),
  }))
  let fetched = 0
  const unknown = metadata.filter(row => !knownUids.has(row.uid))
  for (let i = 0; i < unknown.length;) {
    const firstRow = unknown[i]
    if (!Number.isSafeInteger(firstRow.size) || firstRow.size > MAX_LITERAL || fetched + firstRow.size > MAX_BODY_TOTAL) {
      const rows = fetchEntries(await imap.command(`UID FETCH ${firstRow.uid} (UID BODY.PEEK[HEADER]<0.${MAX_HEADER}>)`))
      const header = rows.find(r => r.uid === firstRow.uid)?.literal
      if (header) Object.assign(messages.find(x => x.uid === firstRow.uid), { raw: header, headerOnly: true })
      i++
      continue
    }
    const batch = []
    let estimate = 0
    while (i < unknown.length && batch.length < 4 && unknown[i].size <= MAX_LITERAL && fetched + estimate + unknown[i].size <= MAX_BODY_TOTAL) {
      batch.push(unknown[i++]); estimate += batch.at(-1).size
    }
    if (!batch.length) continue
    const rows = fetchEntries(await imap.command(`UID FETCH ${batch.map(x => x.uid).join(",")} (UID BODY.PEEK[])`))
    for (const row of rows) if (row.literal) {
      const message = messages.find(x => x.uid === row.uid)
      if (message) { message.raw = row.literal; fetched += row.literal.length }
    }
  }
  if (skipMissing) return messages.filter(msg => msg.raw !== null)
  if (messages.some(msg => msg.raw === null)) throw cleanError()
  return messages
}

async function fetchInboxByUIDsOnImap(imap, uidValidity, uids) {
  if (uidValidity !== imap.uidValidity || !Array.isArray(uids) || uids.length < 1 || uids.length > 12 ||
      uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  const requested = new Set(uids)
  const metadata = fetchEntries(await imap.command(`UID FETCH ${[...requested].join(",")} (UID FLAGS RFC822.SIZE)`))
    .filter(row => requested.has(row.uid)).sort((a, b) => b.uid - a.uid)
  const messages = await downloadMessages(imap, metadata, new Set(), true)
  return { uidValidity: imap.uidValidity, messages }
}

// When a burst exceeds the window, find the oldest new sequence number.
// UIDs can have gaps. A bounded binary search avoids downloading a whole folder.
async function inboxWindow(imap, limit, cursor) {
  const first = Math.max(1, imap.exists - limit + 1)
  const metadata = async range => fetchEntries(await imap.command(`FETCH ${range} (UID FLAGS RFC822.SIZE)`))
    .sort((a, b) => b.sequence - a.sequence)
  const latest = await metadata(first + ":*")
  if (first === 1 || cursor?.validity !== imap.uidValidity || !Number.isSafeInteger(cursor.uid) ||
      !latest.length || latest.at(-1).uid <= cursor.uid + 1) return latest
  let low = 1, high = first
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const row = fetchEntries(await imap.command(`FETCH ${mid} (UID)`)).find(r => r.sequence === mid)
    if (!row) throw cleanError()
    if (row.uid <= cursor.uid) low = mid + 1
    else high = mid
  }
  return low === first ? latest : metadata(`${low}:${low + limit - 1}`)
}

export const createImapAdapter = connector => ({
  verifyImap: account => create(account, connector, async () => true),
  fetchInbox: (account, limit = 40, known = [], cursor) => create(account, connector, async imap => {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGES) throw cleanError()
    if (!Array.isArray(known)) throw cleanError()
    const exists = imap.exists || 0
    if (!exists) return { uidValidity: imap.uidValidity, messages: [] }
    const metadata = await inboxWindow(imap, limit, cursor)
    const knownUids = new Set(known.filter(x => x?.validity === imap.uidValidity).map(x => Number(x.uid)))
    // A sequence window moving forward says nothing about older UIDs. Ask
    // the provider about the cached UIDs outside this window before pruning.
    const recent = new Set(metadata.map(row => row.uid))
    const older = [...knownUids].filter(uid => !recent.has(uid) && Number.isSafeInteger(uid) && uid > 0)
    for (let i = 0; i < older.length; i += 250) {
      const ids = older.slice(i, i + 250)
      const rows = fetchEntries(await imap.command("UID FETCH " + ids.join(",") + " (UID FLAGS)"))
      metadata.push(...rows.filter(row => ids.includes(row.uid)))
    }
    const messages = await downloadMessages(imap, metadata, knownUids)
    return { uidValidity: imap.uidValidity, messages }
  }),
  listInboxSince: (account, since) => create(account, connector, imap => listInboxSinceOnImap(imap, since)),
  fetchInboxByUIDs: (account, uidValidity, uids) => create(account, connector, imap => fetchInboxByUIDsOnImap(imap, uidValidity, uids)),
  updateFlags: (account, uidValidity, uid, changes) => create(account, connector, async imap => {
    if (uidValidity !== imap.uidValidity || !Number.isSafeInteger(uid) || uid < 1 || !changes || typeof changes !== "object") throw cleanError()
    if (changes.archive && changes.trash) throw cleanError()
    const add = [], remove = []
    if (changes.unseen === true) remove.push("\\Seen")
    if (changes.unseen === false) add.push("\\Seen")
    if (changes.starred === true) add.push("\\Flagged")
    if (changes.starred === false) remove.push("\\Flagged")
    if (add.length) await imap.command(`UID STORE ${uid} +FLAGS.SILENT (${add.join(" ")})`)
    if (remove.length) await imap.command(`UID STORE ${uid} -FLAGS.SILENT (${remove.join(" ")})`)
    const target = changes.archive ? "Archive" : changes.trash ? "Trash" : null
    if (target) {
      if (!imap.capabilities.includes("MOVE")) throw cleanError()
      const candidates = target === "Archive" ? ["Archive", "[Gmail]/All Mail"] : ["Trash", "[Gmail]/Trash"]
      const listed = await imap.command('LIST "" "*"')
      const names = listed.map(x => x.line.match(/\* LIST \([^)]*\) (?:"[^"]*"|NIL) (.+)$/i)?.[1]?.replace(/^"|"$/g, "")).filter(Boolean)
      const mailbox = candidates.find(name => names.some(found => found.toLowerCase() === name.toLowerCase())) || target
      await imap.command(`UID MOVE ${uid} ${quote(mailbox)}`)
    }
  }),
})

const production = createImapAdapter(defaultConnector)
export const verifyImap = account => production.verifyImap(account)
export const fetchInbox = (account, limit = 40, known = [], cursor) => production.fetchInbox(account, limit, known, cursor)
export const listInboxSince = (account, since) => production.listInboxSince(account, since)
export const fetchInboxByUIDs = (account, uidValidity, uids) => production.fetchInboxByUIDs(account, uidValidity, uids)
export const updateFlags = (account, uidValidity, uid, changes) => production.updateFlags(account, uidValidity, uid, changes)
