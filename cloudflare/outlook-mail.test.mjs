import test from "node:test"
import assert from "node:assert/strict"
import { fetchOutlookInbox, sendOutlook, updateOutlookFlags } from "./outlook-mail.mjs"

const jsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
const inbox = { id: "inbox-id" }
const row = (id, options = {}) => ({ id, isRead: false, flag: { flagStatus: "flagged" },
  subject: "Test", from: { emailAddress: { name: "Sender", address: "sender@example.test" } },
  receivedDateTime: "2026-12-20T12:00:00Z", ...options })
const headers = request => new Headers(request.headers)

test("fetch returns newest messages as MIME bytes and skips known bodies", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith("/me/mailFolders/inbox?$select=id")) return jsonResponse(inbox)
    if (String(url).includes("/messages?$top=40")) return jsonResponse({ value: [row("new/id"), row("known", { isRead: true })] })
    if (String(url).endsWith("/new%2Fid/$value")) return new Response(new Uint8Array([0, 255, 13, 10]))
    throw new Error("unexpected request")
  }
  const result = await fetchOutlookInbox("short-token", [{ uid: "known" }], fetcher)
  assert.equal(result.uidValidity, "graph")
  assert.deepEqual(result.messages.map(message => [message.uid, message.unseen, message.starred]), [
    ["new/id", true, true], ["known", false, true],
  ])
  assert.deepEqual([...result.messages[0].raw], [0, 255, 13, 10])
  assert.equal(Object.hasOwn(result.messages[1], "raw"), false)
  assert.equal(calls.length, 3)
  for (const call of calls) assert.match(headers(call.init).get("prefer"), /ImmutableId/)
})

test("fetch checks known messages outside the first page in Graph batches", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes("mailFolders/inbox?$select")) return jsonResponse(inbox)
    if (String(url).includes("messages?$top=40")) return jsonResponse({ value: [row("latest")] })
    if (String(url).endsWith("/$batch")) return jsonResponse({ responses: [
      { id: "1", status: 200, body: { ...row("old"), parentFolderId: inbox.id } },
      { id: "2", status: 200, body: { ...row("moved"), parentFolderId: "archive-id" } },
      { id: "3", status: 404, body: {} },
    ] })
    if (String(url).endsWith("/latest/$value")) return new Response("mime")
    throw new Error("unexpected request")
  }
  const result = await fetchOutlookInbox("token", ["old", "moved", "gone"].map(uid => ({ uid })), fetcher)
  assert.deepEqual(result.messages.map(message => message.uid), ["latest", "old"])
  assert.equal(result.partial, undefined)
  assert.equal(calls.filter(call => call.url.endsWith("/$batch")).length, 1)
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith("/$batch")).init.body).requests.map(item => item.method), ["GET", "GET", "GET"])
})

test("fetch bounds old-ID checks and marks the result partial", async () => {
  const fetcher = async url => {
    if (String(url).includes("mailFolders/inbox?$select")) return jsonResponse(inbox)
    if (String(url).includes("messages?$top=40")) return jsonResponse({ value: [] })
    if (String(url).endsWith("/$batch")) return jsonResponse({ responses: [] })
    throw new Error("unexpected request")
  }
  const result = await fetchOutlookInbox("token", Array.from({ length: 41 }, (_, i) => ({ uid: `old-${i}` })), fetcher)
  assert.equal(result.partial, true)
})

test("oversized MIME uses synthetic header-only bytes", async () => {
  const fetcher = async url => {
    if (String(url).includes("mailFolders/inbox?$select")) return jsonResponse(inbox)
    if (String(url).includes("messages?$top=40")) return jsonResponse({ value: [row("large")] })
    if (String(url).endsWith("/$value")) return new Response(new Uint8Array(300_000))
    throw new Error("unexpected request")
  }
  const [message] = (await fetchOutlookInbox("token", [], fetcher)).messages
  assert.equal(message.headerOnly, true)
  assert.match(new TextDecoder().decode(message.raw), /Subject: Test/)
  assert.ok(message.raw instanceof Uint8Array)
})

test("updates flags with PATCH and moves archive or trash without deletion", async () => {
  const calls = []
  const fetcher = async (url, init) => { calls.push({ url: String(url), init }); return jsonResponse({ id: "ok" }) }
  await updateOutlookFlags("token", "id/one", { unseen: true, starred: false }, fetcher)
  assert.equal(calls[0].init.method, "PATCH")
  assert.deepEqual(JSON.parse(calls[0].init.body), { isRead: false, flag: { flagStatus: "notFlagged" } })
  await updateOutlookFlags("token", "id/one", { archive: true }, fetcher)
  assert.equal(calls[1].init.method, "POST")
  assert.deepEqual(JSON.parse(calls[1].init.body), { destinationId: "archive" })
  await updateOutlookFlags("token", "id/one", { trash: true }, fetcher)
  assert.deepEqual(JSON.parse(calls[2].init.body), { destinationId: "deleteditems" })
  assert.ok(calls.every(call => !call.url.includes("/delete")))
})

test("sendMail sends validated recipients and keeps a Sent copy", async () => {
  let captured
  const fetcher = async (url, init) => { captured = { url: String(url), init }; return new Response(null, { status: 202 }) }
  assert.equal(await sendOutlook("token", { fields: {
    to: ["to@example.test"], cc: ["cc@example.test"], bcc: ["bcc@example.test"], subject: "Hi", body: "Body",
  } }, fetcher), true)
  assert.match(captured.url, /\/me\/sendMail$/)
  const body = JSON.parse(captured.init.body)
  assert.equal(body.saveToSentItems, true)
  assert.equal(body.message.body.content, "Body")
  assert.equal(body.message.bccRecipients[0].emailAddress.address, "bcc@example.test")
})

test("provider details and invalid inputs do not reach error messages", async () => {
  await assert.rejects(fetchOutlookInbox("token", [], async () => { throw new Error("secret provider detail") }),
    error => error.message === "Outlook request failed")
  let connected = false
  await assert.rejects(sendOutlook("token", { fields: {
    to: ["Name <x@example.test>"], cc: [], bcc: [], subject: "", body: "",
  } }, async () => { connected = true }), /Outlook request failed/)
  assert.equal(connected, false)
})

test("tracked Outlook sends escape the message and flag a lost submission response", async () => {
  const trackingURL = "https://mail.example.test/o/" + "a".repeat(43) + ".gif"
  const draft = { fields: { to: ["to@example.test"], cc: [], bcc: [], subject: "Hi", body: "<script>bad</script>" }, trackingURL }
  let received
  await sendOutlook("token", draft, async (_url, init) => {
    received = JSON.parse(init.body).message.body
    return new Response(null, { status: 202 })
  })
  assert.equal(received.contentType, "HTML")
  assert.match(received.content, /&lt;script&gt;bad/)
  assert.match(received.content, /first load/)
  assert.ok(received.content.includes(trackingURL))
  await assert.rejects(sendOutlook("token", draft, async () => { throw new Error("offline") }), { uncertain: true })
  await assert.rejects(sendOutlook("token", draft, async () => new Response(null, { status: 400 })), error => !error.uncertain)
})
