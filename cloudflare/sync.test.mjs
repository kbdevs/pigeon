import test from "node:test"
import assert from "node:assert/strict"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { build } from "esbuild"
import { roughText } from "./text.mjs"
import config from "./wrangler.json" with { type: "json" }

// Node 22 has no base64 methods on arrays yet. The Workers runtime does.
Uint8Array.fromBase64 ??= text => new Uint8Array(Buffer.from(text, "base64"))
const { MailStore } = await import("./mail.mjs")

test("every account that is due gets checked, and a slow one only holds up its own place", async () => {
  const now = Date.now(), ages = { slow: 900, b: 800, c: 700, d: 600, e: 500, fresh: 10 }
  const order = [], changes = []
  let release, revision = 0
  const mail = {
    all: async () => Object.entries(ages).map(([id, age]) => ({ id, checked: now - age * 1000 })),
    get revision() { return revision },
    async sync({ id }) {
      if (id === "slow") await new Promise(done => { release = done })
      if (id === "c") revision++
      order.push(id)
    },
  }
  const round = MailStore.prototype.syncDue.call(mail, false, () => changes.push([...order]))
  await new Promise(done => setImmediate(done))
  assert.deepEqual(order, ["b", "c", "d", "e"], "the slow account has not answered yet")
  assert.deepEqual(changes, [["b", "c"]], "new mail shows as soon as its account answers")
  release()
  assert.equal(await round, true)
  assert.equal(order.at(-1), "slow")
  assert.equal(await MailStore.prototype.syncDue.call({ ...mail, all: async () => [{ id: "fresh", checked: now }] }), false)
})

test("broken markup still gives readable words, in linear time", () => {
  assert.equal(roughText("<table><select><style>a{}</style><p>Your code</select><!-- hi > there --><b>482913</b>").replace(/\s+/g, " ").trim(), "Your code 482913")
  assert.equal(roughText("no tags at all"), "no tags at all")
  assert.equal(roughText("Hi <script>never closed").trim(), "Hi")
  const started = performance.now()
  for (const part of ["<style ", "<!--", "<a", "</title", "<style></style>", "< "]) roughText(part.repeat(300000 / part.length | 0))
  assert.ok(performance.now() - started < 1000)
})

test("no single email can stop its account", { timeout: 20000 }, async t => {
  // HTMLRewriter only exists in the Workers runtime, and it is what used to throw.
  const html = body => "From: A <a@shop.example.org>\r\nSubject: Your code\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" + body
  const layers = Array.from({ length: 300 }, (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`).join("")
  const mails = [html("<p>Hello</p>"), html("<table><select><style>a{}</style></select><p>Hello</p></table>"), html("<div>".repeat(20000) + "Hello"),
    "From: A <a@shop.example.org>\r\nSubject: Your code\r\n" + layers + "Content-Type: text/plain\r\n\r\nHello", "", "\r\nHello"]
  const bundle = await build({ bundle: true, format: "esm", write: false, external: ["cloudflare:sockets"], stdin: { resolveDir: import.meta.dirname, contents: `
    import { MailStore } from "./mail.mjs"
    export default { async fetch(request) {
      const mail = Object.assign(Object.create(MailStore.prototype), { pack: async (kind, id, value) => value })
      return Response.json(await Promise.all((await request.json()).map(async raw => {
        const row = { id: "1", files: [] }, writes = []
        await mail.prepareMessage(row, { raw: new TextEncoder().encode(raw) }, writes)
        return [row.subject, row.address, row.snippet, writes.at(-1)[2].clipped]
      })))
    } }` } })
  const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags }))
  t.after(() => worker.dispose())
  const response = await worker.dispatchFetch("https://pigeon.example/", { method: "POST", body: JSON.stringify(mails) })
  const from = ["Your code", "a@shop.example.org"]
  assert.deepEqual(await response.json(), [[...from, "Hello", false], [...from, "Hello", false], [...from, "Hello", false],
    [...from, "", true], ["", "", "", false], ["", "", "Hello", false]])
})
