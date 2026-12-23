import { validEmail } from "./address.mjs"
import { fileName, fileType } from "./files.mjs"
import { base64, fileHead, oneLine, wholeMessage } from "./smtp.mjs"
import { trackedBody } from "./tracked-body.mjs"

const API = "https://graph.microsoft.com/v1.0"
const MAX_MESSAGES = 40
// A free Worker may send 50 requests at a time, for every account and the sorter together.
const MAX_NEW = 10
const MAX_REQUESTS = 24
const MAX_MIME = 1024 * 1024
const MAX_MIME_TOTAL = 5 * 1024 * 1024
const MAX_GRAPH_BODY = 8 * 1024 * 1024
const MAX_OLD = 40
const MAX_PAGES = 5
const encoder = new TextEncoder()
// Why a request failed, as a fixed word or a status. Microsoft’s own text can quote an address, so it stops here.
const cleanError = (reason = "answer") => Object.assign(new Error("Outlook request failed"), { reason })

function authHeaders(token, extra = {}) {
  if (typeof token !== "string" || !token || token.length > 16384 || /[\x00-\x20\x7f]/u.test(token)) throw cleanError()
  return { authorization: `Bearer ${token}`, Prefer: 'IdType="ImmutableId"', ...extra }
}

async function request(fetcher, token, path, { timeout = 15000, ...init } = {}, allowMissing = false) {
  let response, reason = "connection"
  try {
    response = await fetcher(API + path, { ...init, headers: authHeaders(token, init.headers),
      signal: AbortSignal.timeout(timeout), redirect: "error" })
    if (response?.ok) return response
    if (allowMissing && response?.status === 404) return null
    reason = response?.status === 404 ? "gone" : response?.status === 429 ? "busy" : "refused " + response?.status
  } catch (err) { reason = err?.name === "TimeoutError" ? "timeout" : err?.reason ?? reason }
  const error = cleanError(reason)
  if (path === "/me/sendMail" && (!response || response.status >= 500 || response.status === 408))
    error.uncertain = true
  throw error
}

async function json(fetcher, token, path, init, allowMissing = false) {
  const response = await request(fetcher, token, path, init, allowMissing)
  try { return response ? await response.json() : null } catch { throw cleanError() }
}

// Up to 20 messages in one request. Each answer has its own status.
async function getBatch(fetcher, token, ids, select) {
  const requests = ids.map((id, index) => ({ id: String(index + 1), method: "GET",
    url: `/me/messages/${encodeURIComponent(id)}?$select=${select}`, headers: { Prefer: 'IdType="ImmutableId"' } }))
  const result = await json(fetcher, token, "/$batch", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requests }),
  })
  if (!Array.isArray(result?.responses)) throw cleanError()
  const responses = new Map(result.responses.map(item => [item.id, item]))
  return requests.map(({ id }) => responses.get(id))
}

function messageFlags(row) {
  if (!row || typeof row.id !== "string" || !row.id || typeof row.isRead !== "boolean") throw cleanError()
  return { uid: row.id, unseen: !row.isRead, starred: row.flag?.flagStatus === "flagged" }
}

function syntheticMime(row) {
  const header = value => String(value || "").replace(/[\r\n\x00-\x1f\x7f]/gu, " ").slice(0, 998)
  const sender = row.from?.emailAddress
  const date = row.receivedDateTime
  return encoder.encode([
    `Subject: ${header(row.subject)}`,
    sender?.address ? `From: ${header(sender.name)} <${header(sender.address)}>` : null,
    date ? `Date: ${header(date)}` : null,
    `X-Pigeon-Outlook-Header-Only: true`, "", "",
  ].filter(value => value !== null).join("\r\n"))
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

function graphMessagesPath(url) {
  let parsed
  try { parsed = new URL(url) } catch { throw cleanError() }
  if (parsed.origin !== new URL(API).origin || parsed.pathname !== "/v1.0/me/mailFolders/inbox/messages" || parsed.username || parsed.password)
    throw cleanError()
  return `${parsed.pathname.slice("/v1.0".length)}${parsed.search}`
}

async function readMime(fetcher, token, id, remaining) {
  const response = await request(fetcher, token, `/me/messages/${encodeURIComponent(id)}/$value`, {
    headers: { accept: "message/rfc822" },
  })
  const limit = Math.min(MAX_MIME, remaining)
  const declared = Number(response.headers?.get?.("content-length"))
  if (Number.isFinite(declared) && declared > limit) {
    try { await response.body?.cancel() } catch {}
    return null
  }
  if (!response.body?.getReader) {
    try {
      const bytes = new Uint8Array(await response.arrayBuffer())
      return bytes.length <= limit ? bytes : null
    } catch { throw cleanError() }
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) { await reader.cancel(); return null }
      chunks.push(value)
    }
  } catch { throw cleanError() }
  finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return bytes
}

async function boundedJson(response, limit) {
  if (!response.body?.getReader) throw cleanError()
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) { await reader.cancel(); throw cleanError() }
      chunks.push(value)
    }
  } catch { throw cleanError() }
  finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  try { return JSON.parse(new TextDecoder().decode(bytes)) } catch { throw cleanError() }
}

// What Microsoft says about a message, put together as an ordinary one, so there is one way to read mail. Where a file would be, a ticket says where to get it.
function bodyMime(row, files, token) {
  const body = row.body
  if (!body || typeof body.content !== "string" || !["text", "html"].includes(String(body.contentType).toLowerCase())) throw cleanError()
  const headers = [], seen = new Set()
  for (const item of Array.isArray(row.internetMessageHeaders) ? row.internetMessageHeaders : []) {
    const name = item?.name, value = item?.value
    if (typeof name !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) ||
        typeof value !== "string" || /[\r\n\x00-\x08\x0a-\x1f\x7f]/u.test(value) || value.length > 998 ||
        /^content-/iu.test(name) || ["mime-version", "transfer-encoding"].includes(name.toLowerCase())) continue
    headers.push(`${name}: ${value}`)
    seen.add(name.toLowerCase())
  }
  const person = item => {
    const { name, address } = item?.emailAddress ?? {}
    return validEmail(address) ? `"${oneLine(String(name || "")).slice(0, 200).replace(/["\\]/gu, "")}" <${address}>` : null
  }
  const people = list => (Array.isArray(list) ? list : []).slice(0, 200).map(person).filter(Boolean).join(",\r\n ")
  // Mail from another Outlook account can come without the headers it traveled with.
  for (const [name, value] of [["Subject", oneLine(String(row.subject || "")).slice(0, 998)], ["From", person(row.from)], ["To", people(row.toRecipients)],
    ["Cc", people(row.ccRecipients)], ["Reply-To", people(row.replyTo)], ["Message-ID", /^<[^<>\s]+>$/.test(row.internetMessageId ?? "") && row.internetMessageId],
    ["Date", typeof row.receivedDateTime === "string" && oneLine(row.receivedDateTime)]])
    if (!seen.has(name.toLowerCase()) && (value || name === "Subject")) headers.push(`${name}: ${value}`)
  const text = `Content-Type: text/${String(body.contentType).toLowerCase() === "html" ? "html" : "plain"}; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body.content}`
  const head = headers.join("\r\n") + "\r\nMIME-Version: 1.0\r\n"
  if (!files.length) return encoder.encode(head + text)
  const boundary = "pigeon-" + crypto.randomUUID()
  return encoder.encode(`${head}Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${text}\r\n` +
    files.map((file, i) => `--${boundary}\r\n${fileHead(file)}${base64(encoder.encode(`${token}.${i}`))}\r\n`).join("") + `--${boundary}--\r\n`)
}

// A message that is too large to load whole, or that Microsoft can’t convert
async function fetchOutline(fetcher, accessToken, id) {
  const path = `/me/messages/${encodeURIComponent(id)}`
  const row = await boundedJson(await request(fetcher, accessToken, path +
    "?$select=id,subject,from,toRecipients,ccRecipients,replyTo,receivedDateTime,internetMessageId,internetMessageHeaders,body,hasAttachments"), MAX_GRAPH_BODY)
  if (row?.id !== id) throw cleanError()
  // Pictures inside the text do not count as files there.
  const list = row.hasAttachments || /\bcid:/i.test(row.body?.content ?? "") ? await json(fetcher, accessToken, path + "/attachments?$select=id,name,contentType,size,isInline") : null
  const files = (Array.isArray(list?.value) ? list.value : []).filter(file => typeof file?.id === "string" && file.id &&
    // A link to a file in the cloud. The message says where it is.
    !/referenceAttachment$/i.test(file["@odata.type"] ?? "")).slice(0, 100).map(file => {
    // An email inside this one has no type of its own.
    const nested = /itemAttachment$/i.test(file["@odata.type"] ?? "")
    return { id: file.id, size: Number.isSafeInteger(file.size) ? file.size : 0, name: fileName((file.name || "Message") + (nested ? ".eml" : "")), mime: nested ? "message/rfc822" : fileType(file.contentType) }
  })
  const token = crypto.randomUUID()
  return { raw: bodyMime(row, files, token), outline: { token, files: files.map(({ id, size }) => ({ id, size, encoding: "" })) } }
}

// Whole if it is small, and otherwise its text and the names of its files
async function fetchMessage(fetcher, accessToken, id, remaining = MAX_MIME) {
  const raw = await readMime(fetcher, accessToken, id, remaining).catch(err => { if (err.reason === "gone") throw err; return null })
  return raw ? { raw } : fetchOutline(fetcher, accessToken, id)
}

// One message Microsoft cannot hand over must not stop the others. Then the list shows its subject and sender, and asks again later.
const describeMessage = (fetcher, accessToken, row, remaining) => fetchMessage(fetcher, accessToken, row.id, remaining).catch(() => ({ raw: syntheticMime(row), headerOnly: true }))

export async function fetchOutlookBody(accessToken, uid, fetcher = fetch) {
  if (typeof uid !== "string" || !uid || uid.length > 2048 || typeof fetcher !== "function") throw cleanError()
  return { uid, ...await fetchMessage(fetcher, accessToken, uid) }
}

// Files of one message, one after another. `take` gets the bytes as they arrive, and decides how fast that is.
export async function fetchOutlookFiles(accessToken, uid, ids, take, fetcher = fetch) {
  for (const [index, id] of ids.entries()) {
    const response = await request(fetcher, accessToken, `/me/messages/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(id)}/$value`, { timeout: 300000 })
    for await (const bytes of response.body ?? []) await take(bytes, index)
  }
}

export async function listOutlookSince(accessToken, since, fetcher = fetch) {
  if (!validDate(since) || typeof fetcher !== "function") throw cleanError()
  let path = `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since}T00:00:00Z`)}&$select=id&$top=100`
  const seen = new Set(), uids = new Set()
  while (path) {
    if (seen.has(path)) throw cleanError()
    seen.add(path)
    const page = await json(fetcher, accessToken, path)
    if (!Array.isArray(page?.value)) throw cleanError()
    for (const row of page.value) {
      if (typeof row?.id !== "string" || !row.id) throw cleanError()
      uids.add(row.id)
    }
    path = page["@odata.nextLink"] ? graphMessagesPath(page["@odata.nextLink"]) : null
  }
  return { uidValidity: "graph", uids: [...uids] }
}

export async function fetchOutlookByUIDs(accessToken, uids, fetcher = fetch) {
  if (!Array.isArray(uids) || uids.length > 12 || uids.some(uid => typeof uid !== "string" || !uid || uid.length > 2048) ||
      typeof fetcher !== "function") throw cleanError()
  const folder = await inboxId(fetcher, accessToken), ids = [...new Set(uids)], messages = []
  const answers = ids.length ? await getBatch(fetcher, accessToken, ids, "id,isRead,flag,parentFolderId,subject,from,receivedDateTime") : []
  let size = 0
  for (const [i, id] of ids.entries()) {
    const { status, body: row } = answers[i] ?? {}
    if (status === 404 || (status === 200 && row?.parentFolderId !== folder)) continue
    if (status !== 200 || row?.id !== id) throw cleanError("refused " + status)
    const content = await describeMessage(fetcher, accessToken, row, MAX_MIME_TOTAL - size)
    size += content.raw.length
    messages.push({ ...messageFlags(row), ...content })
  }
  return { uidValidity: "graph", messages }
}

const inboxId = async (fetcher, accessToken) => {
  const folder = await json(fetcher, accessToken, "/me/mailFolders/inbox?$select=id")
  if (typeof folder?.id !== "string") throw cleanError()
  return folder.id
}

// The headers of many messages at once. A message that is gone has none. One without an answer can be asked for again.
export async function fetchOutlookHeaders(accessToken, uids, fetcher = fetch) {
  const found = new Map()
  for (let start = 0; start < uids.length; start += 20) {
    const ids = uids.slice(start, start + 20)
    const responses = await getBatch(fetcher, accessToken, ids, "id,internetMessageHeaders")
    ids.forEach((id, i) => {
      const { status, body } = responses[i] ?? {}
      if (status !== 200 && status !== 404) return
      const headers = status === 200 && Array.isArray(body?.internetMessageHeaders) ? body.internetMessageHeaders : []
      found.set(id, headers.map(({ name, value }) => ({ key: String(name).toLowerCase(), value: String(value) })))
    })
  }
  return found
}

const nextPage = page => page["@odata.nextLink"] ? graphMessagesPath(page["@odata.nextLink"]) : null

// What is new, how everything Pigeon knows is marked now, and which of it is gone
export async function fetchOutlookInbox(accessToken, known = [], fetcher = fetch) {
  if (!Array.isArray(known) || typeof fetcher !== "function") throw cleanError()
  let asked = 0
  const counted = (...args) => { asked++; return fetcher(...args) }
  const list = async path => {
    const page = await json(counted, accessToken, path)
    if (!Array.isArray(page?.value)) throw cleanError()
    return page
  }
  const page = await list("/me/mailFolders/inbox/messages?$top=40&$orderby=receivedDateTime%20desc&$select=id,isRead,flag,subject,from,receivedDateTime")
  const knownIds = new Set(known.map(item => item?.uid).filter(id => typeof id === "string" && id))
  // After a burst, download the oldest unseen page first. The next sync
  // then reaches it as a known boundary, without losing the gap forever.
  let rows = page.value.slice(0, MAX_MESSAGES)
  if (knownIds.size && !rows.some(row => knownIds.has(row?.id))) {
    const seen = new Set()
    for (let path = nextPage(page); path;) {
      if (seen.has(path)) throw cleanError()
      seen.add(path)
      const more = await list(path)
      const boundary = more.value.findIndex(row => knownIds.has(row?.id))
      rows = rows.concat(boundary < 0 ? more.value : more.value.slice(0, boundary)).slice(-MAX_MESSAGES)
      path = boundary < 0 ? nextPage(more) : null
    }
  }
  const here = new Map(), missing = new Set(knownIds), note = row => { if (missing.delete(row?.id)) here.set(row.id, row) }
  page.value.forEach(note)
  // One request covers a thousand older messages.
  for (let path = "/me/mailFolders/inbox/messages?$top=1000&$orderby=receivedDateTime%20desc&$select=id,isRead,flag", i = 0; path && missing.size && i < MAX_PAGES; i++) {
    const older = await list(path)
    older.value.forEach(note)
    path = nextPage(older)
  }
  // Mail that arrives while the pages come in can push a message past them. Only a definite answer counts as gone, some at a time.
  const gone = new Set()
  if (missing.size) {
    const some = [...missing].map(id => [Math.random(), id]).sort(([a], [b]) => a - b).slice(0, MAX_OLD).map(([, id]) => id), folder = await inboxId(counted, accessToken)
    for (let start = 0; start < some.length; start += 20) {
      const ids = some.slice(start, start + 20), answers = await getBatch(counted, accessToken, ids, "id,isRead,flag,parentFolderId").catch(() => [])
      ids.forEach((id, i) => {
        const { status, body } = answers[i] ?? {}
        if (status === 404 || (status === 200 && typeof body?.parentFolderId === "string" && body.parentFolderId !== folder)) gone.add(id)
        else if (status === 200 && body?.parentFolderId === folder) here.set(id, body)
      })
    }
  }

  const messages = [], fresh = rows.filter(row => row?.id && !knownIds.has(row.id))
  let size = 0
  // Oldest first, so what is left for the next check is newer than everything Pigeon knows.
  while (fresh.length && messages.length < MAX_NEW && asked < MAX_REQUESTS - 3) {
    const row = fresh.pop(), item = messageFlags(row), content = await describeMessage(counted, accessToken, row, MAX_MIME_TOTAL - size)
    size += content.raw.length
    messages.push({ ...item, ...content })
  }
  return { uidValidity: "graph", messages: [...messages.reverse(), ...[...here.values()].map(messageFlags)], gone, asked, ...(fresh.length ? { more: true } : {}) }
}

export async function updateOutlookFlags(accessToken, uid, changes, fetcher = fetch) {
  if (typeof uid !== "string" || !uid || uid.length > 2048 || !changes || typeof changes !== "object" ||
      Array.isArray(changes) || typeof fetcher !== "function" || (changes.archive && changes.trash)) throw cleanError()
  const headers = { "content-type": "application/json" }
  if (changes.archive || changes.trash) {
    // Outlook may have erased it already. Then there is nothing left to do, and the next check takes it off the list.
    return json(fetcher, accessToken, `/me/messages/${encodeURIComponent(uid)}/move`, {
      method: "POST", headers, body: JSON.stringify({ destinationId: changes.archive ? "archive" : "deleteditems" }),
    }, true)
  }
  const body = {}
  if (typeof changes.unseen === "boolean") body.isRead = !changes.unseen
  if (typeof changes.starred === "boolean") body.flag = { flagStatus: changes.starred ? "flagged" : "notFlagged" }
  if (!Object.keys(body).length) throw cleanError()
  return json(fetcher, accessToken, `/me/messages/${encodeURIComponent(uid)}`, {
    method: "PATCH", headers, body: JSON.stringify(body),
  }, true)
}

export async function sendOutlook(accessToken, draft, fetcher = fetch) {
  const fields = draft?.fields
  if (typeof fetcher !== "function" || !fields || ![fields.to, fields.cc, fields.bcc].every(list => Array.isArray(list) &&
      list.length <= 100 && list.every(validEmail)) || typeof fields.subject !== "string" || fields.subject.length > 998 || typeof fields.body !== "string" || encoder.encode(fields.body).length > 500000)
    throw cleanError()
  const recipients = list => list.map(address => ({ emailAddress: { address } }))
  const body = draft.trackingURL ? { contentType: "HTML", content: trackedBody(draft) } : { contentType: "Text", content: fields.body }
  const message = { subject: oneLine(fields.subject), body,
    toRecipients: recipients(fields.to), ccRecipients: recipients(fields.cc), bccRecipients: recipients(fields.bcc) }
  if (!fields.to.length && !fields.cc.length && !fields.bcc.length) throw cleanError()
  // Only a finished message can say which one it answers. Without that, a reply starts a conversation of its own.
  // Hidden recipients would have to be named in it, so with those it goes the other way.
  if (draft.parent_id && !fields.bcc.length) {
    await request(fetcher, accessToken, "/me/sendMail", { method: "POST", headers: { "content-type": "text/plain" }, body: base64(encoder.encode(await wholeMessage(draft))), timeout: 60000 })
    return true
  }
  for (const file of draft.files ?? []) {
    let contentBytes = ""
    for await (const part of file.read()) contentBytes += part
    ;(message.attachments ??= []).push({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.mime, contentBytes })
  }
  await request(fetcher, accessToken, "/me/sendMail", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, saveToSentItems: true }), timeout: 60000,
  })
  return true
}
