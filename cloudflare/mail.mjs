import { seal, open } from "./vault.mjs"
import PostalMime from "postal-mime"
import { verifyImap, fetchInbox, updateFlags } from "./imap.mjs"
import { verifySmtp, sendSmtp } from "./smtp.mjs"
import { error, noStore } from "./passkeys.mjs"

const providers = new Map([
  ["gmail", ["imap.gmail.com", "smtp.gmail.com", 465]],
  ["icloud", ["imap.mail.me.com", "smtp.mail.me.com", 587]],
  ["yahoo", ["imap.mail.yahoo.com", "smtp.mail.yahoo.com", 465]],
  ["fastmail", ["imap.fastmail.com", "smtp.fastmail.com", 465]],
  ["aol", ["imap.aol.com", "smtp.aol.com", 465]],
  ["zoho", ["imap.zoho.com", "smtp.zoho.com", 465]],
])
const encode = s => new TextEncoder().encode(s)
const preview = text => text.replace(/\s+/g, " ").trim().slice(0, 170)
const asCount = rows => ({ total: rows.length, unread: rows.filter(r => r.unseen).length })
const fault = reason => ({ fault: { reason } })
const missing = () => fault("This item changed. Refresh and try again.")
const box = (id, name, role, count, account = "") =>
  ({ id, name, role, count, account, leaf: name, depth: 0, hidden: false, parent: null })

function connection({ provider, address }, password) {
  const [imapHost, smtpHost, smtpPort] = providers.get(provider)
  return { provider, address, password, imapHost, smtpHost, smtpPort }
}

function thread(row) {
  const { id, account, date, subject, sender, address, snippet, attachment } = row
  const key = { id, account }
  const facts = { ...key, subject, date, category: "Personal", team: false, unread: !!row.unseen,
    starred: !!row.starred, attachment: !!attachment, invite: false, messages: 1, sender, preview: snippet,
    sender_address: address, unread_count: Number(row.unseen), draft: false }
  return { key, facts, participants: sender || address, people: [{ name: sender, address, me: false, sender: true }],
    lead: id, mailboxes: [account + "/inbox"], fresh: false, impostor: null, signin: null }
}

function addresses(items = []) {
  return items.flatMap(a => a.group ? addresses(a.group) : [{ name: a.name || "", address: a.address || "" }])
}

async function parseMessage(raw) {
  const mail = await PostalMime.parse(raw)
  const text = (mail.text || "").slice(0, 200000)
  const html = (mail.html || "").slice(0, 300000)
  const from = addresses(mail.from ? [mail.from] : [])[0] || { name: "", address: "" }
  const files = []
  const attachments = mail.attachments.map((a, i) => {
    const data = new Uint8Array(a.content)
    const downloadable = data.length <= 1024 * 1024
    if (downloadable) files.push([String(i), data])
    return { id: String(i), name: (a.filename || "Attachment").slice(0, 250), mime: a.mimeType, size: data.length,
      downloadable, cached: downloadable, too_large: !downloadable, inline: false }
  })
  const content = { from, to: addresses(mail.to), cc: addresses(mail.cc), text, html, attachments,
    messageID: mail.messageId || null, clipped: text.length < (mail.text || "").length || html.length < (mail.html || "").length }
  return { content, files, subject: (mail.subject || "").slice(0, 998), date: Date.parse(mail.date) || Date.now() }
}

// Only random entity IDs, record classes and a revision are indexed. Addresses,
// subjects, provider IDs, flags, dates and content are encrypted together.
export class MailStore {
  constructor(storage, key, busy) {
    this.storage = storage
    this.sql = storage.sql
    this.key = key
    this.busy = busy
  }
  static init(sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS vault(kind TEXT, id TEXT, box TEXT NOT NULL, PRIMARY KEY(kind,id))")
    sql.exec("CREATE TABLE IF NOT EXISTS mailbox_revision(value INTEGER)")
    sql.exec("INSERT INTO mailbox_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM mailbox_revision)")
  }
  bump() { this.sql.exec("UPDATE mailbox_revision SET value=value+1") }
  get revision() { return this.sql.exec("SELECT value FROM mailbox_revision").one().value }
  async get(kind, id) {
    if (typeof id !== "string") return
    const row = this.sql.exec("SELECT box FROM vault WHERE kind=? AND id=?", kind, id).toArray()[0]
    if (row) return open(this.key, kind + "/" + id, row.box)
  }
  async all(kind) {
    const rows = this.sql.exec("SELECT id,box FROM vault WHERE kind=? ORDER BY rowid", kind).toArray()
    return Promise.all(rows.map(r => open(this.key, kind + "/" + r.id, r.box)))
  }
  pack(kind, id, value) { return seal(this.key, kind + "/" + id, value) }
  put(kind, id, box) {
    this.sql.exec("INSERT INTO vault VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET box=excluded.box", kind, id, box)
  }
  remove(kind, id) { this.sql.exec("DELETE FROM vault WHERE kind=? AND id=?", kind, id) }
  async add(input) {
    if (!input || Object.keys(input).length !== 3 || !providers.has(input.provider) ||
        typeof input.address !== "string" || input.address.length > 320 ||
        !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/u.test(input.address) ||
        typeof input.password !== "string" || !input.password.trim() || input.password.length > 256 ||
        /[\x00-\x1f\x7f]/u.test(input.password)) return error(400, "Check the provider, email address and app password.")
    if (this.busy.has("add")) return error(409, "Another account is being added. Try again in a moment.")
    this.busy.add("add")
    try {
      const { provider, address } = input
      const accounts = await this.all("account")
      if (accounts.some(a => a.address.toLowerCase() === address.toLowerCase())) return error(409, "This address is already in Pigeon.")
      if (accounts.length >= 32) return error(409, "Pigeon already has 32 accounts.")
      const password = provider === "gmail" ? input.password.replaceAll(" ", "") : input.password
      const account = connection(input, password)
      try {
        await verifyImap(account)
        await verifySmtp(account)
      } catch {
        return error(422, "Pigeon couldn’t connect to incoming and outgoing mail. Check the provider, address and app password.")
      }
      const id = crypto.randomUUID()
      const row = { id, provider, address, password, checked: 0, trouble: null }
      this.put("account", id, await this.pack("account", id, row))
      this.bump()
      return Response.json({ ok: true }, { headers: noStore })
    } finally { this.busy.delete("add") }
  }
  deleteMessage(row) {
    this.remove("message", row.id)
    this.remove("body", row.id)
    for (const id of row.files) this.remove("attachment", id)
  }
  async sync(a) {
    if (this.busy.has(a.id)) return
    this.busy.add(a.id)
    try {
      const known = (await this.all("message")).filter(m => m.account === a.id)
      const { uidValidity, messages } = await fetchInbox(connection(a, a.password), 40, known)
      const seen = new Set(), writes = []
      for (const msg of messages) {
        const old = known.find(m => m.uid === msg.uid && m.validity === uidValidity)
        const id = old?.id || crypto.randomUUID()
        seen.add(id)
        if (old && old.unseen === msg.unseen && old.starred === msg.starred) continue
        const row = old || { id, account: a.id, uid: msg.uid, validity: uidValidity, files: [] }
        row.unseen = msg.unseen
        row.starred = msg.starred
        if (!old) {
          const { content, files, date, subject } = await parseMessage(msg.raw)
          if (msg.headerOnly || msg.truncated) {
            content.clipped = true
            content.text ||= "This message is too large to show here. Open it with your mail provider."
          }
          Object.assign(row, { date, subject, sender: content.from.name, address: content.from.address,
            snippet: preview(content.text), attachment: !!content.attachments.length })
          for (const [part, data] of files) {
            const fileID = crypto.randomUUID()
            row.files.push(fileID)
            content.attachments[Number(part)].fileID = fileID
            writes.push(["attachment", fileID, await this.pack("attachment", fileID, data.toBase64())])
          }
          writes.push(["body", id, await this.pack("body", id, content)])
        }
        writes.push(["message", id, await this.pack("message", id, row)])
      }
      const expired = known.filter(m => !seen.has(m.id))
      this.storage.transactionSync(() => {
        for (const old of expired) this.deleteMessage(old)
        for (const write of writes) this.put(...write)
        if (expired.length || writes.length || a.trouble || !a.checked) this.bump()
      })
      a.trouble = null
    } catch {
      a.trouble = "Couldn’t sync mail"
      this.bump()
    } finally {
      try {
        a.checked = Date.now()
        this.put("account", a.id, await this.pack("account", a.id, a))
      } finally { this.busy.delete(a.id) }
    }
  }
  async syncDue(force = false) {
    const due = (await this.all("account")).filter(a => force || Date.now() - a.checked > 90000)
      .sort((a, b) => a.checked - b.checked)
    const before = this.revision
    const count = force ? due.length : Math.min(3, due.length)
    for (let i = 0; i < count; i += 3) {
      await Promise.all(due.slice(i, i + 3).map(a => this.sync(a)))
    }
    return this.revision !== before
  }
  async directory() {
    const rows = await this.all("message")
    const accounts = await this.all("account")
    const inbox = asCount(rows), starred = asCount(rows.filter(r => r.starred))
    const drafts = this.sql.exec("SELECT count(*) AS n FROM vault WHERE kind='draft'").one().n
    return { keep_draft_copy: true, repairing: false, network: "Online", download_anyway: false, auto_images: false,
      revision: this.revision, auto_archive_signin: false, inbox, starred,
      accounts: accounts.map(({ id, address, trouble, checked }) => ({
        info: { id, address, name: address, kind: "pigeon", owner: id }, identities: [{ address, name: "", default: true, verified: true }],
        sender_aliases: [], rights: { can_draft: true, can_send: true, open: true, mark: "Remote", star: "Remote",
          archive: "Remote", trash: "Remote", remote_writes: true }, trouble, sync: checked ? "Idle" : "Syncing",
      })),
      unified: [box("@inboxes", "Inbox", "inbox", inbox), box("@starred", "Starred", "flagged", starred),
        box("@drafts", "Drafts", "drafts", { total: drafts, unread: 0 })],
      boxes: accounts.map(({ id }) => box(id + "/inbox", "Inbox", "inbox", asCount(rows.filter(r => r.account === id)), id)),
    }
  }
  async view(arg, search) {
    const scope = arg.route?.scope
    const text = String(arg.text || "").slice(0, 512).toLowerCase()
    const rows = (await this.all("message")).filter(row => {
      if (search) return [row.subject, row.sender, row.address, row.snippet].some(s => s.toLowerCase().includes(text))
      if (scope === "Starred") return row.starred
      return scope === "Inboxes" || scope?.Mailbox === row.account + "/inbox"
    }).sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))
    const start = Math.max(0, Number(arg.after) || 0)
    const limit = Math.max(1, Math.min(Number(arg.limit) || 40, 100))
    const page = rows.slice(start, start + limit).map(thread)
    const next = start + limit < rows.length ? String(start + limit) : null
    if (search) return { SearchPage: { revision: this.revision, top: start, total: rows.length, next, more: !!next, hits: page.map(row => ({ row })) } }
    return { View: { first_ordinal: start, first_conversation: start, revision: this.revision, epoch: arg.epoch,
      clock: { now_ms: Date.now(), offset_s: 0, zone: "UTC", hour12: true }, title: "Mail", count: asCount(rows),
      rows_total: rows.length, rows: page.map(Thread => ({ Thread })), next, tabs: [], active_tab: null } }
  }
  async read(name, arg) {
    const row = await this.get("message", arg.key?.id)
    if (!row || row.account !== arg.key.account) return missing()
    const { id, account, date, subject, snippet } = row
    const { html, messageID, ...body } = await this.get("body", id)
    const rich = { html, inline_images: [], legacy_metadata: false }
    if (name === "Attachment") {
      const file = body.attachments.find(a => a.id === arg.part && a.downloadable)
      if (!file || arg.message !== id) return missing()
      const data = await this.get("attachment", file.fileID)
      return { Attachment: { name: file.name, mime: file.mime, bytes: file.size, data } }
    }
    if (name === "RichBody") return { RichBody: rich }
    const header = { ...body, id, date, preview: snippet, quoted: null, parts: [], mailboxes: [account + "/inbox"],
      mime: html ? "text/html" : "text/plain", fetchable: false, unread: !!row.unseen, starred: !!row.starred,
      images_allowed: false, images_guarded: true, automated: null, problem: null, arrived_at: null }
    const message = { header, text: body.text, text_cut: null, content: "Loaded", from_raw: row.address, from_me: false, impostor: null }
    return { ReaderWithBodies: { page: { earlier: null, failure: null, failed: 0, ready: 1, total: 1,
      key: { account, id }, title: subject, revision: this.revision, messages: [message] }, bodies: html ? [[id, rich]] : [] } }
  }
  async change({ key, action }) {
    const row = await this.get("message", key.id)
    if (!row || row.account !== key.account) return missing()
    const changes = {}
    if (typeof action?.Read === "boolean") changes.unseen = !action.Read
    else if (typeof action?.Star === "boolean") changes.starred = action.Star
    else if (action === "Archive") changes.archive = true
    else if (action === "Trash") changes.trash = true
    else return fault("This action isn’t available.")
    if (this.busy.has(row.account)) return fault("Mail is syncing. Try again in a moment.")
    this.busy.add(row.account)
    try {
      const a = await this.get("account", row.account)
      await updateFlags(connection(a, a.password), row.validity, row.uid, changes)
      if (changes.archive || changes.trash) this.deleteMessage(row)
      else this.put("message", row.id, await this.pack("message", row.id, { ...row, ...changes }))
      this.bump()
      return { Action: 0 }
    } catch { return fault("The provider couldn’t update this message. Refresh and try again.") }
    finally { this.busy.delete(row.account) }
  }
  async begin({ mode, account, parent }) {
    const row = await this.get("account", account)
    if (!row || !["New", "Reply", "ReplyAll", "Forward"].includes(mode)) return missing()
    const fields = { to: [], cc: [], bcc: [], subject: "", body: "" }
    const draft = { account, id: crypto.randomUUID(), mode, fields, from: row.address, revision: 1, server: "Cloud",
      refs: [], thread: null, parent_id: null, attachments: [], other_version: null, quote: "", updated: Date.now() }
    if (mode !== "New") {
      const source = await this.get("message", parent)
      if (!source || source.account !== account) return missing()
      const { from, to, cc, text, messageID } = await this.get("body", parent)
      const forward = mode === "Forward"
      const prefix = forward ? "Fwd: " : "Re: "
      fields.subject = source.subject.toLowerCase().startsWith(prefix.toLowerCase()) ? source.subject : prefix + source.subject
      if (!forward) {
        fields.to = [from.address].filter(Boolean)
        if (mode === "ReplyAll") {
          const exclude = new Set([from.address.toLowerCase(), row.address.toLowerCase()])
          fields.cc = [...new Set([...to, ...cc].map(a => a.address).filter(a => a && !exclude.has(a.toLowerCase())))]
        }
        draft.parent_id = messageID
        draft.refs = messageID ? [messageID] : []
      }
      draft.thread = parent
      draft.quote = from.address + " wrote:\n" + text.replace(/^/gm, "> ")
    }
    this.put("draft", draft.id, await this.pack("draft", draft.id, draft))
    this.bump()
    return { Draft: draft }
  }
  async drafts({ account, limit }) {
    return (await this.all("draft")).filter(d => !account || d.account === account)
      .sort((a, b) => b.updated - a.updated).slice(0, Math.min(Number(limit) || 200, 200)).map(d => ({
        id: d.id, account: d.account, revision: d.revision, conversation: d.thread, local: false, on_server: true,
        to: d.fields.to, subject: d.fields.subject, preview: preview(d.fields.body), date: d.updated,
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
      if (name === "SaveDraft") {
        const f = arg.fields
        if (!f || ![f.to, f.cc, f.bcc].every(list => Array.isArray(list) && list.length <= 100 &&
            list.every(v => typeof v === "string" && v.length <= 320)) ||
            typeof f.subject !== "string" || typeof f.body !== "string" || (arg.from && arg.from !== d.from))
          return fault("Check the recipients and sender.")
        d.fields = { to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body: f.body }
        d.revision++
        d.updated = Date.now()
        if (encode(JSON.stringify(d)).length > 1000000) return fault("This draft is too large to save.")
        this.put("draft", id, await this.pack("draft", id, d))
        this.bump()
        return { Draft: d }
      }
      if (name === "SendDraft") {
        const a = await this.get("account", d.account)
        try {
          if (d.quote) d.fields.body += "\n\n" + d.quote
          await sendSmtp(connection(a, a.password), d)
        } catch { return fault("Pigeon couldn’t confirm delivery. Check Sent before you try again.") }
      }
      this.remove("draft", id)
      this.bump()
      return name === "SendDraft" ? { Submission: { id: this.revision, account: d.account, state: "sent", due_ms: null, waiting: null, failure: null } } : "Removed"
    } finally { this.busy.delete(id) }
  }
  async command(name, arg) {
    switch (name) {
      case "Directory": return { Directory: await this.directory() }
      case "View": case "SearchMail": return this.view(arg, name === "SearchMail")
      case "RichBody": case "Attachment": case "ReaderWithBodies": return this.read(name, arg)
      case "CheckNow": await this.syncDue(true); return "Configured"
      case "SubmitMail": return this.change(arg)
      case "DraftRows": return { DraftRows: await this.drafts(arg) }
      case "BeginDraft": return this.begin(arg)
      case "SaveDraft": case "DiscardDraft": case "GetDraft": case "SendDraft": return this.draft(name, arg)
      default: return fault("This action isn’t available.")
    }
  }
}
