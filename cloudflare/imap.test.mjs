import test from "node:test"
import assert from "node:assert/strict"
import PostalMime from "postal-mime"
// Node 22 has no base64 methods on arrays yet. The Workers runtime does.
Uint8Array.fromBase64 ??= text => new Uint8Array(Buffer.from(text, "base64"))
const { createImapAdapter } = await import("./imap.mjs")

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

// Everything a server says after signing in. A buffer goes out as a literal, right after the text before it.
const says = (...answers) => join(...answers.flatMap(answer => answer instanceof Uint8Array ? [enc.encode(`{${answer.length}}\r\n`), answer] : [enc.encode(answer)]))
const inbox = (validity, exists, can = "IMAP4rev1") => `* OK ready\r\nA1 OK login\r\n* CAPABILITY ${can}\r\nA2 OK cap\r\n* OK [UIDVALIDITY ${validity}] valid\r\n* ${exists} EXISTS\r\nA3 OK selected\r\n`
// What Pigeon finds in a rebuilt message: its text, and a ticket for every file.
const parsed = async ({ raw, outline }) => {
  const mail = await PostalMime.parse(raw)
  return { mail, files: mail.attachments.map(({ filename, mimeType, content }) => {
    const [token, index] = new TextDecoder().decode(content).trim().split(".")
    return [filename, mimeType, ...(token === outline.token ? [outline.files[index].section, outline.files[index].size] : ["here", content.byteLength])]
  }) }
}

test("a large new message brings its text and the names of its files", async () => {
  const header = enc.encode("Subject: large\r\nFrom: sender@example.test\r\nContent-Type: multipart/mixed; boundary=x\r\nContent-Transfer-Encoding: 7bit\r\n\r\n")
  const socket = fakeSocket(says(inbox(88, 1) + "* 1 FETCH (UID 42 FLAGS () RFC822.SIZE 3000000)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 42 BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 5 1 NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 2900000 NIL ("ATTACHMENT" ("FILENAME" "a.pdf")) NIL NIL) "MIXED") BODY[HEADER]<0> `,
    header, ")\r\nA5 OK structure\r\n* 1 FETCH (UID 42 BODY[1.MIME]<0> ", enc.encode("Content-Type: text/plain; charset=utf-8\r\n\r\n"), " BODY[1]<0> ", enc.encode("Hello"),
    " BODY[2.MIME]<0> ", enc.encode("Content-Type: application/pdf; name=a.pdf\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment;\r\n filename*=UTF-8''r%C3%A9sum%C3%A9.pdf\r\n\r\n"), ")\r\nA6 OK parts\r\n"))
  const { messages: [message] } = await createImapAdapter(async () => socket).fetchInbox(account)
  const { mail, files } = await parsed(message)
  assert.deepEqual([message.uid, message.headerOnly, message.truncated, mail.subject, mail.from.address, mail.text], [42, undefined, undefined, "large", "sender@example.test", "Hello"])
  assert.deepEqual(files, [["résumé.pdf", "application/pdf", "2", 2900000]])
  assert.match(socket.writes[4], /UID FETCH 42 \(UID BODYSTRUCTURE BODY\.PEEK\[HEADER\]<0\.65536>\)/)
  assert.equal(socket.writes.some(line => /PEEK\[2\]/.test(line)), false, "the file stays with the provider")
})

test("mail that does not fit into a busy check comes without its files, or with only its headers", async () => {
  const body = new Uint8Array(900_000).fill(65), header = enc.encode("Subject: capped\r\n\r\n"), long = enc.encode("Subject: long\r\n\r\n")
  const parts = [inbox(99, 7)]
  for (let sequence = 1; sequence <= 7; sequence++) parts.push(`* ${sequence} FETCH (UID ${100 + sequence} FLAGS () RFC822.SIZE 900000)\r\n`)
  parts.push("A4 OK metadata\r\n")
  for (const [tag, ids] of [["A5", [107, 106, 105, 104]], ["A6", [103]]]) {
    for (const uid of ids) parts.push(`* ${uid - 100} FETCH (BODY[] `, body, ` UID ${uid} FLAGS () )\r\n`)
    parts.push(`${tag} OK bodies\r\n`)
  }
  parts.push(`* 2 FETCH (UID 102 BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 4 1 NIL NIL NIL) BODY[HEADER]<0> `, header, ")\r\n",
    `* 1 FETCH (UID 101 BODYSTRUCTURE (${`("TEXT" "PLAIN" NIL NIL NIL "7BIT" 800000 1 NIL NIL NIL)`.repeat(3)} "MIXED") BODY[HEADER]<0> `, long, ")\r\nA7 OK structure\r\n",
    `* 2 FETCH (UID 102 BODY[1]<0> `, enc.encode("Text"), ")\r\nA8 OK text\r\n")
  const socket = fakeSocket(says(...parts), 8192)
  const { messages } = await createImapAdapter(async () => socket).fetchInbox(account)
  assert.deepEqual(messages.map(({ uid, headerOnly, raw }) => [uid, headerOnly, raw.length === body.length]), [[107, undefined, true], [106, undefined, true], [105, undefined, true],
    [104, undefined, true], [103, undefined, true], [102, undefined, false], [101, true, false]])
  assert.equal((await parsed(messages[5])).mail.text, "Text")
  assert.deepEqual([...messages[6].raw], [...long])
})

test("every kind of file in a large message keeps its name, whatever way the server writes it", async () => {
  const header = enc.encode("Subject: many\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n")
  const envelope = `("Tue, 1 Dec 2026 10:00:00 +0000" "Lunch \\"plans\\"" NIL NIL NIL NIL NIL NIL NIL "<x@y.example>")`
  const structure = [`("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 9 1 NIL ("INLINE" NIL) NIL NIL)`,
    `("TEXT" "CSV" ("NAME" "list.csv") NIL NIL "7BIT" 40 2 NIL ("INLINE" ("FILENAME" "list.csv")) NIL NIL)`, `()`,
    `("IMAGE" "JPEG" ("NAME" "photo (1).jpeg") "<big@x>" NIL "BASE64" 780000 NIL ("INLINE" ("FILENAME" "photo (1).jpeg")) NIL NIL)`,
    `("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 1234 ${envelope} ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 5 1) 9 NIL NIL NIL)`,
    `("APPLICATION" "PDF" ("NAME" "draft 2).pdf") NIL NIL "BASE64" 78 NIL ("ATTACHMENT" ("FILENAME" "draft 2).pdf")) NIL NIL)`,
    `("APPLICATION" "ZIP" ("NAME" "=?UTF-8?B?w7xiZXIuemlw?=") NIL NIL "BASE64" 78 NIL ("ATTACHMENT" ("FILENAME*0*" "UTF-8''%C3%BCb" "FILENAME*1" "er.zip")) NIL NIL)`]
  // The last name has quotes in it, so it comes as a literal, like the line breaks around it.
  const socket = fakeSocket(says(inbox(77, 1) + "* 1 FETCH (UID 5 FLAGS () RFC822.SIZE 9000000)\r\nA4 OK metadata\r\n" + `* 1 FETCH (UID 5 BODY[HEADER]<0> `, header,
    ` BODYSTRUCTURE (${structure.join("")}("APPLICATION" "PDF" ("NAME" `, enc.encode(`a "quoted" name.pdf`), `) NIL NIL "BASE64" 156 NIL NIL NIL NIL) "MIXED"))\r\nA5 OK structure\r\n`,
    // This server says nothing about the parts, except for the text.
    "* 1 FETCH (UID 5 BODY[1]<0> \"a=C3=A9\" )\r\nA6 OK parts\r\n"))
  const { mail, files } = await parsed(await createImapAdapter(async () => socket).fetchImapBody(account, "77", 5))
  assert.equal(mail.html.trim(), "aé")
  assert.deepEqual(files, [["list.csv", "text/csv", "2", 40], ["photo (1).jpeg", "image/jpeg", "4", 780000], [`Lunch "plans".eml`, "message/rfc822", "5", 1234],
    ["draft 2).pdf", "application/pdf", "6", 78], ["über.zip", "application/zip", "7", 78], [`a "quoted" name.pdf`, "application/pdf", "8", 156]])
})

test("a message that is only a file opens, and one the server describes badly does not stop the others", async () => {
  const scan = enc.encode(`Subject: scan\r\nContent-Type: application/pdf;\r\n name="scan.pdf"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="scan.pdf"\r\n\r\n`), odd = enc.encode("Subject: odd\r\n\r\n")
  const socket = fakeSocket(says(inbox(77, 2) + "* 1 FETCH (UID 1 FLAGS () RFC822.SIZE 2000000)\r\n* 2 FETCH (UID 2 FLAGS () RFC822.SIZE 2000000)\r\nA4 OK metadata\r\n" +
    `* 1 FETCH (UID 1 BODYSTRUCTURE ("APPLICATION" "PDF" ("NAME" "scan.pdf") NIL NIL "BASE64" 1999000 NIL ("ATTACHMENT" ("FILENAME" "scan.pdf")) NIL NIL) BODY[HEADER]<0> `, scan,
    `)\r\n* 2 FETCH (UID 2 BODYSTRUCTURE (("TEXT" "PLAIN" BODY[HEADER]<0> `, odd, ")\r\nA5 OK structure\r\n", "* 2 FETCH (UID 2 BODY[HEADER]<0> ", odd, ")\r\nA6 OK header\r\n"))
  const { messages } = await createImapAdapter(async () => socket).fetchInbox(account)
  assert.deepEqual(messages.map(({ uid, headerOnly }) => [uid, headerOnly]), [[2, true], [1, undefined]])
  const { mail, files } = await parsed(messages[1])
  assert.deepEqual([mail.subject, mail.text ?? "", files], ["scan", "", [["scan.pdf", "application/pdf", "1", 1999000]]])
  assert.equal(socket.writes.filter(line => /\.MIME\]/.test(line)).length, 0)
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
  // The server leaves out the header of the file, so its name comes from the structure.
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
  assert.equal(result.truncated, undefined)
  const { mail, files } = await parsed(result)
  assert.equal(mail.text, "plain body")
  assert.equal(mail.html, '<a href="https://example.test">open</a><img src="cid:pixel@example.test">')
  assert.deepEqual(files, [["pixel.png", "image/png", "here", 5], ["large.pdf", "application/pdf", "2", 4000000]])
  assert.equal(mail.attachments[0].related, true)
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
  const { messages, more } = await adapter.fetchInbox(account, 1, [8, 2, 1].map(uid => ({ uid, validity: "7" })))
  assert.deepEqual([messages.map(m => m.uid), more], [[8, 2], undefined])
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
  const { messages, more } = await adapter.fetchInbox(account, 2, [{ uid: 5, validity: "7" }], { uid: 10, validity: "7" })
  assert.deepEqual([messages.map(m => m.uid), more], [[23, 17, 5], true], "the newest two follow right away")
  assert.match(socket.writes[6], /FETCH 2:3 \(UID FLAGS RFC822\.SIZE\)/)
  assert.match(socket.writes[8], /UID FETCH 23,17 \(UID BODY\.PEEK\[\]\)/)
})

test("mail that another app deleted but did not clean up yet cannot hold back what is new", async () => {
  const socket = fakeSocket("* OK ready\r\nA1 OK login\r\n* CAPABILITY IMAP4rev1\r\nA2 OK cap\r\n" +
    "* OK [UIDVALIDITY 7] valid\r\n* 6 EXISTS\r\nA3 OK selected\r\n" +
    "* 5 FETCH (UID 28 FLAGS () RFC822.SIZE 1)\r\n* 6 FETCH (UID 31 FLAGS () RFC822.SIZE 1)\r\nA4 OK latest\r\n" +
    "* 3 FETCH (UID 23)\r\nA5 OK probe\r\n* 2 FETCH (UID 17)\r\nA6 OK probe\r\n* 1 FETCH (UID 5)\r\nA7 OK probe\r\n" +
    "* 2 FETCH (UID 17 FLAGS (\\Deleted) RFC822.SIZE 1)\r\n* 3 FETCH (UID 23 FLAGS (\\Seen \\Deleted) RFC822.SIZE 1)\r\nA8 OK deleted\r\n" +
    "* 4 FETCH (UID 25 FLAGS () RFC822.SIZE 1)\r\n* 5 FETCH (UID 28 FLAGS () RFC822.SIZE 1)\r\nA9 OK next\r\n" +
    "* 1 FETCH (UID 5 FLAGS (\\Seen))\r\nA10 OK old\r\n* 4 FETCH (UID 25 BODY[] {1}\r\na)\r\n* 5 FETCH (UID 28 BODY[] {1}\r\nb)\r\nA11 OK bodies\r\n")
  const { messages, more } = await createImapAdapter(async () => socket).fetchInbox(account, 2, [{ uid: 5, validity: "7" }], { uid: 10, validity: "7" })
  assert.deepEqual([messages.map(m => m.uid), more], [[28, 25, 5], true])
  assert.deepEqual(socket.writes.slice(7, 9).map(line => line.trim()), ["A8 FETCH 2:3 (UID FLAGS RFC822.SIZE)", "A9 FETCH 4:5 (UID FLAGS RFC822.SIZE)"])
})

test("a file arrives byte for byte, in pieces of any size", async () => {
  const bytes = Uint8Array.from({ length: 5000 }, (_, i) => i * 7 % 256), lines = Buffer.from(bytes).toString("base64").replace(/.{76}/g, "$&\r\n")
  const words = enc.encode("caf=C3=A9 =3D 1=\r\n00%=20\r\nend =ZZ="), plain = enc.encode("as it is")
  for (const size of [1, 7, 76, 4096]) {
    const socket = fakeSocket(says(inbox(77, 1) + "* 1 FETCH (UID 3 BODY[2] ", enc.encode(lines), ")\r\nA4 OK file\r\n* 1 FETCH (UID 3 BODY[3.1] ", words, " FLAGS (\\Seen))\r\nA5 OK file\r\n* 1 FETCH (UID 3 BODY[4] \"as it is\")\r\nA6 OK file\r\n"), size)
    const got = [[], [], []]
    await createImapAdapter(async () => socket).fetchParts(account, "77", 3, [{ section: "2", encoding: "BASE64" }, { section: "3.1", encoding: "quoted-printable" }, { section: "4", encoding: "7bit" }],
      async (chunk, index) => { got[index].push(chunk) })
    const [file, text, rest] = got.map(chunks => Buffer.concat(chunks))
    assert.ok(file.equals(Buffer.from(bytes)), `base64 in pieces of ${size}`)
    assert.equal(text.toString(), "café = 100% \r\nend =ZZ")
    assert.equal(rest.toString(), Buffer.from(plain).toString())
    assert.deepEqual(socket.writes.slice(3, 6).map(line => line.trim()), ["A4 UID FETCH 3 (UID BODY.PEEK[2])", "A5 UID FETCH 3 (UID BODY.PEEK[3.1])", "A6 UID FETCH 3 (UID BODY.PEEK[4])"])
  }
  // Three finished pieces, one after another
  const joined = [], pieces = ["YQ==\r\nYmM=\r\n", "ZGVm\r\nZw", "==\r\n"].join("")
  for (const size of [1, 5, 4096]) await createImapAdapter(async () => fakeSocket(says(inbox(77, 1) + "* 1 FETCH (UID 3 BODY[2] ", enc.encode(pieces), ")\r\nA4 OK\r\n"), size)).fetchParts(account, "77", 3, [{ section: "2", encoding: "base64" }], async chunk => { joined.push(...chunk) })
  assert.equal(new TextDecoder().decode(new Uint8Array(joined)), "abcdefg".repeat(3))
  const reason = (answer, parts = [{ section: "2", encoding: "" }], validity = "77") => createImapAdapter(async () => fakeSocket(inbox(77, 1) + answer)).fetchParts(account, validity, 3, parts, async () => {}).then(() => null, err => err.reason)
  assert.equal(await reason("A4 OK nothing there\r\n"), "gone")
  assert.equal(await reason("* 1 FETCH (UID 3 BODY[2] NIL)\r\nA4 OK\r\n"), "gone")
  assert.equal(await reason("A4 NO not now\r\n"), "refused UID FETCH")
  assert.equal(await reason("", [{ section: "2] BODY[", encoding: "" }]), "answer")
  assert.equal(await reason("", undefined, "78"), "answer")
  await assert.rejects(createImapAdapter(async () => fakeSocket(says(inbox(77, 1) + "* 1 FETCH (UID 3 BODY[2] ", plain, ")\r\nA4 OK\r\n"))).fetchParts(account, "77", 3, [{ section: "2", encoding: "" }], async () => { throw new Error("the reader left") }), /IMAP request failed/)
})

test("a file much larger than a message may be goes through, and never waits in memory", async () => {
  const size = 40 * 1024 * 1024, chunk = new Uint8Array(65536).fill(65)
  let sent = 0, got = 0
  const start = enc.encode(inbox(77, 1) + `* 1 FETCH (UID 3 BODY[2] {${size}}\r\n`), end = enc.encode(")\r\nA4 OK file\r\n")
  const socket = { readable: new ReadableStream({ pull(controller) {
    if (!sent) controller.enqueue(start)
    if (sent < size) { controller.enqueue(chunk); sent += chunk.length; return }
    controller.enqueue(end); controller.close()
  } }), writable: new WritableStream(), close() {} }
  await createImapAdapter(async () => socket).fetchParts(account, "77", 3, [{ section: "2", encoding: "8bit" }], async bytes => {
    got += bytes.length
    assert.ok(sent - got < 1024 * 1024, "the server sends no faster than the reader takes it")
  })
  assert.equal(got, size)
})

test("a sent message is copied into Sent once, however chatty the server is", async () => {
  const text = "Subject: hi\r\n\r\nbody é\r\n", message = { messageID: "<a@b.example>", date: Date.UTC(2026, 11, 3, 9, 5, 7), size: enc.encode(text).length }
  const save = async (answers, pieces = [text.slice(0, 9), text.slice(9)], size = message.size) => {
    const socket = fakeSocket(inbox(77, 1) + answers), result = await createImapAdapter(async () => socket).saveSent(account, { ...message, size, pieces }).catch(err => err.reason)
    return { result, asked: socket.writes.slice(3).join("").replace(/A\d+ LOGOUT\r\n$/, "") }
  }
  const folder = `* LIST (\\Sent) "/" "Sent Messages"\r\nA4 OK listed\r\nA5 OK examined\r\n`
  const append = `A7 APPEND "Sent Messages" (\\Seen) "03-Dec-2026 09:05:07 +0000" {${message.size}}\r\n`
  const saved = await save(folder + "* SEARCH\r\nA6 OK none\r\n+ go ahead\r\n+ 270\r\n+ 10\r\n* 5 EXISTS\r\nA7 OK [APPENDUID 1 2] saved\r\n")
  assert.deepEqual(saved, { result: true, asked: `A4 LIST "" "*"\r\nA5 EXAMINE "Sent Messages"\r\nA6 UID SEARCH HEADER Message-ID "<a@b.example>"\r\n${append}${text}\r\n` })
  assert.equal((await save(folder + "* SEARCH 41\r\nA6 OK found\r\n")).result, false, "the provider already kept one")
  assert.equal((await save(folder + "A6 NO cannot search that\r\n+ go\r\nA7 OK saved\r\n")).result, true)
  assert.equal((await save(folder + "* SEARCH\r\nA6 OK none\r\nA7 NO [OVERQUOTA] full\r\n")).result, "refused APPEND")
  assert.equal((await save(folder + "* SEARCH\r\nA6 OK none\r\n+ go\r\nA7 NO no room\r\n")).result, "refused APPEND")
  for (const wrong of [message.size - 1, message.size + 1]) assert.equal((await save(folder + "* SEARCH\r\nA6 OK none\r\n+ go\r\nA7 OK saved\r\n", undefined, wrong)).result, "size")
})

test("mail another app marked as deleted is gone, and a delete that broke off here is finished", async () => {
  const known = [{ uid: 1, validity: "7", leaving: true }, { uid: 2, validity: "7" }, { uid: 3, validity: "7" }]
  const flags = "* 1 FETCH (UID 1 FLAGS (\\Deleted) RFC822.SIZE 1)\r\n* 2 FETCH (UID 2 FLAGS (\\Seen \\Deleted) RFC822.SIZE 1)\r\n* 3 FETCH (UID 3 FLAGS () RFC822.SIZE 1)\r\n* 4 FETCH (UID 4 FLAGS (\\Deleted) RFC822.SIZE 1)\r\nA4 OK\r\n"
  for (const [can, answer, asked] of [["UIDPLUS", "A5 OK expunged\r\n", ["UID EXPUNGE 1"]], ["UIDPLUS", "A5 NO not now\r\n", ["UID EXPUNGE 1"]], ["UIDPLUS", "", ["UID EXPUNGE 1"]], ["IDLE", "", []]]) {
    const socket = fakeSocket(inbox(7, 4, can) + flags + answer), { messages, partial } = await createImapAdapter(async () => socket).fetchInbox(account, 40, known, { validity: "7", uid: 3 })
    assert.deepEqual([messages.map(message => message.uid), partial], [[3], undefined])
    assert.deepEqual(socket.writes.slice(4).map(line => line.trim().replace(/^A\d+ /, "")).filter(line => line !== "LOGOUT"), asked)
  }
})

test("a check says when the inbox has new numbers, and finds everything in it again", async () => {
  const known = [{ uid: 1, validity: "7" }], socket = fakeSocket(inbox(8, 900))
  assert.deepEqual(await createImapAdapter(async () => socket).fetchInbox(account, 40, known, { validity: "7", uid: 1 }), { uidValidity: "8", messages: [], renumbered: true })
  assert.equal(socket.writes.filter(line => /FETCH/.test(line)).length, 0)
  const head = enc.encode("Subject: a\r\nFrom: b@c.example\r\nDate: Tue, 1 Dec 2026 10:00:00 +0000\r\n\r\n")
  const line = (sequence, flags = "") => [`* ${sequence} FETCH (UID ${1000 + sequence} FLAGS (${flags}) BODY[HEADER.FIELDS (DATE FROM SUBJECT)] `, head, ")\r\n"]
  const from = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => line(first + i, first + i === 599 ? "\\Deleted" : "")).flat()
  const list = fakeSocket(says(inbox(8, 600), ...from(101, 600), "A4 OK\r\n", ...from(1, 100), "A5 OK\r\n"), 65536)
  const found = await createImapAdapter(async () => list).fetchIdentities(account)
  assert.deepEqual([found.uidValidity, found.messages.length, found.messages.some(message => message.uid === 1599)], ["8", 599, false])
  assert.deepEqual(list.writes.slice(3, 5).map(line => line.trim()), ["A4 FETCH 101:600 (UID FLAGS BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])", "A5 FETCH 1:100 (UID FLAGS BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])"])
  // Whatever a list leaves out would count as gone.
  const missing = (count, answer) => createImapAdapter(async () => fakeSocket(says(inbox(8, 600), ...from(101, 600), "A4 OK\r\n", ...from(1, 100 - count), `A5 ${answer}\r\n`), 65536)).fetchIdentities(account)
  await assert.rejects(missing(1, "OK"), { reason: "incomplete" })
  await assert.rejects(missing(60, "NO Some messages could not be FETCHed"), { reason: "incomplete" })
  assert.equal((await missing(1, "NO Some messages could not be FETCHed")).messages.length, 598, "one damaged message does not stop the account for good")
})

test("mail dated in the future gets the time it arrived, and older large mail is found once", async () => {
  const known = [{ uid: 1, validity: "7", date: Date.now() + 9e10 }, { uid: 2, validity: "7", date: 5 }]
  const flags = "* 1 FETCH (UID 1 FLAGS () RFC822.SIZE 1)\r\n* 2 FETCH (UID 2 FLAGS () RFC822.SIZE 1)\r\nA4 OK\r\n* 1 FETCH (UID 1 INTERNALDATE \" 7-Dec-2026 02:44:25 -0700\")\r\nA5 OK\r\n"
  const check = async (answers, measure) => { const socket = fakeSocket(inbox(7, 2) + answers); return [await createImapAdapter(async () => socket).fetchInbox(account, 40, known, { validity: "7", uid: 2, measure }), socket.writes.slice(4).map(line => line.trim())] }
  const [plain, asked] = await check(flags)
  assert.deepEqual([plain.messages.map(({ uid, date }) => [uid, date]), plain.large], [[[2, undefined], [1, Date.UTC(2026, 11, 7, 9, 44, 25)]], undefined])
  assert.deepEqual(asked.slice(0, 1), ["A5 UID FETCH 1 (UID INTERNALDATE)"])
  assert.deepEqual((await check(flags, true))[0].large, [])
  // Older mail is measured with the request that asks for its flags anyway, because a search through a big mailbox times out.
  const socket = fakeSocket(inbox(7, 2) + "* 2 FETCH (UID 9 FLAGS () RFC822.SIZE 2000000)\r\nA4 OK\r\n* 1 FETCH (UID 2 FLAGS () RFC822.SIZE 5000000)\r\nA5 OK\r\n")
  const { large } = await createImapAdapter(async () => socket).fetchInbox(account, 1, [2, 9].map(uid => ({ uid, validity: "7" })), { validity: "7", uid: 9, measure: true })
  assert.deepEqual([large, socket.writes.slice(4).map(line => line.trim())], [[9, 2], ["A5 UID FETCH 2 (UID FLAGS RFC822.SIZE)", "A6 LOGOUT"]])
})
