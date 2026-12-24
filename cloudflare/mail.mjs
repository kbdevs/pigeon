import { seal, open } from "./vault.mjs"
import PostalMime from "postal-mime"
import { verifyImap, fetchIdentities, fetchInbox, fetchImapBody, fetchParts, updateFlags } from "./imap.mjs"
import { newIdentity, oneLine, verifySmtp, sendSmtp } from "./smtp.mjs"
import { validEmail } from "./address.mjs"
import { senderIcon } from "./sender-icons.mjs"
import { categoryView, classify, decisionFailure, oldPlaceholder, outdated, sorter } from "./categories.mjs"
import { hasOptOut, isBulk } from "./bulk.mjs"
import { codeOf, signInCode } from "./codes.mjs"
import { refreshOutlook } from "./outlook.mjs"
import { prepareTracking } from "./tracking.mjs"
import { fetchOutlookBody, fetchOutlookFiles, fetchOutlookInbox, sendOutlook, updateOutlookFlags } from "./outlook-mail.mjs"
import { error, noStore } from "./passkeys.mjs"
import { MessageList } from "./messages.mjs"
import { currentPrompt, fileByHand, learn, sortingRules } from "./lessons.mjs"
import { personName, writeDraft } from "./writer.mjs"
import { attachFile, copyFiles, dropFiles, readFile, storePart } from "./files.mjs"
import { quoteOf } from "./quote.mjs"
import { keepsCopies, waitingCopy } from "./sent.mjs"
import { preview, savedPreview, visibleText } from "./text.mjs"

const providers = new Map([
  ["gmail", ["imap.gmail.com", "smtp.gmail.com", 465]],
  ["icloud", ["imap.mail.me.com", "smtp.mail.me.com", 587]],
  ["yahoo", ["imap.mail.yahoo.com", "smtp.mail.yahoo.com", 465]],
  ["fastmail", ["imap.fastmail.com", "smtp.fastmail.com", 465]],
  ["aol", ["imap.aol.com", "smtp.aol.com", 465]],
  ["zoho", ["imap.zoho.com", "smtp.zoho.com", 465]],
])
const encode = s => new TextEncoder().encode(s)
const asCount = rows => ({ total: rows.length, unread: rows.filter(r => r.unseen).length })
const fault = reason => ({ fault: { reason } })
const missing = () => fault("This item changed. Refresh and try again.")
// What a person can do about a sync that fails. The words come from imap.mjs.
const troubles = { password: "The app password stopped working", "app-password": "This account needs an app password",
  outlook: "Outlook wants you to sign in again",
  "imap-off": "Mail access (IMAP) is turned off", busy: "The mail provider asked Pigeon to wait",
  timeout: "Couldn’t reach the mail provider", connection: "Couldn’t reach the mail provider" }
// These stay until someone does something about them. The others pass.
const lasting = new Set(["password", "app-password", "outlook", "imap-off"])
const wantsSignIn = trouble => [troubles.password, troubles["app-password"], troubles.outlook].includes(trouble)
// The same when someone is just entering a password
const refusals = { password: "The provider didn’t accept this app password. Create a new one and try again.",
  "app-password": "This account needs an app password, not its usual password.",
  "imap-off": "Mail access (IMAP) is turned off for this account. Turn it on with the provider, then try again.",
  busy: "The mail provider is busy. Try again in a minute.", timeout: "Pigeon couldn’t reach the mail provider. Try again in a minute.",
  connection: "Pigeon couldn’t reach the mail provider. Try again in a minute." }
const inlineImageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const maxInlineImage = 256 * 1024
const maxInlineImages = 1024 * 1024
const maxRichBodyBytes = 2 * 1024 * 1024
// Microsoft takes four megabytes per request, and a file grows by a third on its way into one. An answer goes out as a finished message, where that happens twice.
const maxOutlookFiles = 2.9 * 1024 * 1024
const maxOutlookReply = 2.1 * 1024 * 1024
// An iPhone app from before December 23, 2026, gets a file in one answer. Newer apps ask for a stream.
const maxAtOnce = 4 * 1024 * 1024
const box = (id, name, role, count, account = "") =>
  ({ id, name, role, count, account, leaf: name, depth: 0, hidden: false, parent: null })

const senders = a => a.alias ? [a.address, a.alias] : [a.address]
const overlaps = (a, b) => senders(a).some(x => senders(b).some(y => x.toLowerCase() === y.toLowerCase()))

function connection({ provider, address, alias }, password) {
  const [imapHost, smtpHost, smtpPort] = providers.get(provider)
  return { provider, address, alias, password, imapHost, smtpHost, smtpPort }
}

function changesFor(action) {
  if (typeof action?.Read === "boolean") return { unseen: !action.Read }
  if (typeof action?.Star === "boolean") return { starred: action.Star }
  return action === "Archive" ? { archive: true } : action === "Trash" ? { trash: true } : null
}

function thread(row) {
  const { id, account, date, subject, sender, address, snippet, attachment } = row
  const key = { id, account }, code = codeOf(row)
  const facts = { ...key, subject, date, category: row.category ?? null, sender_icon: senderIcon(row), team: false, unread: !!row.unseen,
    starred: !!row.starred, attachment: !!attachment, invite: false, messages: 1, sender, preview: savedPreview(snippet),
    sender_address: address, unread_count: Number(row.unseen), draft: false }
  return { key, facts, participants: sender || address, people: [{ name: sender, address, me: false, sender: true }],
    lead: id, mailboxes: [account + "/inbox"], fresh: false, impostor: null, signin: code ? { code } : null }
}

function addresses(items = []) {
  return items.flatMap(a => a.group ? addresses(a.group) : [{ name: a.name || "", address: a.address || "" }])
}

const cidKey = value => {
  const id = String(value || "").trim().replace(/^<|>$/g, "")
  try { return decodeURIComponent(id) } catch { return "" }
}

// Store each picture once. Expand only img sources when the user opens mail.
// The same part may appear many times, so count every insertion against the limit.
async function restoreInlineImages(html, attachments, getFile) {
  if (!html || !/cid:/i.test(html) || !attachments.some(a => a.contentId)) return html
  const images = new Map()
  for (const file of attachments) {
    if (!file.contentId || !file.fileID) continue
    images.set(file.contentId, images.has(file.contentId) ? null : file)
  }
  const loaded = new Map()
  let remaining = maxInlineImages, space = maxRichBodyBytes - encode(html).length
  const rewrite = new HTMLRewriter().on("img[src]", {
    async element(tag) {
      const src = tag.getAttribute("src").trim()
      if (!/^cid:/i.test(src)) return
      const file = images.get(cidKey(src.slice(4)))
      if (!file) return
      if (!loaded.has(file)) {
        if (file.size > remaining) return
        const data = await getFile(file.fileID)
        if (!data) return
        remaining -= file.size
        loaded.set(file, "data:" + file.mime + ";base64," + data)
      }
      const uri = loaded.get(file)
      if (uri.length + 2 > space) return
      tag.setAttribute("src", uri)
      space -= uri.length + 2
      file.inline = true
    },
  })
  // Without its embedded pictures, a message with broken markup still opens.
  return rewrite.transform(new Response(html)).text().catch(() => html)
}

// What the message says, for the list, and the sign-in code in it. Some plain text versions leave the code out.
async function gist(subject, { text, html }, bulk) {
  const words = text || (html ? await visibleText(html) : "")
  const code = signInCode(subject, words, bulk) ?? (text && html && /\bcode\b/i.test(subject + text) ? signInCode(subject, await visibleText(html), bulk) : null)
  return { snippet: preview(words), ...(code ? { code } : {}) }
}

// Everything above the first empty line
function headersOf(raw) {
  const bytes = typeof raw === "string" ? encode(raw) : raw
  const end = bytes.findIndex((byte, i) => byte === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10)
  return end < 0 ? bytes : bytes.subarray(0, end + 4)
}

// When a message arrived, from the last server that handled it. Its own date comes from the computer of the sender, whose clock can be years off.
function arrival(headers) {
  const trace = headers.find(header => header.key === "received")?.value ?? ""
  return Date.parse(trace.slice(trace.lastIndexOf(";") + 1).replace(/\([^)]*\)/g, " ").trim()) || 0
}

// What stays the same when a provider gives a message a new number
const identity = mail => ({ subject: (mail.subject || "").slice(0, 998), sent: Date.parse(mail.date) || 0,
  from: addresses(mail.from ? [mail.from] : [])[0] || { name: "", address: "" } })

// Base64 writes 57 bytes as a line of 76 letters and a line break.
const fileSize = ({ size, encoding }) => /base64/i.test(encoding) ? Math.floor(size * 57 / 78) : size

async function parseMessage(raw, outline) {
  // A message with too many layers to read still says who sent it and why.
  let layered = false
  const mail = await PostalMime.parse(raw).catch(() => { layered = true; return PostalMime.parse(headersOf(raw)) })
  const text = (mail.text || "").slice(0, 200000)
  const originalHtml = mail.html || ""
  const html = originalHtml.slice(0, 300000)
  const { from, subject, sent } = identity(mail)
  const files = []
  // Where a large file would be, there is a ticket that says where to get it.
  const ticket = data => {
    const [token, index] = outline && data.length < 80 ? new TextDecoder().decode(data).trim().split(".") : []
    return token === outline?.token ? outline?.files[index] : undefined
  }
  const attachments = mail.attachments.map((a, i) => {
    const data = new Uint8Array(a.content), away = ticket(data)
    const file = { id: String(i), name: oneLine(a.filename || "Attachment").slice(0, 250), mime: a.mimeType, inline: false }
    if (away) {
      const { section, encoding, id } = away
      return { ...file, size: fileSize(away), downloadable: true, cached: false, too_large: false, part: id ? { id } : { section, encoding } }
    }
    const downloadable = data.length <= 1024 * 1024
    if (downloadable) files.push([String(i), data])
    const contentId = a.related && inlineImageTypes.has(a.mimeType) && data.length && data.length <= maxInlineImage
      ? cidKey(a.contentId) : null
    return { ...file, size: data.length, downloadable, cached: downloadable, too_large: !downloadable, ...(contentId ? { contentId } : {}) }
  })
  const content = { from, to: addresses(mail.to), cc: addresses(mail.cc), replyTo: addresses(mail.replyTo), text, html, attachments,
    messageID: mail.messageId || null, clipped: layered || text.length < (mail.text || "").length || originalHtml.length > 300000 }
  const now = Date.now()
  return { content, files, subject, sent, date: Math.min(arrival(mail.headers) || sent || now, now), headers: mail.headers }
}

// Only random entity IDs, record classes and a revision are indexed. Addresses,
// subjects, provider IDs, flags, dates and content are encrypted together.
export class MailStore {
  constructor(storage, key, busy, env, index = {}) {
    this.storage = storage
    this.sql = storage.sql
    this.key = key
    this.busy = busy
    this.env = env
    this.index = index
    this.accountLocks = index.accountLocks ??= new Map()
    this.messages = index.messages ??= new MessageList(storage, key)
    this.asked = 0
    this.sorted = 0
  }
  static init(sql) {
    MessageList.init(sql)
    sql.exec("CREATE TABLE IF NOT EXISTS vault(kind TEXT, id TEXT, box TEXT NOT NULL, PRIMARY KEY(kind,id))")
    sql.exec("CREATE INDEX IF NOT EXISTS vault_kind ON vault(kind)")
    sql.exec("CREATE TABLE IF NOT EXISTS mailbox_revision(value INTEGER)")
    sql.exec("INSERT INTO mailbox_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM mailbox_revision)")
    sql.exec("CREATE TABLE IF NOT EXISTS sort_progress(lane TEXT PRIMARY KEY, state TEXT, total INTEGER, done INTEGER, failed INTEGER, unavailable INTEGER, issue TEXT, updated INTEGER)")
    sql.exec("CREATE TABLE IF NOT EXISTS mail_reprocess(request TEXT PRIMARY KEY, state TEXT NOT NULL)")
  }
  progress(lane, { state, total, done, failed, unavailable = 0, issue = null }) {
    this.sql.exec("INSERT OR REPLACE INTO sort_progress VALUES(?,?,?,?,?,?,?,?)",
      lane, state, total, done, failed, unavailable, issue, Date.now())
  }
  // Running totals of a second look at older mail, as counts only.
  tally(lane, total, done) {
    this.sql.exec("INSERT INTO sort_progress VALUES(?,'counting',?,?,0,0,NULL,?) ON CONFLICT(lane) DO UPDATE SET " +
      "total=total+excluded.total, done=done+excluded.done, updated=excluded.updated", lane, total, done, Date.now())
  }
  // How the checks of one account go, to find out why it stopped. Counts and one fixed word, under a random ID.
  // A healthy account writes this every ten minutes at most.
  health(id, issue, started) {
    const all = this.index.health ??= new Map(), now = Date.now(), last = all.get(id) ?? { total: 0, failed: 0, written: 0 }
    const next = { total: last.total + 1, failed: last.failed + (issue ? 1 : 0), issue, written: last.written }
    if (issue || last.issue || now - last.written > 600000) {
      this.progress("sync " + id.slice(0, 6), { state: issue ? "failed" : "ok", total: next.total, done: next.total - next.failed,
        failed: next.failed, unavailable: now - started, issue })
      next.written = now
    }
    all.set(id, next)
  }
  bump() { this.sql.exec("UPDATE mailbox_revision SET value=value+1") }
  get revision() { return this.sql.exec("SELECT value FROM mailbox_revision").one().value }
  async withAccount(id, task) {
    const previous = this.accountLocks.get(id)
    let release
    const current = new Promise(resolve => { release = resolve })
    this.accountLocks.set(id, current)
    if (previous) await previous
    try { return await task() }
    finally {
      release()
      if (this.accountLocks.get(id) === current) this.accountLocks.delete(id)
    }
  }
  // Accounts someone removed. Their mail stays here, encrypted and out of sight, so adding the account again brings everything back.
  get removed() {
    return this.index.removed ??= new Set(this.sql.exec("SELECT id FROM vault WHERE kind='removed'").toArray().map(row => row.id))
  }
  async get(kind, id) {
    if (typeof id !== "string") return
    if (kind === "message") {
      await this.messages.load()
      const row = this.messages.rows.get(id)
      return row && !this.removed.has(row.account) ? { ...row, files: [...(row.files || [])] } : undefined
    }
    const row = this.sql.exec("SELECT box FROM vault WHERE kind=? AND id=?", kind, id).toArray()[0]
    if (row) return open(this.key, kind + "/" + id, row.box)
  }
  async all(kind) {
    // These rows are shared. Copy one before changing it.
    if (kind === "message") {
      await this.messages.load()
      const rows = [...this.messages.rows.values()]
      return this.removed.size ? rows.filter(row => !this.removed.has(row.account)) : rows
    }
    const rows = this.sql.exec("SELECT id,box FROM vault WHERE kind=? ORDER BY rowid", kind).toArray()
    return Promise.all(rows.map(r => open(this.key, kind + "/" + r.id, r.box)))
  }
  commit(change, also, still) { return this.messages.commit(change, also, still) }
  pack(kind, id, value) { return seal(this.key, kind + "/" + id, value) }
  imapAccount(account) { return connection(account, account.password) }
  put(kind, id, box) {
    this.sql.exec("INSERT INTO vault VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET box=excluded.box", kind, id, box)
  }
  remove(kind, id) {
    this.sql.exec("DELETE FROM vault WHERE kind=? AND id=?", kind, id)
  }
  async add(input, valid) {
    if (!input || Object.keys(input).some(k => !["provider", "address", "password", "alias"].includes(k)) ||
        !providers.has(input.provider) || !validEmail(input.address) ||
        (input.alias !== undefined && (input.provider !== "icloud" || !validEmail(input.alias) ||
          input.alias.toLowerCase() === input.address.toLowerCase())) ||
        typeof input.password !== "string" || !input.password.trim() || input.password.length > 256 ||
        /[\x00-\x1f\x7f]/u.test(input.password)) return error(400, "Check the provider, email address and app password.")
    if (this.busy.has("add")) return error(409, "Another account is being added. Try again in a moment.")
    this.busy.add("add")
    try {
      const { provider, address } = input, accounts = await this.all("account")
      const same = a => a.provider === provider && a.address.toLowerCase() === address.toLowerCase()
      // An address that is already here comes with a new app password. Google and Apple cancel the old one when the password of the account changes.
      const known = accounts.find(same) ?? (await this.all("removed")).find(same)
      if (accounts.some(a => a.id !== known?.id && overlaps(a, input))) return error(409, "This address is already in Pigeon.")
      if (!accounts.includes(known) && accounts.length >= 32) return error(409, "Pigeon already has 32 accounts.")
      const password = provider === "gmail" ? input.password.replaceAll(" ", "") : input.password
      const login = { provider, address: known?.address ?? address, alias: input.alias ?? known?.alias }
      try {
        await verifyImap(connection(login, password))
        await verifySmtp(connection(login, password))
      } catch (err) {
        return error(422, refusals[err?.reason] ?? "Pigeon couldn’t connect to incoming and outgoing mail. Check the provider, address and app password.")
      }
      const save = async () => {
        // A check may have finished in the meantime.
        const now = known && (await this.get("account", known.id) ?? known)
        const row = { id: crypto.randomUUID(), measured: true, ...now, ...login, password, checked: 0, trouble: null }
        const box = await this.pack("account", row.id, row)
        if (!valid()) return error(401, "Sign in again to connect this account.")
        this.storage.transactionSync(() => {
          this.put("account", row.id, box)
          this.remove("removed", row.id)
          this.bump()
        })
        this.removed.delete(row.id)
        return Response.json({ ok: true, ...(accounts.includes(known) ? { updated: true } : {}) }, { headers: noStore })
      }
      return known ? await this.withAccount(known.id, save) : await save()
    } finally { this.busy.delete("add") }
  }
  // Pigeon forgets how to sign in, and hides the mail. Nothing changes at the provider.
  removeAccount({ account }) {
    return this.withAccount(account, async () => {
      const a = await this.get("account", account)
      if (!a) return missing()
      const { password, trouble, ...rest } = a
      const box = await this.pack("removed", account, { ...rest, removed: Date.now() })
      this.storage.transactionSync(() => {
        this.put("removed", account, box)
        for (const kind of ["account", "oauth"]) this.remove(kind, account)
        this.bump()
      })
      this.removed.add(account)
      return "Removed"
    })
  }
  // What people read next to the address on everything the owner sends. Empty means only the address.
  async ownerName() { return (await this.get("profile", "me"))?.name ?? "" }
  async setName({ name }) {
    if (typeof name !== "string" || name.length > 100) return fault("Use up to 100 letters for your name.")
    this.put("profile", "me", await this.pack("profile", "me", { name: oneLine(name).trim() }))
    this.bump()
    return "Configured"
  }
  async addOutlook({ msID, address }, tokens, valid) {
    if (!validEmail(address)) return error(400, "Check the Outlook address.")
    if (this.busy.has("add")) return error(409, "Another account is being added.")
    this.busy.add("add")
    try {
      const accounts = await this.all("account"), same = a => a.provider === "outlook" && a.msID === msID
      const existing = accounts.find(same) ?? (await this.all("removed")).find(same)
      if (accounts.some(a => a.id !== existing?.id && overlaps(a, { address }))) return error(409, "This address is already in Pigeon.")
      if (!accounts.includes(existing) && accounts.length >= 32) return error(409, "Pigeon already has 32 accounts.")
      const id = existing?.id || crypto.randomUUID()
      return await this.withAccount(id, async () => {
        const row = { ...await this.get("account", id) ?? existing, id, provider: "outlook", msID, address, checked: 0, trouble: null }
        const account = await this.pack("account", id, row)
        const auth = await this.pack("oauth", id, tokens)
        if (!valid()) return error(401, "Sign in again to connect Outlook.")
        this.storage.transactionSync(() => {
          this.put("account", id, account)
          this.put("oauth", id, auth)
          this.remove("removed", id)
          this.bump()
        })
        this.removed.delete(id)
        return Response.json({ ok: true }, { headers: noStore })
      })
    } finally { this.busy.delete("add") }
  }
  // Microsoft replaces the refresh token with every use, so everything that needs a new one waits for the same answer.
  accessToken(id) {
    const asking = this.index.tokens ??= new Map()
    if (!asking.has(id)) asking.set(id, this.currentToken(id).finally(() => asking.delete(id)))
    return asking.get(id)
  }
  // Tokens have a row of their own, so writing down how a check went cannot bring an old one back.
  async currentToken(id) {
    let tokens = await this.get("oauth", id)
    if (tokens.expires <= Date.now() + 60000) {
      tokens = await refreshOutlook(this.env, tokens.refreshToken)
      this.put("oauth", id, await this.pack("oauth", id, tokens))
    }
    return tokens.accessToken
  }
  deleteParts(row) {
    this.remove("body", row.id)
    for (const id of row.files) this.remove("attachment", id)
  }
  async prepareMessage(row, msg, writes, summaryOnly = false) {
    const id = row.id
    const { content, files, date, sent, subject, headers } = await parseMessage(msg.raw, msg.outline)
    const address = content.from.address.slice(0, 320), bulk = isBulk(headers)
    Object.assign(row, { date, subject, sender: content.from.name.slice(0, 200), address,
      ...await gist(subject, content, bulk),
      attachment: !!content.attachments.length || !!msg.hasAttachments })
    if (sent && sent !== date) row.sent = sent
    // A very large Outlook message comes without its headers. checkPrimary asks for those.
    if (!headers.some(header => header.key === "x-pigeon-outlook-header-only")) row.bulk = bulk || hasOptOut(headers, { address, subject }, content)
    if (summaryOnly || msg.headerOnly) return
    if (msg.truncated) content.clipped = true
    for (const [part, data] of files) {
      const fileID = crypto.randomUUID()
      row.files.push(fileID)
      content.attachments[Number(part)].fileID = fileID
      writes.push(["attachment", fileID, await this.pack("attachment", fileID, data.toBase64())])
    }
    writes.push(["body", id, await this.pack("body", id, content)])
    return content
  }
  sync(a) {
    // A second device can request the same sync while the first is in flight.
    const syncing = this.index.syncing ??= new Map()
    if (syncing.has(a.id)) return syncing.get(a.id)
    const task = this.withAccount(a.id, () => this.syncAccount(a)).finally(() => syncing.delete(a.id))
    syncing.set(a.id, task)
    return task
  }
  async syncAccount({ id }) {
    if (this.index.batch?.account === id) await this.index.batch.finished
    if (this.busy.has(id)) return
    this.busy.add(id)
    const started = Date.now()
    let issue = null, a
    try {
      // It may have a new password by now, or be gone.
      a = await this.get("account", id)
      if (!a) return
      let known = (await this.all("message")).filter(m => m.account === id)
      let baseline = a.uidValidity ?? known[0]?.validity
      let previousUID = a.lastUID ?? known.reduce((max, row) => typeof row.uid === "number" ? Math.max(max, row.uid) : max, 0)
      const graph = a.provider === "outlook", ask = async () => graph ? fetchOutlookInbox(await this.accessToken(id), known)
        : fetchInbox(this.imapAccount(a), 40, known, { validity: baseline, uid: previousUID, measure: !a.measured })
      let answer = await ask()
      if (answer.renumbered) {
        known = await this.renumber(known, await fetchIdentities(this.imapAccount(a)))
        baseline = answer.uidValidity
        previousUID = known.reduce((max, row) => row.validity === baseline ? Math.max(max, row.uid) : max, 0)
        answer = await ask()
      }
      const { uidValidity, messages, partial, gone, more } = answer, large = answer.large && new Set(answer.large)
      this.asked += answer.asked ?? 0
      const byUID = new Map(known.filter(m => m.validity === uidValidity).map(m => [m.uid, m]))
      const seen = new Set(), writes = [], changed = new Map()
      // Do not upload the initial mailbox import or a rebuilt UID namespace.
      const established = baseline ? baseline === uidValidity : !!a.checked && !a.trouble
      for (const msg of messages) {
        const old = byUID.get(msg.uid), { unseen, starred } = msg
        if (old) {
          seen.add(old.id)
          const news = { ...(old.unseen === unseen && old.starred === starred ? {} : { unseen, starred }), ...(msg.date ? { date: msg.date } : {}),
            // A second look for mail that was saved without its text or its files
            ...(large && (large.has(msg.uid) || !old.snippet) ? { peek: true } : {}), ...(old.leaving ? { leaving: false } : {}) }
          if (Object.keys(news).length) changed.set(old.id, news)
          continue
        }
        const row = { id: crypto.randomUUID(), account: id, uid: msg.uid, validity: uidValidity, files: [], unseen, starred, ...(msg.headerOnly ? { peek: true } : {}) }
        // One message nobody can read must not stop the whole account. It stays in the list without a name.
        try { await this.prepareMessage(row, msg, writes) }
        catch { Object.assign(row, { subject: "", sender: "", address: "", snippet: "", date: Date.now(), attachment: false, ...row }) }
        if (established) row.sortAttempts = 0
        changed.set(row.id, row)
      }
      const expired = known.filter(m => gone ? gone.has(m.uid) : !partial && !seen.has(m.id))
      if (expired.length || changed.size) await this.commit(book => {
        for (const old of expired) book.remove(old.id)
        for (const [id, news] of changed) {
          // The provider only knows the flags. Keep a category decided during this sync.
          const { leaving, ...row } = { ...book.get(id), ...news }
          if (row.id) book.put(row)
        }
      }, () => {
        for (const old of expired) this.deleteParts(old)
        for (const write of writes) this.put(...write)
        this.bump()
      })
      else if (a.trouble || !a.checked) this.bump()
      a.trouble = null
      a.uidValidity = uidValidity
      if (!graph) {
        a.lastUID = messages.reduce((max, msg) => Math.max(max, msg.uid), established ? previousUID : 0)
        a.measured = true
      }
      // There is more than fits into one check, so the next one does not wait.
      a.checked = more ? 1 : Date.now()
    } catch (err) {
      issue = err?.reason ?? "pigeon " + err?.name
      if (!a) return
      a.trouble = troubles[issue] ?? "Couldn’t sync mail"
      a.checked = Date.now()
      this.bump()
    } finally {
      try {
        if (a) {
          this.put("account", id, await this.pack("account", id, a))
          this.health(id, issue, started)
        }
      } finally { this.busy.delete(id) }
    }
  }
  // The provider gave the messages of an account new numbers. Date, sender and subject find them again, with their categories.
  async renumber(known, { uidValidity, messages }) {
    const sign = (sent, address, subject) => JSON.stringify([sent, address, subject]), waiting = new Map(), found = new Map()
    for (const row of known) {
      const key = sign(row.sent ?? row.date, row.address, row.subject)
      waiting.set(key, [...waiting.get(key) ?? [], row])
    }
    for (const { uid, header } of messages) {
      const mail = await PostalMime.parse(header).catch(() => null)
      if (!mail) continue
      const { sent, from, subject } = identity(mail), row = waiting.get(sign(sent, from.address.slice(0, 320), subject))?.shift()
      if (row) found.set(row.id, { uid, validity: uidValidity })
    }
    await this.commit(book => {
      for (const [id, number] of found) if (book.get(id)) book.put({ ...book.get(id), ...number })
    })
    return known.map(row => ({ ...row, ...found.get(row.id) }))
  }
  // New mail goes first, newest first. Then labels an older sorter chose, and mail that was already here
  // when the owner asked to sort everything, so what is on screen does not wait for the full pass.
  // `fresh` takes only the new mail.
  async sortPending(valid, { manual = false, fresh = false } = {}) {
    const key = this.env.OPENROUTER_API_KEY
    if (!key || this.busy.has("sort") || !valid()) return false
    this.busy.add("sort")
    try {
      let changed = false, done = 0, failed = 0, issue = null
      const deadline = Date.now() + (manual ? 9000 : 16000)
      const everything = !!this.env.PIGEON_REPROCESS, prompt = await currentPrompt(this)
      const isNew = m => Number.isInteger(m.sortAttempts)
      const waiting = m => isNew(m) || m.again || outdated(m, prompt) || (everything && !m.category)
      // A message that came without its text waits for it, as long as somebody is getting it.
      const unread = m => m.peek && !m.snippet && !this.index.resting?.has(m.account) && (fresh || this.busy.has("gaps"))
      const due = m => (fresh ? isNew(m) : waiting(m)) && !unread(m) && !this.busy.has(m.account) && (!isNew(m) || manual || !m.retryAfter || m.retryAfter <= Date.now())
      // A free Worker may send 50 requests at a time. Checking every account and the full pass need some of them.
      const most = 16, room = Math.max(0, Math.min(most, 24 - this.sorted, 40 - this.asked))
      const queue = (await this.all("message")).filter(due)
        .sort((a, b) => isNew(b) - isNew(a) || (a.sortAttempts || 0) - (b.sortAttempts || 0) || b.date - a.date)
      // The model judges a message best on its own. Only a long backlog of unsorted mail shares requests.
      const size = queue.filter(row => !row.category).length > most * 12 ? 12 : 1, pending = queue.slice(0, room * size), groups = []
      for (let i = 0; i < pending.length; i += size) groups.push(pending.slice(i, i + size))
      const decide = async group => {
        const rows = group.filter(row => !this.busy.has(row.account))
        if (!rows.length || !valid()) return []
        this.asked++
        this.sorted++
        try {
          const found = await classify(rows, key, prompt)
          return rows.map((row, i) => ({ row, category: found[i] }))
        } catch (err) {
          issue = decisionFailure(err)
          return rows.map(row => ({ row }))
        }
      }
      // Apply to the current row after the remote call. Never undo a concurrent move or edit.
      const apply = (book, { row, category }) => {
        const current = book.get(row.id)
        // The text can arrive while the model only sees a subject. Then the message gets another turn.
        if (!current || this.busy.has(row.account) || !waiting(current) || current.snippet !== row.snippet) return false
        // One second look per lesson, whatever comes of it.
        const { again, ...message } = current
        if (category) {
          Object.assign(message, { category, categoryConfirmed: true, sorter })
          delete message.sortAttempts
          delete message.retryAfter
          book.put(message)
          return isNew(current) || category !== current.category
        }
        // An older label stays until there is a better one.
        if (!isNew(current)) {
          if (again) book.put(message)
          return false
        }
        // Earlier Worker versions saved a provisional Primary label.
        delete message.category
        const minutes = Math.min(2 ** message.sortAttempts, 24 * 60)
        message.sortAttempts++
        message.retryAfter = Date.now() + 60000 * minutes
        book.put(message)
        return !current.sortAttempts || !!current.category
      }
      // Workers keep six connections open at once.
      for (let i = 0; i < groups.length && valid() && Date.now() < deadline; i += 6) {
        const decisions = (await Promise.all(groups.slice(i, i + 6).map(decide))).flat()
        let visible = false
        const again = decisions.filter(({ row, category }) => category && row.category)
        const saved = decisions.length && await this.commit(book => {
          for (const decision of decisions) visible = apply(book, decision) || visible
        }, () => {
          if (visible) this.bump()
          // Lessons count apart from what a new version looks at. “notes” counts the mail with an unsubscribe link, and what of it a person wrote.
          const moved = ({ row, category }) => row.category !== category, linked = decisions.filter(({ row, category }) => category && row.bulk && !codeOf(row))
          for (const [lane, list, hit] of [["sorter " + sorter, again.filter(({ row }) => !row.again), moved], ["after lessons", again.filter(({ row }) => row.again), moved],
            ["notes", linked, ({ category }) => category === "Primary"]]) if (list.length) this.tally(lane, list.length, list.filter(hit).length)
        }, valid)
        changed ||= saved && visible
        done += decisions.length
        failed += decisions.filter(decision => !decision.category).length
        if (failed === done) break
      }
      if (done) this.progress("incoming", { state: failed ? "retry" : "sorted", total: pending.length, done, failed, issue })
      // With more waiting, ask the devices to come back for the next round.
      return changed || !failed && done > 0 && queue.length > done
    } finally { this.busy.delete("sort") }
  }
  // Every account that is due, three at a time. A slow one holds up its own place only.
  async syncDue(force = false, changed = () => {}) {
    const due = (await this.all("account")).filter(a => force || Date.now() - a.checked > 90000)
      .sort((a, b) => a.checked - b.checked)
    const start = this.revision
    let shown = start
    await Promise.all([0, 1, 2].map(async () => {
      for (let a; (a = due.shift());) {
        await this.sync(a)
        if (this.revision !== shown) { shown = this.revision; changed() }
      }
    }))
    return this.revision !== start
  }
  // New mail shows as soon as its account answers, and finds its place right after that. Neither waits for the slowest account.
  async receive(valid, refresh) {
    let placed = Promise.resolve()
    const place = () => { placed = placed.then(() => this.sortPending(valid, { fresh: true })).then(changed => { if (changed) refresh() }).catch(() => {}) }
    place()
    await this.syncDue(false, () => { refresh(); place() })
    await placed
  }
  // Accounts the owner took out of the combined Inbox. Kept apart from the account row,
  // so a sync that started earlier cannot undo the choice.
  async outOfInbox() {
    return new Set((await this.all("inbox")).filter(choice => !choice.shown).map(choice => choice.id))
  }
  async showInInbox({ account, shown }) {
    if (typeof shown !== "boolean" || !await this.get("account", account)) return missing()
    this.put("inbox", account, await this.pack("inbox", account, { id: account, shown }))
    this.bump()
    return "Configured"
  }
  async directory() {
    const rows = await this.all("message"), away = await this.outOfInbox()
    const delayed = new Set(rows.filter(r => r.sortAttempts > 0).map(r => r.account))
    const accounts = await this.all("account")
    const inbox = asCount(rows.filter(r => !away.has(r.account))), starred = asCount(rows.filter(r => r.starred))
    const drafts = this.removed.size ? (await this.shownDrafts()).length : this.sql.exec("SELECT count(*) AS n FROM vault WHERE kind='draft'").one().n
    return { keep_draft_copy: true, repairing: false, network: "Online", download_anyway: false, auto_images: false,
      revision: this.revision, auto_archive_signin: false, inbox, starred, name: await this.ownerName(),
      accounts: accounts.map(({ id, provider, address, alias, trouble, checked }) => ({
        info: { id, address, name: address, kind: "pigeon", owner: id }, in_inbox: !away.has(id), provider, needs_sign_in: wantsSignIn(trouble),
        identities: senders({ address, alias }).map((address, index) => ({ address, name: "", default: index === 0, verified: true })),
        sender_aliases: [], rights: { can_draft: true, can_send: true, open: true, mark: "Remote", star: "Remote",
          archive: "Remote", trash: "Remote", remote_writes: true },
        trouble: trouble || (delayed.has(id) ? "Sorting delayed. Check All Mail" : null), sync: checked ? "Idle" : "Syncing",
      })),
      unified: [box("@inboxes", "Inbox", "inbox", inbox), box("@starred", "Starred", "flagged", starred),
        box("@drafts", "Drafts", "drafts", { total: drafts, unread: 0 })],
      boxes: accounts.map(({ id }) => box(id + "/inbox", "Inbox", "inbox", asCount(rows.filter(r => r.account === id)), id)),
    }
  }
  async view(arg, search) {
    const scope = arg.route?.scope
    // A client can show several inboxes together, such as every work account.
    const group = Array.isArray(scope?.Accounts) ? new Set(scope.Accounts) : null
    const away = !search && scope === "Inboxes" ? await this.outOfInbox() : null
    const text = String(arg.text || "").slice(0, 512).toLowerCase()
    let rows = (await this.all("message")).filter(row => {
      if (search) return [row.subject, row.sender, row.address, row.snippet].some(s => s.toLowerCase().includes(text))
      if (scope === "Starred") return row.starred
      if (group) return group.has(row.account)
      return away ? !away.has(row.account) : scope?.Mailbox === row.account + "/inbox"
    }).sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))
    let tabs = [], active_tab = null
    if (!search && (scope === "Inboxes" || group || (typeof scope?.Mailbox === "string" && scope.Mailbox.endsWith("/inbox")))) {
      const view = categoryView(rows, arg.route?.tab)
      rows = view.rows
      tabs = view.tabs
      active_tab = view.active_tab
    }
    // Filter after the tabs, so their unread counts cover the whole inbox.
    if (!search && arg.route?.unread === true) rows = rows.filter(row => row.unseen)
    const start = Math.max(0, Number(arg.after) || 0)
    const limit = Math.max(1, Math.min(Number(arg.limit) || 40, 100))
    const page = rows.slice(start, start + limit).map(thread)
    const next = start + limit < rows.length ? String(start + limit) : null
    if (search) return { SearchPage: { revision: this.revision, top: start, total: rows.length, next, more: !!next, hits: page.map(row => ({ row })) } }
    return { View: { first_ordinal: start, first_conversation: start, revision: this.revision, epoch: arg.epoch,
      clock: { now_ms: Date.now(), offset_s: 0, zone: "UTC", hour12: true }, title: "Mail", count: asCount(rows),
      rows_total: rows.length, rows: page.map(Thread => ({ Thread })), next, tabs, active_tab } }
  }
  async messageBody(row) {
    const cached = row.peek ? null : await this.get("body", row.id)
    if (cached && !(cached.clipped && cached.text === oldPlaceholder)) return cached
    const a = await this.get("account", row.account)
    if (!a) return
    if (this.index.batch?.account === a.id) await this.index.batch.finished
    try {
      const msg = a.provider === "outlook" ? await fetchOutlookBody(await this.accessToken(a.id), row.uid)
        : await fetchImapBody(this.imapAccount(a), row.validity, row.uid)
      const writes = [], updated = { ...row, files: [] }, old = []
      const body = await this.prepareMessage(updated, msg, writes)
      if (!body) return
      // The reader can race a flag change, a sort or an archive. Never write
      // the stale message back, or attach files to a removed message.
      const saved = await this.commit(book => {
        const current = book.get(row.id)
        if (!current || (current.files.length && !current.peek)) return false
        const { peek, ...rest } = current
        old.push(current)
        book.put({ ...rest, snippet: updated.snippet, attachment: updated.attachment, files: updated.files,
          bulk: updated.bulk, ...(updated.code ? { code: updated.code } : {}) })
      }, () => {
        for (const current of old) this.deleteParts(current)
        for (const write of writes) this.put(...write)
        this.bump()
      })
      return saved ? body : this.get("body", row.id)
    } catch { return undefined }
  }
  // Hands over files that are still with the provider, one after another. `take` gets the bytes and which file they belong to.
  async fetchFiles(row, files, take) {
    const a = await this.get("account", row.account)
    if (!a) throw new Error("Missing account")
    if (a.provider === "outlook") return fetchOutlookFiles(await this.accessToken(a.id), row.uid, files.map(file => file.part.id), take)
    return fetchParts(this.imapAccount(a), row.validity, row.uid, files.map(file => file.part), take)
  }
  // One file as a stream, however large it is. What goes wrong before its first byte is an answer. After that, the stream breaks off.
  async file({ key, part } = {}) {
    const row = await this.get("message", key?.id), changed = missing()
    if (!row || row.account !== key.account) return changed
    const file = (await this.messageBody(row))?.attachments.find(a => a.id === part && a.downloadable)
    if (!file) return changed
    const headers = { ...noStore, "content-type": "application/octet-stream" }
    if (file.fileID) {
      const data = await this.get("attachment", file.fileID)
      return data ? new Response(Uint8Array.fromBase64(data), { headers }) : changed
    }
    const { readable, writable } = new IdentityTransformStream(), writer = writable.getWriter()
    let begin
    const begun = new Promise(done => { begin = done })
    this.fetchFiles(row, [file], async bytes => { begin(); await writer.write(bytes) })
      .then(async () => { begin(); await writer.close() }, async err => { begin(err); await writer.abort(err) }).catch(() => {})
    const problem = await begun
    if (!problem) return new Response(readable, { headers })
    return problem.reason === "gone" ? changed : fault(lasting.has(problem.reason) ? troubles[problem.reason] + "." : "Couldn’t reach the mail provider. Try again.")
  }
  async read(name, arg) {
    const row = await this.get("message", arg.key?.id)
    if (!row || row.account !== arg.key.account) return missing()
    const loaded = await this.messageBody(row)
    if (!loaded) return fault("Pigeon couldn’t load this message. Try again.")
    const { id, account, date, subject } = row
    const { html, messageID, ...body } = loaded
    const snippet = preview(body.text) || savedPreview(row.snippet)
    if (name === "Attachment") {
      const file = body.attachments.find(a => a.id === arg.part && a.downloadable)
      if (!file || arg.message !== id) return missing()
      const answer = (bytes, data) => ({ Attachment: { name: file.name, mime: file.mime, bytes, data } })
      if (file.fileID) return answer(file.size, await this.get("attachment", file.fileID))
      if (file.size > maxAtOnce) return fault("Update Pigeon to open this file.")
      const pieces = []
      try { await this.fetchFiles(row, [file], async bytes => { pieces.push(bytes) }) }
      catch { return fault("Couldn’t reach the mail provider. Try again.") }
      const bytes = new Uint8Array(await new Blob(pieces).arrayBuffer())
      return answer(bytes.length, bytes.toBase64())
    }
    const formatted = await restoreInlineImages(html || "", body.attachments || [], fileID => this.get("attachment", fileID))
    const rich = { html: formatted, inline_images: [], legacy_metadata: false }
    if (name === "RichBody") return { RichBody: rich }
    const attachments = (body.attachments || []).filter(file => !file.inline).map(({ fileID, contentId, part, ...file }) => file)
    const header = { ...body, attachments, id, date, sender_icon: senderIcon(row), preview: snippet, quoted: null, parts: [], mailboxes: [account + "/inbox"],
      mime: html ? "text/html" : "text/plain", fetchable: false, unread: !!row.unseen, starred: !!row.starred,
      images_allowed: false, images_guarded: true, automated: null, problem: null, arrived_at: null }
    const { code } = row.code ? row : await gist(subject, loaded, row.bulk)
    const message = { header, text: body.text, text_cut: null, content: "Loaded", from_raw: row.address, from_me: false, impostor: null,
      signin: code ? { code } : null }
    return { ReaderWithBodies: { page: { earlier: null, failure: null, failed: 0, ready: 1, total: 1,
      key: { account, id }, title: subject, revision: this.revision, messages: [message] }, bodies: html ? [[id, rich]] : [] } }
  }
  async change(input) {
    // The provider knows nothing about categories, so this does not have to wait for it.
    if (input.action?.File !== undefined) return await fileByHand(this, input) ? { Action: 0 } : missing()
    const id = input.key.account, a = await this.get("account", id)
    if (!a) return missing()
    // Microsoft moves one message per request, and a free Worker may send 50 for each one it gets. So these stay apart.
    if (a.provider === "outlook") return (await this.withAccount(id, () => this.changeAccount(id, [input])))[0]
    // Signing in takes iCloud seconds. What comes in while the account is busy goes there together.
    const waiting = this.index.waiting ??= new Map(), group = waiting.get(id) ?? { inputs: [] }
    group.inputs.push(input)
    if (!waiting.has(id)) {
      waiting.set(id, group)
      group.answers = this.withAccount(id, async () => {
        // One click can delete many messages, and their requests arrive a moment apart.
        await new Promise(done => setTimeout(done, 100))
        waiting.delete(id)
        return this.changeAccount(id, group.inputs)
      })
    }
    return (await group.answers)[group.inputs.indexOf(input)]
  }
  // One answer for each input. Neighbors with the same change go to the provider together.
  async changeAccount(id, inputs) {
    // Reserve the account before the asynchronous read, so a history batch
    // cannot start between the row lookup and the provider update.
    if (this.index.batch?.account === id) await this.index.batch.finished
    if (this.busy.has(id)) return inputs.map(() => fault("Mail is syncing. Try again in a moment."))
    this.busy.add(id)
    try {
      const a = await this.get("account", id), answers = new Map(), visits = []
      for (const input of inputs) {
        const row = await this.get("message", input.key.id), changes = changesFor(input.action)
        if (!changes) answers.set(input, fault("This action isn’t available."))
        else if (row?.account !== id) answers.set(input, missing())
        else {
          const kind = JSON.stringify([changes, row.validity])
          if (visits.at(-1)?.kind !== kind) visits.push({ kind, changes, rows: new Map() })
          visits.at(-1).rows.set(input, row)
        }
      }
      for (const { changes, rows } of visits) {
        const answer = await this.changeMessages(a, [...rows.values()], changes)
        for (const input of rows.keys()) answers.set(input, answer)
      }
      return inputs.map(input => answers.get(input))
    } finally { this.busy.delete(id) }
  }
  async changeMessages(a, rows, changes) {
    const started = Date.now(), gone = changes.archive || changes.trash, left = []
    let issue = null
    try {
      if (a.provider === "outlook") await updateOutlookFlags(await this.accessToken(a.id), rows[0].uid, changes)
      else await updateFlags(this.imapAccount(a), rows[0].validity, [...new Set(rows.map(row => row.uid))], changes)
      await this.commit(book => {
        for (const { id } of rows) {
          const current = book.get(id)
          if (current && gone) left.push(current)
          if (current) gone ? book.remove(id) : book.put({ ...current, ...changes })
        }
      }, () => {
        for (const row of left) this.deleteParts(row)
        this.bump()
      })
      return { Action: 0 }
    } catch (err) {
      issue = err?.reason ?? "pigeon " + err?.name
      // The connection may have broken off between two steps of a delete. The next check finishes what was begun.
      if (gone && a.provider !== "outlook" && !lasting.has(issue)) await this.commit(book => {
        for (const { id } of rows) if (book.get(id)) book.put({ ...book.get(id), leaving: true })
      })
      const what = rows.length > 1 ? rows.length + " messages" : "the message"
      return fault(`Couldn’t ${changes.trash ? `move ${what} to Trash` : (changes.archive ? "archive " : "update ") + what}. ` +
        (lasting.has(issue) ? troubles[issue] + "." : "Try again in a minute."))
    } finally {
      // How the last one went, to find out why it failed. Counts and one fixed word, never an address or a folder.
      if (gone || issue) this.progress(`${Object.keys(changes)[0]} ${a.provider}`, { state: issue ? "failed" : "ok", total: rows.length,
        done: issue ? 0 : rows.length, failed: issue ? rows.length : 0, unavailable: Date.now() - started, issue })
    }
  }
  async begin({ mode, account, parent, zone }) {
    const row = await this.get("account", account)
    if (!row || !["New", "Reply", "ReplyAll", "Forward"].includes(mode)) return missing()
    const fields = { to: [], cc: [], bcc: [], subject: "", body: "" }
    const draft = { account, id: crypto.randomUUID(), mode, fields, from: row.address, revision: 1, server: "Cloud",
      refs: [], thread: null, parent_id: null, attachments: [], other_version: null, quote: "", updated: Date.now() }
    let files = []
    if (mode !== "New") {
      const source = await this.get("message", parent)
      if (!source || source.account !== account) return missing()
      const loaded = await this.messageBody(source)
      if (!loaded) return fault("Pigeon couldn’t load this message. Try again.")
      const { from, to, cc, replyTo = [], text, html, messageID } = loaded
      const forward = mode === "Forward"
      const prefix = forward ? "Fwd: " : "Re: ", subject = oneLine(source.subject)
      fields.subject = subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : prefix + subject
      if (!forward) {
        if (row.alias && [...to, ...cc].some(a => a.address.toLowerCase() === row.alias.toLowerCase())) draft.from = row.alias
        const exclude = new Set(senders(row).map(v => v.toLowerCase()))
        const unique = recipients => recipients.map(a => a.address).filter(address => {
          if (!validEmail(address) || exclude.has(address.toLowerCase())) return false
          exclude.add(address.toLowerCase())
          return true
        })
        fields.to = unique(replyTo.length ? replyTo : [from])
        if (!fields.to.length && senders(row).some(a => a.toLowerCase() === from.address.toLowerCase())) fields.to = unique(to)
        if (mode === "ReplyAll") {
          fields.cc = unique([...to, ...cc])
        }
        draft.parent_id = messageID
        draft.refs = messageID ? [messageID] : []
      }
      draft.thread = parent
      draft.quote = quoteOf({ from, to, cc, date: source.date, subject: source.subject, text: text || (html ? await visibleText(html) : "") }, forward, zone ?? this.zone)
      if (forward) {
        try {
          const { rows, left } = await copyFiles(this, draft, loaded.attachments, (sources, take) => this.fetchFiles(source, sources, take))
          files = rows
          if (left.length) draft.left_out = left
        } catch { return fault("Pigeon couldn’t load the files of this message. Try again.") }
      }
    }
    const box = await this.pack("draft", draft.id, draft)
    this.storage.transactionSync(() => {
      this.put("draft", draft.id, box)
      for (const file of files) this.put(...file)
      this.bump()
    })
    return { Draft: draft }
  }
  // What other people call the owner of an account. Their mail says it, so nobody has to type it in.
  async ownName(a, content) {
    const chosen = await this.ownerName()
    if (chosen) return chosen
    const mine = new Set(senders(a).map(address => address.toLowerCase()))
    const named = body => [...body?.to ?? [], ...body?.cc ?? []].filter(person => mine.has(person.address.toLowerCase()))
      .map(person => personName(person.name, person.address)).find(Boolean)
    const known = this.index.names ??= new Map()
    if (named(content)) return named(content)
    if (!known.has(a.id)) {
      const recent = (await this.all("message")).filter(row => row.account === a.id).sort((x, y) => y.date - x.date).slice(0, 25)
      const names = (await Promise.all(recent.map(row => this.get("body", row.id)))).map(named).filter(Boolean)
      const count = name => names.filter(other => other === name).length
      known.set(a.id, names.toSorted((x, y) => count(y) - count(x))[0] ?? "")
    }
    return known.get(a.id)
  }
  // The model writes, the person decides. Nothing is saved here.
  async write({ id, account, mode, subject, body, readers, instruction }) {
    const key = this.env.OPENROUTER_API_KEY
    if (!key) return fault("This server has no OpenRouter key, so it can’t write drafts.")
    if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 4000 || typeof subject !== "string" || subject.length > 998 ||
        typeof body !== "string" || body.length > 100000 || !["New", "Reply", "ReplyAll", "Forward"].includes(mode) ||
        !Array.isArray(readers) || readers.length > 100 || readers.some(name => typeof name !== "string" || name.length > 320))
      return fault("Say in a few words what the email should be about.")
    const draft = id ? await this.get("draft", id) : null
    const a = await this.get("account", draft?.account ?? account)
    if (!a) return missing()
    const source = draft?.thread ? await this.get("message", draft.thread) : null
    // Archiving removes the message, but the draft still quotes it.
    const loaded = source ? await this.messageBody(source) : null
    const message = loaded ? loaded.text || (loaded.html ? await visibleText(loaded.html) : "") : draft?.quote ?? ""
    const names = readers.map(name => personName(name)).filter(Boolean).slice(0, 20)
    try {
      return { WrittenDraft: await writeDraft({ instruction: instruction.trim(), draft: body, subject, mode, message,
        writer: await this.ownName(a, loaded), readers: names, from: personName(source?.sender) }, key) }
    } catch (err) {
      return fault(err?.status === 402 ? "Your OpenRouter credits ran out." : err?.status === 429 || err?.status >= 500 ? "The model is busy. Try again in a moment."
        : "Couldn’t write the draft. Try again.")
    }
  }
  async shownDrafts() { return (await this.all("draft")).filter(d => !this.removed.has(d.account)) }
  async drafts({ account, limit }) {
    return (await this.shownDrafts()).filter(d => !account || d.account === account)
      .sort((a, b) => b.updated - a.updated).slice(0, Math.min(Number(limit) || 200, 200)).map(d => ({
        id: d.id, account: d.account, revision: d.revision, conversation: d.thread, local: false, on_server: true,
        to: d.fields.to, subject: d.fields.subject, preview: d.fields.body.replace(/\s+/g, " ").trim().slice(0, 170), date: d.updated,
      }))
  }
  async draft(name, arg) {
    const id = name === "GetDraft" ? arg : arg.id
    if (this.busy.has(id)) return fault("This draft is busy. Try again in a moment.")
    this.busy.add(id)
    try {
      const d = await this.get("draft", id)
      if (!d) return missing()
      if (name === "GetDraft") return { Draft: d }
      if (arg.revision !== d.revision) return fault("This draft changed on another device. Reopen it to see the latest version.")
      const a = await this.get("account", d.account)
      if (!a) return missing()
      const uncertain = "Delivery is uncertain. " + (keepsCopies.has(a.provider) ? "Check Sent before you discard this draft or start a new message."
        : "The message may have gone out, so ask the recipient before you send it again.")
      if (d.sending && name !== "DiscardDraft") return fault(uncertain)
      if (name === "SaveDraft") {
        const f = arg.fields
        if (!f || ![f.to, f.cc, f.bcc].every(list => Array.isArray(list) && list.length <= 100 &&
            list.every(v => typeof v === "string" && v.length <= 320)) ||
            typeof f.subject !== "string" || typeof f.body !== "string" ||
            (f.track_opens !== undefined && typeof f.track_opens !== "boolean"))
          return fault("Check the recipients and sender.")
        if (arg.from != null && arg.from !== d.from) {
          // Move the same draft and its revision together. Replies keep their source mailbox.
          const account = (await this.all("account")).find(a => senders(a).includes(arg.from))
          if (!account || (d.account !== account.id && (d.mode !== "New" || d.thread)))
            return fault("Choose a sender for this account.")
          d.account = account.id
          d.from = arg.from
        }
        d.fields = { to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body: f.body }
        if (f.track_opens === true) d.fields.track_opens = true
        if (arg.quote === false) d.quote = ""
        // Only what the client lists stays. Older apps never send a list.
        const gone = Array.isArray(arg.files) ? (d.attachments ?? []).filter(file => !arg.files.includes(file.id)) : []
        d.attachments = (d.attachments ?? []).filter(file => !gone.includes(file))
        return await this.keepDraft(d, () => { for (const file of gone) dropFiles(this, id, file.id) })
      }
      if (name === "AttachFile") {
        const wrong = attachFile(this, d, arg)
        return wrong ? fault(wrong) : await this.keepDraft(d)
      }
      if (name === "SendDraft") {
        const outlook = a.provider === "outlook", outgoing = Object.assign(structuredClone(d), newIdentity(d.from), { name: await this.ownerName() })
        let saveTracking
        try {
          outgoing.files = (d.attachments ?? []).map(file => ({ ...file, read: () => readFile(this, id, file) }))
          const limit = d.parent_id ? maxOutlookReply : maxOutlookFiles
          if (outlook && outgoing.files.reduce((sum, file) => sum + file.size, 0) > limit)
            return fault(`An Outlook account can send up to ${d.parent_id ? "2 MB of files in a reply" : "3 MB of files"}. Remove some, or send them from another account.`)
          if (d.quote) outgoing.fields.body += "\n\n" + d.quote
          if (d.fields.track_opens === true) saveTracking = await prepareTracking(this, outgoing)
          const token = outlook ? await this.accessToken(a.id) : null
          // Persist before contacting the provider. A restart must not enable a second delivery.
          this.put("draft", id, await this.pack("draft", id, { ...d, sending: true }))
          if (outlook) await sendOutlook(token, outgoing)
          else await sendSmtp(connection(a, a.password), outgoing)
        } catch (error) {
          if (error.uncertain) return fault(uncertain)
          this.put("draft", id, await this.pack("draft", id, d))
          return fault("Pigeon couldn’t send this message. Check the sender and recipients, then try again.")
        }
        this.dropDraft(id, keepsCopies.has(a.provider) ? null : await this.pack("sent", id, waitingCopy(outgoing)))
        // A tracking failure after acceptance must never offer a retry.
        if (saveTracking) {
          try { this.storage.transactionSync(saveTracking) } catch {}
        }
        return { Submission: { id: this.revision, account: d.account, state: "sent", due_ms: null, waiting: null, failure: null } }
      }
      this.dropDraft(id)
      return "Removed"
    } finally { this.busy.delete(id) }
  }
  async keepDraft(d, also = () => {}) {
    d.revision++
    d.updated = Date.now()
    if (encode(JSON.stringify(d)).length > 1000000) return fault("This draft is too large to save.")
    const box = await this.pack("draft", d.id, d)
    this.storage.transactionSync(() => {
      this.put("draft", d.id, box)
      also()
      this.bump()
    })
    return { Draft: d }
  }
  dropDraft(id, copy) {
    this.storage.transactionSync(() => {
      this.remove("draft", id)
      // The copy for the Sent folder still needs the files.
      if (copy) this.put("sent", id, copy)
      else dropFiles(this, id)
      this.bump()
    })
  }
  async command(name, arg, valid = () => true) {
    switch (name) {
      case "Directory": return { Directory: await this.directory() }
      case "View": case "SearchMail": return this.view(arg, name === "SearchMail")
      case "RichBody": case "Attachment": case "ReaderWithBodies": return this.read(name, arg)
      case "CheckNow": await this.syncDue(true); return "Configured"
      case "SubmitMail": return this.change(arg)
      case "ShowInInbox": return this.showInInbox(arg ?? {})
      case "RemoveAccount": return this.removeAccount(arg ?? {})
      case "SetName": return this.setName(arg ?? {})
      case "LearnSorting": return { Learned: await learn(this, valid) }
      case "SortingRules": return sortingRules(this, arg?.action)
      case "WriteDraft": return this.write(arg ?? {})
      case "DraftRows": return { DraftRows: await this.drafts(arg) }
      case "BeginDraft": return this.begin(arg)
      case "UploadPart": {
        const wrong = await storePart(this, arg ?? {})
        return wrong ? fault(wrong) : "Stored"
      }
      case "SaveDraft": case "AttachFile": case "DiscardDraft": case "GetDraft": case "SendDraft": return this.draft(name, arg)
      default: return fault("This action isn’t available.")
    }
  }
}
