// An invented mailbox behind the whole page, with the notices the server sends whenever something changed.
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, setDefaultTimeout } from "bun:test"

// Drawing a page without a browser takes a while on a busy computer.
setDefaultTimeout(30_000)

const { Response } = globalThis
if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "https://pigeon.example/", width: 1440, height: 900 })
afterAll(() => GlobalRegistrator.unregister())

const day = 86_400_000, now = Date.now()
export const message = (n, subject = `Essay ${n}`) => ({ id: `m${n}`, subject, date: now - n * day, unread: false, category: "Primary" })
export const box = { revision: 1, mail: [], calls: [], hold: null, refuse: null, drafts: new Map(), sent: [], write: null, name: "", accounts: [], files: [], post: null }
const thread = ({ id, subject, date, unread, category }) => ({ key: { account: "a", id }, participants: "Lee Park", people: [], lead: id, mailboxes: [], fresh: false,
  impostor: null, signin: null, facts: { account: "a", id, subject, date, category, team: false, unread, starred: false, attachment: false,
    invite: false, messages: 1, sender: "Lee Park", sender_icon: null, preview: "", sender_address: "lee@example.org", unread_count: 0, draft: false } })
const count = () => ({ total: box.mail.length, unread: box.mail.filter((m) => m.unread).length })
const inbox = (id, account) => ({ id, name: "Inbox", role: "inbox", count: count(), account, leaf: "Inbox", depth: 0, hidden: false, parent: null })
const account = (id, address) => ({ info: { id, name: address, address, kind: "pigeon", owner: id }, identities: [{ address, name: "", default: true, verified: true }], sender_aliases: [], trouble: null, needs_sign_in: false, provider: "gmail", sync: "Idle",
  rights: { can_draft: true, can_send: true, open: true, mark: "Remote", star: "Remote", archive: "Remote", trash: "Remote", remote_writes: true } })
const rowsFor = ({ tab, unread }) => box.mail.filter((m) => (!tab || tab === "all" || m.category.toLowerCase() === tab) && (!unread || m.unread))
const html = { m5: "<p>Hello <b>there</b></p>", m6: "<table><tr><td>Sale</td></tr></table>" }
let serial = 0
export const answers = {
  Directory: () => ({ Directory: { revision: box.revision, inbox: count(), starred: { total: 0, unread: 0 }, unified: [inbox("@inboxes", "")], boxes: box.accounts.map(({ info }) => inbox(`${info.id}/inbox`, info.id)),
    accounts: structuredClone(box.accounts), name: box.name } }),
  RemoveAccount: ({ account }) => {
    if (box.refuse) return { fault: { reason: box.refuse } }
    box.accounts = box.accounts.filter(({ info }) => info.id !== account)
    box.revision++
    return "Removed"
  },
  SetName: ({ name }) => {
    if (box.refuse) return { fault: { reason: box.refuse } }
    box.name = name.trim()
    return "Configured"
  },
  View: ({ route, after, limit }) => {
    const found = rowsFor(route), from = Number(after) || 0, next = from + limit < found.length ? String(from + limit) : null
    return { View: { revision: box.revision, clock: { now_ms: Date.now(), offset_s: 0, zone: "UTC", hour12: true }, title: "Mail", count: count(), rows_total: found.length,
      rows: found.slice(from, from + limit).map((m) => ({ Thread: thread(m) })), next, active_tab: route.tab ?? "primary",
      tabs: ["Primary", "Updates", "All Mail"].map((name) => ({ id: name === "All Mail" ? "all" : name.toLowerCase(), name, unread: 0 })) } }
  },
  SearchMail: ({ text, after, limit }) => {
    const found = box.mail.filter((m) => `${m.subject} lee park`.toLowerCase().includes(text)), from = Number(after) || 0, next = from + limit < found.length ? String(from + limit) : null
    return { SearchPage: { revision: box.revision, top: from, total: found.length, more: !!next, next, hits: found.slice(from, from + limit).map((m) => ({ row: thread(m) })) } }
  },
  ReaderWithBodies: ({ key }) => ({ ReaderWithBodies: { page: { earlier: null, total: 1, key, title: "Essay", revision: box.revision, messages: [{ text: "Hello\n\n> Older", content: "Loaded", from_me: false, signin: null,
    header: { id: key.id, date: now, from: { name: "Lee Park", address: "lee@example.org" }, to: [{ name: "", address: "me@example.org" }], cc: [{ name: "Kim", address: "kim@example.org" }], attachments: box.files, parts: [], mime: "text/html", preview: "", quoted: null, unread: false, starred: false } }] },
    bodies: html[key.id] ? [[key.id, { html: html[key.id] }]] : [] } }),
  DraftRows: () => ({ DraftRows: [...box.drafts.values()].map((d) => ({ id: d.id, account: d.account, revision: d.revision, conversation: d.thread, to: d.fields.to, subject: d.fields.subject, preview: d.fields.body, date: now })) }),
  BeginDraft: async ({ account, mode, parent }) => {
    await box.hold
    if (box.refuse) return { fault: { reason: box.refuse } }
    const Draft = { account, id: `d${++serial}`, mode, fields: { to: mode === "New" || mode === "Forward" ? [] : ["lee@example.org"], cc: mode === "ReplyAll" ? ["kim@example.org"] : [], bcc: [], subject: mode === "New" ? "" : `${mode === "Forward" ? "Fwd" : "Re"}: Essay`, body: "" },
      from: "me@example.org", revision: 1, thread: parent ?? null, attachments: mode === "Forward" ? box.files.map(({ id, name, size }) => ({ id: "f" + id, name, size })) : [], quote: parent ? "On Mon, Lee wrote:\n> Hello" : "" }
    box.drafts.set(Draft.id, Draft)
    return { Draft: structuredClone(Draft) }
  },
  SaveDraft: ({ id, revision, from, fields }) => {
    const draft = box.drafts.get(id)
    if (!draft || draft.revision !== revision) return { fault: { reason: "This draft changed on another device." } }
    Object.assign(draft, { fields, revision: revision + 1, from: from ?? draft.from })
    return { Draft: structuredClone(draft) }
  },
  SendDraft: ({ id }) => {
    box.sent.push(box.drafts.get(id))
    box.drafts.delete(id)
    return { Submission: { id: 1, state: "sent" } }
  },
  GetDraft: (id) => ({ Draft: structuredClone(box.drafts.get(id)) }),
  WriteDraft: (wish) => box.write(wish),
  SubmitMail: async ({ key, action }) => {
    await box.hold
    if (box.refuse) return { fault: { reason: box.refuse } }
    if (action.File) box.mail.find((m) => m.id === key.id).category = action.File
    else if (typeof action === "string") box.mail = box.mail.filter((m) => m.id !== key.id)
    box.revision++
    return { Action: 0 }
  },
  LearnSorting: () => ({ Learned: null }),
  DiscardDraft: ({ id }) => { box.drafts.delete(id); return "Removed" },
}
globalThis.fetch = async (path, init) => {
  if (path === "/api/info") return Response.json({ version: "1.0", protocol: 1 })
  if (path === "/api/accounts" || path === "/api/file") return box.post(JSON.parse(init.body))
  const { command } = JSON.parse(init.body), name = typeof command === "string" ? command : Object.keys(command)[0]
  box.calls.push(name)
  const answer = await answers[name](command[name])
  return Response.json(answer?.fault ? answer : { answer })
}
let socket
globalThis.WebSocket = class extends EventTarget {
  constructor() { super(); socket = this }
  close() {}
}

export const $ = (what) => document.querySelector(what), rows = () => [...document.querySelectorAll(".mail-row")], label = (name) => $(`[aria-label="${name}"]`)
export const until = async (check) => {
  for (let i = 0; i < 400; i++) {
    const value = check()
    if (value) return value
    await Bun.sleep(10)
  }
  throw new Error("Gave up waiting for " + check)
}
export const press = (key, target = window, more = {}) => target.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...more }))
export const type = (field, text) => {
  field.value = text
  field.dispatchEvent(new Event("input", { bubbles: true }))
}
export const toasts = () => $(".toast:last-child")?.textContent ?? ""
/** Undo is only offered for a while. Leaving the page ends that at once. */
export const leave = () => window.dispatchEvent(new Event("pagehide"))
/** The server's notice, then everything the page asks for because of it. */
export const notice = async () => {
  box.calls = []
  socket.dispatchEvent(new MessageEvent("message", { data: '{"type":"refresh_required","missed":0}' }))
  await until(() => box.calls.includes("Directory"))
  await Bun.sleep(60)
}
// Compare elements by what they are. Printing a whole page after a failure takes minutes.
export const same = (a, b) => a.length === b.length && a.every((node, i) => node === b[i])
/** Runs `during` and returns the rows that left the page, and every text that took the place of the list. */
export const watching = async (during) => {
  const gone = [], shown = []
  const seen = (records) => {
    for (const { removedNodes } of records) for (const node of removedNodes) if (node.classList?.contains("mail-row")) gone.push(node)
    if (!rows().length) shown.push($("#app").textContent)
  }
  const observer = new MutationObserver(seen)
  observer.observe($("#app"), { childList: true, subtree: true })
  await during()
  seen(observer.takeRecords())
  observer.disconnect()
  return { gone: gone.map((node) => node.querySelector(".row-subject").textContent), shown }
}

const fill = () => Array.from({ length: 60 }, (_, i) => message(i + 1))
const everyone = () => [account("a", "me@example.org"), account("b", "work@northstar.example")]

/** Opens the page once for every test in a file. */
export async function start() {
  document.body.innerHTML = '<div id="app"></div>'
  // Pictures from the web need a real browser.
  localStorage.setItem("pigeon.web.prefs.v1", JSON.stringify({ images: false }))
  Object.assign(box, { mail: fill(), accounts: everyone() })
  await import("./main.ts")
}

/** Closes what the last test left open and starts over with the same sixty emails. */
export async function startOver() {
  for (let i = 0; i < 4; i++) press("Escape")
  for (const composer of document.querySelectorAll(".composer")) press("Escape", composer)
  leave()
  await Bun.sleep(30)
  Object.assign(box, { mail: fill(), hold: null, refuse: null, sent: [], write: null, name: "", files: [], post: null, accounts: everyone() })
  box.drafts.clear()
  box.revision++
  $(".brand") ?? await until(() => $(".brand"))
  $(".brand").click()
  await until(() => rows().length === 40)
}
