const encoder = new TextEncoder()
const decoder = new TextDecoder()
const MAX_LINE = 16 * 1024
const MAX_SEARCH_LINE = 1024 * 1024
const MAX_LITERAL = 1024 * 1024
const MAX_TOTAL = 12 * 1024 * 1024
const MAX_BODY_TOTAL = 5 * 1024 * 1024
// The text of large messages in one check, next to the small ones that come whole
const MAX_OUTLINE_TOTAL = 2 * 1024 * 1024
const MAX_HEADER = 64 * 1024
const MAX_TEXT_PARTS = 8
const MAX_INLINE_PARTS = 8
const MAX_INLINE_PART = 256 * 1024
const MAX_INLINE_TOTAL = 1024 * 1024
const MAX_FILE_PARTS = 200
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
    // How much the server may still send. A file is as large as it is, so reading one lifts this.
    this.room = MAX_TOTAL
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
    this.room -= value.length
    if (this.room < 0) throw cleanError()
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
  // Hands over a literal as it arrives, so its size does not matter.
  async drain(n, take) {
    while (n > 0) {
      if (this.bufferStart === this.end) await this.fill()
      const size = Math.min(n, this.end - this.bufferStart), chunk = this.buffer.slice(this.bufferStart, this.bufferStart + size)
      this.bufferStart += size; n -= size
      if (this.bufferStart === this.end) this.bufferStart = this.end = 0
      await take(chunk)
    }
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
    // Which command the server refused, never what it was about.
    return this.response(tag, lineLimit).catch(err => { throw err.line ? Object.assign(err, { reason: "refused " + command.match(/^(?:UID )?\w+/)[0] }) : err })
  }
  // A whole message, handed over in pieces. Whatever fails before the last byte leaves the folder as it was.
  async append(folder, date, size, pieces) {
    const tag = `A${++this.tag}`, refused = line => Object.assign(cleanError("refused APPEND"), { line })
    await this.send(`${tag} APPEND ${folder} (\\Seen) "${date}" {${size}}`)
    for (let line = ""; !line.startsWith("+");) {
      line = ascii(await this.line())
      if (line.startsWith(tag + " ")) throw refused(line)
    }
    let sent = 0
    for await (const piece of pieces) {
      const bytes = encoder.encode(piece)
      sent += bytes.length
      if (sent > size) throw cleanError("size")
      await this.timed(this.writer.write(bytes))
    }
    if (sent !== size) throw cleanError("size")
    await this.send("")
    // iCloud asks for more several times while the message arrives. Only the last line counts.
    await this.response(tag).catch(err => { throw err.line ? refused(err.line) : err })
  }
  // Gmail answers NO when it cannot hand over one of the messages, after it sent all the others.
  async fetch(command, lineLimit) {
    try { return fetchEntries(await this.command(command, lineLimit)) }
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

// A server sends a name with quotes or accents in it as a literal. Put it where it belongs, unless it is the answer itself.
const wholeLine = ({ line, literal }) => literal && !/\bBODY\[[^\]]*\](?:<\d+>)?\s*\{\d+\+?\}$/i.test(line)
  ? line.replace(/\{\d+\+?\}$/, () => `"${ascii(literal).replace(/[\\"]/g, "\\$&")}"`) : line

const fetchEntries = rows => {
  const entries = []
  let current
  for (const row of rows) {
    if (/^\* \d+ FETCH \(/i.test(row.line)) {
      if (current) entries.push(current)
      current = { line: wholeLine(row), literal: row.literal, literals: row.literal ? [{ line: row.line, literal: row.literal }] : [], depth: 0 }
    } else if (current) {
      current.line += " " + wholeLine(row)
      if (row.literal) { current.literal = row.literal; current.literals.push({ line: row.line, literal: row.literal }) }
    }
    if (current) {
      // A bracket in the name of a file ends nothing.
      const bare = row.line.replace(/"(?:[^"\\]|\\.)*"/g, "")
      current.depth += (bare.match(/\(/g) || []).length - (bare.match(/\)/g) || []).length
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
    arrived: Date.parse(row.line.match(/\bINTERNALDATE "([^"]+)"/i)?.[1]?.trim()) || null,
    literal: row.literal,
    literals: row.literals,
  })).filter(row => Number.isSafeInteger(row.uid) && row.uid > 0)
}

// A short answer can also come in quotes.
const fetchLiteral = (row, section) => {
  const named = line => line.match(/\bBODY\[([^\]]+)\](?:<\d+>)?\s*\{\d+\+?\}$/i)?.[1]?.toUpperCase()
  const literal = row?.literals?.find(item => named(item.line) === section.toUpperCase())?.literal
  if (literal) return literal
  const quoted = row?.line.match(new RegExp(`\\bBODY\\[${section.replace(/\W/g, "\\$&")}\\](?:<\\d+>)?\\s+"((?:[^"\\\\]|\\\\.)*)"`, "i"))
  return quoted ? encoder.encode(quoted[1].replace(/\\(.)/g, "$1")) : undefined
}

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

// What a message is made of: its text, the pictures embedded in it, and every other file.
function bodyParts(structure) {
  const text = [], inline = [], files = []
  let omitted = false
  const visit = (node, section = "", related = false) => {
    if (!Array.isArray(node)) return
    if (Array.isArray(node[0])) {
      let count = 0
      while (Array.isArray(node[count])) count++
      const childRelated = related || String(node[count] || "").toLowerCase() === "related"
      for (let i = 0; i < count; i++) visit(node[i], section ? `${section}.${i + 1}` : String(i + 1), childRelated)
      return
    }
    const type = String(node[0] || "").toLowerCase(), subtype = String(node[1] || "").toLowerCase()
    // iCloud describes a part without anything in it as ().
    if (!type) return
    // Text adds its number of lines here, and an email inside an email adds what that one is made of.
    const nested = type === "message" && subtype === "rfc822", details = node[type === "text" ? 9 : nested ? 11 : 8]
    const disposition = Array.isArray(details) ? String(details[0] || "").toLowerCase() : ""
    const part = { node, section: section || "1", type, subtype, nested, size: node[6], encoding: String(node[5] || ""), disposition, names: Array.isArray(details?.[1]) ? details[1] : [] }
    if (type === "text" && (subtype === "plain" || subtype === "html") && disposition !== "attachment") {
      if (text.length < MAX_TEXT_PARTS) text.push(part)
      else omitted = true
    } else if (related && type === "image" && ["png", "jpeg", "gif", "webp"].includes(subtype) &&
        safeMimeValue(node[3]) && node[3] && disposition !== "attachment" &&
        Number.isSafeInteger(node[6]) && node[6] > 0 && node[6] <= MAX_INLINE_PART && inline.length < MAX_INLINE_PARTS) inline.push(part)
    else if (files.length < MAX_FILE_PARTS) files.push(part)
    else omitted = true
  }
  visit(structure)
  return { text, inline, files, omitted }
}

const parameters = list => {
  let value = ""
  for (let i = 0; i + 1 < list.length; i += 2) {
    if (!safeMimeValue(list[i]) || !safeMimeValue(list[i + 1])) continue
    // A name in parts, or with its alphabet in front, never has quotes around it.
    value += `; ${list[i]}=${list[i].endsWith("*") && /^[^\s";]+$/.test(list[i + 1]) ? list[i + 1] : mimeParameter(list[i + 1])}`
  }
  return value
}

function fallbackPartHeader(part) {
  const { node, names, disposition } = part
  let value = `Content-Type: ${part.type}/${part.subtype}${parameters(Array.isArray(node[2]) ? node[2] : [])}\r\n`
  if (safeMimeValue(node[5])) value += `Content-Transfer-Encoding: ${node[5]}\r\n`
  if (safeMimeValue(node[3]) && node[3]) value += `Content-ID: ${/^<.*>$/.test(node[3]) ? node[3] : `<${node[3]}>`}\r\n`
  if (disposition) value += `Content-Disposition: ${disposition}${parameters(names)}\r\n`
  return encoder.encode(value)
}

const crlf = encoder.encode("\r\n")

// The lines of a header whose names pass, each with the lines that continue it
function headerLines(header, pass) {
  const lines = []
  let keep = false
  for (let at = 0; at < header.length;) {
    let end = at
    while (end < header.length && !(header[end] === 13 && header[end + 1] === 10)) end++
    if (end === at) break
    const line = header.subarray(at, end), start = String.fromCharCode(...line.subarray(0, 100))
    if (!/^[ \t]/.test(start)) keep = pass(/^[^\s:]+/.exec(start)?.[0].toLowerCase() ?? "")
    if (keep) lines.push(line, crlf)
    at = end + 2
  }
  return lines
}

const rebuiltHeader = (header, contentType) => [
  ...headerLines(header, name => !["content-type", "content-transfer-encoding", "content-disposition", "mime-version"].includes(name)),
  encoder.encode(`MIME-Version: 1.0\r\nContent-Type: ${contentType}\r\n\r\n`)]

function joinBytes(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(size)
  let at = 0
  for (const part of parts) { result.set(part, at); at += part.length }
  return result
}

const structureOf = uids => `UID FETCH ${uids} (UID BODYSTRUCTURE BODY.PEEK[HEADER]<0.${MAX_HEADER}>)`

// A message that is too large to load whole: its text, its small embedded pictures, and the name of every other file.
// It comes back looking like an ordinary message, so there is one way to read mail. Where a file would be, a ticket says where to get it.
async function fetchOutline(imap, uid, entry, budget = MAX_BODY_TOTAL) {
  const header = fetchLiteral(entry, "HEADER")
  if (!header || header.length > MAX_HEADER) throw cleanError()
  const structure = parseBodyStructure(entry.line), { text, inline, files, omitted } = bodyParts(structure)
  const whole = text.reduce((sum, part) => sum + Math.min(part.size || 0, MAX_LITERAL), 0)
  // In a busy check, the text can wait until there is room for all of it.
  if (whole > budget && budget < MAX_BODY_TOTAL) return { raw: header, headerOnly: true, hasAttachments: files.length > 0 }
  const html = text.some(part => part.subtype === "html"), words = [], pictures = []
  let left = budget, room = MAX_INLINE_TOTAL, truncated = omitted
  for (const part of text) {
    const size = Number.isSafeInteger(part.size) && part.size >= 0 ? part.size : MAX_LITERAL
    part.count = Math.min(size, MAX_LITERAL, left)
    left -= part.count
    if (part.count < size) truncated = true
    if (part.count || !size) words.push(part)
  }
  for (const part of inline) {
    if (!html || part.size > Math.min(room, left)) { files.push(part); continue }
    part.count = part.size
    room -= part.size
    left -= part.size
    pictures.push(part)
  }
  if (!words.length && !pictures.length && !files.length) throw cleanError()
  // A message with a single part has no header of its own for it.
  const single = !Array.isArray(structure[0])
  const requests = [...words, ...pictures, ...files].flatMap(part => [...(single ? [] : [`BODY.PEEK[${part.section}.MIME]<0.${MAX_HEADER}>`]),
    ...(part.count ? [`BODY.PEEK[${part.section}]<0.${part.count}>`] : [])])
  const fetched = requests.length ? (await imap.fetch(`UID FETCH ${uid} (UID ${requests.join(" ")})`)).find(row => row.uid === uid) : { line: "" }
  if (!fetched) throw cleanError()
  const headerOf = (part, pass = () => true) => {
    const own = headerLines(single ? header : fetchLiteral(fetched, `${part.section}.MIME`) ?? crlf, name => name.startsWith("content-"))
    return joinBytes(headerLines(own.length ? joinBytes(own) : fallbackPartHeader(part), pass))
  }
  const boundary = `pigeon-${uid}-${crypto.randomUUID().replaceAll("-", "")}`, inner = boundary + "-text", token = crypto.randomUUID()
  const parts = [], line = value => encoder.encode(value + "\r\n"), add = (edge, head, content) => parts.push(line("--" + edge), head, crlf, content, crlf)
  if (words.length) {
    parts.push(line("--" + boundary), line(`Content-Type: multipart/alternative; boundary="${inner}"\r\n`))
    for (const part of words) {
      const content = part.count ? fetchLiteral(fetched, part.section)?.subarray(0, part.count) : new Uint8Array(0)
      if (!content) throw cleanError()
      add(inner, headerOf(part), content)
    }
    parts.push(line(`--${inner}--`))
  }
  for (const part of pictures) {
    const content = fetchLiteral(fetched, part.section)
    // Fewer bytes than announced means that it ends there.
    if (content?.length) add(boundary, headerOf(part), content)
    else files.push(part)
  }
  files.forEach((part, i) => {
    let head = headerOf(part, name => name !== "content-transfer-encoding" && !(part.nested && name === "content-disposition"))
    // An email inside this one is a file, called after its subject if it has no name.
    if (part.nested) {
      const own = parameters(part.names), subject = part.node[7]?.[1]
      head = joinBytes([head, line("Content-Disposition: attachment" + (/filename/i.test(own) ? own : parameters(["filename", (safeMimeValue(subject) && subject || "Message") + ".eml"])))])
    }
    add(boundary, head, encoder.encode(`${token}.${i}`))
  })
  parts.push(line(`--${boundary}--`))
  return { raw: joinBytes([...rebuiltHeader(header, `multipart/related; boundary="${boundary}"`), ...parts]),
    outline: { token, files: files.map(({ section, encoding, size }) => ({ section, encoding, size: Number.isSafeInteger(size) ? size : 0 })) },
    ...(truncated ? { truncated: true } : {}) }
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
  const entry = (await imap.fetch(structureOf(uid), MAX_SEARCH_LINE)).find(row => row.uid === uid)
  return { ...message, ...await fetchOutline(imap, uid, entry) }
}

// Turns what a mail server sends for a file back into the file, in whatever pieces it arrives.
export function fileDecoder(encoding) {
  const kind = String(encoding || "").trim().toLowerCase(), none = new Uint8Array(0)
  let rest = kind === "base64" ? "" : none
  if (kind === "base64") {
    // One letter more than whole groups of four says nothing.
    const decode = text => Uint8Array.fromBase64(text.length % 4 === 1 ? text.slice(0, -1) : text.padEnd(Math.ceil(text.length / 4) * 4, "="))
    return {
      push(bytes) {
        // Some programs join several finished pieces, so an equals sign can also come in the middle.
        const finished = (rest + ascii(bytes).replace(/[^A-Za-z\d+/=]+/g, "")).split(/=+/), last = finished.pop(), whole = last.length - last.length % 4
        rest = last.slice(whole)
        const pieces = [...finished.map(decode), decode(last.slice(0, whole))]
        return pieces.length > 1 ? joinBytes(pieces) : pieces[0]
      },
      end: () => decode(rest),
    }
  }
  if (kind === "quoted-printable") return {
    push(bytes) {
      const all = joinBytes([rest, bytes]), out = new Uint8Array(all.length)
      let size = 0, i = 0
      for (; i < all.length; i++) {
        if (all[i] !== 61) { out[size++] = all[i]; continue }
        // The two letters after the sign may still be on their way.
        if (i + 2 >= all.length) break
        const pair = String.fromCharCode(all[i + 1], all[i + 2])
        if (/^[\da-f]{2}$/i.test(pair)) { out[size++] = parseInt(pair, 16); i += 2 }
        else if (pair === "\r\n") i += 2
        else if (all[i + 1] === 10) i++
        else out[size++] = 61
      }
      rest = all.slice(i)
      return out.subarray(0, size)
    },
    end: () => rest[0] === 61 && (rest.length === 1 || rest[1] === 13 || rest[1] === 10) ? none : rest,
  }
  return { push: bytes => bytes, end: () => none }
}

// Files of one message, one after another over the same connection. `take` gets the bytes as they arrive, and decides how fast that is.
async function fetchPartsOnImap(imap, uidValidity, uid, parts, take) {
  if (uidValidity !== imap.uidValidity || !Number.isSafeInteger(uid) || uid < 1 ||
      parts.some(({ section }) => !/^\d+(?:\.\d+)*$/.test(section))) throw cleanError()
  imap.room = Infinity
  for (const [index, { section, encoding }] of parts.entries()) {
    const decoder = fileDecoder(encoding), tag = `A${++imap.tag}`, hand = async bytes => { if (bytes.length) await take(bytes, index) }
    let found = false
    await imap.send(`${tag} UID FETCH ${uid} (UID BODY.PEEK[${section}])`)
    for (let line = ""; !line.startsWith(tag + " ");) {
      line = ascii(await imap.line(MAX_SEARCH_LINE))
      const literal = line.match(/\{(\d+)\+?\}$/), quoted = line.match(/\bBODY\[[\d.]+\]\s+"((?:[^"\\]|\\.)*)"/i)
      if (literal && /\bBODY\[/i.test(line)) await imap.drain(Number(literal[1]), chunk => hand(decoder.push(chunk)))
      else if (literal) await imap.exact(Number(literal[1]))
      else if (quoted) await hand(decoder.push(encoder.encode(quoted[1].replace(/\\(.)/g, "$1"))))
      found ||= !!(literal || quoted) && /\bBODY\[/i.test(line)
      if (line.startsWith(tag + " ") && !okTag(line, tag)) throw cleanError("refused UID FETCH")
    }
    // The message left the inbox in the meantime.
    if (!found) throw cleanError("gone")
    await hand(decoder.end())
  }
}

const validDate = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

async function listInboxSinceOnImap(imap, since) {
  if (!validDate(since)) throw cleanError()
  const [, year, month, day] = since.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const rows = await imap.command(`UID SEARCH SINCE ${Number(day)}-${months[Number(month) - 1]}-${year}`, MAX_SEARCH_LINE)
  return { uidValidity: imap.uidValidity, uids: searchedUids(rows) }
}

const searchedUids = rows => {
  const line = rows.find(row => /^\* SEARCH(?: |$)/i.test(row.line))?.line
  const uids = line ? line.slice(8).trim().split(/\s+/).filter(Boolean).map(Number) : []
  if (uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  return [...new Set(uids)].sort((a, b) => b - a)
}

async function downloadMessages(imap, metadata, knownUids = new Set()) {
  const messages = metadata.map(row => ({
    uid: row.uid, unseen: !/\\Seen/i.test(row.flags), starred: /\\Flagged/i.test(row.flags),
    ...(knownUids.has(row.uid) ? {} : { raw: null }),
  }))
  const found = new Map(messages.map(message => [message.uid, message])), whole = [], large = []
  let size = 0, budget = MAX_OUTLINE_TOTAL
  for (const row of metadata) {
    if (knownUids.has(row.uid)) continue
    const fits = row.size <= MAX_LITERAL && size + row.size <= MAX_BODY_TOTAL
    if (fits) size += row.size
    ;(fits ? whole : large).push(row.uid)
  }
  for (let i = 0; i < whole.length; i += 4) {
    const rows = await imap.fetch(`UID FETCH ${whole.slice(i, i + 4).join(",")} (UID BODY.PEEK[])`)
    for (const row of rows) if (row.literal && found.has(row.uid)) found.get(row.uid).raw = row.literal
  }
  for (let i = 0; i < large.length; i += 10) {
    for (const entry of await imap.fetch(structureOf(large.slice(i, i + 10).join(",")), MAX_SEARCH_LINE)) {
      const message = found.get(entry.uid)
      if (!message) continue
      // One message the server describes badly must not stop the others.
      const outline = await fetchOutline(imap, entry.uid, entry, budget).catch(err => { if (["timeout", "connection"].includes(err.reason)) throw err })
      if (outline?.outline) budget -= outline.raw.length
      if (outline) Object.assign(message, outline)
    }
  }
  // One message the server cannot hand over must not stop the others. Ask for its headers, and try again next time if there are none.
  for (const uid of [...whole, ...large]) {
    if (found.get(uid).raw !== null) continue
    const raw = (await imap.fetch(`UID FETCH ${uid} (UID BODY.PEEK[HEADER]<0.${MAX_HEADER}>)`)).find(row => row.uid === uid)?.literal
    if (raw) Object.assign(found.get(uid), { raw, headerOnly: true })
  }
  return messages.filter(msg => msg.raw !== null)
}

// Another mail app has deleted these. It only has not cleaned up yet.
const isHere = row => !/\\Deleted\b/i.test(row.flags)

async function fetchInboxByUIDsOnImap(imap, uidValidity, uids) {
  if (uidValidity !== imap.uidValidity || !Array.isArray(uids) || uids.length < 1 || uids.length > 12 ||
      uids.some(uid => !Number.isSafeInteger(uid) || uid < 1)) throw cleanError()
  const requested = new Set(uids)
  const metadata = fetchEntries(await imap.command(`UID FETCH ${[...requested].join(",")} (UID FLAGS RFC822.SIZE)`))
    .filter(row => requested.has(row.uid) && isHere(row)).sort((a, b) => b.uid - a.uid)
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
  if (low === first) return latest
  // What another mail app deleted but did not clean up yet never moves the cursor. Skip a stretch that holds nothing else.
  for (;; low += limit) {
    const end = Math.min(low + limit - 1, imap.exists), rows = await metadata(`${low}:${end}`)
    if (end === imap.exists || rows.some(isHere)) return rows
  }
}

// Where archived, deleted and sent mail goes. Servers mark these folders, because every provider and language has its own names.
// iCloud marks its trash, “Deleted Messages”, but not its archive. The names are for folders without a mark.
const folders = {
  archive: { marks: ["\\archive", "\\all"], names: ["Archive", "[Gmail]/All Mail"] },
  trash: { marks: ["\\trash"], names: ["Deleted Messages", "Trash", "[Gmail]/Trash"] },
  sent: { marks: ["\\sent"], names: ["Sent Messages", "Sent", "Sent Items", "Sent Mail", "[Gmail]/Sent Mail"] },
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

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const two = value => String(value).padStart(2, "0")
const stamp = at => { const d = new Date(at); return `${two(d.getUTCDate())}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000` }

// Puts a copy of a sent message where the owner looks for it. Returns false if the provider already did.
async function saveSentOnImap(imap, { messageID, date, size, pieces }) {
  const folder = await folderFor(imap, folders.sent)
  await imap.command("EXAMINE " + folder)
  // A server that cannot search headers says so. Then the copy goes in without asking.
  const found = await imap.command(`UID SEARCH HEADER Message-ID ${quote(messageID)}`, MAX_SEARCH_LINE).catch(err => { if (!err.line) throw err; return [] })
  if (found.some(({ line }) => /^\* SEARCH \d/i.test(line))) return false
  imap.patience = 60_000
  await imap.append(folder, stamp(date), size, pieces)
  return true
}

// Date, sender and subject of everything in the inbox, to recognize messages that got new numbers.
async function fetchIdentitiesOnImap(imap) {
  const messages = []
  let listed = 0
  imap.room = 64 * 1024 * 1024
  imap.patience = 30_000
  for (let last = imap.exists; last > 0; last -= 500) {
    const rows = await imap.fetch(`FETCH ${Math.max(1, last - 499)}:${last} (UID FLAGS BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])`)
    listed += rows.length
    for (const row of rows) if (row.literal && isHere(row)) messages.push({ uid: row.uid, header: row.literal })
  }
  // What is missing from this list counts as gone, so half a list is worse than none. The next check asks again.
  // A server that says it can't hand over a few damaged ones will never do so.
  if (listed < imap.exists - (imap.partial ? 20 : 0)) throw cleanError("incomplete")
  return { uidValidity: imap.uidValidity, messages }
}

export const createImapAdapter = connector => ({
  verifyImap: account => create(account, connector, async () => true),
  fetchInbox: (account, limit = 40, known = [], cursor) => create(account, connector, async imap => {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGES) throw cleanError()
    if (!Array.isArray(known)) throw cleanError()
    const { uidValidity } = imap
    if (!imap.exists) return { uidValidity, messages: [] }
    // The provider gave everything in this inbox a new number.
    if (known.length && cursor?.validity && cursor.validity !== uidValidity) return { uidValidity, messages: [], renumbered: true }
    const metadata = await inboxWindow(imap, limit, cursor)
    // A burst comes oldest first. Then the newest mail follows right away, not with the next regular check.
    const more = !imap.partial && metadata.length > 0 && metadata[0].sequence < imap.exists
    const rows = new Map(known.filter(row => row?.validity === uidValidity).map(row => [Number(row.uid), row])), knownUids = new Set(rows.keys())
    // A sequence window moving forward says nothing about older UIDs. Ask
    // the provider about the cached UIDs outside this window before pruning.
    const recent = new Set(metadata.map(row => row.uid))
    const older = [...knownUids].filter(uid => !recent.has(uid) && Number.isSafeInteger(uid) && uid > 0)
    for (let i = 0; i < older.length; i += 250) {
      const ids = older.slice(i, i + 250)
      metadata.push(...(await imap.fetch(`UID FETCH ${ids.join(",")} (UID FLAGS${cursor?.measure ? " RFC822.SIZE" : ""})`)).filter(row => ids.includes(row.uid)))
    }
    const messages = await downloadMessages(imap, metadata.filter(isHere), knownUids)
    // Until December 23, 2026, Pigeon believed the clock of the sender. Mail from the future would stay on top for good.
    const early = messages.filter(({ uid }) => rows.get(uid)?.date > Date.now() + 86400000)
    if (early.length) for (const { uid, arrived } of await imap.fetch(`UID FETCH ${early.map(message => message.uid).join(",")} (UID INTERNALDATE)`)) {
      const message = early.find(message => message.uid === uid)
      if (message && arrived) message.date = arrived
    }
    // Until then, large messages were also saved without their files. Searching a big mailbox for them takes too long, so their sizes come with the flags.
    const large = cursor?.measure ? metadata.filter(row => row.size > MAX_LITERAL).map(row => row.uid) : undefined
    // The connection broke in the middle of a delete here. The copy is safe in its folder, so finish it. Everything else is known by now, so this may fail.
    const unfinished = metadata.filter(row => !isHere(row) && rows.get(row.uid)?.leaving).map(row => row.uid)
    if (unfinished.length && imap.capabilities.includes("UIDPLUS")) await imap.command("UID EXPUNGE " + unfinished.join(",")).catch(() => {})
    // After a NO, a message without an answer may still be there.
    return { uidValidity, messages, ...(more ? { more } : {}), ...(large ? { large } : {}), ...(imap.partial ? { partial: true } : {}) }
  }),
  fetchIdentities: account => create(account, connector, fetchIdentitiesOnImap),
  listInboxSince: (account, since) => create(account, connector, imap => listInboxSinceOnImap(imap, since)),
  fetchInboxByUIDs: (account, uidValidity, uids) => create(account, connector, imap => fetchInboxByUIDsOnImap(imap, uidValidity, uids)),
  fetchHeaders: (account, uidValidity, uids) => create(account, connector, imap => fetchHeadersOnImap(imap, uidValidity, uids)),
  fetchImapBody: (account, uidValidity, uid) => create(account, connector, imap => fetchImapBodyOnImap(imap, uidValidity, uid)),
  fetchParts: (account, uidValidity, uid, parts, take) => create(account, connector, imap => fetchPartsOnImap(imap, uidValidity, uid, parts, take)),
  saveSent: (account, message) => create(account, connector, imap => saveSentOnImap(imap, message)),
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
export const fetchIdentities = account => production.fetchIdentities(account)
export const fetchParts = (account, uidValidity, uid, parts, take) => production.fetchParts(account, uidValidity, uid, parts, take)
export const saveSent = (account, message) => production.saveSent(account, message)
export const updateFlags = (account, uidValidity, uids, changes) => production.updateFlags(account, uidValidity, uids, changes)
