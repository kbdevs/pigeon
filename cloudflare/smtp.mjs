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

function encodeSubject(subject) {
  safeHeader(subject, "subject")
  return /^[\x20-\x7e]*$/u.test(subject) ? subject : `=?UTF-8?B?${BufferlessBase64(encoder.encode(subject))}?=`
}

function BufferlessBase64(bytes) {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64Lines(text) {
  const encoded = BufferlessBase64(encoder.encode(text))
  return encoded.match(/.{1,76}/gu)?.join("\r\n") || ""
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

function makeMessage(account, draft, groups, from) {
  const fields = draft.fields
  if (typeof fields.body !== "string") throw new Error("Invalid message body")
  const headers = [
    `From: ${from}`,
    groups.to.length ? `To: ${groups.to.join(", ")}` : null,
    groups.cc.length ? `Cc: ${groups.cc.join(", ")}` : null,
    `Subject: ${encodeSubject(fields.subject)}`,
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
  if (!draft.trackingURL) return head + part("plain", fields.body)
  const boundary = "pigeon-" + crypto.randomUUID()
  const { plain, html } = trackedBody(draft)
  return head + 'Content-Type: multipart/alternative; boundary="' + boundary + '"\r\n\r\n' +
    "--" + boundary + "\r\n" + part("plain", plain) +
    "--" + boundary + "\r\n" + part("html", html) + "--" + boundary + "--\r\n"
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
    let pending = ""
    const readLine = async () => {
      while (true) {
        const end = pending.indexOf("\n")
        if (end >= 0) {
          const line = pending.slice(0, end).replace(/\r$/u, "")
          pending = pending.slice(end + 1)
          return line
        }
        const { value, done } = await withTimeout(reader.read(), ms)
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
    await write(`${BufferlessBase64(encoder.encode(account.address))}\r\n`)
    await expect([334])
    await write(`${BufferlessBase64(encoder.encode(account.password))}\r\n`)
    const auth = await response()
    if (auth.code !== 235) {
      const error = new Error("SMTP authentication failed")
      error.smtpCode = auth.code
      throw error
    }
    await operation({ write, expect })
    await write("QUIT\r\n").catch(() => {})
    return true
  } catch (error) {
    if (error?.uncertain) throw Object.assign(new Error("SMTP delivery unknown"), { uncertain: true })
    if (error?.message === "SMTP operation timed out") throw new Error("SMTP connection timed out")
    if (error?.message === "SMTP authentication failed") throw error
    if (error?.message === "Invalid SMTP account" || /^Invalid message|^Message has no recipients|^Invalid subject|^Invalid parent id|^Invalid reference|^Invalid message body/u.test(error?.message || "")) throw error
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
  const message = makeMessage(account, draft, groups, from)
  return session(account, async ({ write, expect }) => {
    await write(`MAIL FROM:<${from}>\r\n`)
    await expect([250])
    for (const recipient of recipients) {
      await write(`RCPT TO:<${recipient}>\r\n`)
      await expect([250, 251])
    }
    await write("DATA\r\n")
    await expect([354])
    try {
      await write(message.replace(/^\./gmu, "..") + ".\r\n")
      await expect([250])
    } catch (error) {
      if (!error.smtpCode) error.uncertain = true
      throw error
    }
  }, options.connect || defaultConnect, options.timeoutMs || timeoutMs)
}
