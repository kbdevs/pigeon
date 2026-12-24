import test from "node:test"
import assert from "node:assert/strict"
import { checkPrimary, hasOptOut, isBulk } from "./bulk.mjs"
import { sorter } from "./categories.mjs"

const header = (key, value) => ({ key, value })
const optOut = header("list-unsubscribe", "<https://college.example/u>")

test("an unsubscribe header marks mass mail, except in a group discussion", () => {
  assert.equal(isBulk([header("subject", "Hello"), optOut]), true)
  assert.equal(isBulk([header("subject", "Hello"), header("list-unsubscribe", " ")]), false)
  assert.equal(isBulk([]), false)
  assert.equal(isBulk([optOut, header("precedence", "bulk")]), true)
  assert.equal(isBulk([optOut, header("precedence", "List")]), false)
  assert.equal(isBulk([optOut, header("x-google-group-id", "1234")]), false)
})

test("an unsubscribe link counts too, but not in a reply, a forward or a note about one", () => {
  const row = { address: "admissions@college.edu", subject: "Still thinking about us?" }
  const found = (content, more = {}, headers = []) => hasOptOut(headers, { ...row, ...more }, typeof content === "string" ? { html: content } : content)
  for (const html of [
    `<p>Sent by the college. <a class="x"\n href="https://college.edu/u"><span>Unsubscribe</span></a></p>`,
    `<a href="https://click.college.edu/unsubscribe?u=${"x".repeat(1500)}">Email settings</a>`,
    `<p>To unsubscribe from this list, <a href="https://college.edu/u">please click here</a>.</p>`,
    `<p><a href="https://college.edu/u"><b>Click here</b></a> to unsubscribe.</p>`,
    `<p>You can <a href="https://college.edu/u">opt out or unsubscribe</a> at any time.</p>`,
  ]) assert.equal(found(html), true, html.slice(0, 80))
  for (const text of ["Bye!\n\nUnsubscribe: https://college.edu/u", "To unsubscribe, visit https://college.edu/u", "Unsubscribe ( https://college.edu/u )",
    "Unsubscribe\nhttps://college.edu/u", "Settings: https://college.edu/unsubscribe/123"]) assert.equal(found({ text }), true, text)
  const link = `<a href="https://college.edu/u">Unsubscribe</a>`
  assert.equal(found({ html: link, text: "no link here" }), true)
  assert.equal(found(link, { address: "friend@gmail.com" }), false, "a person can paste one")
  for (const subject of ["Re: Still thinking about us?", "Fwd: Sale", "FW: Sale"]) assert.equal(found(link, { subject }), false, subject)
  assert.equal(found(link, {}, [header("in-reply-to", "<1@college.edu>")]), false)
  assert.equal(found(link, {}, [header("precedence", "list")]), false)
  for (const content of [
    `<p>Can you add an unsubscribe link to the newsletter? Thanks, Sam</p><a href="https://northstar.example">northstar.example</a>`,
    `<p>See <a href="https://northstar.example/a">the draft</a>. How do people unsubscribe?</p>`,
    { text: "Three people asked how to unsubscribe today.\n\nSam\n\nhttps://northstar.example" }, { text: "" }, {},
  ]) assert.equal(found(content), false, JSON.stringify(content))
})

test("a hostile message cannot hold up the check", () => {
  const started = performance.now()
  for (const part of ["unsubscribe ", "<a ", "<a href=x>here</a> to unsubscribe", "https://", "here <b>", "unsubscribe <a x><b> "]) {
    const text = part.repeat(Math.ceil(300000 / part.length))
    hasOptOut([], { address: "a@b.com", subject: "" }, { html: text })
    hasOptOut([], { address: "a@b.com", subject: "" }, { text })
  }
  assert.ok(performance.now() - started < 1000)
})

test("older mail in Primary is checked once, newest first, and one silent account does not stop the others", async t => {
  const row = (id, more) => ({ id, account: "outlook", uid: "uid-" + id, validity: "graph", category: "Primary", address: "admissions@college.edu",
    subject: "Hello", snippet: "", date: 1, sorter, ...more })
  const rows = new Map([
    row("mass", { date: 2 }), row("person"), row("gone"), row("later"), row("linked"),
    row("known", { bulk: false }), row("friend", { address: "friend@gmail.com" }), row("elsewhere", { category: "Updates" }),
    row("code", { subject: "482913 is your login code" }), row("unreachable", { account: "imap", uid: 7, validity: "1" }),
  ].map(row => [row.id, row]))
  const accounts = [{ id: "imap", provider: "gmail" }, { id: "outlook", provider: "outlook" }]
  const totals = [], asked = []
  let busy = true
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { requests } = JSON.parse(init.body)
    asked.push(requests.map(({ url }) => url.split("/").at(-1).split("?")[0]))
    return Response.json({ responses: requests.map(({ id, url }) => {
      if (url.includes("uid-gone")) return { id, status: 404 }
      if (url.includes("uid-later") && busy) return { id, status: 429 }
      return { id, status: 200, body: { internetMessageHeaders: url.includes("uid-mass") ? [{ name: "List-Unsubscribe", value: "<https://college.edu/u>" }] : [] } }
    }).reverse() })
  })
  const mail = { busy: new Set(), index: {}, accessToken: async () => "token", imapAccount: () => ({}), tally: (...total) => totals.push(total),
    all: async kind => kind === "message" ? [...rows.values()] : accounts,
    get: async (_kind, id) => id === "linked" ? { html: '<a href="https://college.edu/u">Unsubscribe</a>' } : undefined,
    commit: async (change, also, still) => {
      if (!still()) return false
      change({ get: id => rows.get(id), put: row => rows.set(row.id, row) })
      also()
      return true
    } }
  const signedIn = () => true
  assert.equal(await checkPrimary(mail, () => false), false)
  assert.equal(await checkPrimary(mail, signedIn), true)
  assert.deepEqual(asked, [["uid-mass", "uid-person", "uid-gone", "uid-later", "uid-linked"]])
  const bulk = () => Object.fromEntries([...rows.values()].map(row => [row.id, row.bulk]))
  const expected = { mass: true, person: false, gone: false, later: undefined, linked: true, known: false,
    friend: undefined, elsewhere: undefined, code: undefined, unreachable: undefined }
  assert.deepEqual(bulk(), expected)
  assert.deepEqual(["mass", "linked", "person"].map(id => rows.get(id).sorter), [0, 0, sorter], "what is mass mail gets another look")
  assert.deepEqual(Object.fromEntries(totals.map(([lane, ...counts]) => [lane, counts])), { headers: [4, 2], "headers failed": [1, 0] })
  assert.deepEqual([...mail.index.quiet], ["imap"])
  assert.equal(await checkPrimary(mail, signedIn), false, "nothing new, so nobody has to refresh")
  busy = false
  assert.equal(await checkPrimary(mail, signedIn), true)
  assert.deepEqual(bulk(), { ...expected, later: false })
  assert.equal(await checkPrimary(mail, signedIn), false)
  assert.deepEqual(asked.slice(1), [["uid-later"], ["uid-later"]])
  assert.equal(mail.busy.size, 0)
  rows.set("mass", row("mass"))
  accounts[1].trouble = "Couldn’t sync mail"
  assert.equal(await checkPrimary(mail, signedIn), false, "an account that cannot sync is left alone")
  assert.equal(asked.length, 3)
})
