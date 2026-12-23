import { validEmail } from "./address.mjs"
import { trackedBody } from "./tracked-body.mjs"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const timeoutMs = 15000

async function defaultConnect(host, port) {
  const { connect } = await import("cloudflare:sockets")
  return connect({ hostname: host, port }, { secureTransport: port === 465 ? "on" : "starttls" })
}

function validateAccount(account) {
  if (!account || typeof account !== "object" || typeof account.smtpHost !== "string" ||
      !account.smtpHost || /[\s\x00-\x1f\x7f]/u.test(account.smtpHost) ||
      ![465, 587].includes(account.smtpPort) || !validEmail(account.address) ||
      (account.provider === "icloud" && account.alias != null && account.alias !== "" && !validEmail(account.alias)) ||
      typeof account.provider !== "string" || typeof account.password !== "string" ||
      !account.password || /[\x00-\x1f\x7f]/u.test(account.password)) throw new Error("Invalid SMTP account")
}

function safeHeader(value, name) {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/u.test(value)) throw new Error(`Invalid ${name}`)
  return value
}

/** Some subjects arrive with a tab or a line break in them. A header has one line, so they become spaces. */
export const oneLine = value => value.replace(/[\x00-\x1f\x7f]+/gu, " ")

function encodeWords(text) {
  const line = oneLine(text)
  return /^[\x20-\x7e]*$/u.test(line) ? line : `=?UTF-8?B?${base64(encoder.encode(line))}?=`
}

function sender({ name, from }) {
  const words = oneLine(name ?? "").trim()
  if (!words) return from
  return (/^[\x20-\x7e]+$/u.test(words) ? `"${words.replace(/["\\]/gu, "\\$&")}"` : encodeWords(words)) + ` <${from}>`
}

export function base64(bytes) {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64Lines(text) {
  const encoded = base64(encoder.encode(text))
  return encoded.match(/.{1,76}/gu)?.join("\r\n") || ""
}

// Parts of base64 as lines of 76 letters, whatever length they arrive in
async function* wrapped(parts) {
  let rest = ""
  for await (const part of parts) {
    const text = rest + part, whole = text.length - text.length % 76
    if (whole) yield text.slice(0, whole).replace(/.{76}/gu, "$&\r\n")
    rest = text.slice(whole)
  }
  if (rest) yield rest + "\r\n"
}

export function fileHead({ name, mime }) {
  if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u.test(mime) || typeof name !== "string" || /[\x00-\x1f\x7f"\\]/u.test(name)) throw new Error("Invalid message file")
  const head = (type, disposition) => `Content-Type: ${mime}; name="${type}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; ${disposition}\r\n\r\n`
  if (/^[\x20-\x7e]*$/u.test(name)) return head(name, `filename="${name}"`)
  // Programs read one or the other. A line may not be longer than 998 letters.
  let exact = ""
  for (const letter of name) {
    const next = encodeURIComponent(letter).replace(/['()*]/gu, sign => "%" + sign.charCodeAt(0).toString(16).toUpperCase())
    if (exact.length + next.length > 900) break
    exact += next
  }
  return head(`=?UTF-8?B?${base64(encoder.encode(name))}?=`, "filename*=UTF-8''" + exact)
}

function cleanRecipients(draft) {
  const fields = draft?.fields
  if (!fields || !Array.isArray(fields.to) || !Array.isArray(fields.cc) || !Array.isArray(fields.bcc))
    throw new Error("Invalid message recipients")
  const groups = { to: fields.to, cc: fields.cc, bcc: fields.bcc }
  for (const addresses of Object.values(groups)) {
    if (addresses.some(address => !validEmail(address))) throw new Error("Invalid message recipient")
  }
  const recipients = [...groups.to, ...groups.cc, ...groups.bcc]
  if (!recipients.length) throw new Error("Message has no recipients")
  return { groups, recipients }
}

function cleanFrom(account, draft) {
  const from = draft?.from || account.address
  if (!validEmail(from) || (from !== account.address && !(account.provider === "icloud" && account.alias && from === account.alias)))
    throw new Error("Invalid message sender")
  return from
}

/** An ID and a date of our own, so the copy in Sent is the same message. iCloud drops IDs with a long first half or an incomplete domain. */
export const newIdentity = from => ({ messageID: `<${crypto.randomUUID().replaceAll("-", "")}@${new URL("https://" + from.split("@").at(-1)).hostname}>`, date: Date.now() })

// The message in pieces that end with a line, so a large one never has to fit into memory at once
async function* makeMessage(draft, groups, from) {
  const fields = draft.fields
  if (typeof fields.body !== "string") throw new Error("Invalid message body")
  if (typeof fields.subject !== "string") throw new Error("Invalid subject")
  const headers = [
    `From: ${sender({ name: draft.name, from })}`,
    groups.to.length ? `To: ${groups.to.join(", ")}` : null,
    groups.cc.length ? `Cc: ${groups.cc.join(", ")}` : null,
    // Only the copy in Sent says who else got it.
    draft.copy && groups.bcc.length ? `Bcc: ${groups.bcc.join(", ")}` : null,
    `Subject: ${encodeWords(fields.subject)}`,
    draft.date ? `Date: ${new Date(draft.date).toUTCString().replace("GMT", "+0000")}` : null,
    draft.messageID ? `Message-ID: ${safeHeader(draft.messageID, "message id")}` : null,
    "MIME-Version: 1.0",
  ].filter(Boolean)
  if (draft.parent_id != null) headers.push(`In-Reply-To: ${safeHeader(draft.parent_id, "parent id")}`)
  if (draft.refs != null) {
    if (!Array.isArray(draft.refs)) throw new Error("Invalid message references")
    if (draft.refs.length) headers.push(`References: ${draft.refs.map(ref => safeHeader(ref, "reference")).join(" ")}`)
  }
  const part = (type, text) => "Content-Type: text/" + type + "; charset=UTF-8\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\n" + base64Lines(text.replace(/\r\n?|\n/g, "\r\n")) + "\r\n"
  const head = headers.join("\r\n") + "\r\n"
  const several = (type, make) => {
    const boundary = "pigeon-" + crypto.randomUUID()
    return make(`Content-Type: multipart/${type}; boundary="${boundary}"\r\n\r\n`, `--${boundary}\r\n`, `--${boundary}--\r\n`)
  }
  // Opening the copy in Sent must not count as the first open.
  const text = !draft.trackingURL || draft.copy ? part("plain", fields.body) : several("alternative", (open, next, close) =>
    open + next + part("plain", fields.body) + next + part("html", trackedBody(draft)) + close)
  const files = draft.files ?? []
  if (!files.length) return yield head + text
  yield* several("mixed", async function* (open, next, close) {
    yield head + open + next + text
    for (const file of files) {
      yield next + fileHead(file)
      yield* wrapped(file.read())
    }
    yield close
  })
}

/** The message for the Sent folder: how long it is, and its pieces. */
export async function sentCopy(draft) {
  const { groups } = cleanRecipients(draft), make = () => makeMessage({ ...draft, copy: true }, groups, draft.from)
  let size = 0
  for await (const piece of make()) size += encoder.encode(piece).length
  return { messageID: draft.messageID, date: draft.date, size, pieces: make() }
}

/** The whole message at once, for a provider that takes it that way. */
export async function wholeMessage(draft) {
  const pieces = []
  for await (const piece of makeMessage(draft, cleanRecipients(draft).groups, draft.from)) pieces.push(piece)
  return pieces.join("")
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("SMTP operation timed out")), ms) }),
  ]).finally(() => clearTimeout(timer))
}

async function session(account, operation, connect, ms) {
  validateAccount(account)
  let socket, reader, writer
  try {
    socket = await withTimeout(connect(account.smtpHost, account.smtpPort), ms)
    reader = socket.readable.getReader()
    writer = socket.writable.getWriter()
    let pending = "", patience = ms
    const readLine = async () => {
      while (true) {
        const end = pending.indexOf("\n")
        if (end >= 0) {
          const line = pending.slice(0, end).replace(/\r$/u, "")
          pending = pending.slice(end + 1)
          return line
        }
        const { value, done } = await withTimeout(reader.read(), patience)
        if (done) throw new Error("SMTP connection closed")
        pending += decoder.decode(value, { stream: true })
        if (pending.length > 65536) throw new Error("Invalid SMTP response")
      }
    }
    const response = async () => {
      let code
      let text = ""
      do {
        const line = await readLine()
        const match = /^(\d{3})([ -])(.*)$/u.exec(line)
        if (!match || (code && Number(match[1]) !== code)) throw new Error("Invalid SMTP response")
        code = Number(match[1])
        text = match[3]
        if (match[2] === " ") return { code, text }
      } while (true)
    }
    const write = async value => withTimeout(writer.write(encoder.encode(value)), ms)
    const expect = async allowed => {
      const result = await response()
      if (!allowed.includes(result.code)) {
        const error = new Error("SMTP server rejected the request")
        error.smtpCode = result.code
        throw error
      }
      return result
    }
    await expect([220])
    await write("EHLO pigeon\r\n")
    await expect([250])
    if (account.smtpPort === 587) {
      await write("STARTTLS\r\n")
      await expect([220])
      reader.releaseLock()
      writer.releaseLock()
      const secure = await withTimeout(socket.startTls(), ms)
      socket = secure
      pending = ""
      reader = socket.readable.getReader()
      writer = socket.writable.getWriter()
      await write("EHLO pigeon\r\n")
      await expect([250])
    }
    await write("AUTH LOGIN\r\n")
    await expect([334])
    await write(`${base64(encoder.encode(account.address))}\r\n`)
    await expect([334])
    await write(`${base64(encoder.encode(account.password))}\r\n`)
    const auth = await response()
    if (auth.code !== 235) {
      const error = new Error("SMTP authentication failed")
      error.smtpCode = auth.code
      throw error
    }
    await operation({ write, expect, allow: longer => { patience = Math.max(ms, longer) } })
    await write("QUIT\r\n").catch(() => {})
    return true
  } catch (error) {
    if (error?.uncertain) throw Object.assign(new Error("SMTP delivery unknown"), { uncertain: true })
    if (error?.message === "SMTP operation timed out") throw new Error("SMTP connection timed out")
    if (error?.message === "SMTP authentication failed") throw error
    if (error?.message === "Invalid SMTP account" || /^Invalid message|^Message has no recipients|^Invalid subject|^Invalid parent id|^Invalid reference|^Invalid message (?:body|file)/u.test(error?.message || "")) throw error
    throw new Error("SMTP connection or request failed")
  } finally {
    try { socket?.close?.() } catch {}
    try { socket?.dispose?.() } catch {}
    try { reader?.releaseLock() } catch {}
    try { writer?.releaseLock() } catch {}
  }
}

export async function verifySmtp(account, options = {}) {
  return session(account, async ({ write, expect }) => {
    if (account.provider === "icloud" && account.alias) {
      await write(`MAIL FROM:<${account.alias}>\r\n`)
      await expect([250])
      await write("RSET\r\n")
      await expect([250])
    }
  }, options.connect || defaultConnect, options.timeoutMs || timeoutMs)
}

export async function sendSmtp(account, draft, options = {}) {
  const from = cleanFrom(account, draft)
  const { groups, recipients } = cleanRecipients(draft)
  // What is wrong with the message itself comes out before anything is sent.
  const message = makeMessage(draft, groups, from), first = await message.next()
  return session(account, async ({ write, expect, allow }) => {
    await write(`MAIL FROM:<${from}>\r\n`)
    await expect([250])
    for (const recipient of recipients) {
      await write(`RCPT TO:<${recipient}>\r\n`)
      await expect([250, 251])
    }
    await write("DATA\r\n")
    await expect([354])
    let ended = false
    try {
      let waiting = first.value.replace(/^\./gmu, "..")
      for await (const piece of message) {
        if (waiting.length > 262144) {
          await write(waiting)
          waiting = ""
        }
        waiting += piece.replace(/^\./gmu, "..")
      }
      // Providers look at files before they answer.
      if (draft.files?.length) allow(90000)
      ended = true
      await write(waiting + ".\r\n")
      await expect([250])
    } catch (error) {
      // Without the last line, no provider delivers anything.
      if (ended && !error.smtpCode) error.uncertain = true
      throw error
    }
  }, options.connect || defaultConnect, options.timeoutMs || timeoutMs)
}
