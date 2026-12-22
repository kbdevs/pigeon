import test from "node:test"
import assert from "node:assert/strict"
import { fetchOutlookInbox, fetchOutlookByUIDs, fetchOutlookBody, fetchOutlookHeaders, listOutlookSince, sendOutlook, updateOutlookFlags } from "./outlook-mail.mjs"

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

test("headers come in batches of 20, and only a definite answer counts", async () => {
  const sizes = []
  const fetcher = async (url, init) => {
    assert.match(String(url), /\/\$batch$/)
    const { requests } = JSON.parse(init.body)
    sizes.push(requests.length)
    assert.match(requests[0].url, /^\/me\/messages\/id%2F\d+\?\$select=id,internetMessageHeaders$/)
    assert.match(requests[0].headers.Prefer, /ImmutableId/)
    return jsonResponse({ responses: requests.map(({ id, url }) => {
      const n = Number(url.match(/%2F(\d+)/)[1])
      return { id, status: n === 1 ? 404 : n === 2 ? 429 : 200, body: n === 3 ? {} : { internetMessageHeaders: [{ name: "Precedence", value: "list" }] } }
    }) })
  }
  const found = await fetchOutlookHeaders("token", Array.from({ length: 21 }, (_, i) => "id/" + i), fetcher)
  assert.deepEqual(sizes, [20, 1])
  assert.equal(found.size, 20)
  assert.deepEqual([found.get("id/0"), found.get("id/1"), found.get("id/2"), found.get("id/3")], [[{ key: "precedence", value: "list" }], [], undefined, []])
  await assert.rejects(fetchOutlookHeaders("token", ["one"], async () => new Response(null, { status: 503 })), /Outlook request failed/)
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

test("lists history from midnight UTC and follows only inbox Graph pages", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    const page = new URL(String(url))
    assert.equal(page.origin, "https://graph.microsoft.com")
    if (!page.searchParams.has("$skiptoken")) {
      assert.equal(page.searchParams.get("$filter"), "receivedDateTime ge 2026-12-20T00:00:00Z")
      return jsonResponse({ value: [{ id: "one" }, { id: "same" }],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=next" })
    }
    return jsonResponse({ value: [{ id: "same" }, { id: "two" }] })
  }
  const result = await listOutlookSince("token", "2026-12-20", fetcher)
  assert.deepEqual(result, { uidValidity: "graph", uids: ["one", "same", "two"] })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => headers(call.init).get("prefer").includes("ImmutableId")))
  assert.ok(calls.every(call => call.init.redirect === "error"))
})

test("history rejects invalid dates and pagination links outside the inbox Graph path", async () => {
  let called = false
  const fetcher = async () => { called = true; return jsonResponse({ value: [],
    "@odata.nextLink": "https://attacker.example/v1.0/me/mailFolders/inbox/messages" }) }
  await assert.rejects(listOutlookSince("token", "2026-02-30", fetcher), /Outlook request failed/)
  assert.equal(called, false)
  await assert.rejects(listOutlookSince("token", "2026-02-28", fetcher), /Outlook request failed/)
  assert.equal(called, true)
})

test("fetches bounded requested IDs only while they remain in the inbox", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    const target = String(url)
    if (target.endsWith("/me/mailFolders/inbox?$select=id")) return jsonResponse(inbox)
    if (target.endsWith("/me/messages/gone?$select=id,isRead,flag,parentFolderId,subject,from,receivedDateTime"))
      return new Response(null, { status: 404 })
    if (target.endsWith("/$value")) return new Response(new Uint8Array([0, 1, 255]))
    if (target.includes("/me/messages/")) {
      const id = decodeURIComponent(target.split("/me/messages/")[1].split("?")[0])
      return jsonResponse({ ...row(id), parentFolderId: id === "moved" ? "archive" : inbox.id })
    }
    throw new Error("unexpected request")
  }
  const result = await fetchOutlookByUIDs("token", ["kept", "moved", "gone", "kept"], fetcher)
  assert.equal(result.uidValidity, "graph")
  assert.deepEqual(result.messages.map(message => [message.uid, message.unseen, message.starred]), [["kept", true, true]])
  assert.deepEqual([...result.messages[0].raw], [0, 1, 255])
  assert.equal(calls.length, 5)
  assert.ok(calls.every(call => call.init.redirect === "error"))
  await assert.rejects(fetchOutlookByUIDs("token", Array.from({ length: 13 }, (_, i) => String(i)), fetcher), /Outlook request failed/)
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

test("fetchOutlookBody returns bounded Graph text or HTML as MIME without attachments", async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith("/me/mailFolders/inbox?$select=id")) return jsonResponse(inbox)
    return jsonResponse({ id: "body/id", parentFolderId: inbox.id, subject: "Body subject",
      internetMessageHeaders: [{ name: "Message-ID", value: "<body@example.test>" },
        { name: "X-Bad", value: "ok\r\nBcc: leak@example.test" }],
      body: { contentType: "html", content: "<p>Full body</p>" }, hasAttachments: true })
  }
  const message = await fetchOutlookBody("token", "body/id", fetcher)
  assert.equal(message.uid, "body/id")
  const raw = new TextDecoder().decode(message.raw)
  assert.match(raw, /Subject: Body subject/)
  assert.match(raw, /Message-ID: <body@example\.test>/)
  assert.doesNotMatch(raw, /Bcc: leak/)
  assert.match(raw, /Content-Type: text\/html; charset=utf-8/)
  assert.match(raw, /<p>Full body<\/p>$/)
  assert.equal(calls.length, 2)
  assert.match(calls[1].url, /\$select=id,parentFolderId,subject,internetMessageHeaders,body$/)
  assert.ok(!calls[1].url.includes("attachments"))
  assert.equal(headers(calls[1].init).get("prefer"), 'IdType="ImmutableId"')
})

test("fetchOutlookBody rejects non-Inbox, mismatched, and oversized messages safely", async () => {
  let row = { id: "body", parentFolderId: "archive", body: { contentType: "text", content: "body" } }
  const fetcher = async url => String(url).endsWith("/me/mailFolders/inbox?$select=id")
    ? jsonResponse(inbox) : jsonResponse(row)
  await assert.rejects(fetchOutlookBody("token", "body", fetcher), error => error.message === "Outlook request failed")
  row = { ...row, id: "other", parentFolderId: inbox.id }
  await assert.rejects(fetchOutlookBody("token", "body", fetcher), error => error.message === "Outlook request failed")
  row = { ...row, id: "body", body: { contentType: "text", content: "x".repeat(256 * 1024) } }
  await assert.rejects(fetchOutlookBody("token", "body", fetcher), error => error.message === "Outlook request failed")
})

test("fetchOutlookBody supports plain text when Graph returns no original headers", async () => {
  const fetcher = async url => String(url).endsWith("/me/mailFolders/inbox?$select=id")
    ? jsonResponse(inbox) : jsonResponse({ id: "body", parentFolderId: inbox.id, body: { contentType: "text", content: "Plain body" } })
  const raw = new TextDecoder().decode((await fetchOutlookBody("token", "body", fetcher)).raw)
  assert.match(raw, /^Subject: \r\nMIME-Version: 1\.0\r\nContent-Type: text\/plain/u)
  assert.match(raw, /\r\n\r\nPlain body$/u)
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
  assert.equal(received.content.replace(/<[^>]+>/g, ""), "&lt;script&gt;bad&lt;/script&gt;")
  assert.ok(received.content.includes(trackingURL))
  await assert.rejects(sendOutlook("token", draft, async () => { throw new Error("offline") }), { uncertain: true })
  await assert.rejects(sendOutlook("token", draft, async () => new Response(null, { status: 400 })), error => !error.uncertain)
})

test("sync closes the gap between an Outlook burst and the previous inbox", async () => {
  const fetcher = async url => {
    if (url.includes("inbox?$select")) return jsonResponse(inbox)
    if (url.includes("messages?$top")) return jsonResponse({
      value: Array.from({ length: 40 }, (_, i) => row(String(42 - i))),
      "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=next",
    })
    if (url.endsWith("skiptoken=next")) return jsonResponse({ value: [row("2"), row("1"), row("0")] })
    if (url.endsWith("/$batch")) return jsonResponse({ responses: [
      { id: "1", status: 200, body: { ...row("1"), parentFolderId: inbox.id } },
    ] })
    if (url.endsWith("/$value")) return new Response("mime")
    throw Error("Unexpected Graph fetch")
  }
  const batch = await fetchOutlookInbox("test", [{ uid: "1" }], fetcher)
  assert.equal(batch.messages[0].uid, "41")
  assert.equal(batch.messages.at(-2).uid, "2")
  assert.ok(!batch.messages.some(msg => msg.uid === "0"))
})
