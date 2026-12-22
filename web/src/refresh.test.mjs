// The whole page against an invented mailbox, with the notices the server sends whenever something changed.
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, beforeEach, expect, test } from "bun:test"

const { Response } = globalThis
if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "https://pigeon.example/" })
afterAll(() => GlobalRegistrator.unregister())

const day = 86_400_000, now = Date.now()
const message = (n, subject = `Essay ${n}`) => ({ id: `m${n}`, subject, date: now - n * day, unread: false })
const box = { revision: 1, mail: [], calls: [], hold: null }
const thread = ({ id, subject, date, unread }) => ({ key: { account: "a", id }, participants: "Lee", people: [], lead: id, mailboxes: [], fresh: false,
  impostor: null, signin: null, facts: { account: "a", id, subject, date, category: "Primary", team: false, unread, starred: false, attachment: false,
    invite: false, messages: 1, sender: "Lee", sender_icon: null, preview: "", sender_address: "lee@example.org", unread_count: 0, draft: false } })
const count = () => ({ total: box.mail.length, unread: 0 })
const inbox = (id, account) => ({ id, name: "Inbox", role: "inbox", count: count(), account, leaf: "Inbox", depth: 0, hidden: false, parent: null })
const draft = { account: "a", id: "d1", mode: "New", fields: { to: [], cc: [], bcc: [], subject: "", body: "" }, from: "me@example.org", revision: 1, attachments: [], quote: "" }
const answers = {
  Directory: () => ({ Directory: { revision: box.revision, inbox: count(), starred: { total: 0, unread: 0 }, unified: [inbox("@inboxes", "")], boxes: [inbox("a/inbox", "a")],
    accounts: [{ info: { id: "a", name: "me@example.org", address: "me@example.org", kind: "pigeon", owner: "a" }, identities: [], sender_aliases: [], trouble: null, sync: "Idle",
      rights: { can_draft: true, can_send: true, open: true, mark: "Remote", star: "Remote", archive: "Remote", trash: "Remote", remote_writes: true } }] } }),
  View: ({ after, limit }) => {
    const from = Number(after) || 0, next = from + limit < box.mail.length ? String(from + limit) : null
    return { View: { revision: box.revision, clock: { now_ms: Date.now(), offset_s: 0, zone: "UTC", hour12: true }, title: "Mail", count: count(), rows_total: box.mail.length,
      rows: box.mail.slice(from, from + limit).map((m) => ({ Thread: thread(m) })), next, active_tab: "primary", tabs: [{ id: "primary", name: "Primary", unread: 0 }] } }
  },
  SearchMail: ({ text, after, limit }) => {
    const found = box.mail.filter((m) => m.subject.toLowerCase().includes(text)), from = Number(after) || 0, next = from + limit < found.length ? String(from + limit) : null
    return { SearchPage: { revision: box.revision, top: from, total: found.length, more: !!next, next, hits: found.slice(from, from + limit).map((m) => ({ row: thread(m) })) } }
  },
  ReaderWithBodies: ({ key }) => ({ ReaderWithBodies: { page: { earlier: null, total: 1, key, title: "Essay", revision: box.revision, messages: [{ text: "Hello", content: "Loaded", from_me: false, signin: null,
    header: { id: key.id, date: now, from: { name: "Lee", address: "lee@example.org" }, to: [], cc: [], attachments: [], parts: [], mime: "text/html", preview: "", quoted: null, unread: false, starred: false } }] },
    bodies: [[key.id, { html: "<p>Hello <b>there</b></p>" }]] } }),
  DraftRows: () => ({ DraftRows: [] }),
  BeginDraft: () => ({ Draft: draft }),
  SaveDraft: ({ fields, revision }) => ({ Draft: { ...draft, fields, revision: revision + 1 } }),
  SubmitMail: async ({ key }) => {
    await box.hold
    box.mail = box.mail.filter((m) => m.id !== key.id)
    box.revision++
    return { Action: 0 }
  },
  DiscardDraft: () => "Removed",
}
globalThis.fetch = async (path, init) => {
  if (path === "/api/info") return Response.json({ version: "1.0", protocol: 1 })
  const { command } = JSON.parse(init.body), name = typeof command === "string" ? command : Object.keys(command)[0]
  box.calls.push(name)
  return Response.json({ answer: await answers[name](command[name]) })
}
let socket
globalThis.WebSocket = class extends EventTarget {
  constructor() { super(); socket = this }
  close() {}
}

const $ = (what) => document.querySelector(what), rows = () => [...document.querySelectorAll(".mail-row")]
const until = async (check) => {
  for (let i = 0; i < 300; i++) {
    const value = check()
    if (value) return value
    await Bun.sleep(10)
  }
  throw new Error("Gave up waiting for " + check)
}
const press = (key) => window.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }))
const type = (field, text) => {
  field.value = text
  field.dispatchEvent(new Event("input", { bubbles: true }))
}
/** The server's notice, then everything the page asks for because of it. */
const notice = async () => {
  box.calls = []
  socket.dispatchEvent(new MessageEvent("message", { data: '{"type":"refresh_required","missed":0}' }))
  await until(() => box.calls.includes("Directory"))
  await Bun.sleep(60)
}
// Compare elements by what they are. Printing a whole page after a failure takes minutes.
const same = (a, b) => a.length === b.length && a.every((node, i) => node === b[i])
/** Runs `during` and returns the rows that left the page, and every text that took the place of the list. */
const watching = async (during) => {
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

document.body.innerHTML = '<div id="app"></div>'
box.mail = Array.from({ length: 60 }, (_, i) => message(i + 1))
await import("./main.ts")

beforeEach(async () => {
  box.mail = Array.from({ length: 60 }, (_, i) => message(i + 1))
  box.revision++
  box.hold = null
  $(".mail-brand") ?? await until(() => $(".mail-brand"))
  $(".mail-brand").click()
  await until(() => rows().length === 40)
})

test("search results stay on the page while mail changes behind them", async () => {
  $(".mail-search-btn").click()
  type($("#palette-input"), "essay")
  $("#palette-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
  await until(() => $(".search-bar-count")?.textContent === "60 results")
  press("ArrowDown")
  press("ArrowDown")
  const before = rows(), search = $(".search-bar-input")
  search.focus()
  search.value = "essay by lee"

  // A notice alone changes nothing, and nothing loads for it.
  expect(await watching(notice)).toEqual({ gone: [], shown: [] })
  expect(box.calls).toEqual(["Directory"])
  expect(same(rows(), before)).toBe(true)

  box.mail.unshift(message(0, "Essay from today"))
  box.revision++
  const { gone, shown } = await watching(notice)
  expect(shown).toEqual([])
  expect(rows()[0].textContent).toContain("Essay from today")
  // It fills whole pages, so only the last row makes room.
  expect(gone).toEqual(["Essay 40"])
  expect(same(rows().slice(1), before.slice(0, 39))).toBe(true)
  expect(rows()[2].classList.contains("is-cursor")).toBe(true)
  expect([search.value, document.activeElement === search, $(".search-bar-count").textContent]).toEqual(["essay by lee", true, "61 results"])
  search.blur()
  press("Escape")
  // The mailbox behind the search catches up.
  await until(() => rows()[0].textContent.includes("Essay from today"))
})

test("a refresh keeps every page that was loaded", async () => {
  $(".list-footer button").click()
  await until(() => rows().length === 60)
  const before = rows()
  box.mail.unshift(message(0, "Essay from today"))
  box.revision++
  expect(await watching(notice)).toEqual({ gone: [], shown: [] })
  expect(same(rows().slice(1), before)).toBe(true)
})

test("an open email is not loaded into the page again", async () => {
  rows()[4].querySelector("button").click()
  const frame = await until(() => $("iframe"))
  box.mail.unshift(message(0))
  box.revision++
  await notice()
  expect(box.calls).toContain("ReaderWithBodies")
  expect($("iframe") === frame).toBe(true)
  press("Escape")
  expect(rows().length).toBe(40)
})

test("an archived email does not come back while the provider is slow", async () => {
  let finish
  box.hold = new Promise((resolve) => { finish = resolve })
  const first = rows()[0], { key } = first.dataset
  first.querySelector('[aria-label="Mark done"]').click()
  const shown = () => rows().some((row) => row.dataset.key === key)
  expect(shown()).toBe(false)
  box.revision++
  await notice()
  expect(box.calls).toContain("View")
  expect(shown()).toBe(false)
  finish()
  await until(() => !box.mail.some((m) => m.id === "m1"))
  await notice()
  expect(shown()).toBe(false)
  expect(rows().length).toBe(40)
})

test("a draft keeps its text when the page around it changes", async () => {
  press("c")
  const body = await until(() => $(".compose-textarea"))
  type(body, "First line\nSecond line")
  type($('[aria-label="To"]'), "lee@example.org")
  $(".compose-bcc-btn").click()
  expect($(".compose-textarea") === body).toBe(true)
  expect([body.value, $('[aria-label="To"]').value]).toEqual(["First line\nSecond line", "lee@example.org"])
  type(body, "First line\nSecond line\nThird line")
  box.revision++
  await notice()
  expect($(".compose-textarea").value).toBe("First line\nSecond line\nThird line")
  press("Escape")
  await until(() => rows().length === 40)
})
