import test from "node:test"
import assert from "node:assert/strict"
import PostalMime from "postal-mime"
import { fetchOutlookInbox, fetchOutlookByUIDs, fetchOutlookBody, fetchOutlookFiles, fetchOutlookHeaders, listOutlookSince, sendOutlook, updateOutlookFlags } from "./outlook-mail.mjs"

const jsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
const inbox = { id: "inbox-id" }
const row = (id, options = {}) => ({ id, isRead: false, flag: { flagStatus: "flagged" },
  subject: "Test", from: { emailAddress: { name: "Sender", address: "sender@example.test" } },
  receivedDateTime: "2026-12-20T12:00:00Z", ...options })
const headers = request => new Headers(request.headers)

// An inbox at Microsoft. Newest first, and everything it is asked for ends up in `calls`.
function graph({ here = [], elsewhere = [], mime = () => new Response("mime"), details = {}, fail = () => null, page = 1000 } = {}) {
  const calls = [], rows = here.map(item => typeof item === "string" ? row(item) : item)
  const fetcher = async (url, init) => {
    const { pathname, searchParams: query, search } = new URL(url), path = pathname.replace("/v1.0", "")
    calls.push(`${init.method ?? "GET"} ${path}${search}`)
    assert.match(headers(init).get("prefer"), /ImmutableId/)
    const problem = fail(path, search)
    if (problem) return problem
    if (path === "/me/mailFolders/inbox") return jsonResponse(inbox)
    if (path === "/me/mailFolders/inbox/messages") {
      const top = Math.min(Number(query.get("$top")), page), skip = Number(query.get("$skip") ?? 0)
      return jsonResponse({ value: rows.slice(skip, skip + top), ...(skip + top < rows.length ? { "@odata.nextLink": `https://graph.microsoft.com/v1.0${path}?$top=${top}&$skip=${skip + top}` } : {}) })
    }
    if (path === "/$batch") return jsonResponse({ responses: JSON.parse(init.body).requests.map(({ id, url }) => {
      const uid = decodeURIComponent(url.match(/messages\/([^?]+)/)[1]), found = rows.find(item => item.id === uid)
      return found ? { id, status: 200, body: { ...found, parentFolderId: inbox.id } } : elsewhere.includes(uid) ? { id, status: 200, body: { ...row(uid), parentFolderId: "archive-id" } } : { id, status: 404, body: {} }
    }) })
    const uid = decodeURIComponent(path.split("/")[3])
    if (path.endsWith("/attachments")) return jsonResponse({ value: details[uid].files })
    if (/\/attachments\/[^/]+\/\$value$/.test(path)) return details[uid].contents[decodeURIComponent(path.split("/")[5])]()
    if (path.endsWith("/$value")) return mime(uid)
    return jsonResponse({ ...row(uid), ...details[uid] })
  }
  return { calls, fetcher, value: id => calls.filter(call => call === `GET /me/messages/${encodeURIComponent(id)}/$value`).length }
}

test("a check returns new messages as they are and only the marks of known ones", async () => {
  const { calls, fetcher } = graph({ here: ["new/id", row("known", { isRead: true })], mime: () => new Response(new Uint8Array([0, 255, 13, 10])) })
  const result = await fetchOutlookInbox("short-token", [{ uid: "known" }], fetcher)
  assert.equal(result.uidValidity, "graph")
  assert.deepEqual(result.messages.map(message => [message.uid, message.unseen, message.starred]), [["new/id", true, true], ["known", false, true]])
  assert.deepEqual([...result.messages[0].raw], [0, 255, 13, 10])
  assert.equal(Object.hasOwn(result.messages[1], "raw"), false)
  assert.deepEqual([calls.length, result.asked, result.more], [2, 2, undefined])
})

test("a change to any known message arrives at the next check, however many there are", async () => {
  const known = Array.from({ length: 2500 }, (_, i) => ({ uid: "m" + i }))
  const here = known.filter((_, i) => i !== 100 && i !== 2400).map(({ uid }) => uid === "m2300" ? row(uid, { isRead: true }) : uid)
  const { calls, fetcher } = graph({ here, elsewhere: ["m100"] })
  const { messages, gone } = await fetchOutlookInbox("token", known, fetcher)
  assert.deepEqual([[...gone].sort(), messages.length, messages.find(message => message.uid === "m2300").unseen], [["m100", "m2400"], 2498, false])
  assert.deepEqual(calls.map(call => call.replace(/\?.*skip=/, " from ").replace(/\?.*/, "")), ["GET /me/mailFolders/inbox/messages", "GET /me/mailFolders/inbox/messages", "GET /me/mailFolders/inbox/messages from 1000",
    "GET /me/mailFolders/inbox/messages from 2000", "GET /me/mailFolders/inbox", "POST /$batch"])
})

test("only a definite answer counts as gone", async () => {
  const known = Array.from({ length: 100 }, (_, i) => ({ uid: "old-" + i }))
  const silent = await fetchOutlookInbox("token", known, graph({ fail: path => path === "/$batch" ? jsonResponse({ responses: [] }) : null }).fetcher)
  assert.deepEqual([silent.gone.size, silent.messages.length], [0, 0])
  const broken = await fetchOutlookInbox("token", known, graph({ fail: path => path === "/$batch" ? new Response(null, { status: 503 }) : null }).fetcher)
  assert.equal(broken.gone.size, 0)
  const answered = await fetchOutlookInbox("token", known, graph().fetcher)
  assert.equal(answered.gone.size, 40, "forty at a time")
  // A message can slip past the pages while others arrive. It is still there.
  const slipped = graph({ here: ["old-1"] }), hidden = async (url, init) => /\/messages\?/.test(url) ? jsonResponse({ value: [] }) : slipped.fetcher(url, init)
  const kept = await fetchOutlookInbox("token", [{ uid: "old-1" }], hidden)
  assert.deepEqual([kept.gone.size, kept.messages.map(message => message.uid)], [0, ["old-1"]])
})

test("many new messages come a few at a time, oldest first, within the requests a free Worker has", async () => {
  const here = Array.from({ length: 95 }, (_, i) => "n" + (94 - i)), known = [{ uid: "n0" }], rounds = []
  for (let round = 0; round < 12; round++) {
    const { fetcher } = graph({ here }), { messages, asked, more } = await fetchOutlookInbox("token", known, fetcher), fresh = messages.filter(message => message.raw).map(message => message.uid)
    assert.ok(asked <= 24, `${asked} requests`)
    if (!fresh.length) { assert.equal(more, undefined); break }
    rounds.push(fresh)
    known.push(...fresh.map(uid => ({ uid })))
  }
  assert.deepEqual(rounds[0], Array.from({ length: 10 }, (_, i) => "n" + (10 - i)))
  assert.equal(known.length, 95)
})

test("a large message brings its text and its files, and one Microsoft can’t convert still arrives", async () => {
  const files = [{ "@odata.type": "#microsoft.graph.fileAttachment", id: "a/1", name: "Résumé.pdf", contentType: "application/pdf", size: 3000000, isInline: false },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "a2", name: "Lunch plans", contentType: null, size: 900, isInline: false }, { "@odata.type": "#microsoft.graph.referenceAttachment", id: "a3", name: "cloud", contentType: null, size: 1 }]
  const more = { hasAttachments: true, body: { contentType: "html", content: "<p>Hello</p>" }, internetMessageHeaders: [{ name: "Message-ID", value: "<big@x.example>" }, { name: "X-Bad", value: "ok\r\nBcc: leak@example.test" }],
    toRecipients: [{ emailAddress: { name: "Me", address: "me@example.test" } }, { emailAddress: { name: "bad", address: "x\r\nBcc: y@z.example" } }] }
  const { fetcher } = graph({ here: ["plain", "large", "broken", "hopeless"], details: { large: { ...more, files }, broken: { body: { contentType: "text", content: "Still here" } }, hopeless: { body: null } },
    mime: uid => uid === "large" ? new Response(new Uint8Array(1_100_000)) : uid === "plain" ? new Response("mime") : new Response(null, { status: 500 }) })
  const { messages } = await fetchOutlookInbox("token", [], fetcher), [plain, large, broken, hopeless] = messages
  assert.deepEqual(messages.map(({ uid, headerOnly }) => [uid, headerOnly]), [["plain", undefined], ["large", undefined], ["broken", undefined], ["hopeless", true]])
  assert.equal(new TextDecoder().decode(plain.raw), "mime")
  const mail = await PostalMime.parse(large.raw)
  assert.deepEqual([mail.subject, mail.from.address, mail.messageId, mail.html.trim(), mail.to, mail.bcc], ["Test", "sender@example.test", "<big@x.example>", "<p>Hello</p>", [{ name: "Me", address: "me@example.test" }], undefined])
  assert.deepEqual(mail.attachments.map(({ filename, mimeType, content }) => { const [token, i] = new TextDecoder().decode(content).split("."); return [filename, mimeType, token === large.outline.token && large.outline.files[i].id] }),
    [["Résumé.pdf", "application/pdf", "a/1"], ["Lunch plans.eml", "message/rfc822", "a2"]])
  assert.equal((await PostalMime.parse(broken.raw)).text.trim(), "Still here")
  assert.match(new TextDecoder().decode(hopeless.raw), /Subject: Test[^]*X-Pigeon-Outlook-Header-Only: true/)
})

test("files come as they are, and a missing one says so", async () => {
  const { fetcher } = graph({ details: { m: { contents: { "a/1": () => new Response("first"), a2: () => new Response("second"), a3: () => new Response(null, { status: 404 }) } } } }), got = ["", ""]
  await fetchOutlookFiles("token", "m", ["a/1", "a2"], async (bytes, index) => { got[index] += new TextDecoder().decode(bytes) }, fetcher)
  assert.deepEqual(got, ["first", "second"])
  await assert.rejects(fetchOutlookFiles("token", "m", ["a3"], async () => {}, fetcher), { reason: "gone" })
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
  const { calls, fetcher } = graph({ here: ["kept"], elsewhere: ["moved"], mime: () => new Response(new Uint8Array([0, 1, 255])) })
  const result = await fetchOutlookByUIDs("token", ["kept", "moved", "gone", "kept"], fetcher)
  assert.equal(result.uidValidity, "graph")
  assert.deepEqual(result.messages.map(message => [message.uid, message.unseen, message.starred]), [["kept", true, true]])
  assert.deepEqual([...result.messages[0].raw], [0, 1, 255])
  assert.deepEqual(calls.map(call => call.split("?")[0]), ["GET /me/mailFolders/inbox", "POST /$batch", "GET /me/messages/kept/$value"])
  await assert.rejects(fetchOutlookByUIDs("token", Array.from({ length: 13 }, (_, i) => String(i)), fetcher), /Outlook request failed/)
})

test("opening a message works for any length of text, and says when it is gone", async () => {
  const long = "A long line. ".repeat(100_000), { fetcher } = graph({ details: { long: { body: { contentType: "text", content: long } } }, mime: () => new Response(new Uint8Array(1_100_000)) })
  assert.equal((await PostalMime.parse((await fetchOutlookBody("token", "long", fetcher)).raw)).text.trim(), long.trim())
  await assert.rejects(fetchOutlookBody("token", "gone", graph({ mime: () => new Response(null, { status: 404 }) }).fetcher), { message: "Outlook request failed", reason: "gone" })
  await assert.rejects(fetchOutlookBody("token", "", fetcher), /Outlook request failed/)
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
  // Outlook erased it in the meantime. That is what the person wanted.
  for (const change of [{ trash: true }, { unseen: false }]) await updateOutlookFlags("token", "gone", change, async () => new Response(null, { status: 404 }))
  await assert.rejects(updateOutlookFlags("token", "id", { trash: true }, async () => new Response(null, { status: 429 })), { reason: "busy" })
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

test("a reply says which message it answers, and hidden recipients stay hidden", async () => {
  const sent = [], fetcher = async (url, init) => { sent.push({ url: String(url), type: headers(init).get("content-type"), body: init.body }); return new Response(null, { status: 202 }) }
  const file = { name: "a.txt", mime: "text/plain", size: 5, read: async function* () { yield "aGVsbG8=" } }
  const draft = { from: "me@outlook.example", name: "Me", parent_id: "<parent@x.example>", refs: ["<parent@x.example>"], files: [file], fields: { to: ["to@example.test"], cc: ["cc@example.test"], bcc: [], subject: "Re:\tHi", body: "Sure ✓" } }
  await sendOutlook("token", draft, fetcher)
  await sendOutlook("token", { ...draft, fields: { ...draft.fields, bcc: ["hidden@example.test"] } }, fetcher)
  assert.deepEqual(sent.map(({ url, type }) => [url.split("/v1.0")[1], type]), [["/me/sendMail", "text/plain"], ["/me/sendMail", "application/json"]])
  const mail = await PostalMime.parse(Buffer.from(sent[0].body, "base64"))
  assert.deepEqual([mail.inReplyTo, mail.references, mail.subject, mail.text.trim(), mail.from, mail.cc[0].address, mail.attachments[0].filename],
    ["<parent@x.example>", "<parent@x.example>", "Re: Hi", "Sure ✓", { name: "Me", address: "me@outlook.example" }, "cc@example.test", "a.txt"])
  assert.equal(JSON.parse(sent[1].body).message.bccRecipients[0].emailAddress.address, "hidden@example.test")
  assert.ok(!sent[0].body.includes("hidden") && JSON.parse(sent[1].body).message.subject === "Re: Hi")
  await assert.rejects(sendOutlook("token", draft, async () => new Response(null, { status: 503 })), { uncertain: true })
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
