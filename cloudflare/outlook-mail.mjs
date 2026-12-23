import { validEmail } from "./address.mjs"
import { trackedBody } from "./tracked-body.mjs"

const API = "https://graph.microsoft.com/v1.0"
const MAX_MESSAGES = 40
const MAX_BODY = 256 * 1024
const MAX_GRAPH_BODY = 2 * 1024 * 1024
const MAX_BODY_TOTAL = 2 * 1024 * 1024
const MAX_OLD = 40
const encoder = new TextEncoder()
const cleanError = () => new Error("Outlook request failed")

function authHeaders(token, extra = {}) {
  if (typeof token !== "string" || !token || token.length > 16384 || /[\x00-\x20\x7f]/u.test(token)) throw cleanError()
  return { authorization: `Bearer ${token}`, Prefer: 'IdType="ImmutableId"', ...extra }
}

async function request(fetcher, token, path, init = {}, allowMissing = false) {
  let response
  try {
    response = await fetcher(API + path, { ...init, headers: authHeaders(token, init.headers),
      signal: AbortSignal.timeout(15000), redirect: "error" })
    if (!response?.ok) {
      if (allowMissing && response?.status === 404) return null
      throw cleanError()
    }
    return response
  } catch {
    const error = cleanError()
    if (path === "/me/sendMail" && (!response || response.status >= 500 || response.status === 408))
      error.uncertain = true
    throw error
  }
}

async function json(fetcher, token, path, init, allowMissing = false) {
  try {
    const response = await request(fetcher, token, path, init, allowMissing)
    return response ? await response.json() : null
  } catch { throw cleanError() }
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
  const limit = Math.min(MAX_BODY, remaining)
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

function bodyMime(row) {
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
  if (!seen.has("subject")) headers.push(`Subject: ${String(row.subject || "").replace(/[\r\n\x00-\x1f\x7f]/gu, " ").slice(0, 998)}`)
  const type = String(body.contentType).toLowerCase() === "html" ? "text/html" : "text/plain"
  const bytes = encoder.encode(`${headers.join("\r\n")}\r\nMIME-Version: 1.0\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body.content}`)
  if (bytes.length > MAX_BODY) throw cleanError()
  return bytes
}

export async function fetchOutlookBody(accessToken, uid, fetcher = fetch) {
  if (typeof uid !== "string" || !uid || uid.length > 2048 || typeof fetcher !== "function") throw cleanError()
  const folder = await json(fetcher, accessToken, "/me/mailFolders/inbox?$select=id")
  if (typeof folder?.id !== "string") throw cleanError()
  const path = `/me/messages/${encodeURIComponent(uid)}?$select=id,parentFolderId,subject,internetMessageHeaders,body`
  const response = await request(fetcher, accessToken, path)
  const row = await boundedJson(response, MAX_GRAPH_BODY)
  if (row?.id !== uid || row.parentFolderId !== folder.id) throw cleanError()
  return { uid, raw: bodyMime(row) }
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
  const folder = await json(fetcher, accessToken, "/me/mailFolders/inbox?$select=id")
  if (typeof folder?.id !== "string") throw cleanError()
  const messages = []
  let bodyBytes = 0
  for (const id of new Set(uids)) {
    let row
    try {
      row = await json(fetcher, accessToken,
        `/me/messages/${encodeURIComponent(id)}?$select=id,isRead,flag,parentFolderId,subject,from,receivedDateTime`, undefined, true)
    } catch { throw cleanError() }
    if (!row) continue
    if (row.parentFolderId !== folder.id) continue
    const item = messageFlags(row)
    const raw = await readMime(fetcher, accessToken, item.uid, MAX_BODY_TOTAL - bodyBytes)
    if (raw) { item.raw = raw; bodyBytes += raw.length }
    else { item.raw = syntheticMime(row); item.headerOnly = true }
    messages.push(item)
  }
  return { uidValidity: "graph", messages }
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

export async function fetchOutlookInbox(accessToken, known = [], fetcher = fetch) {
  if (!Array.isArray(known) || typeof fetcher !== "function") throw cleanError()
  const folder = await json(fetcher, accessToken, "/me/mailFolders/inbox?$select=id")
  if (typeof folder?.id !== "string") throw cleanError()
  const page = await json(fetcher, accessToken,
    "/me/mailFolders/inbox/messages?$top=40&$orderby=receivedDateTime%20desc&$select=id,isRead,flag,subject,from,receivedDateTime")
  if (!Array.isArray(page?.value)) throw cleanError()
  const knownIds = new Set(known.map(item => item?.uid).filter(id => typeof id === "string"))
  // After a burst, download the oldest unseen page first. The next sync
  // then reaches it as a known boundary, without losing the gap forever.
  let rows = page.value.slice(0, MAX_MESSAGES)
  if (knownIds.size && !rows.some(row => knownIds.has(row?.id))) {
    const seen = new Set()
    let next = page["@odata.nextLink"]
    while (next) {
      const path = graphMessagesPath(next)
      if (seen.has(path)) throw cleanError()
      seen.add(path)
      const more = await json(fetcher, accessToken, path)
      if (!Array.isArray(more?.value)) throw cleanError()
      const boundary = more.value.findIndex(row => knownIds.has(row?.id))
      rows = rows.concat(boundary < 0 ? more.value : more.value.slice(0, boundary)).slice(-MAX_MESSAGES)
      if (boundary >= 0) break
      next = more["@odata.nextLink"]
    }
  }
  const byId = new Map(rows.map(row => [row?.id, row]))
  let partial = false
  const oldIds = [...new Set(known.map(item => item?.uid).filter(id => typeof id === "string" && id && !byId.has(id)))]
  if (oldIds.length > MAX_OLD) partial = true
  for (let start = 0; start < Math.min(oldIds.length, MAX_OLD); start += 20) {
    const ids = oldIds.slice(start, start + 20)
    try {
      const responses = await getBatch(fetcher, accessToken, ids, "id,isRead,flag,parentFolderId")
      for (let i = 0; i < ids.length; i++) {
        const response = responses[i]
        if (!response || !Number.isInteger(response.status)) { partial = true; continue }
        if (response.status === 404) continue
        if (response.status !== 200 || typeof response.body?.parentFolderId !== "string") { partial = true; continue }
        if (response.body.parentFolderId === folder.id) byId.set(ids[i], response.body)
      }
    } catch { partial = true }
  }

  const messages = []
  let bodyBytes = 0
  for (const row of [...rows, ...oldIds.slice(0, MAX_OLD).map(id => byId.get(id)).filter(Boolean)]) {
    if (!row || !row.id) continue
    const item = messageFlags(row)
    if (!rows.includes(row)) { messages.push(item); continue }
    if (knownIds.has(item.uid)) { messages.push(item); continue }
    const raw = await readMime(fetcher, accessToken, item.uid, MAX_BODY_TOTAL - bodyBytes)
    if (raw) { item.raw = raw; bodyBytes += raw.length }
    else { item.raw = syntheticMime(row); item.headerOnly = true }
    messages.push(item)
  }
  return { uidValidity: "graph", messages, ...(partial ? { partial: true } : {}) }
}

export async function updateOutlookFlags(accessToken, uid, changes, fetcher = fetch) {
  if (typeof uid !== "string" || !uid || uid.length > 2048 || !changes || typeof changes !== "object" ||
      Array.isArray(changes) || typeof fetcher !== "function" || (changes.archive && changes.trash)) throw cleanError()
  const headers = { "content-type": "application/json" }
  if (changes.archive || changes.trash) {
    return json(fetcher, accessToken, `/me/messages/${encodeURIComponent(uid)}/move`, {
      method: "POST", headers, body: JSON.stringify({ destinationId: changes.archive ? "archive" : "deleteditems" }),
    })
  }
  const body = {}
  if (typeof changes.unseen === "boolean") body.isRead = !changes.unseen
  if (typeof changes.starred === "boolean") body.flag = { flagStatus: changes.starred ? "flagged" : "notFlagged" }
  if (!Object.keys(body).length) throw cleanError()
  return json(fetcher, accessToken, `/me/messages/${encodeURIComponent(uid)}`, {
    method: "PATCH", headers, body: JSON.stringify(body),
  })
}

export async function sendOutlook(accessToken, draft, fetcher = fetch) {
  const fields = draft?.fields
  if (typeof fetcher !== "function" || !fields || ![fields.to, fields.cc, fields.bcc].every(list => Array.isArray(list) &&
      list.length <= 100 && list.every(validEmail)) || typeof fields.subject !== "string" || fields.subject.length > 998 ||
      /[\x00-\x1f\x7f]/u.test(fields.subject) || typeof fields.body !== "string" || encoder.encode(fields.body).length > 500000)
    throw cleanError()
  const recipients = list => list.map(address => ({ emailAddress: { address } }))
  const body = draft.trackingURL ? { contentType: "HTML", content: trackedBody(draft) } : { contentType: "Text", content: fields.body }
  const message = { subject: fields.subject, body,
    toRecipients: recipients(fields.to), ccRecipients: recipients(fields.cc), bccRecipients: recipients(fields.bcc) }
  if (!fields.to.length && !fields.cc.length && !fields.bcc.length) throw cleanError()
  for (const file of draft.files ?? []) {
    let contentBytes = ""
    for await (const part of file.read()) contentBytes += part
    ;(message.attachments ??= []).push({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.mime, contentBytes })
  }
  await request(fetcher, accessToken, "/me/sendMail", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, saveToSentItems: true }),
  })
  return true
}
