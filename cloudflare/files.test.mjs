import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import PostalMime from "postal-mime"
import { fileName, fileType, partSize } from "./files.mjs"
import { quoteOf } from "./quote.mjs"
import { sendSmtp } from "./smtp.mjs"
import { sendOutlook } from "./outlook-mail.mjs"

const account = { smtpHost: "smtp.example.test", smtpPort: 465, provider: "example", address: "sender@example.test", password: "secret" }

/** A provider that takes everything and keeps the message. */
async function delivered(draft) {
  let controller, data = "", step = 0, writes = 0
  const readable = new ReadableStream({ start(value) { controller = value; controller.enqueue(new TextEncoder().encode("220 ready\r\n")) } })
  const writable = new WritableStream({ write(bytes) {
    const text = new TextDecoder().decode(bytes)
    if (step === 1) {
      data += text
      writes++
      if (!text.endsWith("\r\n.\r\n") && !text.endsWith("--\r\n.\r\n")) return
      step = 2
    }
    if (text === "DATA\r\n") step = 1
    const reply = text === "DATA\r\n" ? "354 go" : text === "AUTH LOGIN\r\n" || /^[\w+/]+=*\r\n$/.test(text) && step === 0 ? (text === "c2VjcmV0\r\n" ? "235 ok" : "334 more") : "250 ok"
    controller.enqueue(new TextEncoder().encode(reply + "\r\n"))
  } })
  await sendSmtp(account, draft, { connect: async () => ({ readable, writable, close() {} }) })
  return { raw: data.slice(0, -3), mail: await PostalMime.parse(data.slice(0, -3).replace(/^\.\./gm, ".")), writes }
}

const fields = { to: ["to@example.test"], cc: [], bcc: [], subject: "Files", body: "Two files.\n.dot" }
const file = (name, bytes, mime = "application/pdf") => ({ name, mime, size: bytes.length, read: async function* () {
  for (let at = 0; at < bytes.length; at += partSize) yield bytes.subarray(at, at + partSize).toString("base64")
} })

test("files arrive byte for byte, whatever their size and name", async () => {
  const small = randomBytes(5), large = randomBytes(partSize * 2 + 1001), name = "Lebenslauf für Zoë 😀 (final).pdf"
  const { raw, mail, writes } = await delivered({ fields, files: [file(name, small), file("notes.bin", large, "application/octet-stream")] })
  assert.equal(mail.text.trim(), "Two files.\n.dot")
  assert.deepEqual(mail.attachments.map(a => [a.filename, a.mimeType, a.content.byteLength]), [[name, "application/pdf", 5], ["notes.bin", "application/octet-stream", large.length]])
  assert.ok(Buffer.from(mail.attachments[0].content).equals(small) && Buffer.from(mail.attachments[1].content).equals(large))
  assert.ok(raw.split("\r\n").every(line => line.length <= 998))
  assert.match(raw, /name="=\?UTF-8\?B\?[\w+/=]+\?="\r\n[^]*filename\*=UTF-8''Lebenslauf%20f%C3%BCr%20Zo%C3%AB%20%F0%9F%98%80%20%28final%29\.pdf/)
  assert.ok(writes >= 3, "a large message goes out in pieces")
})

test("files and open tracking work together, and no files changes nothing", async () => {
  const { mail } = await delivered({ fields, trackingURL: "https://mail.example.test/o/" + "a".repeat(43) + ".gif", files: [file("a.txt", Buffer.from("hello"), "text/plain")] })
  assert.equal(mail.text.trim(), "Two files.\n.dot")
  assert.match(mail.html, /Two files\./)
  assert.equal(new TextDecoder().decode(mail.attachments[0].content), "hello")
  assert.doesNotMatch((await delivered({ fields, files: [] })).raw, /multipart/)
})

test("a file that cannot be read is not half a message", async () => {
  const broken = { name: "a.pdf", mime: "application/pdf", size: 9, read: async function* () { yield "QUJD"; throw new Error("Missing file part") } }
  await assert.rejects(delivered({ fields, files: [broken] }), error => !error.uncertain)
  await assert.rejects(delivered({ fields, files: [{ ...broken, name: 'x"\r\nBcc: a@b.c' }] }), /Invalid message file/)
})

test("Outlook gets the same files", async () => {
  let sent
  const bytes = randomBytes(partSize + 7)
  await sendOutlook("token", { fields, files: [file("deck.pdf", bytes)] }, async (url, init) => { sent = JSON.parse(init.body); return new Response(null, { status: 202 }) })
  const [attachment] = sent.message.attachments
  assert.deepEqual([attachment["@odata.type"], attachment.name, attachment.contentType], ["#microsoft.graph.fileAttachment", "deck.pdf", "application/pdf"])
  assert.ok(Buffer.from(attachment.contentBytes, "base64").equals(bytes))
})

test("file names are safe on every computer and keep their ending", () => {
  for (const [given, expected] of [["report.pdf", "report.pdf"], ["../../etc/passwd", "etc passwd"], ['a"b\r\nBcc: x.pdf', "a b Bcc x.pdf"], ["", "Attachment"], [null, "Attachment"], ["...", "Attachment"], ["año.pdf", "año.pdf"]])
    assert.equal(fileName(given), expected, String(given))
  const long = fileName("x".repeat(400) + ".final.docx")
  assert.ok(long.length <= 100 && long.endsWith(".docx"))
  assert.deepEqual(["image/PNG", "text/html; charset=x", "a\r\nb", undefined].map(fileType), ["image/png", "application/octet-stream", "application/octet-stream", "application/octet-stream"])
})

test("a quote says who wrote it and when, in the time zone of the reader", () => {
  const source = { from: { name: "Avery Dang", address: "avery@example.org" }, to: [{ name: "", address: "me@example.org" }], cc: [{ name: "Kim", address: "kim@example.org" }], date: Date.UTC(2026, 11, 21, 2, 30), subject: "Notes", text: "Hi,\r\n\r\n\r\n\r\nSee you.  \n> older" }
  assert.equal(quoteOf(source, false, "America/Los_Angeles"), "On Sun, Dec 20, 2026 at 6:30 PM, Avery Dang <avery@example.org> wrote:\n> Hi,\n> \n> See you.\n> > older")
  assert.match(quoteOf(source, false), /^On Dec 21, 2026, Avery Dang/)
  assert.match(quoteOf({ ...source, from: { name: "avery@example.org", address: "avery@example.org" } }, false, "Nowhere/Land"), /^On Dec 21, 2026, avery@example\.org wrote:/)
  assert.equal(quoteOf(source, true, "America/Los_Angeles"),
    "---------- Forwarded message ---------\nFrom: Avery Dang <avery@example.org>\nDate: Sun, Dec 20, 2026 at 6:30 PM\nSubject: Notes\nTo: me@example.org\nCc: Kim <kim@example.org>\n\nHi,\n\nSee you.\n> older")
})
