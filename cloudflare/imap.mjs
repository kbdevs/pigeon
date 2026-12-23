const encoder = new TextEncoder()
const decoder = new TextDecoder()
const MAX_LINE = 16 * 1024
const MAX_SEARCH_LINE = 1024 * 1024
const MAX_LITERAL = 1024 * 1024
const MAX_TOTAL = 8 * 1024 * 1024
const MAX_BODY_TOTAL = 5 * 1024 * 1024
const MAX_HEADER = 64 * 1024
const MAX_TEXT_PARTS = 8
const MAX_INLINE_PARTS = 8
const MAX_INLINE_PART = 256 * 1024
const MAX_INLINE_TOTAL = 1024 * 1024
const TIMEOUT = 10_000
const MAX_MESSAGES = 40

// Why a request failed, as one of a few fixed words. The provider’s own text can quote an address, so it stops here.
const cleanError = (reason = "answer") => Object.assign(new Error("IMAP request failed"), { reason })
const signInProblem = line => /application-specific/i.test(line) ? "app-password"
  : /\bIMAP\b/i.test(line) && /disabled|not enabled/i.test(line) ? "imap-off"
  : /simultaneous|\[(?:OVERQUOTA|LIMIT|UNAVAILABLE|INUSE)\]|bandwidth|try again|temporar/i.test(line) ? "busy" : "password"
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
    this.patience = TIMEOUT
  }
  async timed(promise, limit = this.patience) {
    let timer
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(cleanError("timeout")), limit) })]) }
    finally { clearTimeout(timer) }
  }
  async fill() {
    const { value, done } = await this.timed(this.reader.read())
    if (done || !value?.length) throw cleanError("connection")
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
        if (!okTag(line, tag)) throw Object.assign(cleanError(), { line, rows })
        return rows
      }
    }
  }
  async command(command, lineLimit = MAX_LINE) {
    const tag = `A${++this.tag}`
    await this.send(`${tag} ${command}`)
    try { return await this.response(tag, lineLimit) }
    catch (err) {
      // Which command the server refused, never what it was about.
      if (err.line) err.reason = "refused " + command.match(/^(?:UID )?\w+/)[0]
      throw err
    }
  }
  // Gmail answers NO when it cannot hand over one of the messages, after it sent all the others.
  async fetch(command) {
    try { return fetchEntries(await this.command(command)) }
    catch (err) {
      if (!/^\S+ NO\b/i.test(err.line || "")) throw err
      this.partial = true
      return fetchEntries(err.rows)
    }
  }
  async start(account) {
    if (!validAccount(account)) throw cleanError()
    const greeting = ascii(await this.line())
    if (!/^\* (OK|PREAUTH)(?: |$)/i.test(greeting)) throw cleanError("busy")
    await this.command(`LOGIN ${quote(account.address)} ${quote(account.password)}`)
      .catch(err => { throw err.line ? cleanError(signInProblem(err.line)) : err })
    const caps = await this.command("CAPABILITY")
    this.capabilities = caps.flatMap(x => x.line.toUpperCase().split(/\s+/)).filter(x => /^[A-Z0-9=._-]+$/.test(x))
    const selected = await this.command('SELECT "INBOX"')
    this.uidValidity = selected.map(x => x.line.match(/\* OK \[UIDVALIDITY (\d+)\]/i)?.[1]).find(Boolean)
    this.exists = Number(selected.find(x => /^\* \d+ EXISTS$/i.test(x.line))?.line.match(/^\* (\d+) EXISTS/i)?.[1] || 0)
    if (!this.uidValidity || !selected.some(x => /^\* \d+ EXISTS$/i.test(x.line))) throw cleanError()
  }
  // A server that never picked up also never takes the goodbye. Waiting for it would hold up the account.
  async close() {
    const goodbye = async () => {
      await this.writer.write(encoder.encode(`A${++this.tag} LOGOUT\r\n`)).catch(() => {})
      await this.reader.cancel().catch(() => {})
      await this.writer.close().catch(() => {})
    }
    await this.timed(goodbye(), 1000).catch(() => {})
    hangUp(this.socket)
  }
}
const hangUp = async socket => { try { await socket?.close() } catch {} }

const create = async (account, connector, action) => {
  let socket
  try {
    if (!validAccount(account)) throw cleanError()
    socket = await connector(account.imapHost, { secureTransport: "on" })
    const imap = new Imap(socket)
    try { await imap.start(account); return await action(imap) }
    finally { await imap.close() }
  } catch (err) {
    hangUp(socket)
    throw cleanError(err?.reason ?? "connection")
  }
}

const defaultConnector = async host => (await import("cloudflare:sockets")).connect({ hostname: host, port: 993 }, { secureTransport: "on" })

const fetchEntries = rows => {
  const entries = []
  let current
  for (const row of rows) {
    if (/^\* \d+ FETCH \(/i.test(row.line)) {
      if (current) entries.push(current)
      current = { line: row.line, literal: row.literal, literals: row.literal ? [{ line: row.line, literal: row.literal }] : [], depth: 0 }
    } else if (current) {
      current.line += " " + row.line
      if (row.literal) { current.literal = row.literal; current.literals.push({ line: row.line, literal: row.literal }) }
    }
    if (current) {
      current.depth += (row.line.match(/\(/g) || []).length - (row.line.match(/\)/g) || []).length
      if (current.depth <= 0) { entries.push(current); current = null }
    }
  }
  if (current) entries.push(current)
  return entries.map(row => ({
    line: row.line,
    sequence: Number(row.line.match(/^\* (\d+) FETCH/i)?.[1]),
    uid: Number(row.line.match(/\bUID (\d+)/i)?.[1]),
    flags: row.line.match(/\bFLAGS \(([^)]*)\)/i)?.[1] || "",
    size: Number(row.line.match(/\bRFC822\.SIZE (\d+)/i)?.[1]),
    literal: row.literal,
    literals: row.literals,
  })).filter(row => Number.isSafeInteger(row.uid) && row.uid > 0)
}

const fetchLiteral = (row, section) => row?.literals?.find(item =>
  item.line.match(/\bBODY\[([^\]]+)\]/i)?.[1]?.toUpperCase() === section.toUpperCase())?.literal

function parseBodyStructure(line) {
  const match = /\bBODYSTRUCTURE\s+/i.exec(line)
  if (!match) throw cleanError()
  const source = line.slice(match.index + match[0].length)
  let at = 0
  const read = () => {
    while (/\s/.test(source[at] || "")) at++
    if (source[at] === "(") {
      at++
      const values = []
      for (;;) {
        while (/\s/.test(source[at] || "")) at++
        if (source[at] === ")") { at++; return values }
        if (at >= source.length) throw cleanError()
        values.push(read())
      }
    }
    if (source[at] === '"') {
      at++
      let value = ""
      while (at < source.length && source[at] !== '"') {
        if (source[at] === "\\") at++
        if (at >= source.length) throw cleanError()
        value += source[at++]
      }
      if (source[at++] !== '"') throw cleanError()
      return value
    }
    const start = at
    while (at < source.length && !/[\s()]/.test(source[at])) at++
    if (start === at) throw cleanError()
    const atom = source.slice(start, at)
    if (/^NIL$/i.test(atom)) return null
    return /^\d+$/.test(atom) ? Number(atom) : atom
  }
  const structure = read()
  if (!Array.isArray(structure)) throw cleanError()
  return structure
}

const safeMimeValue = value => typeof value === "string" && !/[\x00-\x1f\x7f]/.test(value)
const mimeParameter = value => /^[A-Za-z0-9!#$&^_.+-]+$/.test(value) ? value : `"${value.replace(/[\\"]/g, "\\$&")}"`

function bodyParts(structure) {
  const text = [], inline = []
  let omittedText = false, hasAttachments = false
  const visit = (node, section = "", related = false) => {
    if (!Array.isArray(node)) return
    const inRelated = related
    if (Array.isArray(node[0])) {
      let count = 0
      while (Array.isArray(node[count])) count++
      const subtype = String(node[count] || "").toLowerCase()
      const childRelated = inRelated || subtype === "related"
      for (let i = 0; i < count; i++) visit(node[i], section ? `${section}.${i + 1}` : String(i + 1), childRelated)
      return
    }
    const type = String(node[0] || "").toLowerCase(), subtype = String(node[1] || "").toLowerCase()
    const path = section || "1"
    if (type === "message" && subtype === "rfc822") return
    const isText = type === "text" && (subtype === "plain" || subtype === "html")
    const disposition = node[isText ? 9 : 8]
    const dispositionName = Array.isArray(disposition) ? String(disposition[0] || "").toLowerCase() : ""
    if (dispositionName === "attachment") hasAttachments = true
    const part = { node, section: path, type, subtype, size: node[6], disposition: dispositionName }
    if (isText && dispositionName !== "attachment") {
      if (text.length < MAX_TEXT_PARTS) text.push(part)
      else omittedText = true
    }
    if (inRelated && !isText && type === "image" && ["png", "jpeg", "gif", "webp"].includes(subtype) &&
        safeMimeValue(node[3]) && node[3] && dispositionName !== "attachment" &&
        Number.isSafeInteger(node[6]) && node[6] > 0 && node[6] <= MAX_INLINE_PART && inline.length < MAX_INLINE_PARTS) inline.push(part)
  }
  visit(structure)
  return { text, inline, omittedText, hasAttachments }
}

function fallbackPartHeader(part) {
  const node = part.node
  const params = Array.isArray(node[2]) ? node[2] : []
  let contentType = `${part.type}/${part.subtype}`
  for (let i = 0; i + 1 < params.length; i += 2) {
    if (safeMimeValue(params[i]) && safeMimeValue(params[i + 1])) contentType += `; ${params[i]}=${mimeParameter(params[i + 1])}`
  }
  let value = `Content-Type: ${contentType}\r\n`
  if (safeMimeValue(node[5])) value += `Content-Transfer-Encoding: ${node[5]}\r\n`
  if (safeMimeValue(node[3]) && node[3]) value += `Content-ID: ${/^<.*>$/.test(node[3]) ? node[3] : `<${node[3]}>`}\r\n`
  if (part.disposition === "inline") value += "Content-Disposition: inline\r\n"
  return encoder.encode(value + "\r\n")
}

const hasHeaderEnd = bytes => {
  for (let i = 0; i + 3 < bytes.length; i++) if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i + 4
  return 0
}

function rebuiltHeader(header, contentType) {
  const end = hasHeaderEnd(header)
  if (!end) throw cleanError()
  const lines = [], crlf = encoder.encode("\r\n")
  let at = 0, dropping = false, hasMimeVersion = false
  while (at < end - 2) {
    let lineEnd = at
    while (lineEnd + 1 < end && !(header[lineEnd] === 13 && header[lineEnd + 1] === 10)) lineEnd++
    const line = header.subarray(at, lineEnd)
    const text = String.fromCharCode(...line.subarray(0, Math.min(line.length, 512)))
    if (!/^[ \t]/.test(text)) {
      dropping = /^(?:content-type|content-transfer-encoding|content-disposition):/i.test(text)
      if (/^mime-version:/i.test(text)) hasMimeVersion = true
    }
    if (!dropping) lines.push(line, crlf)
    at = lineEnd + 2
  }
  lines.push(encoder.encode(`${hasMimeVersion ? "" : "MIME-Version: 1.0\r\n"}Content-Type: ${contentType}\r\n\r\n`))
  return joinBytes(lines)
}

function joinBytes(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(size)
  let at = 0
  for (const part of parts) { result.set(part, at); at += part.length }
  return result
}

async function fetchImapBodyOnImap(imap, uidValidity, uid) {
  if (uidValidity !== imap.uidValidity || !Number.isSafeInteger(uid) || uid < 1) throw cleanError()
  const metadata = fetchEntries(await imap.command(`UID FETCH ${uid} (UID FLAGS RFC822.SIZE)`)).find(row => row.uid === uid)
  if (!metadata || !Number.isSafeInteger(metadata.size) || metadata.size < 0) throw cleanError()
  const message = { uid, unseen: !/\\Seen/i.test(metadata.flags), starred: /\\Flagged/i.test(metadata.flags) }
  if (metadata.size <= MAX_LITERAL) {
    const body = fetchEntries(await imap.command(`UID FETCH ${uid} (UID BODY.PEEK[])`)).find(row => row.uid === uid)?.literal
    if (!body) throw cleanError()
    return { ...message, raw: body }
  }

  const entry = fetchEntries(await imap.command(`UID FETCH ${uid} (UID BODYSTRUCTURE BODY.PEEK[HEADER]<0.${MAX_HEADER}>)`)).find(row => row.uid === uid)
  const header = fetchLiteral(entry, "HEADER")
  if (!header || header.length > MAX_HEADER) throw cleanError()
  const { text, inline, omittedText, hasAttachments } = bodyParts(parseBodyStructure(entry.line))
  if (!text.length) throw cleanError()
  const html = text.some(part => part.subtype === "html")
  const selected = [...text]
  let bodyBudget = 0, inlineBudget = 0, truncated = omittedText
  const requests = []
  for (const part of selected) {
    const size = Number.isSafeInteger(part.size) && part.size >= 0 ? part.size : MAX_LITERAL
    const count = Math.min(size, MAX_LITERAL, MAX_BODY_TOTAL - bodyBudget)
    if (size > count) truncated = true
    if (size && !count) { part.skip = true; truncated = true; continue }
    part.count = count
    bodyBudget += count
    requests.push(`BODY.PEEK[${part.section}.MIME]<0.${MAX_HEADER}>`)
    if (count) requests.push(`BODY.PEEK[${part.section}]<0.${count}>`)
  }
  for (const part of html ? inline : []) {
    const count = Math.min(part.size, MAX_INLINE_PART, MAX_INLINE_TOTAL - inlineBudget, MAX_BODY_TOTAL - bodyBudget)
    if (!count || count < part.size) continue
    part.count = count
    part.inlinePart = true
    inlineBudget += count
    bodyBudget += count
    requests.push(`BODY.PEEK[${part.section}.MIME]<0.${MAX_HEADER}>`, `BODY.PEEK[${part.section}]<0.${count}>`)
  }
  if (!requests.length) throw cleanError()
  const fetched = fetchEntries(await imap.command(`UID FETCH ${uid} (UID ${requests.join(" ")})`)).find(row => row.uid === uid)
  if (!fetched) throw cleanError()
  const parts = []
  for (const part of [...selected, ...inline.filter(x => x.inlinePart)]) {
    if (part.skip) continue
    const rawBody = part.count ? fetchLiteral(fetched, part.section) : new Uint8Array(0)
    if (!rawBody) throw cleanError()
    const body = rawBody.length > part.count ? rawBody.subarray(0, part.count) : rawBody
    if (part.inlinePart && body.length !== part.size) continue
    if (part.count && body.length < part.count && Number.isSafeInteger(part.size) && body.length < Math.min(part.size, part.count)) truncated = true
    if (!part.inlinePart && Number.isSafeInteger(part.size) && body.length < part.size) truncated = true
    const mime = fetchLiteral(fetched, `${part.section}.MIME`)
    const mimeEnd = mime && hasHeaderEnd(mime)
    parts.push({ inline: !!part.inlinePart, subtype: part.subtype,
      header: mimeEnd && mime.length <= MAX_HEADER ? mime.subarray(0, mimeEnd) : fallbackPartHeader(part), body })
  }
  const textParts = parts.filter(part => !part.inline)
  if (!textParts.length) throw cleanError()
  const boundary = `pigeon-${uid}-${crypto.randomUUID().replaceAll("-", "")}`
  const relatedParts = parts.filter(part => part.inline)
  const altBoundary = `pigeon-alt-${uid}-${crypto.randomUUID().replaceAll("-", "")}`
  const body = []
  if (relatedParts.length) body.push(encoder.encode(`--${boundary}\r\nContent-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n`))
  for (const part of textParts) body.push(encoder.encode(`--${relatedParts.length ? altBoundary : boundary}\r\n`), part.header, part.body, encoder.encode("\r\n"))
  if (relatedParts.length) {
    body.push(encoder.encode(`--${altBoundary}--\r\n`))
    for (const part of relatedParts) body.push(encoder.encode(`--${boundary}\r\n`), part.header, part.body, encoder.encode("\r\n"))
  }
  body.push(encoder.encode(`--${boundary}--\r\n`))
  const contentType = `${relatedParts.length ? "multipart/related" : "multipart/alternative"}; boundary="${boundary}"`
  const raw = joinBytes([rebuiltHeader(header, contentType), ...body])
  return { ...message, raw, hasAttachments, ...(truncated ? { truncated: true } : {}) }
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

async function downloadMessages(imap, metadata, knownUids = new Set()) {
  const messages = metadata.map(row => ({
    uid: row.uid, unseen: !/\\Seen/i.test(row.flags), starred: /\\Flagged/i.test(row.flags),
    ...(knownUids.has(row.uid) ? {} : { raw: null }),
  }))
  let fetched = 0
  const unknown = metadata.filter(row => !knownUids.has(row.uid)), whole = []
  const headerOf = async row => {
    const raw = (await imap.fetch(`UID FETCH ${row.uid} (UID BODY.PEEK[HEADER]<0.${MAX_HEADER}>)`)).find(r => r.uid === row.uid)?.literal
    if (raw) Object.assign(messages.find(x => x.uid === row.uid), { raw, headerOnly: true })
  }
  for (let i = 0; i < unknown.length;) {
    const firstRow = unknown[i]
    if (!Number.isSafeInteger(firstRow.size) || firstRow.size > MAX_LITERAL || fetched + firstRow.size > MAX_BODY_TOTAL) {
      await headerOf(firstRow)
      i++
      continue
    }
    const batch = []
    let estimate = 0
    while (i < unknown.length && batch.length < 4 && unknown[i].size <= MAX_LITERAL && fetched + estimate + unknown[i].size <= MAX_BODY_TOTAL) {
      batch.push(unknown[i++]); estimate += batch.at(-1).size
    }
    if (!batch.length) continue
    whole.push(...batch)
    const rows = await imap.fetch(`UID FETCH ${batch.map(x => x.uid).join(",")} (UID BODY.PEEK[])`)
    for (const row of rows) if (row.literal) {
      const message = messages.find(x => x.uid === row.uid)
      if (message) { message.raw = row.literal; fetched += row.literal.length }
    }
  }
  // One message the server cannot hand over must not stop the others. Ask for its headers, and try again next time if there are none.
  for (const row of whole) if (messages.find(x => x.uid === row.uid).raw === null) await headerOf(row)
  return messages.filter(msg => msg.raw !== null)
}

async function fetchInboxByUIDsOnImap(imap, uidValidity, uids) {
  if (uidValidity !== imap.uidValidity || !Array.isArray(uids) || uids.length < 1 || uids.length > 12 ||
      uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  const requested = new Set(uids)
  const metadata = fetchEntries(await imap.command(`UID FETCH ${[...requested].join(",")} (UID FLAGS RFC822.SIZE)`))
    .filter(row => requested.has(row.uid)).sort((a, b) => b.uid - a.uid)
  const messages = await downloadMessages(imap, metadata)
  return { uidValidity: imap.uidValidity, messages }
}

// A long header continues on the next line, after a space.
const headerList = bytes => ascii(bytes).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).filter(line => line.includes(":")).map(line => {
  const at = line.indexOf(":")
  return { key: line.slice(0, at).trim().toLowerCase(), value: line.slice(at + 1).trim() }
})

// The headers that tell mass mail apart, for many messages at once. A message that is gone has none.
async function fetchHeadersOnImap(imap, uidValidity, uids) {
  if (uidValidity !== imap.uidValidity || uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  const found = new Map(uids.map(uid => [uid, []]))
  for (let i = 0; i < uids.length; i += 250) {
    const rows = fetchEntries(await imap.command(`UID FETCH ${uids.slice(i, i + 250).join(",")} ` +
      "(UID BODY.PEEK[HEADER.FIELDS (LIST-UNSUBSCRIBE PRECEDENCE X-GOOGLE-GROUP-ID IN-REPLY-TO)])"))
    for (const row of rows) if (found.has(row.uid) && row.literal) found.set(row.uid, headerList(row.literal))
  }
  return found
}

// When a burst exceeds the window, find the oldest new sequence number.
// UIDs can have gaps. A bounded binary search avoids downloading a whole folder.
async function inboxWindow(imap, limit, cursor) {
  const first = Math.max(1, imap.exists - limit + 1)
  const metadata = async range => (await imap.fetch(`FETCH ${range} (UID FLAGS RFC822.SIZE)`))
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

// Where archived and deleted mail goes. Servers mark these folders, because every provider and language has its own names.
// iCloud marks its trash, “Deleted Messages”, but not its archive. The names are for folders without a mark.
const folders = {
  archive: { marks: ["\\archive", "\\all"], names: ["Archive", "[Gmail]/All Mail"] },
  trash: { marks: ["\\trash"], names: ["Deleted Messages", "Trash", "[Gmail]/Trash"] },
}

async function folderFor(imap, { marks, names }) {
  const listed = (await imap.command('LIST "" "*"')).flatMap(({ line, literal }) => {
    const [, flags, name] = line.match(/^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) (.+)$/i) ?? []
    if (!name || /\\(?:noselect|nonexistent)\b/i.test(flags)) return []
    return [{ marks: flags.toLowerCase().split(" "), name: literal ? ascii(literal) : name.startsWith('"') ? name.slice(1, -1).replace(/\\(.)/g, "$1") : name }]
  })
  const found = [...marks.map(mark => listed.find(folder => folder.marks.includes(mark))),
    ...names.map(name => listed.find(folder => folder.name.toLowerCase() === name.toLowerCase()))].find(Boolean)
  // Some accounts get their archive with the first message in it.
  if (!found) await imap.command("CREATE " + quote(names[0]))
  return quote(found?.name ?? names[0])
}

async function moveOnImap(imap, uids, purpose) {
  const can = name => imap.capabilities.includes(name)
  // Without UIDPLUS, an expunge would also erase what another mail app only marked as deleted.
  if (!can("MOVE") && !can("UIDPLUS")) throw cleanError("no way to move")
  const folder = await folderFor(imap, folders[purpose])
  // Many messages at once take the server a while.
  imap.patience = 30_000
  for (let i = 0; i < uids.length; i += 100) {
    const some = uids.slice(i, i + 100).join(",")
    if (can("MOVE")) await imap.command(`UID MOVE ${some} ${folder}`)
    else {
      // iCloud can only copy. A message leaves the inbox once the server has confirmed the copy, never before.
      await imap.command(`UID COPY ${some} ${folder}`)
      await imap.command(`UID STORE ${some} +FLAGS.SILENT (\\Deleted)`)
      await imap.command("UID EXPUNGE " + some)
    }
  }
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
      const rows = await imap.fetch("UID FETCH " + ids.join(",") + " (UID FLAGS)")
      metadata.push(...rows.filter(row => ids.includes(row.uid)))
    }
    const messages = await downloadMessages(imap, metadata, knownUids)
    // After a NO, a message without an answer may still be there.
    return { uidValidity: imap.uidValidity, messages, ...(imap.partial ? { partial: true } : {}) }
  }),
  listInboxSince: (account, since) => create(account, connector, imap => listInboxSinceOnImap(imap, since)),
  fetchInboxByUIDs: (account, uidValidity, uids) => create(account, connector, imap => fetchInboxByUIDsOnImap(imap, uidValidity, uids)),
  fetchHeaders: (account, uidValidity, uids) => create(account, connector, imap => fetchHeadersOnImap(imap, uidValidity, uids)),
  fetchImapBody: (account, uidValidity, uid) => create(account, connector, imap => fetchImapBodyOnImap(imap, uidValidity, uid)),
  updateFlags: (account, uidValidity, uids, changes) => create(account, connector, async imap => {
    if (uidValidity !== imap.uidValidity || !Array.isArray(uids) || !uids.length || uids.some(uid => !Number.isSafeInteger(uid) || uid < 1) ||
        !changes || typeof changes !== "object" || (changes.archive && changes.trash)) throw cleanError()
    const add = [], remove = []
    if (changes.unseen === true) remove.push("\\Seen")
    if (changes.unseen === false) add.push("\\Seen")
    if (changes.starred === true) add.push("\\Flagged")
    if (changes.starred === false) remove.push("\\Flagged")
    if (add.length) await imap.command(`UID STORE ${uids.join(",")} +FLAGS.SILENT (${add.join(" ")})`)
    if (remove.length) await imap.command(`UID STORE ${uids.join(",")} -FLAGS.SILENT (${remove.join(" ")})`)
    if (changes.archive || changes.trash) await moveOnImap(imap, uids, changes.archive ? "archive" : "trash")
  }),
})

const production = createImapAdapter(defaultConnector)
export const verifyImap = account => production.verifyImap(account)
export const fetchInbox = (account, limit = 40, known = [], cursor) => production.fetchInbox(account, limit, known, cursor)
export const listInboxSince = (account, since) => production.listInboxSince(account, since)
export const fetchInboxByUIDs = (account, uidValidity, uids) => production.fetchInboxByUIDs(account, uidValidity, uids)
export const fetchHeaders = (account, uidValidity, uids) => production.fetchHeaders(account, uidValidity, uids)
export const fetchImapBody = (account, uidValidity, uid) => production.fetchImapBody(account, uidValidity, uid)
export const updateFlags = (account, uidValidity, uids, changes) => production.updateFlags(account, uidValidity, uids, changes)
