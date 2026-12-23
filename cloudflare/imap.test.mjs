import test from "node:test"
import assert from "node:assert/strict"
import PostalMime from "postal-mime"
import { createImapAdapter } from "./imap.mjs"

const enc = new TextEncoder()
const account = { imapHost: "imap.example.test", address: 'a"b@example.test', password: "p\\w", provider: "test" }
const join = (...parts) => {
  const size = parts.reduce((n, part) => n + part.length, 0)
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

function fakeSocket(response, chunkSize = 7) {
  const bytes = response instanceof Uint8Array ? response : enc.encode(response)
  const writes = []
  let offset = 0
  const socket = {
    readable: new ReadableStream({ pull(controller) {
      if (offset >= bytes.length) return controller.close()
      const end = Math.min(offset + chunkSize, bytes.length)
      controller.enqueue(bytes.slice(offset, end)); offset = end
    } }),
    writable: new WritableStream({ write(chunk) { writes.push(new TextDecoder().decode(chunk)) } }),
    close() { socket.closed = true },
    writes,
    closed: false,
  }
  return socket
}

test("fetchInbox returns selected UIDs and fetches only unknown bodies in one request", async () => {
  const raw11 = new Uint8Array([0xff, 0, 13, 10])
  const raw9 = new Uint8Array([65, 0, 13, 10, 66])
  const response = join(enc.encode(
    "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1 MOVE\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 3 EXISTS\r\nA3 OK selected\r\n" +
    "* 1 FETCH (UID 9 FLAGS (\\Seen) RFC822.SIZE 5)\r\n" +
    "* 2 FETCH (UID 10 FLAGS (\\Flagged) RFC822.SIZE 20)\r\n" +
    "* 3 FETCH (UID 11 FLAGS () RFC822.SIZE 4)\r\nA4 OK metadata\r\n" +
    `* 3 FETCH (BODY[] {${raw11.length}}\r\n`), raw11, enc.encode(
    " UID 11 FLAGS (\\Flagged) )\r\n" +
    `* 1 FETCH (BODY[] {${raw9.length}}\r\n`), raw9, enc.encode(" UID 9 FLAGS (\\Seen) )\r\nA5 OK bodies\r\n"))
  const socket = fakeSocket(response)
  const adapter = createImapAdapter(async (host, options) => { assert.equal(host, account.imapHost); assert.deepEqual(options, { secureTransport: "on" }); return socket })
  const result = await adapter.fetchInbox(account, 3, [{ uid: 10, validity: "77", unseen: true, starred: true }])
  assert.equal(result.uidValidity, "77")
  assert.deepEqual(result.messages.map(m => [m.uid, m.unseen, m.starred]), [[11, true, false], [10, true, true], [9, false, false]])
  assert.deepEqual([...result.messages[0].raw], [...raw11])
  assert.equal(Object.hasOwn(result.messages[1], "raw"), false)
  assert.deepEqual([...result.messages[2].raw], [...raw9])
  assert.match(socket.writes[3], /FETCH 1:\* \(UID FLAGS RFC822\.SIZE\)/)
  assert.match(socket.writes[4], /UID FETCH 11,9 \(UID BODY\.PEEK\[\]\)/)
  assert.match(socket.writes[0], /LOGIN "a\\"b@example\.test" "p\\\\w"/)
  assert.equal(socket.closed, true)
})

test("fetchInbox uses a bounded header fetch for a large new message", async () => {
  const header = enc.encode("Subject: large\r\nFrom: sender@example.test\r\n\r\n")
  const response = join(enc.encode(
    "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 88] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n" +
    "* 1 FETCH (UID 42 FLAGS () RFC822.SIZE 1048577)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (BODY[HEADER]<0> {${header.length}}\r\n`), header, enc.encode(" UID 42 )\r\nA5 OK headers\r\n"))
  const socket = fakeSocket(response)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.fetchInbox(account)
  assert.equal(result.messages[0].uid, 42)
  assert.deepEqual([...result.messages[0].raw], [...header])
  assert.match(socket.writes[4], /BODY\.PEEK\[HEADER\]<0\.65536>/)
})

test("fetchInbox switches to headers when new bodies exceed the batch budget", async () => {
  const body = new Uint8Array(900_000).fill(65)
  const parts = [enc.encode("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n* OK [UIDVALIDITY 99] valid\r\n* 6 EXISTS\r\nA3 OK selected\r\n")]
  for (let sequence = 1; sequence <= 6; sequence++) parts.push(enc.encode(`* ${sequence} FETCH (UID ${100 + sequence} FLAGS () RFC822.SIZE 900000)\r\n`))
  parts.push(enc.encode("A4 OK metadata\r\n"))
  for (const [tag, ids] of [["A5", [106, 105, 104, 103]], ["A6", [102]]]) {
    for (const uid of ids) parts.push(enc.encode(`* ${uid - 100} FETCH (BODY[] {${body.length}}\r\n`), body, enc.encode(` UID ${uid} FLAGS () )\r\n`))
    parts.push(enc.encode(`${tag} OK bodies\r\n`))
  }
  const header = enc.encode("Subject: capped\r\n\r\n")
  parts.push(enc.encode(`* 1 FETCH (BODY[HEADER]<0> {${header.length}}\r\n`), header, enc.encode(" UID 101 )\r\nA7 OK header\r\n"))
  const socket = fakeSocket(join(...parts), 8192)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.fetchInbox(account)
  assert.equal(result.messages.length, 6)
  assert.equal(result.messages.slice(0, 5).every(message => message.raw.length === body.length), true)
  assert.deepEqual([...result.messages[5].raw], [...header])
  assert.match(socket.writes[6], /BODY\.PEEK\[HEADER\]<0\.65536>/)
})

test("fetchHeaders reads folded, empty and missing headers without marking anything as read", async () => {
  const start = "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n* OK [UIDVALIDITY 77] valid\r\n* 3 EXISTS\r\nA3 OK selected\r\n"
  const section = "BODY[HEADER.FIELDS (LIST-UNSUBSCRIBE PRECEDENCE X-GOOGLE-GROUP-ID IN-REPLY-TO)]"
  const folded = enc.encode("List-Unsubscribe: <https://example.test/u?a=1:2>,\r\n <mailto:u@example.test>\r\nPrecedence: bulk\r\n\r\n")
  const socket = fakeSocket(join(enc.encode(start + `* 1 FETCH (UID 9 ${section} {${folded.length}}\r\n`), folded,
    enc.encode(`)\r\n* 2 FETCH (${section} {2}\r\n\r\n UID 10)\r\n* 3 FETCH (UID 11 ${section} "")\r\nA4 OK headers\r\n`)))
  const found = await createImapAdapter(async () => socket).fetchHeaders(account, "77", [9, 10, 11, 12])
  assert.deepEqual([...found], [[9, [{ key: "list-unsubscribe", value: "<https://example.test/u?a=1:2>, <mailto:u@example.test>" },
    { key: "precedence", value: "bulk" }]], [10, []], [11, []], [12, []]])
  assert.match(socket.writes[3], /UID FETCH 9,10,11,12 \(UID BODY\.PEEK\[HEADER\.FIELDS \(LIST-UNSUBSCRIBE /)
  const many = fakeSocket(start + "A4 OK headers\r\nA5 OK headers\r\n")
  assert.equal((await createImapAdapter(async () => many).fetchHeaders(account, "77", Array.from({ length: 251 }, (_, i) => i + 1))).size, 251)
  assert.match(many.writes[4], /UID FETCH 251 /)
  for (const [validity, uids] of [["78", [9]], ["77", [9, 0]], ["77", ["9"]]])
    await assert.rejects(createImapAdapter(async () => fakeSocket(start)).fetchHeaders(account, validity, uids), /IMAP request failed/)
})

const ready = "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n* OK [UIDVALIDITY 77] valid\r\n* 2 EXISTS\r\nA3 OK selected\r\n"

test("one message the server cannot hand over does not stop the inbox", async () => {
  const raw = enc.encode("Subject: fine\r\n\r\nbody"), header = enc.encode("Subject: damaged\r\n\r\n")
  const socket = fakeSocket(join(enc.encode(ready + "* 1 FETCH (UID 4 FLAGS () RFC822.SIZE 20)\r\n* 2 FETCH (UID 7 FLAGS () RFC822.SIZE 20)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 4 BODY[] {${raw.length}}\r\n`), raw, enc.encode(" )\r\nA5 NO Some messages could not be FETCHed (Failure)\r\n" +
    `* 2 FETCH (UID 7 BODY[HEADER]<0> {${header.length}}\r\n`), header, enc.encode(")\r\nA6 OK header\r\n")))
  const { messages, partial } = await createImapAdapter(async () => socket).fetchInbox(account)
  assert.deepEqual(messages.map(m => [m.uid, m.headerOnly, new TextDecoder().decode(m.raw).slice(9, 16)]), [[7, true, "damaged"], [4, undefined, "fine\r\n\r"]])
  assert.equal(partial, true, "a message without an answer must not count as archived")
  const gone = fakeSocket(ready + "* 2 FETCH (UID 7 FLAGS () RFC822.SIZE 20)\r\nA4 OK metadata\r\n* 2 FETCH (UID 7 BODY[] NIL)\r\nA5 OK body\r\nA6 OK header\r\n")
  assert.deepEqual(await createImapAdapter(async () => gone).fetchInbox(account), { uidValidity: "77", messages: [] })
})

test("a failed connection says what kind it was, never what the provider wrote", async () => {
  const reason = async (reply, action = "verifyImap") => {
    const err = await createImapAdapter(async () => fakeSocket(reply))[action](account).then(() => null, err => err)
    assert.deepEqual([err.message, Object.keys(err)], ["IMAP request failed", ["reason"]])
    return err.reason
  }
  for (const [text, expected] of [
    ["[AUTHENTICATIONFAILED] Invalid credentials (Failure)", "password"], ["LOGIN failed for someone@example.test", "password"],
    ["[ALERT] Application-specific password required: https://example.test (Failure)", "app-password"],
    ["[ALERT] IMAP access is disabled for your domain. Please contact your domain administrator.", "imap-off"],
    ["[ALERT] Your account is not enabled for IMAP use.", "imap-off"], ["[ALERT] Too many simultaneous connections. (Failure)", "busy"],
    ["[OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)", "busy"], ["[UNAVAILABLE] Temporary System Error", "busy"],
  ]) assert.equal(await reason("* OK ready\r\nA1 NO " + text + "\r\n"), expected, text)
  assert.equal(await reason("* BYE come back later\r\n"), "busy")
  assert.equal(await reason("* OK ready\r\n"), "connection")
  assert.equal(await reason(ready + "A4 BAD what\r\n", "fetchInbox"), "refused FETCH")
  assert.equal(await reason(ready.replace("* 2 EXISTS\r\n", ""), "fetchInbox"), "answer")
})

test("a server that never picks up lets go of the account", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const never = () => new Promise(() => {})
  const socket = { readable: new ReadableStream({ pull: never }), writable: new WritableStream({ write: never }), close: never }
  let reason
  createImapAdapter(async () => socket).fetchInbox(account).catch(err => { reason = err.reason })
  for (const [wait, expected] of [[9999, undefined], [1, undefined], [1000, "timeout"]]) {
    await new Promise(done => setImmediate(done))
    t.mock.timers.tick(wait)
    await new Promise(done => setImmediate(done))
    assert.equal(reason, expected, `after another ${wait} ms`)
  }
})

test("verifyImap closes the socket and sanitizes connection errors", async () => {
  const adapter = createImapAdapter(async () => { throw new Error("secret host detail") })
  await assert.rejects(adapter.verifyImap(account), error => error.message === "IMAP request failed")
})

test("listInboxSince uses inclusive IMAP dates and sorts distinct UIDs", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 3 EXISTS\r\nA3 OK selected\r\n" + "* SEARCH 2 90 2 11\r\nA4 OK search\r\n")
  const adapter = createImapAdapter(async () => socket)
  assert.deepEqual(await adapter.listInboxSince(account, "2024-02-09"), { uidValidity: "77", uids: [90, 11, 2] })
  assert.match(socket.writes[3], /UID SEARCH SINCE 9-Feb-2024/)
  assert.equal(socket.closed, true)
})

test("listInboxSince accepts long SEARCH lines within their separate limit", async () => {
  const uids = Array.from({ length: 5000 }, (_, i) => i + 1)
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 5000 EXISTS\r\nA3 OK selected\r\n" + `* SEARCH ${uids.join(" ")}\r\nA4 OK search\r\n`, 4096)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.listInboxSince(account, "2024-01-01")
  assert.equal(result.uids.length, 5000)
  assert.equal(result.uids[0], 5000)
  assert.equal(result.uids.at(-1), 1)
})

test("listInboxSince rejects SEARCH lines above their separate limit", async () => {
  const response = "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n" + `* SEARCH ${"1 ".repeat(524_289)}\r\nA4 OK search\r\n`
  const socket = fakeSocket(response, 1_100_000)
  const adapter = createImapAdapter(async () => socket)
  await assert.rejects(adapter.listInboxSince(account, "2024-01-01"), error => error.message === "IMAP request failed")
  assert.equal(socket.closed, true)
})

test("history methods reject unsafe dates, UID validity and IDs", async () => {
  const response = "* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n* OK [UIDVALIDITY 77] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n"
  const sockets = []
  const adapter = createImapAdapter(async () => { const socket = fakeSocket(response); sockets.push(socket); return socket })
  await assert.rejects(adapter.listInboxSince(account, "2024-02-30"), /IMAP request failed/)
  await assert.rejects(adapter.listInboxSince(account, "2024-01-01\r\nA9 LOGOUT"), /IMAP request failed/)
  await assert.rejects(adapter.fetchInboxByUIDs(account, "76", [1]), /IMAP request failed/)
  await assert.rejects(adapter.fetchInboxByUIDs(account, "77", [1, "2"]), /IMAP request failed/)
  assert.equal(sockets.every(socket => socket.writes.some(write => /UID SEARCH|UID FETCH/.test(write)) === false), true)
})

test("fetchInboxByUIDs returns only present requested messages without changing flags", async () => {
  const raw = enc.encode("Subject: item\r\n\r\nbody")
  const response = join(enc.encode("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 3 EXISTS\r\nA3 OK selected\r\n" +
    "* 1 FETCH (UID 4 FLAGS (\\Seen) RFC822.SIZE 20)\r\n* 2 FETCH (UID 7 FLAGS (\\Flagged) RFC822.SIZE 20)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 4 BODY[] {${raw.length}}\r\n`), raw, enc.encode(" )\r\nA5 OK body\r\nA6 OK no header either\r\n"))
  const socket = fakeSocket(response)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.fetchInboxByUIDs(account, "77", [4, 7, 8])
  assert.equal(result.uidValidity, "77")
  assert.deepEqual(result.messages.map(({ uid, unseen, starred }) => ({ uid, unseen, starred })), [
    { uid: 4, unseen: false, starred: false },
  ])
  assert.deepEqual([...result.messages[0].raw], [...raw])
  assert.match(socket.writes[3], /UID FETCH 4,7,8 \(UID FLAGS RFC822\.SIZE\)/)
  assert.match(socket.writes[4], /UID FETCH 7,4 \(UID BODY\.PEEK\[\]\)/)
  assert.equal(socket.writes.some(write => /UID STORE/.test(write)), false)
})

test("fetchImapBody fetches a single normal message with BODY.PEEK", async () => {
  const raw = enc.encode("From: sender@example.test\r\nSubject: missed batch item\r\n\r\nbody")
  const response = join(enc.encode("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n" +
    "* 1 FETCH (UID 91 FLAGS (\\Seen \\Flagged) RFC822.SIZE 64)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 91 BODY[] {${raw.length}}\r\n`), raw, enc.encode(" )\r\nA5 OK body\r\n"))
  const socket = fakeSocket(response)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.fetchImapBody(account, "77", 91)
  assert.equal(result.uid, 91)
  assert.equal(result.unseen, false)
  assert.equal(result.starred, true)
  assert.deepEqual([...result.raw], [...raw])
  assert.match(socket.writes[4], /UID FETCH 91 \(UID BODY\.PEEK\[\]\)/)
  assert.equal(socket.writes.some(write => /UID STORE/.test(write)), false)
})

test("fetchImapBody rebuilds oversized MIME from text and small related images", async () => {
  const plain = enc.encode("plain body")
  const html = enc.encode('<a href="https://example.test">open</a><img src="cid:pixel@example.test">')
  const image = enc.encode("aGVsbG8=")
  const header = enc.encode("From: sender@example.test\r\nSubject: large attachments\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=old\r\n\r\n")
  const plainMime = enc.encode("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n")
  const htmlMime = enc.encode("Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n")
  const imageMime = enc.encode("Content-Type: image/png\r\nContent-ID: <pixel@example.test>\r\nContent-Disposition: inline; filename=pixel.png\r\nContent-Transfer-Encoding: base64\r\n\r\n")
  const structure = `(((("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "8BIT" ${plain.length} 1 NIL NIL NIL) ` +
    `("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "8BIT" ${html.length} 1 NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "alt")) ` +
    `("IMAGE" "PNG" ("NAME" "pixel.png") "<pixel@example.test>" NIL "BASE64" ${image.length} NIL ("INLINE" ("FILENAME" "pixel.png")) NIL NIL) ` +
    `"RELATED" ("BOUNDARY" "related")) ` +
    `("APPLICATION" "PDF" ("NAME" "large.pdf") NIL NIL "BASE64" 4000000 NIL ("ATTACHMENT" ("FILENAME" "large.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "old"))`
  const parts = [enc.encode("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n" +
    "* 1 FETCH (UID 92 FLAGS () RFC822.SIZE 4000000)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 92 BODY[HEADER]<0> {${header.length}}\r\n`), header,
    enc.encode(` BODYSTRUCTURE ${structure})\r\nA5 OK structure\r\n`),
    enc.encode(`* 1 FETCH (UID 92 BODY[1.1.1.MIME] {${plainMime.length}}\r\n`), plainMime,
    enc.encode(` BODY[1.1.1]<0> {${plain.length}}\r\n`), plain,
    enc.encode(` BODY[1.1.2.MIME] {${htmlMime.length}}\r\n`), htmlMime,
    enc.encode(` BODY[1.1.2]<0> {${html.length}}\r\n`), html,
    enc.encode(` BODY[1.2.MIME] {${imageMime.length}}\r\n`), imageMime,
    enc.encode(` BODY[1.2]<0> {${image.length}}\r\n`), image,
    enc.encode(" )\r\nA6 OK parts\r\n")]
  const socket = fakeSocket(join(...parts), 4096)
  const adapter = createImapAdapter(async () => socket)
  const result = await adapter.fetchImapBody(account, "77", 92)
  assert.equal(result.uid, 92)
  assert.equal(result.hasAttachments, true)
  assert.equal(result.truncated, undefined)
  assert.equal(new TextDecoder().decode(result.raw).includes("large.pdf"), false)
  const parsed = await PostalMime.parse(result.raw)
  assert.equal(parsed.text, "plain body")
  assert.equal(parsed.html, '<a href="https://example.test">open</a><img src="cid:pixel@example.test">')
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].related, true)
  assert.equal(parsed.attachments[0].filename, "pixel.png")
  assert.match(socket.writes[4], /BODYSTRUCTURE BODY\.PEEK\[HEADER\]<0\.65536>/)
  assert.match(socket.writes[5], /BODY\.PEEK\[1\.1\.1\.MIME\]<0\.65536>/)
  assert.match(socket.writes[5], /BODY\.PEEK\[1\.2\]<0\.8>/)
  assert.equal(socket.writes.some(write => /BODY\.PEEK\[2\]/.test(write)), false)
})

test("fetchImapBody rejects a changed UID namespace before fetching the body", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 77] valid\r\n* 1 EXISTS\r\nA3 OK selected\r\n")
  const adapter = createImapAdapter(async () => socket)
  await assert.rejects(adapter.fetchImapBody(account, "76", 92), /IMAP request failed/)
  assert.equal(socket.writes.some(write => /UID FETCH/.test(write)), false)
})

test("updateFlags uses UID STORE and the Gmail Archive name when listed", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1 MOVE\r\nA2 OK cap\r\n* OK [UIDVALIDITY 77] valid\r\n* 9 EXISTS\r\nA3 OK selected\r\nA4 OK stored\r\nA5 OK stored\r\n* LIST (\\HasNoChildren) \"/\" \"[Gmail]/All Mail\"\r\nA6 OK listed\r\nA7 OK moved\r\n")
  const adapter = createImapAdapter(async () => socket)
  await adapter.updateFlags(account, "77", [9], { unseen: true, starred: true, archive: true })
  assert.match(socket.writes[3], /UID STORE 9 \+FLAGS\.SILENT \(\\Flagged\)/)
  assert.match(socket.writes[4], /UID STORE 9 -FLAGS\.SILENT \(\\Seen\)/)
  assert.match(socket.writes[5], /LIST "" "\*"/)
  assert.match(socket.writes[6], /UID MOVE 9 "\[Gmail\]\/All Mail"/)
  assert.equal(socket.closed, true)
})

// What a server is asked after signing in, and why it stopped. `answers` are its replies to the commands from the fourth on.
const moving = async (can, answers, uids, changes) => {
  const socket = fakeSocket(ready.replace("IMAP4rev1", "IMAP4rev1 " + can) + answers.map((text, i) => text.replace(/(?<=^|\n)(?=OK|NO)/, `A${i + 4} `) + "\r\n").join(""))
  const reason = await createImapAdapter(async () => socket).updateFlags(account, "77", uids, changes).then(() => null, err => err.reason)
  return { asked: socket.writes.slice(3).map(line => line.trim().replace(/^A\d+ /, "")).filter(line => line !== "LOGOUT"), reason }
}
// iCloud’s own answer, copied from a public log
const icloudFolders = `* LIST () "/" "Archive"\r\n* LIST () "/" "Junk"\r\n* LIST (\\Noinferiors) "/" "INBOX"\r\n* LIST () "/" "Trash"\r\n` +
  `* LIST (\\Trash) "/" "Deleted Messages"\r\n* LIST (\\Sent) "/" "Sent Messages"\r\n* LIST () "/" "Drafts"\r\nOK LIST completed (took 1 ms)`

test("iCloud cannot move mail, so a message only leaves the inbox after it was copied", async () => {
  const done = ["OK [COPYUID 1 9,12 4,5] copied", "OK stored", "* VANISHED 9,12\r\nOK expunged"]
  assert.deepEqual(await moving("UIDPLUS", [icloudFolders, ...done], [9, 12], { trash: true }), { reason: null, asked: ['LIST "" "*"',
    'UID COPY 9,12 "Deleted Messages"', "UID STORE 9,12 +FLAGS.SILENT (\\Deleted)", "UID EXPUNGE 9,12"] })
  assert.equal((await moving("UIDPLUS", [icloudFolders, ...done], [9], { archive: true })).asked[1], 'UID COPY 9 "Archive"')
  // Without a copy, or without a way to remove only these, the inbox stays as it is.
  assert.deepEqual(await moving("UIDPLUS", [icloudFolders, "NO [NONEXISTENT] Mailbox does not exist"], [9], { trash: true }),
    { reason: "refused UID COPY", asked: ['LIST "" "*"', 'UID COPY 9 "Deleted Messages"'] })
  assert.deepEqual(await moving("IDLE", [], [9], { trash: true }), { reason: "no way to move", asked: [] })
})

test("archived and deleted mail goes to the folder the server marks, whatever its name", async () => {
  const target = async (folders, changes, more = []) => (await moving("MOVE", [folders + "\r\nOK listed", ...more, "OK moved"], [9], changes)).asked.slice(1)
  const gmail = String.raw`* LIST (\HasNoChildren) "/" "Archive"
* LIST (\HasNoChildren) "/" "Trash"
* LIST (\HasChildren \Noselect) "/" "[Gmail]"
* LIST (\All \HasNoChildren) "/" "[Gmail]/Alle Nachrichten"
* LIST (\HasNoChildren \Trash) "/" "[Gmail]/Papierkorb"`.replaceAll("\n", "\r\n")
  assert.deepEqual(await target(gmail, { trash: true }), ['UID MOVE 9 "[Gmail]/Papierkorb"'])
  assert.deepEqual(await target(gmail, { archive: true }), ['UID MOVE 9 "[Gmail]/Alle Nachrichten"'], "a label called Archive is not the archive")
  assert.deepEqual(await target(String.raw`* LIST (\Trash) "\\" {4}` + "\r\nBin2\r\n* LIST () NIL Archive", { trash: true }), ['UID MOVE 9 "Bin2"'])
  assert.deepEqual(await target(String.raw`* LIST (\Trash) "/" "a \"b\" \\c"`, { trash: true }), [String.raw`UID MOVE 9 "a \"b\" \\c"`])
  assert.deepEqual(await target(String.raw`* LIST (\Noselect \Archive) "/" "Old"`, { archive: true }, ["OK created"]), ['CREATE "Archive"', 'UID MOVE 9 "Archive"'])
})

test("a long selection is moved in parts, and wrong IDs never reach the server", async () => {
  const uids = Array.from({ length: 201 }, (_, i) => i + 1)
  const { asked, reason } = await moving("MOVE", [icloudFolders, "OK moved", "OK moved", "OK moved"], uids, { trash: true })
  assert.deepEqual([reason, asked.slice(1).map(line => line.split(" ")[2].split(",").length)], [null, [100, 100, 1]])
  for (const wrong of [[], [0], ["9"], [9, 1.5], 9]) assert.deepEqual(await moving("MOVE", [icloudFolders], wrong, { trash: true }), { reason: "answer", asked: [] })
})

test("messages outside the latest window stay until the provider removes them", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 7] valid\r\n* 3 EXISTS\r\nA3 OK selected\r\n" +
    "* 3 FETCH (UID 8 FLAGS () RFC822.SIZE 50)\r\nA4 OK metadata\r\n" +
    "* 1 FETCH (UID 2 FLAGS (\\Seen))\r\nA5 OK old flags\r\n")
  const adapter = createImapAdapter(async () => socket)
  const { messages } = await adapter.fetchInbox(account, 1, [8, 2, 1].map(uid => ({ uid, validity: "7" })))
  assert.deepEqual(messages.map(m => m.uid), [8, 2])
  assert.equal(messages[1].unseen, false)
  assert.match(socket.writes[4], /UID FETCH 2,1 \(UID FLAGS\)/)
})

test("a burst of mail resumes from the first new UID, even when UIDs have gaps", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 7] valid\r\n* 5 EXISTS\r\nA3 OK selected\r\n" +
    "* 4 FETCH (UID 28 FLAGS () RFC822.SIZE 1)\r\n* 5 FETCH (UID 31 FLAGS () RFC822.SIZE 1)\r\nA4 OK latest\r\n" +
    "* 2 FETCH (UID 17)\r\nA5 OK probe\r\n* 1 FETCH (UID 5)\r\nA6 OK probe\r\n" +
    "* 2 FETCH (UID 17 FLAGS () RFC822.SIZE 1)\r\n* 3 FETCH (UID 23 FLAGS () RFC822.SIZE 1)\r\nA7 OK next\r\n" +
    "* 1 FETCH (UID 5 FLAGS (\\Seen))\r\nA8 OK old\r\n" +
    "* 2 FETCH (UID 17 BODY[] {1}\r\na)\r\n* 3 FETCH (UID 23 BODY[] {1}\r\nb)\r\nA9 OK bodies\r\n")
  const adapter = createImapAdapter(async () => socket)
  const { messages } = await adapter.fetchInbox(account, 2, [{ uid: 5, validity: "7" }], { uid: 10, validity: "7" })
  assert.deepEqual(messages.map(m => m.uid), [23, 17, 5])
  assert.match(socket.writes[6], /FETCH 2:3 \(UID FLAGS RFC822\.SIZE\)/)
  assert.match(socket.writes[8], /UID FETCH 23,17 \(UID BODY\.PEEK\[\]\)/)
})
