import { test } from "node:test"
import assert from "node:assert/strict"
import PostalMime from "postal-mime"
import { newIdentity, sendSmtp, sentCopy, verifySmtp } from "./smtp.mjs"

function fakeSocket({ rejectAuth = false, hang = false, disconnectAfterData = false } = {}) {
  const commands = []
  let controller
  let authStep = 0
  let inData = false
  const readable = new ReadableStream({
    start(value) {
      controller = value
      if (!hang) controller.enqueue(new TextEncoder().encode("220 mail.test ready\r\n"))
    },
  })
  const writable = new WritableStream({
    write(bytes) {
      const text = new TextDecoder().decode(bytes)
      commands.push(text)
      let reply
      if (inData) {
        if (disconnectAfterData) return controller.close()
        if (text.endsWith(".\r\n")) { inData = false; reply = "250 queued\r\n" }
      } else if (text.startsWith("EHLO")) reply = "250-mail.test\r\n250 AUTH LOGIN\r\n"
      else if (text === "STARTTLS\r\n") reply = "220 begin TLS\r\n"
      else if (text === "AUTH LOGIN\r\n") { authStep = 1; reply = "334 username\r\n" }
      else if (authStep === 1) { authStep = 2; reply = "334 password\r\n" }
      else if (authStep === 2) { authStep = 0; reply = rejectAuth ? "535 denied\r\n" : "235 authenticated\r\n" }
      else if (text.startsWith("MAIL FROM:")) reply = "250 sender ok\r\n"
      else if (text === "RSET\r\n") reply = "250 reset\r\n"
      else if (text.startsWith("RCPT TO:")) reply = "250 recipient ok\r\n"
      else if (text === "DATA\r\n") { inData = true; reply = "354 send data\r\n" }
      else if (text === "QUIT\r\n") reply = "221 bye\r\n"
      if (reply) controller.enqueue(new TextEncoder().encode(reply))
    },
  })
  return { socket: { readable, writable, close() {}, startTls: async () => socket }, commands }
}

const account = {
  smtpHost: "smtp.example.test", smtpPort: 465, provider: "example",
  address: "sender@example.test", password: "secret",
}
const draft = {
  parent_id: "<parent@example.test>", refs: ["<root@example.test>", "<parent@example.test>"],
  fields: {
    to: ["to@example.test"], cc: ["cc@example.test"], bcc: ["hidden@example.test"],
    subject: "Café", body: "Hello\n.world",
  },
}

test("verify uses implicit TLS on port 465 and authenticates", async () => {
  const fake = fakeSocket()
  let connection
  assert.equal(await verifySmtp(account, { connect: async (host, port) => { connection = [host, port]; return fake.socket } }), true)
  assert.deepEqual(connection, [account.smtpHost, 465])
  assert.ok(fake.commands.includes("AUTH LOGIN\r\n"))
  assert.ok(fake.commands.includes("c2VuZGVyQGV4YW1wbGUudGVzdA==\r\n"))
})

test("587 starts TLS and sends a private Bcc recipient as SMTP envelope only", async () => {
  const fake = fakeSocket()
  let tls = false
  fake.socket.startTls = async () => { tls = true; return fake.socket }
  assert.equal(await sendSmtp({ ...account, smtpPort: 587 }, draft, { connect: async () => fake.socket }), true)
  assert.equal(tls, true)
  assert.ok(fake.commands.includes("STARTTLS\r\n"))
  assert.ok(fake.commands.includes("RCPT TO:<hidden@example.test>\r\n"))
  const message = fake.commands.find(command => command.includes("From: sender@example.test"))
  assert.ok(message)
  assert.match(message, /To: to@example\.test/)
  assert.match(message, /Cc: cc@example\.test/)
  assert.doesNotMatch(message, /Bcc:|hidden@example\.test/)
  assert.match(message, /Subject: =\?UTF-8\?B\?Q2Fmw6k=\?=/)
  assert.match(message, /Content-Transfer-Encoding: base64/)
  assert.match(message, /In-Reply-To: <parent@example\.test>/)
})

test("uses the selected iCloud alias for the header and envelope", async () => {
  const fake = fakeSocket()
  const aliasAccount = { ...account, provider: "icloud", alias: "alias@icloud.test" }
  assert.equal(await sendSmtp(aliasAccount, { ...draft, from: aliasAccount.alias }, { connect: async () => fake.socket }), true)
  assert.ok(fake.commands.includes(`MAIL FROM:<${aliasAccount.alias}>\r\n`))
  assert.match(fake.commands.find(command => command.includes("From: alias@icloud.test")), /From: alias@icloud\.test/)
})

test("a dropped connection after DATA cannot confirm delivery", async () => {
  const fake = fakeSocket({ disconnectAfterData: true })
  await assert.rejects(sendSmtp(account, draft, { connect: async () => fake.socket }), { uncertain: true })
})

test("only opt-in mail has an image, and nothing else is added to the message", async () => {
  async function render(input) {
    const fake = fakeSocket()
    await sendSmtp(account, input, { connect: async () => fake.socket })
    const message = fake.commands.find(command => command.startsWith("From: "))
    return PostalMime.parse(message.slice(0, -3))
  }
  const plain = await render(draft)
  assert.ok(!plain.html)
  const trackingURL = "https://mail.example.test/o/" + "a".repeat(43) + ".gif"
  const tracked = await render({ ...draft, trackingURL, fields: { ...draft.fields, body: "<img src=other> & text" } })
  assert.equal(tracked.text.trim(), "<img src=other> & text")
  assert.equal(tracked.html.replace(/<[^>]+>/g, "").trim(), "&lt;img src=other&gt; &amp; text")
  assert.match(tracked.html, /&lt;img src=other&gt; &amp; text/)
  assert.equal(tracked.html.match(/<img /g)?.length, 1)
  assert.ok(tracked.html.includes(trackingURL))
  assert.ok(!tracked.text.includes(trackingURL))
})

test("rejects unapproved sender addresses before connecting", async () => {
  let connected = false
  await assert.rejects(sendSmtp({ ...account, provider: "icloud", alias: "alias@icloud.test" }, { ...draft, from: "other@icloud.test" }, {
    connect: async () => { connected = true },
  }), /Invalid message sender/)
  assert.equal(connected, false)
})

test("checks an iCloud alias with MAIL FROM and RSET only", async () => {
  const fake = fakeSocket()
  const aliasAccount = { ...account, provider: "icloud", alias: "alias@icloud.test" }
  assert.equal(await verifySmtp(aliasAccount, { connect: async () => fake.socket }), true)
  assert.ok(fake.commands.includes(`MAIL FROM:<${aliasAccount.alias}>\r\n`))
  assert.ok(fake.commands.includes("RSET\r\n"))
  assert.equal(fake.commands.some(command => command.startsWith("RCPT TO:") || command === "DATA\r\n"), false)
})

test("rejects recipient strings that are not bare email addresses before connecting", async () => {
  let connected = false
  await assert.rejects(sendSmtp(account, { fields: { to: ["Name <a@example.test>"], cc: [], bcc: [], subject: "", body: "" } }, {
    connect: async () => { connected = true },
  }), /Invalid message recipient/)
  assert.equal(connected, false)
})

// What a provider receives for a draft
async function received(input, from = account) {
  const fake = fakeSocket()
  await sendSmtp(from, input, { connect: async () => fake.socket })
  return { raw: fake.commands.find(command => command.startsWith("From: ")).slice(0, -3), recipients: fake.commands.filter(command => command.startsWith("RCPT TO:")).length }
}

test("a tab or a line break in a subject becomes a space, and never a header of its own", async () => {
  const send = async subject => { const { raw, recipients } = await received({ fields: { to: ["a@example.test"], cc: [], bcc: [], subject, body: "body" } }); return [recipients, await PostalMime.parse(raw)] }
  for (const [subject, expected] of [["Re: Invoice\t42", "Re: Invoice 42"], ["hello\r\nBcc: victim@example.test", "hello Bcc: victim@example.test"], ["Grüße\t\n✓", "Grüße ✓"]]) {
    const [recipients, mail] = await send(subject)
    assert.deepEqual([recipients, mail.subject, mail.bcc], [1, expected, undefined])
  }
})

test("the name of the owner goes next to the address, whatever is in it", async () => {
  for (const [name, expected] of [["Karla Müller", "Karla Müller"], ['Bo "The Bird" \\ Lee', 'Bo "The Bird" \\ Lee'], ["A\r\nBcc: x@y.example", "A Bcc: x@y.example"]]) {
    const { raw } = await received({ ...draft, name })
    const mail = await PostalMime.parse(raw)
    assert.deepEqual([mail.from.name, mail.from.address, mail.bcc], [expected, "sender@example.test", undefined])
  }
  for (const name of ["", "  ", undefined]) assert.match((await received({ ...draft, name })).raw, /^From: sender@example\.test\r\n/)
})

test("the copy for Sent is the same message, names hidden recipients and never counts as an open", async () => {
  const identity = newIdentity("sender@münchen.example"), files = [{ name: "a.bin", mime: "application/octet-stream", size: 90000, read: async function* () { yield Buffer.alloc(90000, 7).toString("base64") } }]
  assert.match(identity.messageID, /^<[a-f\d]{32}@xn--mnchen-3ya\.example>$/)
  const outgoing = { ...draft, ...identity, from: "sender@example.test", name: "Zoë", files, trackingURL: "https://mail.example.test/o/" + "a".repeat(43) + ".gif" }
  const { messageID, date, size, pieces } = await sentCopy(outgoing)
  let copy = ""
  for await (const piece of pieces) copy += piece
  assert.deepEqual([messageID, date, size], [identity.messageID, identity.date, Buffer.byteLength(copy)])
  const [sent, kept] = await Promise.all([(await received(outgoing)).raw, copy].map(raw => PostalMime.parse(raw)))
  for (const field of ["messageId", "subject", "text", "inReplyTo", "date"]) assert.equal(kept[field], sent[field], field)
  assert.equal(Date.parse(sent.date), Math.floor(identity.date / 1000) * 1000)
  assert.deepEqual([kept.from, kept.attachments[0].content.byteLength], [{ name: "Zoë", address: "sender@example.test" }, 90000])
  assert.deepEqual([sent.bcc, kept.bcc.map(person => person.address), !!sent.html, kept.html], [undefined, ["hidden@example.test"], true, undefined])
})

test("does not include provider response text in authentication errors", async () => {
  const fake = fakeSocket({ rejectAuth: true })
  await assert.rejects(verifySmtp(account, { connect: async () => fake.socket }), error => {
    assert.equal(error.message, "SMTP authentication failed")
    assert.doesNotMatch(error.message, /denied/)
    return true
  })
})

test("times out when the server does not greet", async () => {
  const fake = fakeSocket({ hang: true })
  await assert.rejects(verifySmtp(account, { connect: async () => fake.socket, timeoutMs: 10 }), /SMTP connection timed out/)
})
